import { vi } from "vitest";

import { InkReceiver, InkSender } from "../presentation/inkStream";
import { addInkPoint, startInkStroke } from "../presentation/inkStrokes";
import {
  PRESENTATION_HEARTBEAT,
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
    const message = { ...JSON.parse(json), socketId, username: "" };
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
      [PRESENTER, ...this.viewers.filter((v) => v.online).map((v) => v.id)].map(
        (id) => [id, { isCurrentUser: id === PRESENTER }],
      ),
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
    const deliver = (id: string, receive: () => void) => {
      if (id === from || (to && to !== id)) {
        return;
      }
      if (this.random() < (volatile ? this.loss : this.hardLoss)) {
        return;
      }
      const copies = this.random() < this.duplicates ? 2 : 1;
      for (let i = 0; i < copies; i++) {
        setTimeout(receive, this.latency + this.random() * this.jitter);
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
      deliver(id, () => {
        if (viewer.online && viewer.id === id) {
          viewer.receive(json, from);
        }
      });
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
      await wait(10_000);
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
    await wait(2500);
    expectSameInk(old2);
    await presenter.write(200);
    await wait(50);
    [viewer, old, old2].forEach(expectSameInk);
  });

  it("shows an older presenter's messages as they are", () => {
    setUp()();
    const receiver = new InkReceiver(vi.fn());
    const from = { socketId: "p", username: "Ada" };
    const state = { sessionId: "s", slideId: "A", strokes: [] } as any;
    const messages = [
      { kind: "state", state, ...from },
      { kind: "draft", sessionId: "s", stroke: null, ...from },
      { kind: "laser", sessionId: "s", point: [1, 2], ...from },
      { kind: "end", sessionId: "s", ...from },
    ] as RemotePresentationMessage[];
    expect(messages.flatMap((message) => receiver.receive(message))).toEqual(
      messages,
    );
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
});
