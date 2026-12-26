import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { vi } from "vitest";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { createRoomSimulation } from "./helpers/roomSimulation";

import type { RoomSimulation } from "./helpers/roomSimulation";

const SAVE = 20_000;
/** long enough for the person who made a change, then a few others, to save */
const LONG = 90_000;
/**
 * Everyone who adds something at the same spot repairs the stacking order in
 * their own way, and it takes a few rounds until all have the same: up to 8
 * minutes for 20 people.
 */
const UNTIL_ALL_AGREE = 20 * 60_000;

const rect = (id: string): ExcalidrawElement =>
  API.createElement({ type: "rectangle", id, width: 100, height: 100 });

// (time is simulated, but it still takes a while on a busy machine)
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe("saving a room", () => {
  let room: RoomSimulation;

  /** everyone has the same scene, which is saved */
  const setup = async (
    people: number,
    opts?: Parameters<typeof createRoomSimulation>[0],
  ) => {
    room = await createRoomSimulation(opts);
    await room.seed(Array.from({ length: 5 }, (_, i) => rect(`r${i}`)));
    for (let i = 0; i < people; i++) {
      const client = await room.addClient();
      await client.join();
      await room.run(6000);
    }
    await room.run(LONG);
    room.resetStats();
    return room.clients;
  };

  /** the store and everyone still here ended up with the same scene */
  const expectAllSaved = async (clients = room.clients) => {
    const summarize = (elements: Iterable<ExcalidrawElement>) =>
      [...elements]
        .filter((el) => !el.isDeleted)
        .map(({ id, x, y, strokeColor, index }) =>
          JSON.stringify({ id, x, y, strokeColor, index }),
        )
        .sort();
    const stored = summarize((await room.getStored()).values());
    for (const client of clients) {
      expect(summarize(client.elements)).toEqual(stored);
    }
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    room.stop();
    vi.restoreAllMocks();
  });

  it("uploads one edit once, however many people are there", async () => {
    const [editor, ...others] = await setup(6);
    editor.edit("r0", { x: 500 });
    await room.run(LONG);

    expect(room.stats).toMatchObject({
      uploads: 1,
      conflicts: 0,
      downloads: 0,
    });
    expect(room.stats.byClient.get(editor.id)).toBe(1);
    expect(others.every((client) => client.get("r0")!.x === 500)).toBe(true);
    await expectAllSaved();
  });

  it("doesn't upload when nothing changed", async () => {
    const clients = await setup(3);
    // (panning, others' cursors...)
    clients.forEach((client) => client.api.updateScene({}));
    await room.run(LONG);
    expect(room.stats.uploads).toBe(0);
  });

  it("takes one upload each when people edit in turns", async () => {
    const [a, b] = await setup(3);
    a.edit("r0", { x: 1 });
    await room.run(SAVE + 1000);
    b.edit("r1", { x: 2 });
    await room.run(SAVE + 1000);
    a.edit("r2", { x: 3 });
    await room.run(LONG);
    expect(room.stats).toMatchObject({ uploads: 3, conflicts: 0 });
    await expectAllSaved();
  });

  it("keeps both people's edits made at once, also of one element", async () => {
    const [a, b, viewer] = await setup(3);
    a.edit("r0", { x: 1 });
    b.edit("r1", { x: 2 });
    a.edit("r2", { x: 3 });
    b.edit("r2", { x: 4 });
    await room.run(LONG);
    const stored = await room.getStored();
    expect(stored.get("r0")!.x).toBe(1);
    expect(stored.get("r1")!.x).toBe(2);
    expect([3, 4]).toContain(stored.get("r2")!.x);
    expect(viewer.get("r2")!.x).toBe(stored.get("r2")!.x);
    await expectAllSaved();
  });

  it("keeps deletions", async () => {
    const [a] = await setup(2);
    a.edit("r0", { isDeleted: true });
    await room.run(LONG);
    expect((await room.getStored()).get("r0")!.isDeleted).toBe(true);
    expect(room.stats.uploads).toBe(1);
    await expectAllSaved();
  });

  it("saves the edit of someone whose tab closed or crashed", async () => {
    const [editor, ...others] = await setup(4);
    editor.edit("r0", { x: 500 });
    await room.run(200);
    editor.crash();
    await room.run(SAVE);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
    expect(room.stats.uploads).toBe(1);
    await expectAllSaved(others);
  });

  it("saves the edit of someone who can't reach the store", async () => {
    const [editor, ...others] = await setup(4);
    // (nobody notices that they're gone)
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes(`client.${editor.id}.test/`)) {
        throw new TypeError("Failed to fetch");
      }
      return fetch(url, init);
    });
    editor.edit("r0", { x: 500 });
    await room.run(LONG);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
    expect(room.stats.uploads).toBe(1);
    expect(editor.dialogs).toHaveLength(1);
    expect(others.flatMap((client) => client.dialogs)).toEqual([]);
    // they've heard that it was saved
    expect(editor.getErrorIndicator()).toBe(null);
    await expectAllSaved();
  });

  it("saves edits made offline once back", async () => {
    const [editor, other] = await setup(3);
    editor.goOffline();
    editor.edit("r0", { x: 500 });
    other.edit("r1", { x: 7 });
    await room.run(LONG);
    expect((await room.getStored()).get("r0")!.x).not.toBe(500);
    editor.goOnline();
    await room.run(LONG);
    const stored = await room.getStored();
    expect(stored.get("r0")!.x).toBe(500);
    expect(stored.get("r1")!.x).toBe(7);
    await expectAllSaved();
  });

  it("merges what everyone did while everyone was offline", async () => {
    const clients = await setup(4);
    clients.forEach((client) => client.goOffline());
    clients.forEach((client, i) => client.edit(`r${i}`, { x: 100 + i }));
    await room.run(LONG);
    clients.forEach((client) => client.goOnline());
    await room.run(LONG);
    const stored = await room.getStored();
    clients.forEach((_, i) => expect(stored.get(`r${i}`)!.x).toBe(100 + i));
    await expectAllSaved();
  });

  it("saves what only the first person back has", async () => {
    const clients = await setup(4);
    clients.forEach((client) => client.goOffline());
    // (who opened the room: anyone else who's back first gets their scene
    // replaced by the stored one)
    const [first, second] = clients;
    first.edit("r0", { x: 500 });
    first.add(rect("new"));
    // (they tried to save meanwhile, and couldn't)
    await room.run(LONG);
    first.goOnline();
    await room.run(SAVE + 1000);
    const stored = await room.getStored();
    expect(stored.get("r0")!.x).toBe(500);
    expect(stored.has("new")).toBe(true);

    second.goOnline();
    clients.forEach((client) => !client.online && client.goOnline());
    await room.run(LONG * 2);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
  });

  it("saves when two people changed the same thing while offline", async () => {
    const [a, b] = await setup(3);
    a.goOffline();
    b.goOffline();
    a.edit("r0", { x: 1 });
    a.edit("r1", { x: 10 });
    b.edit("r0", { x: 2 });
    b.edit("r2", { x: 20 });
    await room.run(LONG);
    a.goOnline();
    await room.run(500);
    b.goOnline();
    await room.run(LONG * 3);
    const stored = await room.getStored();
    expect([1, 2]).toContain(stored.get("r0")!.x);
    expect(stored.get("r1")!.x).toBe(10);
    expect(stored.get("r2")!.x).toBe(20);
    await expectAllSaved();
  });

  it("someone who only watches saves nothing, unless needed", async () => {
    const [editor, viewer] = await setup(2);
    viewer.appState.viewModeEnabled = true;
    editor.edit("r0", { x: 1 });
    await room.run(LONG);
    expect(room.stats.byClient.get(viewer.id)).toBeUndefined();
    editor.edit("r0", { x: 2 });
    await room.run(200);
    editor.crash();
    await room.run(SAVE);
    expect((await room.getStored()).get("r0")!.x).toBe(2);
  });

  it("says so when saving fails, and saves once the store is back", async () => {
    const [editor, other] = await setup(2);
    room.store.failure = "error";
    editor.edit("r0", { x: 500 });
    await room.run(SAVE + 1000);
    expect(editor.dialogs).toHaveLength(1);
    expect(editor.getErrorIndicator()).not.toBe(null);
    await room.run(LONG);
    room.store.failure = null;
    await room.run(LONG);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
    expect(editor.getErrorIndicator()).toBe(null);
    expect(other.getErrorIndicator()).toBe(null);
    await expectAllSaved();
  });

  it("saves after the store stopped answering", async () => {
    const [editor] = await setup(2);
    room.store.failure = "hang";
    editor.edit("r0", { x: 500 });
    await room.run(SAVE + 1000);
    room.store.failure = null;
    await room.run(LONG);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
    await expectAllSaved();
  });

  it("saves to a slow store", async () => {
    const [a, b] = await setup(5);
    room.store.extraLatency = 15_000;
    a.edit("r0", { x: 500 });
    b.edit("r1", { x: 600 });
    await room.run(LONG * 2);
    const stored = await room.getStored();
    expect(stored.get("r0")!.x).toBe(500);
    expect(stored.get("r1")!.x).toBe(600);
    expect(room.clients.flatMap((client) => client.dialogs)).toEqual([]);
    await expectAllSaved();
  });

  it("saves when the last person leaves", async () => {
    const [editor] = await setup(1);
    editor.edit("r0", { x: 500 });
    editor.leave();
    await room.run(2000);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
    expect(room.stats.uploads).toBe(1);
  });

  it("saves others' changes when the last person leaves", async () => {
    const [editor, viewer] = await setup(2);
    editor.edit("r0", { x: 500 });
    await room.run(200);
    editor.crash();
    viewer.leave();
    await room.run(2000);
    expect((await room.getStored()).get("r0")!.x).toBe(500);
  });

  it("asks before closing the tab until the change is saved", async () => {
    const [editor, viewer] = await setup(2);
    const isAsked = (client: typeof editor) => {
      const event = new Event("beforeunload", { cancelable: true });
      const save = vi
        .spyOn(client.collab, "saveCollabRoomToFirebase")
        .mockImplementation(() => {});
      client.collab.beforeUnload(event);
      save.mockRestore();
      return event.defaultPrevented;
    };
    expect([isAsked(editor), isAsked(viewer)]).toEqual([false, false]);
    editor.edit("r0", { x: 500 });
    await room.run(200);
    expect([isAsked(editor), isAsked(viewer)]).toEqual([true, true]);
    await room.run(SAVE + 1000);
    expect([isAsked(editor), isAsked(viewer)]).toEqual([false, false]);
  });

  it("keeps everyone's edits when 20 people edit at once", async () => {
    const clients = await setup(20, { quietJoins: true });
    for (let round = 0; round < 3; round++) {
      clients.forEach((client, i) => {
        client.add(rect(`new-${i}-${round}`));
        client.edit("r0", { x: i * 10 + round });
      });
      await room.run(3000);
    }
    await room.run(LONG);
    const stored = await room.getStored();
    clients.forEach((_, i) => {
      for (let round = 0; round < 3; round++) {
        expect(stored.has(`new-${i}-${round}`)).toBe(true);
      }
    });
    expect(clients.flatMap((client) => client.dialogs)).toEqual([]);

    // everyone gets to the same scene, and then it stops
    await room.run(UNTIL_ALL_AGREE);
    await expectAllSaved();
    room.resetStats();
    await room.run(LONG * 2);
    expect(room.stats).toMatchObject({ uploads: 0, downloads: 0 });
  });

  it("stops saving once people who changed the same thing agree", async () => {
    const clients = await setup(6);
    clients.forEach((client, i) => client.edit("r0", { x: i }));
    await room.run(UNTIL_ALL_AGREE);
    await expectAllSaved();
    room.resetStats();
    await room.run(LONG * 2);
    expect(room.stats).toMatchObject({ uploads: 0, downloads: 0 });
  });

  it("keeps everyone's edits when 20 people can only reach the store", async () => {
    const clients = await setup(20, { quietJoins: true });
    // no one receives anyone's changes, so each has something to add
    clients.forEach((client) => (client.socket.emit = () => {}));
    clients.forEach((client, i) => client.add(rect(`new-${i}`)));
    await room.run(LONG);
    const stored = await room.getStored();
    clients.forEach((_, i) => expect(stored.has(`new-${i}`)).toBe(true));
    expect(clients.flatMap((client) => client.dialogs)).toEqual([]);
  });
});
