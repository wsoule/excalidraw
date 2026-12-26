import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import {
  act,
  render,
  screen,
  waitFor,
} from "@excalidraw/excalidraw/tests/test-utils";
import { vi } from "vitest";

import ExcalidrawApp from "../App";
import { addInkPoint, startInkStroke } from "../presentation/inkStrokes";
import { receivePresentationMessage } from "../presentation/presentationSync";

import type {
  PresentationState,
  RemotePresentationMessage,
} from "../presentation/presentationSync";

const stroke = addInkPoint(
  startInkStroke({ x: 10, y: 10, pressure: 0.3, strokeWidth: 2, now: 1000 }),
  { x: 50, y: 60, pressure: 0.4 },
  1016,
);
const { points, pressures, ...element } = stroke.element;

const setUp = async () => {
  await render(<ExcalidrawApp />);
  const frame = API.createElement({
    type: "frame",
    width: 400,
    height: 300,
  });
  API.setElements([frame]);

  const { strokes, ...state }: PresentationState = {
    sessionId: "s",
    slideId: frame.id,
    slideNumber: 2,
    slideCount: 7,
    play: false,
    token: 0,
    finished: false,
    replay: false,
    strokes: [stroke],
  };
  const from = { socketId: "p", username: "Ada" };
  const sync = { seq: 1, ink: [], drawing: null, done: -1, ask: false };
  const messages = {
    sync: { kind: "sync", state, sync, ...from },
    ink: {
      kind: "ink",
      sessionId: "s",
      parts: [
        {
          num: 0,
          from: 0,
          points,
          pressures,
          pointTimes: stroke.pointTimes,
          head: { slideId: frame.id, element, start: stroke.start },
        },
      ],
      ...from,
    },
    oldState: { kind: "state", state: { ...state, strokes }, ...from },
    oldDraft: { kind: "draft", sessionId: "s", stroke, ...from },
  };
  return { messages, state, sync };
};

const receive = (message: object) =>
  act(async () =>
    receivePresentationMessage(
      JSON.parse(JSON.stringify(message)) as RemotePresentationMessage,
    ),
  );

const expectPresentation = async (inkCount: number) => {
  await waitFor(() => {
    expect(screen.getByText("Ada is presenting")).not.toBe(null);
    expect(screen.getByText("2 / 7")).not.toBe(null);
    expect(
      document.querySelectorAll(".presentation-mode__ink path").length,
    ).toBe(inkCount);
  });
};

describe("following a presentation", () => {
  // (jsdom's blobs aren't node's)
  beforeEach(() => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:slide");
  });
  afterEach(() => vi.restoreAllMocks());

  it("shows the presenter's ink, from this and older versions", async () => {
    const { messages } = await setUp();
    await receive(messages.sync);
    await expectPresentation(0);
    await receive(messages.ink);
    await expectPresentation(1);
    await receive({ kind: "end", sessionId: "s", socketId: "p", username: "" });
    expect(screen.queryByText("Ada is presenting")).toBe(null);
    await receive(messages.oldState);
    await expectPresentation(1);
  });

  it("keeps showing it whatever else is received", async () => {
    const onError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { messages, state, sync } = await setUp();
    await receive(messages.sync);
    await receive(messages.ink);
    await expectPresentation(1);

    for (const value of [{}, [], [{}], null, "text", 1, true]) {
      const wrong = (key: string, fields: object) =>
        // (values of the right type are fine)
        typeof value === typeof fields[key as keyof typeof fields] &&
        value !== null
          ? {}
          : { ...fields, [key]: value };
      for (const message of [
        ...Object.keys(state).flatMap((key) => [
          { ...messages.sync, state: wrong(key, state) },
          {
            ...messages.oldState,
            state: wrong(key, { ...messages.oldState.state, sessionId: "s2" }),
          },
        ]),
        ...Object.keys(sync)
          // (anything can stand for yes or no)
          .filter((key) => key !== "ask")
          .filter((key) => !(key === "ink" && Array.isArray(value)))
          .filter((key) => !(key === "drawing" && value === null))
          .filter((key) => !(typeof value === "number" && key !== "ink"))
          .map((key) => ({
            ...messages.sync,
            sync: { ...sync, [key]: value },
          })),
        ...(typeof value === "string"
          ? []
          : [
              { ...messages.sync, username: value },
              { ...messages.oldState, username: value },
              { ...messages.sync, socketId: value },
            ]),
        {
          ...messages.oldState,
          state: {
            ...messages.oldState.state,
            sessionId: "s2",
            strokes: [value],
          },
        },
        ...(value === null ? [] : [{ ...messages.oldDraft, stroke: value }]),
        {
          ...messages.oldDraft,
          stroke: { ...stroke, element: { ...stroke.element, points: value } },
        },
      ]) {
        await receive(message);
      }
    }
    await expectPresentation(1);
    expect(
      onError.mock.calls.filter(([e]) => /React|render/.test(`${e}`)),
    ).toEqual([]);
  });
});
