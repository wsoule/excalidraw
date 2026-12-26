import { encryptData } from "@excalidraw/excalidraw/data/encryption";
import { newElementWith, syncInvalidIndices } from "@excalidraw/element";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { getDefaultAppState } from "@excalidraw/excalidraw/appState";
import { vi } from "vitest";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type {
  ExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";

// @ts-ignore (plain JS, shared with the room server)
import { createSceneRequests } from "../../room-server/sceneRequests.mjs";
import Collab from "../collab/Collab";
import { getSyncableElements } from "../data";

const connection = vi.hoisted(() => ({ connect: null as any }));

vi.mock("socket.io-client", () => ({ default: () => connection.connect() }));

vi.mock("../data/firebase", () => ({
  loadFromFirebase: async () => null,
  saveToFirebase: async () => null,
  isSavedToFirebase: () => true,
  loadFilesFromFirebase: async () => ({ loadedFiles: [], erroredFiles: [] }),
  saveFilesToFirebase: async () => ({ savedFiles: [], erroredFiles: [] }),
}));

// Time is simulated, so that a run doesn't depend on how busy the computer is:
// real encryption would finish at a time of its own
vi.mock("@excalidraw/excalidraw/data/encryption", async (importActual) => ({
  ...(await importActual<
    typeof import("@excalidraw/excalidraw/data/encryption")
  >()),
  encryptData: async (_key: string, data: Uint8Array) => ({
    encryptedBuffer: data.slice().buffer,
    iv: new Uint8Array(12),
  }),
  decryptData: async (_iv: Uint8Array, data: ArrayBuffer) => data,
}));

// the regular full resend repairs what joining got wrong: not in these tests
vi.mock("../app_constants", async (importActual) => ({
  ...(await importActual<typeof import("../app_constants")>()),
  SYNC_FULL_SCENE_INTERVAL_MS: 24 * 60 * 60 * 1000,
}));

const ROOM = "room";
const roomKey = "key";

const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const createRandom = (seed: number) => () =>
  (seed = (seed * 48271) % 2147483647) / 2147483647;

// -----------------------------------------------------------------------------
// room-server/server.mjs without the network
// -----------------------------------------------------------------------------

type Handler = (...args: any[]) => any;
type Message = { to: string; event: string; bytes: number };

class Hub {
  members = new Map<string, Set<string>>();
  connections = new Map<string, Connection>();
  /** messages passed on by the server */
  sent: Message[] = [];
  requests: any;
  /** how long a message takes, one way */
  latency = () => 50;
  private lastId = 0;

  constructor(private opts: { isOldServer?: boolean } = {}) {
    this.restart();
  }

  restart() {
    this.requests = this.opts.isOldServer
      ? null
      : createSceneRequests({
          sockets: {
            sockets: this.connections,
            adapter: { rooms: this.members },
          },
        } as any);
  }

  createId = () => `socket${++this.lastId}`;

  toRoom(roomId: string, exceptId: string | null, event: string, args: any[]) {
    for (const id of this.members.get(roomId) || []) {
      if (id !== exceptId) {
        this.connections.get(id)!.emit(event, ...args);
      }
    }
  }

  receive(from: Connection, event: string, args: any[]) {
    switch (event) {
      case "join-room": {
        const [roomId, options] = args;
        from.data.answersSceneRequests = options?.sceneRequests === true;
        const members = this.members.get(roomId) || new Set();
        this.members.set(roomId, members.add(from.id));
        if (members.size === 1) {
          from.emit("first-in-room");
        } else if (this.requests) {
          this.requests.request(from, roomId);
        } else {
          this.toRoom(roomId, from.id, "new-user", [from.id]);
        }
        this.toRoom(roomId, null, "room-user-change", [Array.from(members)]);
        break;
      }
      case "server-broadcast":
      case "server-volatile-broadcast": {
        const [roomId, ...message] = args;
        this.toRoom(roomId, from.id, "client-broadcast", message);
        break;
      }
      case "scene-response":
        this.requests?.respond(from, ...args);
        break;
    }
  }

  disconnect(connection: Connection) {
    if (this.connections.has(connection.id)) {
      this.requests?.leave(connection, ROOM);
      this.connections.delete(connection.id);
      this.members.forEach((members) => members.delete(connection.id));
      this.toRoom(ROOM, null, "room-user-change", [
        Array.from(this.members.get(ROOM) || []),
      ]);
    }
  }
}

/** the server's end */
class Connection {
  data: Record<string, any> = {};
  constructor(
    private hub: Hub,
    private client: ClientSocket,
    public id: string,
  ) {
    hub.connections.set(id, this);
    hub.members.set(id, new Set([id]));
  }
  emit(event: string, ...args: any[]) {
    const bytes = args[0]?.byteLength ?? 0;
    this.hub.sent.push({ to: this.id, event, bytes });
    this.client.deliver(this.id, event, args);
  }
}

/** the client's end: keeps what's sent while disconnected, like socket.io */
class ClientSocket {
  id?: string;
  connection: Connection | null = null;
  /** scenes (or any large message) sent by this client */
  uploads: number[] = [];
  /** nothing comes in, but the server doesn't know */
  isAsleep = false;
  /** what's sent is lost, and we don't know */
  isBroken = false;
  sendDelay = 0;
  /** messages arrive in the order they were sent */
  private inbox = 0;
  private outbox = 0;
  private handlers = new Map<string, Set<Handler>>();
  private buffer: [string, any[]][] = [];

  constructor(private hub: Hub) {
    setTimeout(() => this.connect());
  }

  connect() {
    if (!this.connection) {
      this.isBroken = false;
      this.id = this.hub.createId();
      this.connection = new Connection(this.hub, this, this.id);
      this.buffer.splice(0).forEach(([event, args]) => this.send(event, args));
      this.connection.emit("init-room");
    }
  }

  disconnect() {
    const { connection } = this;
    this.connection = null;
    this.id = undefined;
    connection && this.hub.disconnect(connection);
  }

  deliver = (id: string, event: string, args: any[]) => {
    this.inbox = Math.max(this.inbox, Date.now() + this.hub.latency());
    setTimeout(() => {
      if (this.id === id && !this.isAsleep) {
        this.handlers.get(event)?.forEach((handler) => handler(...args));
      }
    }, this.inbox - Date.now());
  };

  private send(event: string, args: any[]) {
    const { connection } = this;
    if (this.isBroken) {
      return;
    }
    if (event === "scene-response" || event === "server-broadcast") {
      this.uploads.push(args[1].byteLength);
    }
    this.outbox = Math.max(this.outbox, Date.now() + this.hub.latency());
    setTimeout(() => {
      if (connection && this.hub.connections.has(connection.id)) {
        this.hub.receive(connection, event, args);
      }
    }, this.outbox - Date.now() + (event === "scene-response" ? this.sendDelay : 0));
  }

  on = (event: string, handler: Handler) => {
    this.handlers.set(
      event,
      (this.handlers.get(event) || new Set()).add(handler),
    );
    return this;
  };
  once = this.on;
  off = (event: string) => this.handlers.delete(event);
  emit = (event: string, ...args: any[]) => {
    if (this.connection) {
      this.send(event, args);
    } else if (event !== "server-volatile-broadcast") {
      this.buffer.push([event, args]);
    }
  };
  close = () => this.disconnect();
  get connected() {
    return !!this.connection;
  }
}

// -----------------------------------------------------------------------------
// people
// -----------------------------------------------------------------------------

let hub: Hub;
let people: Person[] = [];

class Person {
  elements: readonly OrderedExcalidrawElement[] = [];
  collab: Collab;
  socket!: ClientSocket;

  constructor() {
    const appState = { ...getDefaultAppState(), width: 100, height: 100 };
    const api = {
      getSceneElementsIncludingDeleted: () => this.elements,
      getSceneElements: () => this.elements.filter((el) => !el.isDeleted),
      getAppState: () => appState,
      getFiles: () => ({}),
      addFiles: () => {},
      resetScene: () => {
        this.elements = [];
      },
      updateScene: (scene: { elements?: any }) => {
        if (scene.elements) {
          this.elements = scene.elements;
        }
      },
    };
    this.collab = new Collab({
      excalidrawAPI: api as unknown as ExcalidrawImperativeAPI,
    });
    this.collab.state = { ...this.collab.state, username: "name" };
    this.collab.setState = () => {};
    people.push(this);
  }

  async join() {
    connection.connect = () => (this.socket = new ClientSocket(hub));
    this.collab.startCollaboration({ roomId: ROOM, roomKey }).then((scene) => {
      // see `initializeScene` in App.tsx
      if (scene?.elements && !this.elements.length) {
        this.elements = scene.elements;
      }
    });
    while (!this.socket?.id) {
      await sleep(1);
    }
    return this;
  }

  /** `elements` as if the editor changed them */
  change(elements: readonly ExcalidrawElement[]) {
    this.elements = syncInvalidIndices(elements);
    this.collab.syncElements(this.elements);
  }

  add(...ids: string[]) {
    this.change([
      ...this.elements,
      ...ids.map((id) => API.createElement({ type: "rectangle", id })),
    ]);
  }

  move(id: string, x: number) {
    this.change(
      this.elements.map((el) =>
        el.id === id ? newElementWith(el, { x }) : el,
      ),
    );
  }

  get deck() {
    return getSyncableElements(this.elements).map(
      ({ id, x, isDeleted, version, versionNonce }) =>
        `${id} x=${x} v${version} ${versionNonce}${
          isDeleted ? " deleted" : ""
        }`,
    );
  }

  x = (id: string) => this.elements.find((el) => el.id === id)?.x;

  uploadedBytes = () => this.socket.uploads.reduce((a, b) => a + b, 0);
}

const DECK = Array.from({ length: 60 }, (_, index) => `el${index}`);

/** long enough for anything that's still going on to finish */
const settled = () => sleep(5 * 60 * 1000);

const expectSameDeck = () => {
  const [first, ...others] = people.filter((person) => person.socket.id);
  expect(first.elements.length).toBeGreaterThanOrEqual(DECK.length);
  for (const person of others) {
    // only what differs, to keep failures readable
    const deck = person.deck.map((element, index) =>
      element === first.deck[index] ? "same" : element,
    );
    expect(deck.filter((element) => element !== "same")).toEqual([]);
    expect(person.deck.length).toBe(first.deck.length);
  }
};

const resetCounts = () => {
  hub.sent = [];
  people.forEach((person) => (person.socket.uploads = []));
};

/** a room where everyone has the same deck */
const createRoom = async (count: number, opts?: { isOldServer?: boolean }) => {
  hub = new Hub(opts);
  const first = await new Person().join();
  await settled();
  expect(first.collab.portal.isOpen()).toBe(true);
  first.add(...DECK);
  await settled();
  while (people.length < count) {
    await new Person().join();
    await settled();
  }
  await settled();
  expectSameDeck();
  resetCounts();
  return people;
};

/** everyone who has a scene that's `minBytes` or more sent it this often */
const sceneCount = (messages: number[]) =>
  messages.filter((bytes) => bytes > 10_000).length;
const scenesSent = () => sceneCount(hub.sent.map(({ bytes }) => bytes));
const scenesUploaded = () =>
  sceneCount(people.flatMap((person) => person.socket.uploads));

describe("joining a room", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockImplementation(createRandom(7));
  });

  afterEach(async () => {
    people.forEach((person) => {
      person.collab.queueBroadcastAllElements.cancel();
      person.collab.queueSaveToFirebase.cancel();
      person.collab.portal.close();
    });
    await settled();
    people = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("one peer sends the scene, to the newcomer only", async () => {
    await createRoom(5);
    const newcomer = await new Person().join();
    await settled();

    expectSameDeck();
    expect(scenesUploaded()).toBe(1);
    expect(
      hub.sent.filter(({ bytes }) => bytes > 10_000).map(({ to }) => to),
    ).toEqual([newcomer.socket.id]);
  });

  it("someone who comes back gets what they missed", async () => {
    const [a, b] = await createRoom(3);
    b.socket.disconnect();
    a.move("el3", 300);
    a.add("new");
    await settled();
    resetCounts();
    b.socket.connect();
    await settled();

    expect(b.x("el3")).toBe(300);
    expectSameDeck();
    expect(scenesSent()).toBe(1);
  });

  it("edits made offline reach everyone", async () => {
    const [a, b, c] = await createRoom(3);
    // the connection is gone before the client notices
    b.socket.isBroken = true;
    b.move("el1", 111);
    b.add("lost");
    await sleep(200);
    b.socket.disconnect();
    b.move("el2", 222);
    a.move("el3", 333);
    await settled();
    // the full resend that follows edits, while offline
    b.collab.queueBroadcastAllElements.flush();
    await sleep(200);
    resetCounts();
    b.socket.connect();
    await settled();
    expect(scenesSent()).toBe(1);

    for (const person of [a, b, c]) {
      expect(["el1", "el2", "el3"].map(person.x)).toEqual([111, 222, 333]);
      expect(person.x("lost")).toBeDefined();
    }
    expectSameDeck();
  });

  it("asks somebody else if the chosen peer leaves", async () => {
    const [a] = await createRoom(3);
    a.socket.sendDelay = 1000;
    const newcomer = await new Person().join();
    await sleep(500);
    expect(sceneCount(a.socket.uploads)).toBe(1);
    a.socket.disconnect();
    await settled();

    expect(newcomer.elements.length).toBe(DECK.length);
    expectSameDeck();
  });

  it("asks somebody else if the chosen peer sleeps, then asks it last", async () => {
    const [a] = await createRoom(3);
    a.socket.isAsleep = true;
    const newcomer = await new Person().join();
    await settled();
    expect(newcomer.elements.length).toBe(DECK.length);

    const requestsTo = (id?: string) =>
      hub.sent.filter((msg) => msg.event === "scene-request" && msg.to === id);
    expect(requestsTo(a.socket.id).length).toBe(1);
    const second = await new Person().join();
    await settled();
    expect(second.elements.length).toBe(DECK.length);
    expect(requestsTo(a.socket.id).length).toBe(1);

    a.socket.disconnect();
    a.socket.isAsleep = false;
    a.socket.connect();
    await settled();
    expectSameDeck();
  });

  it("asks somebody else if the chosen peer is slow", async () => {
    const [a] = await createRoom(3);
    a.socket.sendDelay = 45_000;
    const newcomer = await new Person().join();
    await settled();

    expectSameDeck();
    // the late one isn't passed on
    expect(
      sceneCount(
        hub.sent
          .filter(({ to }) => to === newcomer.socket.id)
          .map(({ bytes }) => bytes),
      ),
    ).toBe(1);
  });

  it("still takes a late scene if everyone is slow", async () => {
    await createRoom(3);
    people.forEach((person) => (person.socket.sendDelay = 25_000));
    const newcomer = await new Person().join();
    await settled();

    expect(newcomer.elements.length).toBe(DECK.length);
    expectSameDeck();
  });

  it("notices when the chosen peer has an older copy", async () => {
    const [a, b, c] = await createRoom(4);
    const older = a.elements;
    b.move("el5", 555);
    c.add("new");
    await settled();
    a.elements = older;
    resetCounts();
    const newcomer = await new Person().join();
    await settled();

    expect(newcomer.x("el5")).toBe(555);
    expect(a.x("el5")).toBe(555);
    expect(a.x("new")).toBeDefined();
    expectSameDeck();
    expect(scenesSent()).toBe(1);
  });

  it("two people joining at once", async () => {
    await createRoom(3);
    people.forEach((person) => (person.socket.sendDelay = 1000));
    await new Person().join();
    await new Person().join();
    // neither has it yet
    expect(people.slice(3).map(({ elements }) => elements.length)).toEqual([
      0, 0,
    ]);
    await settled();

    expect(people.length).toBe(5);
    expectSameDeck();
    expect(scenesSent()).toBe(2);
  });

  const restartWithDifferentEdits = async () => {
    people.forEach((person) => (person.socket.isBroken = true));
    // two halves that didn't hear of each other, and one conflict
    people.forEach((person, index) => {
      const half = index % 2;
      person.move(`el${half}`, 100 + half);
      person.move("el9", 900 + half);
      person.add(`own${index}`);
    });
    await sleep(200);
    people.forEach((person) => person.socket.disconnect());
    hub.restart();
    resetCounts();
    people.forEach((person) => person.socket.connect());
    await settled();
    const scenes = { sent: scenesSent(), uploaded: scenesUploaded() };

    expectSameDeck();
    expect(people[5].x("el0")).toBe(100);
    expect(people[0].x("el1")).toBe(101);
    expect(people[0].elements.length).toBe(DECK.length + people.length);

    // and nobody has a version that hides what others do next
    for (const [index, person] of people.entries()) {
      person.move("el0", 1000 + index);
      await settled();
      expect(people.map(({ x }) => x("el0"))).toEqual(
        people.map(() => 1000 + index),
      );
    }
    return scenes;
  };

  it("everyone comes back after a restart, with different edits", async () => {
    await createRoom(8);
    const scenes = await restartWithDifferentEdits();
    // one for each of the 7 who weren't first
    expect(scenes.sent).toBe(7);
    expect(scenes.uploaded).toBeLessThanOrEqual(2);
  });

  // people that settle their differences at the same time, with answers that
  // take longer than the time between checks
  it.each(Array.from({ length: 12 }, (_, index) => index + 1))(
    "everyone comes back after a restart, on bad connections (%i)",
    async (seed) => {
      await createRoom(8);
      const random = createRandom(seed * 1000);
      hub.latency = () => 20 + 4000 * random() ** 3;
      await restartWithDifferentEdits();
    },
  );

  it("coming back to an empty room keeps the deck", async () => {
    const [a, b] = await createRoom(2);
    a.socket.disconnect();
    b.socket.disconnect();
    b.move("el1", 111);
    b.socket.connect();
    await settled();
    expect(b.x("el1")).toBe(111);
    a.socket.connect();
    await settled();

    expect(a.x("el1")).toBe(111);
    expectSameDeck();
  });

  it("the first edit after joining doesn't send the deck twice", async () => {
    await createRoom(3);
    const newcomer = await new Person().join();
    await settled();
    resetCounts();
    newcomer.move("el1", 1);
    await settled();
    // the edit, and `queueBroadcastAllElements`
    expect(scenesUploaded()).toBe(1);
  });

  it("ends the same whatever happens", async () => {
    await createRoom(5);
    let seed = 7;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    for (let step = 0; step < 120; step++) {
      const person = people[random(people.length)];
      const action = random(10);
      if (action < 5) {
        person.move(`el${random(6)}`, step);
      } else if (action < 6) {
        person.add(`step${step}`);
      } else if (action < 7) {
        person.socket.isBroken = true;
      } else if (action < 8) {
        person.socket.disconnect();
      } else {
        person.socket.disconnect();
        person.socket.connect();
      }
      if (random(3) === 0) {
        await sleep(200);
      }
    }
    // whoever has lost something reconnects sooner or later
    for (const person of people) {
      if (person.socket.isBroken || !person.socket.id) {
        person.socket.disconnect();
        person.socket.connect();
      }
    }
    await settled();
    expectSameDeck();
  });

  describe("with older versions", () => {
    /** a client from before `scene-request`: Portal.tsx and Collab.tsx then */
    const joinAsOldClient = async (deck: readonly ExcalidrawElement[]) => {
      const socket = new ClientSocket(hub);
      const scenes: number[] = [];
      const other: string[] = [];
      socket.on("init-room", () => socket.emit("join-room", ROOM));
      socket.on("new-user", async () => {
        const { encryptedBuffer, iv } = await encryptData(
          roomKey,
          new TextEncoder().encode(
            JSON.stringify({ type: "SCENE_INIT", payload: { elements: deck } }),
          ),
        );
        socket.emit("server-broadcast", ROOM, encryptedBuffer, iv);
      });
      socket.on("client-broadcast", (data: ArrayBuffer) => {
        data.byteLength > 10_000 && scenes.push(data.byteLength);
      });
      socket.on("scene-request", () => other.push("scene-request"));
      await settled();
      return { socket, scenes, other };
    };

    it("an old client gets the scene from the chosen peer", async () => {
      await createRoom(3);
      const old = await joinAsOldClient([]);
      expect(old.scenes.length).toBe(1);
      expect(scenesSent()).toBe(1);
      expect(old.other).toEqual([]);
    });

    it("a newcomer gets the scene from old clients if there's nobody else", async () => {
      const [a] = await createRoom(1);
      const deck = a.elements;
      await joinAsOldClient(deck);
      await joinAsOldClient(deck);
      a.socket.disconnect();
      const newcomer = await new Person().join();
      await settled();
      expect(newcomer.elements.length).toBe(DECK.length);

      // also if the only other one that could answer sleeps
      newcomer.socket.isAsleep = true;
      const second = await new Person().join();
      await settled();
      expect(second.elements.length).toBe(DECK.length);
    });

    it("an old server: everyone sends the scene, to the newcomer only", async () => {
      const [a, b] = await createRoom(4, { isOldServer: true });
      const newcomer = await new Person().join();
      await settled();
      expectSameDeck();
      expect(scenesSent()).toBe(4);
      expect(newcomer.elements.length).toBe(DECK.length);

      b.socket.isBroken = true;
      b.move("el1", 111);
      await sleep(200);
      b.socket.disconnect();
      a.move("el2", 222);
      await settled();
      b.socket.connect();
      await settled();
      expect(a.x("el1")).toBe(111);
      expect(b.x("el2")).toBe(222);
      expectSameDeck();
    });
  });
});
