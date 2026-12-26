import { vi } from "vitest";

import { InkReceiver, InkSender } from "../presentation/inkStream";
import { addInkPoint, startInkStroke } from "../presentation/inkStrokes";
import {
  PRESENTATION_HEARTBEAT,
  PRESENTATION_TIMEOUT,
  setPresentationSender,
} from "../presentation/presentationSync";

import type { InkStroke } from "../presentation/inkStrokes";
import type {
  PresentationMessage,
  PresentationState,
  RemotePresentationMessage,
} from "../presentation/presentationSync";

const SESSION = "session";
const PRESENTER = "presenter";

/** numbers in 0..1, the same ones for the same seed */
const createRandom = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

/** what a client shows, updated like `useRemotePresentation` does */
class Screen {
  state: PresentationState | null = null;
  draft: InkStroke | null = null;

  apply(message: RemotePresentationMessage) {
    if (message.kind === "state") {
      if (this.state?.slideId !== message.state.slideId) {
        this.draft = null;
      }
      this.state = message.state;
    } else if (message.kind === "draft" && this.state) {
      this.draft = message.stroke;
    } else if (message.kind === "end") {
      this.state = this.draft = null;
    }
  }

  get ink() {
    return (this.state?.strokes ?? []).map(withoutKept);
  }

  get visibleDraft() {
    const { draft, state } = this;
    return draft &&
      !state?.strokes.some((stroke) => stroke.element.id === draft.element.id)
      ? withoutKept(draft)
      : null;
  }
}

const withoutKept = ({ kept, ...stroke }: InkStroke) => stroke;

class Viewer extends Screen {
  bytes = 0;
  online = true;
  /** ms until messages arrive, on top of the room's latency */
  delay = 0;
  readonly received: RemotePresentationMessage[] = [];
  readonly receiver: InkReceiver | null;

  constructor(readonly room: Room, public id: string, old = false) {
    super();
    this.receiver = old
      ? null
      : new InkReceiver((message, volatile = false) =>
          room.send(this.id, message, volatile, PRESENTER),
        );
  }

  receive(json: string, socketId: string) {
    this.bytes += json.length;
    const message = { username: "", ...JSON.parse(json), socketId };
    this.received.push(message);
    if (this.receiver) {
      this.receiver.receive(message).forEach((shown) => this.apply(shown));
    } else {
      // (unknown kinds are ignored)
      this.apply(message);
    }
  }
}

/** a room server, with a connection as bad as asked for */
class Room {
  viewers: Viewer[] = [];
  sent = 0;
  presenterOnline = true;
  /** 0..1, for messages that may be dropped */
  loss = 0;
  /** 0..1, for all messages, as if everyone's connection blinked */
  hardLoss = 0;
  duplicates = 0;
  /** ms, random per message, so they overtake each other */
  jitter = 0;
  latency = 10;
  /** joined, but the presenter doesn't know yet */
  unlisted = new Set<string>();

  constructor(readonly random: () => number) {
    setPresentationSender((message, volatile, to) =>
      this.send(PRESENTER, message, volatile, to),
    );
  }

  join(id: string, old = false) {
    const viewer = new Viewer(this, id, old);
    this.viewers.push(viewer);
    return viewer;
  }

  get members() {
    return new Map(
      [PRESENTER, ...this.viewers.filter((v) => v.online).map((v) => v.id)]
        .filter((id) => !this.unlisted.has(id))
        .map((id) => [id, { isCurrentUser: id === PRESENTER }]),
    );
  }

  send(
    from: string,
    message: PresentationMessage,
    volatile: boolean,
    to?: string,
  ) {
    const json = JSON.stringify(message);
    if (from === PRESENTER) {
      if (!this.presenterOnline) {
        return;
      }
      this.sent += json.length;
    } else if (!this.viewers.find(({ id }) => id === from)?.online) {
      return;
    }
    const deliver = (id: string, receive: () => void, delay = 0) => {
      if (id === from || (to && to !== id)) {
        return;
      }
      if (this.random() < (volatile ? this.loss : this.hardLoss)) {
        return;
      }
      const copies = this.random() < this.duplicates ? 2 : 1;
      for (let i = 0; i < copies; i++) {
        const jitter = this.random() * this.jitter;
        setTimeout(receive, this.latency + jitter + delay);
      }
    };
    deliver(PRESENTER, () => {
      if (this.presenterOnline) {
        presenter.sender.receive({
          ...JSON.parse(json),
          socketId: from,
          username: "",
        });
      }
    });
    for (const viewer of this.viewers) {
      const { id } = viewer;
      const receive = () => {
        if (viewer.online && viewer.id === id) {
          viewer.receive(json, from);
        }
      };
      deliver(id, receive, viewer.delay);
    }
  }
}

/** does what `Presenter` does */
class Presenter {
  readonly sender: InkSender;
  ink = new Map<string, readonly InkStroke[]>();
  slideId = "A";
  draft: InkStroke | null = null;
  private token = 0;
  readonly stop: () => void;

  constructor(room: Room, private readonly random: () => number) {
    this.sender = new InkSender(SESSION, () => room.members);
    this.stop = this.sender.start();
    this.update();
  }

  get strokes() {
    return this.ink.get(this.slideId) ?? [];
  }

  update(strokes: readonly InkStroke[] = this.strokes) {
    this.ink.set(this.slideId, strokes);
    this.sender.setState({
      sessionId: SESSION,
      slideId: this.slideId,
      slideNumber: 1,
      slideCount: 3,
      play: true,
      token: this.token,
      finished: false,
      replay: false,
      strokes,
    });
  }

  goTo(slideId: string) {
    this.finish();
    this.slideId = slideId;
    this.token++;
    this.update();
  }

  down(pressure = 0.3) {
    this.draft = startInkStroke({
      x: this.random() * 100,
      y: this.random() * 100,
      pressure,
      strokeWidth: 1.5,
      now: Date.now(),
    });
    this.sender.setDraft(this.draft);
  }

  move(points = 4) {
    for (let i = 0; i < points; i++) {
      this.draft = addInkPoint(
        this.draft!,
        {
          x: this.random() * 100,
          y: this.random() * 100,
          pressure: this.random(),
        },
        Date.now(),
      );
    }
    this.sender.setDraft(this.draft);
  }

  finish() {
    const { draft } = this;
    this.draft = null;
    this.sender.setDraft(null);
    if (draft) {
      this.update([...this.strokes, draft]);
    }
  }

  async write(ms: number, pressure?: number) {
    this.down(pressure);
    for (let time = 0; time < ms; time += 16) {
      await vi.advanceTimersByTimeAsync(16);
      this.move();
    }
    this.finish();
  }

  get expectedInk() {
    return this.strokes.map(withoutKept);
  }
}

let room: Room;
let presenter: Presenter;

const setUp = (seed = 1) => {
  const random = createRandom(seed);
  room = new Room(random);
  return () => (presenter = new Presenter(room, random));
};

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const expectSameInk = (viewer: Viewer) => {
  expect(viewer.state?.slideId).toBe(presenter.slideId);
  expect(viewer.ink).toEqual(presenter.expectedInk);
};

describe("inkStream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    presenter.stop();
    setPresentationSender(null);
    vi.useRealTimers();
  });

  it("sends each point once", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await wait(500);

    room.sent = 0;
    await presenter.write(10_000);
    await wait(50);
    expectSameInk(viewer);
    const once = JSON.stringify(presenter.expectedInk).length;
    expect(room.sent).toBeLessThan(once * 1.5);

    // finished ink isn't sent again, whatever happens
    room.sent = 0;
    await wait(10_000);
    presenter.goTo("B");
    await wait(100);
    expect(viewer.ink).toEqual([]);
    presenter.goTo("A");
    await wait(100);
    expectSameInk(viewer);
    expect(room.sent).toBeLessThan(5_000);
  });

  it("shows the stroke being drawn", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await wait(500);
    presenter.down();
    for (let i = 0; i < 60; i++) {
      presenter.move();
      await wait(16);
    }
    await wait(100);
    expect(viewer.visibleDraft).toEqual(withoutKept(presenter.draft!));
    expect(viewer.ink).toEqual([]);

    presenter.finish();
    await wait(50);
    expect(viewer.visibleDraft).toBe(null);
    expectSameInk(viewer);
  });

  it("keeps strokes that didn't change (they're expensive to render)", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(200);
    await wait(100);
    const [stroke] = viewer.state!.strokes;
    await presenter.write(200);
    await wait(PRESENTATION_HEARTBEAT * 2);
    expect(viewer.state!.strokes.length).toBe(2);
    expect(viewer.state!.strokes[0]).toBe(stroke);
  });

  it("syncs mouse ink, dots, undo, clear and removed dots", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(200, 0.5);
    await presenter.write(0);
    await presenter.write(100);
    await wait(100);
    expect(viewer.ink[0].element.simulatePressure).toBe(true);
    expect(viewer.ink[1].element.points.length).toBe(1);
    expectSameInk(viewer);

    presenter.update(presenter.strokes.slice(0, -1));
    await wait(100);
    expect(viewer.ink.length).toBe(2);
    expectSameInk(viewer);

    presenter.update([]);
    await wait(100);
    expect(viewer.ink).toEqual([]);
    expect(viewer.visibleDraft).toBe(null);

    await presenter.write(100);
    await wait(100);
    expect(viewer.ink.length).toBe(1);
    expectSameInk(viewer);
  });

  it("changes slides mid-stroke", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    presenter.down();
    for (let i = 0; i < 20; i++) {
      presenter.move();
      await wait(16);
    }
    presenter.goTo("B");
    await wait(100);
    expect(viewer.ink).toEqual([]);
    expect(viewer.visibleDraft).toBe(null);
    presenter.goTo("A");
    await wait(100);
    expect(viewer.ink.length).toBe(1);
    expectSameInk(viewer);
  });

  it("catches up who joins mid-slide and mid-stroke, others get nothing", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    for (let i = 0; i < 20; i++) {
      await presenter.write(200);
    }
    presenter.down();
    for (let i = 0; i < 30; i++) {
      presenter.move();
      await wait(16);
    }
    await wait(100);
    viewer.bytes = room.sent = 0;
    const late = room.join("late");
    await wait(1000);
    expect(late.visibleDraft).toEqual(withoutKept(presenter.draft!));
    expectSameInk(late);
    const all = JSON.stringify(presenter.expectedInk).length;
    expect(room.sent).toBeLessThan(all * 1.5);
    expect(viewer.bytes).toBeLessThan(2_000);

    presenter.finish();
    await wait(100);
    expectSameInk(late);
    expectSameInk(viewer);
  });

  it("waits for the answer of who joins on a slow connection", async () => {
    const present = setUp();
    present();
    for (let i = 0; i < 20; i++) {
      await presenter.write(200);
    }
    room.sent = 0;
    const viewer = room.join("v");
    // the scene comes first
    viewer.delay = 3000;
    await wait(3700);
    viewer.delay = 0;
    await presenter.write(1000);
    await wait(3000);
    expectSameInk(viewer);
    expect(viewer.received.some(({ kind }) => kind === "state")).toBe(false);
    expect(room.sent).toBeLessThan(
      JSON.stringify(presenter.expectedInk).length * 1.5,
    );
  });

  it("answers many who join at once with one copy", async () => {
    const present = setUp();
    present();
    for (let i = 0; i < 20; i++) {
      await presenter.write(200);
    }
    room.sent = 0;
    const viewers = Array.from({ length: 30 }, (_, i) => room.join(`v${i}`));
    await wait(3000);
    viewers.forEach(expectSameInk);
    const all = JSON.stringify(presenter.expectedInk).length;
    expect(room.sent).toBeLessThan(all * 1.5);
  });

  it("catches up after a viewer or the presenter was offline", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(300);

    presenter.down();
    presenter.move();
    await wait(100);
    viewer.online = false;
    for (let i = 0; i < 60; i++) {
      presenter.move();
      await wait(16);
    }
    presenter.finish();
    await presenter.write(300);
    room.sent = 0;
    viewer.id = "v again";
    viewer.online = true;
    await wait(1000);
    expectSameInk(viewer);
    // only what it lacked
    expect(room.sent).toBeLessThan(
      JSON.stringify(presenter.expectedInk).length * 1.2,
    );

    room.presenterOnline = false;
    await presenter.write(300);
    presenter.goTo("B");
    await presenter.write(300);
    room.presenterOnline = true;
    await wait(PRESENTATION_HEARTBEAT + 1000);
    expectSameInk(viewer);
    presenter.goTo("A");
    await wait(1000);
    expect(viewer.ink.length).toBe(4);
    expectSameInk(viewer);
  });

  it.each(Array.from({ length: 20 }, (_, seed) => seed + 1))(
    "ends with the same ink on a bad connection (%i)",
    async (seed) => {
      const present = setUp(seed);
      const { random } = room;
      const viewers = [
        room.join("v1"),
        room.join("old", true),
        room.join("v2"),
      ];
      present();
      room.loss = 0.3;
      room.hardLoss = 0.1;
      room.duplicates = 0.2;
      room.jitter = 400;
      for (let step = 0; step < 60; step++) {
        const action = random();
        if (action < 0.6) {
          await presenter.write(random() * 500, random() < 0.5 ? 0.5 : 0.3);
        } else if (action < 0.7) {
          presenter.update(presenter.strokes.slice(0, -1));
        } else if (action < 0.73) {
          presenter.update([]);
        } else if (action < 0.85) {
          if (random() < 0.5) {
            presenter.down();
            presenter.move();
            await wait(random() * 200);
          }
          presenter.goTo("ABC"[Math.floor(random() * 3)]);
        } else if (action < 0.9) {
          const viewer = viewers[Math.floor(random() * viewers.length)];
          viewer.online = !viewer.online;
          viewer.id += "'";
        } else if (action < 0.93) {
          room.presenterOnline = !room.presenterOnline;
        } else {
          await wait(random() * 3000);
        }
      }
      // the connection gets better, and nothing else happens
      room.loss = room.hardLoss = room.duplicates = room.jitter = 0;
      room.presenterOnline = true;
      viewers.forEach((viewer) => (viewer.online = true));
      // (what kept getting lost is sent less often)
      await wait(40_000);
      viewers.forEach(expectSameInk);
      viewers
        // (an older version can be left with a draft that came too late)
        .filter((viewer) => viewer.receiver)
        .forEach((viewer) => expect(viewer.visibleDraft).toBe(null));
    },
  );

  it("sends whole strokes to an older version only", async () => {
    const present = setUp();
    const viewer = room.join("v");
    const old = room.join("old", true);
    present();
    await wait(100);
    // there's no ink yet: no need to find out who understands it
    expect(old.state?.slideId).toBe("A");

    await wait(2000);
    viewer.bytes = 0;
    presenter.down();
    for (let i = 0; i < 60; i++) {
      presenter.move();
      await wait(16);
    }
    await wait(60);
    expect(old.visibleDraft).toEqual(withoutKept(presenter.draft!));
    presenter.finish();
    await wait(50);
    expectSameInk(old);
    expectSameInk(viewer);
    expect(
      viewer.received.filter(({ kind }) => kind === "state").length,
    ).toBeLessThan(3);
    expect(viewer.bytes).toBeLessThan(
      JSON.stringify(presenter.expectedInk).length * 1.5,
    );

    // one more, joining later
    const old2 = room.join("old2", true);
    await wait(6000);
    expectSameInk(old2);
    await presenter.write(200);
    await wait(50);
    [viewer, old, old2].forEach(expectSameInk);
  });

  /** what an older version sends */
  const getOldMessages = (sessionId: string) => {
    const from = { socketId: "p", username: "Ada" };
    presenter.down();
    presenter.move();
    const stroke = presenter.draft!;
    const state: PresentationState = {
      sessionId,
      slideId: "A",
      slideNumber: 1,
      slideCount: 3,
      play: true,
      token: 0,
      finished: false,
      replay: false,
      strokes: [stroke],
    };
    return [
      { kind: "state", state, ...from },
      { kind: "draft", sessionId, stroke, ...from },
      { kind: "draft", sessionId, stroke: null, ...from },
      { kind: "laser", sessionId, point: [1, 2], ...from },
      { kind: "end", sessionId, ...from },
    ] as RemotePresentationMessage[];
  };

  it("shows an older presenter's messages as they are", () => {
    setUp()();
    const receiver = new InkReceiver(vi.fn());
    const messages = getOldMessages("s");
    expect(messages.flatMap((message) => receiver.receive(message))).toEqual(
      messages,
    );
  });

  it("follows a presenter who comes back with an older version", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(200);
    await wait(100);
    const receiver = viewer.receiver!;
    // reloaded: another session
    const [state, draft] = getOldMessages("reloaded");
    expect(receiver.receive(state)).toEqual([state]);
    expect(receiver.receive(draft)).toEqual([draft]);

    // the same session, only once it's quiet
    const [sameState, sameDraft] = getOldMessages(SESSION);
    expect(receiver.receive(sameState)).toEqual([]);
    expect(receiver.receive(sameDraft)).toEqual([]);
    room.presenterOnline = false;
    await wait(PRESENTATION_TIMEOUT + 100);
    expect(receiver.receive(sameState)).toEqual([sameState]);
    expect(receiver.receive(sameDraft)).toEqual([sameDraft]);
  });

  it("ignores a state overtaken by a newer one", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(200);
    await wait(100);
    const older = viewer.received.findLast(({ kind }) => kind === "sync")!;
    presenter.update([]);
    await wait(100);
    expect(viewer.receiver!.receive(older)).toEqual([]);
    expect(viewer.ink).toEqual([]);
  });

  it("keeps the ink of two presentations apart", async () => {
    const present = setUp();
    const viewer = room.join("v");
    present();
    await presenter.write(200);
    await wait(100);
    const own = viewer.ink;
    const other = {
      kind: "sync" as const,
      state: { ...viewer.state!, sessionId: "other" },
      sync: { seq: 1, ink: [], drawing: null, done: -1, ask: false },
      socketId: "p2",
      username: "",
    };
    viewer.receiver!.receive(other).forEach((shown) => viewer.apply(shown));
    expect(viewer.ink).toEqual([]);
    room.sent = 0;
    await wait(PRESENTATION_HEARTBEAT + 100);
    expect(viewer.ink).toEqual(own);
    expect(room.sent).toBeLessThan(2_000);
  });

  describe("with malformed or forged messages", () => {
    const want = (ink: unknown, socketId = "v") =>
      presenter.sender.receive({
        kind: "want",
        sessionId: SESSION,
        ink,
        socketId,
        username: "",
      } as RemotePresentationMessage);

    it.each([
      ["a huge negative start", [[0, -1e15]]],
      ["a negative start", [[0, -1]]],
      ["-Infinity (null in JSON)", [[0, null]]],
      ["a fraction", [[0, 0.5]]],
      ["a start after the end", [[0, 1e6]]],
      ["an unsafe start", [[0, 1e300]]],
      ["a string", [[0, "0"]]],
      ["an unknown stroke", [[99, 0]]],
      ["a negative stroke", [[-1, 0]]],
      ["a stroke that isn't a number", [["__proto__", 0]]],
      ["no pairs", [null, 5, {}, []]],
      ["no list", { length: 1 }],
      ["nothing", null],
    ])("doesn't answer a want with %s", async (_, ink) => {
      const present = setUp();
      room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      room.sent = 0;
      want(ink);
      await wait(300);
      expect(room.sent).toBe(0);
    });

    it("doesn't resend everything to who keeps asking", async () => {
      const present = setUp();
      const viewer = room.join("v");
      present();
      for (let i = 0; i < 20; i++) {
        await presenter.write(200);
      }
      await wait(100);
      const all = JSON.stringify(presenter.expectedInk).length;
      room.sent = 0;
      const everything = presenter.strokes.map((_, num) => [num, 0]);
      for (let time = 0; time < 60_000; time += 100) {
        want(everything);
        await wait(100);
      }
      // (it was once every 2 seconds)
      expect(room.sent).toBeLessThan(all * 8);
      expectSameInk(viewer);
    });

    it("isn't kept from answering by wants it has no answer for", async () => {
      const present = setUp();
      const viewer = room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      const count = presenter.strokes[0].pointTimes.length;
      room.sent = 0;
      want([[0, count]]);
      want([[0, count + 1]]);
      await wait(200);
      expect(room.sent).toBe(0);
      want([[0, 0]]);
      await wait(200);
      expect(room.sent).toBeGreaterThan(0);
      expectSameInk(viewer);
    });

    it("still catches up a viewer in whose name somebody keeps asking", async () => {
      const present = setUp();
      room.join("other");
      present();
      for (let i = 0; i < 5; i++) {
        await presenter.write(200);
      }
      await wait(100);
      const all = JSON.stringify(presenter.expectedInk).length;
      room.sent = 0;
      const viewer = room.join("v");
      const last = presenter.strokes.map((stroke, num) => [
        num,
        stroke.pointTimes.length - 1,
      ]);
      for (let time = 0; time < 5000; time += 50) {
        want(last);
        want(last.map(([num, from]) => [num, from - 1 - (time % 40)]));
        await wait(50);
      }
      // while it goes on
      expectSameInk(viewer);
      expect(room.sent).toBeLessThan(all * 6);
      await presenter.write(200);
      await wait(100);
      expectSameInk(viewer);
    });

    it("sends nothing to who isn't in the room", async () => {
      const present = setUp();
      room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      const send = vi.fn();
      setPresentationSender(send);
      for (let i = 0; i < 1000; i++) {
        want([[0, 0]], `stranger ${i}`);
      }
      await wait(20_000);
      expect(send.mock.calls.length).toBeGreaterThan(0);
      for (const [message, , to] of send.mock.calls) {
        expect(message.kind).toBe("sync");
        expect(to).toBe(undefined);
      }
    });

    it("answers who asks before being known to be in the room", async () => {
      const present = setUp();
      present();
      await presenter.write(200);
      await wait(100);
      room.unlisted.add("v");
      const viewer = room.join("v");
      // the heartbeat
      await wait(2200);
      expect(viewer.state?.slideId).toBe("A");
      expect(viewer.ink).toEqual([]);
      room.unlisted.clear();
      await wait(1000);
      expectSameInk(viewer);
      expect(viewer.received.some(({ kind }) => kind === "state")).toBe(false);
    });

    const forge = (viewer: Viewer, message: object) =>
      viewer.receive(JSON.stringify(message), "forger");

    const getSync = (viewer: Viewer) =>
      JSON.parse(
        JSON.stringify(
          viewer.received.findLast(({ kind }) => kind === "sync")!,
        ),
      );

    it("follows the presenter again after a forged high number", async () => {
      const present = setUp();
      const viewer = room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      const sync = getSync(viewer);
      sync.sync.seq = Number.MAX_SAFE_INTEGER;
      sync.sync.ink = [[1e9, 1e9, 0]];
      sync.state.slideId = "C";
      forge(viewer, sync);
      expect(viewer.state?.slideId).toBe("C");
      await presenter.write(200);
      await wait(7000);
      expectSameInk(viewer);

      // and doesn't ask for what never was
      room.sent = 0;
      const send = vi.spyOn(room, "send");
      await wait(10_000);
      expect(send.mock.calls.filter(([from]) => from === "v")).toEqual([]);
    });

    it("replaces forged ink", async () => {
      const present = setUp();
      const viewer = room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      const { parts } = viewer.received.find(({ kind }) => kind === "ink")! as {
        parts: any[];
      } & RemotePresentationMessage;
      // the next stroke, before the presenter draws it, and more of the first
      for (const part of [
        { ...parts[0], num: 1 },
        { ...parts[0], num: 0, from: presenter.strokes[0].pointTimes.length },
        { ...parts[0], num: 1e9 },
      ]) {
        forge(viewer, { kind: "ink", sessionId: SESSION, parts: [part] });
      }
      await presenter.write(200);
      await wait(100);
      expect(viewer.ink).not.toEqual(presenter.expectedInk);
      await wait(8000);
      expectSameInk(viewer);
      expect(viewer.visibleDraft).toBe(null);
    });

    it("ignores malformed messages", async () => {
      const present = setUp();
      const viewer = room.join("v");
      present();
      await presenter.write(200);
      await wait(100);
      const sync = getSync(viewer);
      const ink = JSON.parse(
        JSON.stringify(viewer.received.find(({ kind }) => kind === "ink")!),
      );
      const [part] = ink.parts;
      const state = { ...sync.state, strokes: presenter.strokes };
      const bad = [undefined, null, -5, 0.5, 1e300, "1", {}, [], [[]], [null]];
      const [oldState, oldDraft] = getOldMessages("old") as any[];
      const messages = [
        ...bad.flatMap((value) => [
          { ...sync, sync: value },
          { ...sync, state: value },
          ...Object.keys(sync.state).map((key) => ({
            ...sync,
            // (another number or string is fine)
            state: {
              ...sync.state,
              [key]: typeof value === typeof sync.state[key] ? null : value,
            },
          })),
          { ...sync, username: value === "1" ? null : value ?? null },
          { ...sync, sync: { ...sync.sync, seq: value } },
          { ...sync, sync: { ...sync.sync, drawing: value ?? [1] } },
          { ...sync, sync: { ...sync.sync, done: value } },
          { ...sync, sync: { ...sync.sync, ink: value ?? [[0, 1]] } },
          { ...ink, parts: value },
          { ...ink, parts: [value] },
          { ...ink, parts: [{ ...part, num: value }] },
          { ...ink, parts: [{ ...part, from: value }] },
          { ...ink, parts: [{ ...part, points: value }] },
          { ...ink, parts: [{ ...part, pointTimes: value }] },
          { ...ink, parts: [{ ...part, pressures: value ?? [1] }] },
          { ...ink, parts: [{ ...part, head: value ?? {} }] },
          {
            ...ink,
            parts: [{ ...part, head: { ...part.head, element: value } }],
          },
          { kind: "state", state, sync: value ?? {} },
          {
            kind: "state",
            state: { ...state, strokes: value },
            sync: sync.sync,
          },
          {
            ...oldState,
            state: { ...oldState.state, strokes: [value] },
          },
          { ...oldState, state: { ...oldState.state, slideNumber: {} } },
          { ...oldDraft, stroke: value ?? {} },
        ]),
        // one coordinate, or no number
        { ...ink, parts: [{ ...part, points: [[1]], pointTimes: [1] }] },
        { ...ink, parts: [{ ...part, points: [[1, null]], pointTimes: [1] }] },
      ];
      // an empty list is fine
      const isValid = ({ sync, state }: any) =>
        (sync?.ink?.length === 0 || state?.strokes?.length === 0) &&
        sync?.ink?.length === (state?.strokes ?? []).length;
      const shown = { state: viewer.state, draft: viewer.draft };
      for (const message of messages) {
        if (!isValid(message)) {
          forge(viewer, message);
          expect(viewer.state).toBe(shown.state);
          expect(viewer.draft).toBe(shown.draft);
        }
      }
      await presenter.write(200);
      await wait(100);
      expectSameInk(viewer);
    });
  });
});
