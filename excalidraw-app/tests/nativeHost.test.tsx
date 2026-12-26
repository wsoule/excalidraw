import { KEYS } from "@excalidraw/common";
import { newElementWith } from "@excalidraw/excalidraw";
import {
  createRedoAction,
  createUndoAction,
} from "@excalidraw/excalidraw/actions/actionHistory";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { Keyboard, Pointer, UI } from "@excalidraw/excalidraw/tests/helpers/ui";
import {
  act,
  fireEvent,
  render,
  unmountComponent,
  waitFor,
} from "@excalidraw/excalidraw/tests/test-utils";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { vi } from "vitest";

import type {
  ExcalidrawElement,
  FileId,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  BinaryFileData,
  DataURL,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import ExcalidrawApp from "../App";
import { installNativeHostHooks, nativeHost } from "../data/nativeHost";
import {
  getSlides,
  moveSlide,
  setSlideLive,
  setSlideReplayEnabled,
} from "../presentation/slides";

const { h } = window;

/** the iPad app's end of the bridge */
const posts: any[] = [];
/** how often a whole deck was turned into JSON */
let serialised = 0;

const saves = () => posts.filter((message) => message.type === "save");
const lastFile = () => JSON.parse(saves().at(-1).json);
const savedIds = (): string[] => lastFile().elements.map((el: any) => el.id);
const reset = () => {
  posts.length = 0;
  serialised = 0;
};
const api = () => h.app.api as ExcalidrawImperativeAPI;

const openDeck = async (scene: any, name = "Deck") => {
  unmountComponent();
  window.__SLIDES_DECK__ = { id: "deck", name, scene };
  await render(<ExcalidrawApp />);
  await waitFor(() => expect(h.state.isLoading).toBe(false));
  await waitFor(() =>
    expect(h.elements.length).toBe(scene?.elements.length ?? 0),
  );
  // what opening itself changes (zoom to fit)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve));
  });
};

/** opens a deck that's fully saved */
const openSavedDeck = async (elements: ExcalidrawElement[], rest = {}) => {
  await openDeck({
    type: "excalidraw",
    version: 2,
    elements,
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
    ...rest,
  });
  nativeHost.flush();
  reset();
};

const deckElements = () => [
  API.createElement({ type: "frame", id: "slide1", width: 400, height: 300 }),
  API.createElement({
    type: "frame",
    id: "slide2",
    x: 500,
    width: 400,
    height: 300,
  }),
  API.createElement({
    type: "rectangle",
    id: "A",
    x: 50,
    y: 50,
    width: 100,
    height: 100,
    backgroundColor: "#a5d8ff",
    frameId: "slide1",
  }),
  API.createElement({
    type: "rectangle",
    id: "B",
    x: 200,
    y: 50,
    width: 100,
    height: 100,
    frameId: "slide1",
  }),
];

const photo = (id: string): BinaryFileData => ({
  id: id as FileId,
  dataURL: `data:image/png;base64,${id}` as DataURL,
  mimeType: "image/png",
  created: 1,
});

const byId = (id: string) => (element: ExcalidrawElement) => element.id === id;
/** only this element, also when it's in a group */
const select = (id: string) => {
  const element = h.elements.find(byId(id)) as NonDeletedExcalidrawElement;
  API.setSelectedElements([element], element.groupIds[0]);
};
const erase = (id: string) => {
  select(id);
  Keyboard.keyPress(KEYS.DELETE);
  expect(h.elements.find(byId(id))!.isDeleted).toBe(true);
};
const undo = () => API.executeAction(createUndoAction(h.history));
const redo = () => API.executeAction(createRedoAction(h.history));

describe("saving to the iPad app", () => {
  const stringify = JSON.stringify;

  beforeAll(() => {
    window.webkit = {
      messageHandlers: {
        slides: { postMessage: (message) => posts.push(message) },
      },
    };
    window.__SLIDES_DECK__ = { id: "deck", name: "Deck", scene: null };
    installNativeHostHooks();
    vi.spyOn(JSON, "stringify").mockImplementation((...args: any[]) => {
      if (args[0]?.type === "excalidraw" && args[0].elements) {
        serialised++;
      }
      return (stringify as any)(...args);
    });
  });

  afterAll(() => {
    unmountComponent();
    vi.restoreAllMocks();
    delete window.webkit;
    delete window.__SLIDES_DECK__;
  });

  beforeEach(reset);

  describe("erased elements", () => {
    it("are left out of the file, and can be brought back after a save", async () => {
      await openSavedDeck(deckElements());

      erase("A");
      nativeHost.flush();
      expect(savedIds()).toEqual(["slide1", "slide2", "B"]);

      undo();
      nativeHost.flush();
      expect(savedIds()).toEqual(["slide1", "slide2", "A", "B"]);
      expect(lastFile().elements[2]).toMatchObject({
        id: "A",
        isDeleted: false,
        x: 50,
        frameId: "slide1",
        backgroundColor: "#a5d8ff",
      });

      redo();
      nativeHost.flush();
      expect(savedIds()).toEqual(["slide1", "slide2", "B"]);
      expect(saves().length).toBe(3);
    });

    it("can be brought back before a save", async () => {
      await openSavedDeck(deckElements());
      erase("A");
      undo();
      nativeHost.flush();
      expect(savedIds()).toEqual(["slide1", "slide2", "A", "B"]);
      redo();
      undo();
      redo();
      nativeHost.flush();
      expect(savedIds()).toEqual(["slide1", "slide2", "B"]);
    });

    it("works the same with the eraser", async () => {
      await openSavedDeck(deckElements());
      API.updateScene({
        appState: { scrollX: 0, scrollY: 0, zoom: { value: 1 as any } },
      });
      const mouse = new Pointer("mouse");
      UI.clickTool("eraser");
      mouse.downAt(100, 100);
      mouse.upAt(100, 100);
      nativeHost.flush();
      expect(savedIds()).not.toContain("A");
      undo();
      nativeHost.flush();
      expect(savedIds()).toContain("A");
    });

    it("bring their photo back with them", async () => {
      const image = API.createElement({
        type: "image",
        id: "photo",
        fileId: "file1" as FileId,
        status: "saved",
        width: 100,
        height: 100,
      });
      await openSavedDeck([...deckElements(), image], {
        files: { file1: photo("file1") },
      });
      erase("photo");
      nativeHost.flush();
      expect(savedIds()).not.toContain("photo");
      expect(lastFile().files).toEqual({});
      undo();
      nativeHost.flush();
      expect(savedIds()).toContain("photo");
      expect(lastFile().files.file1).toEqual(photo("file1"));
    });

    it("in old files: the deck opens the same and shrinks", async () => {
      const gone = Array.from({ length: 50 }, (_, index) =>
        API.createElement({
          type: "freedraw",
          id: `gone${index}`,
          isDeleted: true,
        }),
      );
      const elements = deckElements();
      const old = [elements[0], ...gone, ...elements.slice(1)];

      await openDeck({ type: "excalidraw", elements: old, files: {} });
      const visible = h.elements.filter((element) => !element.isDeleted);
      expect(visible.map((element) => element.id)).toEqual([
        "slide1",
        "slide2",
        "A",
        "B",
      ]);
      nativeHost.flush();
      expect(lastFile().elements).toEqual(JSON.parse(stringify(visible)));
      expect(saves().at(-1).slides).toBe(2);

      // and once more, from the smaller file
      await openDeck(lastFile());
      expect(h.elements.map((element) => element.id)).toEqual(savedIds());
      expect(getSlides(h.elements).map((slide) => slide.id)).toEqual([
        "slide1",
        "slide2",
      ]);
    });
  });

  describe("what refers to an erased element", () => {
    /** every reference in the file points at something in the file */
    const expectConsistent = (file: { elements: any[] }) => {
      // as the editor opens it
      const elements = restoreElements(file.elements, null, {
        repairBindings: true,
        deleteInvisibleElements: true,
      }) as any[];
      const ids = new Set(elements.map((element) => element.id));
      for (const element of elements) {
        const refs = [
          element.frameId,
          element.containerId,
          element.startBinding?.elementId,
          element.endBinding?.elementId,
          ...(element.boundElements ?? []).map((bound: any) => bound.id),
        ].filter(Boolean);
        for (const ref of refs) {
          expect(ids).toContain(ref);
        }
      }
      return new Map(elements.map((element) => [element.id, element]));
    };

    const connected = () => {
      const box = API.createElement({
        type: "rectangle",
        id: "box",
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        frameId: "slide1",
        groupIds: ["group"],
        boundElements: [
          { type: "text", id: "label" },
          { type: "arrow", id: "arrow" },
        ],
      });
      return [
        ...deckElements().slice(0, 2),
        box,
        API.createElement({
          type: "text",
          id: "label",
          text: "hello",
          containerId: "box",
          frameId: "slide1",
          groupIds: ["group"],
        }),
        API.createElement({
          type: "ellipse",
          id: "other",
          x: 250,
          y: 50,
          width: 100,
          height: 100,
          frameId: "slide1",
          groupIds: ["group"],
          boundElements: [{ type: "arrow", id: "arrow" }],
        }),
        API.createElement({
          type: "arrow",
          id: "arrow",
          x: 155,
          y: 100,
          width: 90,
          height: 0,
          frameId: "slide1",
          startBinding: {
            elementId: "box",
            fixedPoint: [1, 0.5],
            mode: "orbit",
          },
          endBinding: {
            elementId: "other",
            fixedPoint: [0, 0.5],
            mode: "orbit",
          },
        }),
      ];
    };

    it.each(["box", "label", "arrow", "other", "slide1"])(
      "stays consistent after erasing %s, and after undo",
      async (id) => {
        await openSavedDeck(connected());
        const before = expectConsistent({ elements: [...h.elements] });

        erase(id);
        nativeHost.flush();
        expect(savedIds()).not.toContain(id);
        expectConsistent(lastFile());

        undo();
        nativeHost.flush();
        const after = expectConsistent(lastFile());
        expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
        expect(after.get("label").containerId).toBe("box");
        expect(after.get("arrow").startBinding.elementId).toBe("box");
        expect(after.get("arrow").endBinding.elementId).toBe("other");
        expect(after.get("other").groupIds).toEqual(["group"]);
        expect(after.get("box").frameId).toBe("slide1");
      },
    );

    it("slides keep their order when one between them is erased", async () => {
      const slides = [0, 1, 2].map((index) =>
        API.createElement({
          type: "frame",
          id: `s${index}`,
          x: index * 500,
          width: 400,
          height: 300,
        }),
      );
      await openSavedDeck(slides);
      act(() => moveSlide(api(), 2, 0)); // s2, s0, s1
      erase("s0");
      nativeHost.flush();
      const order = (elements: any) => getSlides(elements).map(({ id }) => id);
      expect(order(lastFile().elements)).toEqual(["s2", "s1"]);
      expect(saves().at(-1).slides).toBe(2);
      undo();
      nativeHost.flush();
      expect(order(lastFile().elements)).toEqual(["s2", "s0", "s1"]);
    });
  });

  describe("when nothing that's saved has changed", () => {
    it("panning, zooming, selecting and switching tools serialise nothing", async () => {
      await openSavedDeck(deckElements());

      for (let step = 1; step <= 20; step++) {
        API.updateScene({ appState: { scrollX: step * 10, scrollY: step } });
        nativeHost.flush();
      }
      API.updateScene({ appState: { zoom: { value: 2 as any } } });
      nativeHost.flush();
      select("A");
      nativeHost.flush();
      UI.clickTool("freedraw");
      UI.clickTool("selection");
      nativeHost.flush();
      const mouse = new Pointer("mouse");
      mouse.clickAt(250, 100);
      nativeHost.flush();

      expect(serialised).toBe(0);
      expect(posts).toEqual([]);
    });

    it("a change after that is still saved", async () => {
      await openSavedDeck(deckElements());
      API.updateScene({ appState: { scrollX: 99 } });
      nativeHost.flush();
      API.updateElement(h.elements.find(byId("A"))!, { x: 51 });
      nativeHost.flush();
      expect(saves().length).toBe(1);
      expect(lastFile().elements.find(byId("A")).x).toBe(51);
    });
  });

  describe("every change to what's saved is saved", () => {
    const image = () =>
      API.createElement({
        type: "image",
        id: "photo",
        fileId: "file1" as FileId,
        status: "saved",
        width: 100,
        height: 100,
      });

    const frame = (id: string) => lastFile().elements.find(byId(id));

    // [what, change it, check the file]
    const changes: [string, () => void, () => void][] = [
      [
        "an element changed in place",
        () => {
          const element = h.elements.find(byId("A"))!;
          h.app.scene.mutateElement(element, { width: 123 });
          expect(h.elements.find(byId("A"))).toBe(element);
        },
        () => expect(frame("A").width).toBe(123),
      ],
      [
        "an element replaced by one with the same version",
        () =>
          API.updateScene({
            elements: h.elements.map((element) =>
              element.id === "A" ? { ...element, link: "changed" } : element,
            ),
          }),
        () => expect(frame("A").link).toBe("changed"),
      ],
      [
        "the order of elements",
        () => {
          const [slide1, slide2, a, b, ...rest] = h.elements;
          API.updateScene({ elements: [slide1, slide2, b, a, ...rest] });
        },
        () => expect(savedIds().slice(2, 4)).toEqual(["B", "A"]),
      ],
      [
        "a new element",
        () =>
          API.updateScene({
            elements: [
              ...h.elements,
              API.createElement({ type: "ellipse", id: "new" }),
            ],
          }),
        () => expect(savedIds()).toContain("new"),
      ],
      [
        "the background colour",
        () => API.updateScene({ appState: { viewBackgroundColor: "#ffc9c9" } }),
        () => expect(lastFile().appState.viewBackgroundColor).toBe("#ffc9c9"),
      ],
      [
        "the grid",
        () => API.updateScene({ appState: { gridModeEnabled: true } }),
        () => expect(lastFile().appState.gridModeEnabled).toBe(true),
      ],
      [
        "the grid size",
        () => API.updateScene({ appState: { gridSize: 40 as any } }),
        () => expect(lastFile().appState.gridSize).toBe(40),
      ],
      [
        "the grid step",
        () => API.updateScene({ appState: { gridStep: 7 as any } }),
        () => expect(lastFile().appState.gridStep).toBe(7),
      ],
      [
        "groups locked together",
        () =>
          API.updateScene({ appState: { lockedMultiSelections: { g: true } } }),
        () =>
          expect(lastFile().appState.lockedMultiSelections).toEqual({
            g: true,
          }),
      ],
      [
        "the name",
        () => API.updateScene({ appState: { name: "Renamed" } }),
        () => expect(saves().at(-1).name).toBe("Renamed"),
      ],
      [
        "the slide order",
        () => moveSlide(api(), 1, 0),
        () =>
          expect(getSlides(lastFile().elements).map(({ id }) => id)).toEqual([
            "slide2",
            "slide1",
          ]),
      ],
      [
        "a slide going live",
        () => setSlideLive(api(), "slide1", true),
        () => expect(frame("slide1").customData.presentationLive).toBe(true),
      ],
      [
        "a slide's replay turned off",
        () => setSlideReplayEnabled(api(), "slide1", false),
        () =>
          expect(Object.values(frame("slide1").customData)).toContain(false),
      ],
      [
        "the text of a sticky note",
        () => {
          const text = h.elements.find(byId("text"))!;
          h.app.scene.mutateElement(text as any, {
            text: "new",
            originalText: "new",
          });
        },
        () => expect(frame("text").text).toBe("new"),
      ],
      [
        // the element can be there before its file
        "a photo that arrives after its element",
        () => {
          act(() => api().addFiles([photo("file1")]));
          API.updateScene({ appState: { scrollX: 5 } });
        },
        () => expect(lastFile().files.file1).toEqual(photo("file1")),
      ],
      [
        "a photo swapped for another",
        () => {
          act(() => api().addFiles([photo("file2")]));
          API.updateScene({
            elements: h.elements.map((element) =>
              element.id === "photo"
                ? newElementWith(element as any, { fileId: "file2" })
                : element,
            ),
          });
        },
        () => expect(lastFile().files).toEqual({ file2: photo("file2") }),
      ],
    ];

    it.each(changes)("%s", async (_, change, check) => {
      await openSavedDeck([
        ...deckElements(),
        API.createElement({ type: "text", id: "text", text: "old" }),
        image(),
      ]);
      act(change);
      // (in place changes don't render by themselves)
      API.updateScene({ appState: { scrollX: 1 } });
      nativeHost.flush();
      expect(saves().length).toBe(1);
      check();

      // and only once
      API.updateScene({ appState: { scrollX: 2 } });
      nativeHost.flush();
      expect(saves().length).toBe(1);
    });

    it("the last change is saved when the app goes to the background", async () => {
      await openSavedDeck(deckElements());
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      try {
        API.updateScene({ appState: { scrollX: 3 } });
        fireEvent(document, new Event("visibilitychange"));
        expect(saves().length).toBe(0);

        API.updateElement(h.elements.find(byId("A"))!, { x: 60 });
        API.updateScene({ appState: { scrollX: 4 } });
        fireEvent(document, new Event("visibilitychange"));
        expect(saves().length).toBe(1);
        expect(frame("A").x).toBe(60);

        API.updateScene({ appState: { viewBackgroundColor: "#000000" } });
        fireEvent(window, new Event("pagehide"));
        expect(saves().length).toBe(2);
        expect(lastFile().appState.viewBackgroundColor).toBe("#000000");
      } finally {
        hidden.mockRestore();
      }
    });

    it("a stroke saved halfway is saved again when it's finished", async () => {
      await openSavedDeck(deckElements());
      const pen = new Pointer("pen");
      UI.clickTool("freedraw");
      pen.down(10, 200);
      pen.move(20, 10);
      nativeHost.flush();
      pen.move(20, 10);
      pen.up();
      nativeHost.flush();
      const stroke = h.elements.at(-1)! as any;
      expect(stroke.type).toBe("freedraw");
      expect(lastFile().elements.at(-1)).toEqual(JSON.parse(stringify(stroke)));
    });

    it("a save the app didn't get is tried again", async () => {
      await openSavedDeck(deckElements());
      const { slides } = window.webkit!.messageHandlers!;
      const postMessage = vi
        .spyOn(slides, "postMessage")
        .mockImplementationOnce(() => {
          throw new Error("page is being closed");
        });
      API.updateElement(h.elements.find(byId("A"))!, { x: 70 });
      expect(() => nativeHost.flush()).toThrow();
      postMessage.mockRestore();
      API.updateScene({ appState: { scrollX: 6 } });
      nativeHost.flush();
      expect(frame("A").x).toBe(70);
    });
  });
});
