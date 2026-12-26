import { arrayToMap } from "@excalidraw/common";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { vi } from "vitest";

import type {
  ExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";

/**
 * Several people in one room, each running the app's real saving code
 * (Collab, Portal, firebase, roomStorage) with their own copy of the modules,
 * against an in-memory socket server and an in-memory room store that rejects
 * outdated saves like /room-server does. Time is simulated.
 */

const ROOM_KEY = "sTdLvMC_M3V8_vGa3UVRDg";
const TICK = 50;

type Handler = (...args: any[]) => unknown;

/** what the app imports from the packages: shared, as loading it is slow */
const SHARED_MODULES: Record<string, () => Promise<object>> = {
  "@excalidraw/common": () => import("@excalidraw/common"),
  "@excalidraw/element": () => import("@excalidraw/element"),
  "@excalidraw/excalidraw": () => import("@excalidraw/excalidraw"),
  "@excalidraw/excalidraw/analytics": () =>
    import("@excalidraw/excalidraw/analytics"),
  "@excalidraw/excalidraw/components/ErrorDialog": () =>
    import("@excalidraw/excalidraw/components/ErrorDialog"),
  "@excalidraw/excalidraw/data/encode": () =>
    import("@excalidraw/excalidraw/data/encode"),
  "@excalidraw/excalidraw/data/encryption": () =>
    import("@excalidraw/excalidraw/data/encryption"),
  "@excalidraw/excalidraw/data/json": () =>
    import("@excalidraw/excalidraw/data/json"),
  "@excalidraw/excalidraw/data/restore": () =>
    import("@excalidraw/excalidraw/data/restore"),
  "@excalidraw/excalidraw/errors": () =>
    import("@excalidraw/excalidraw/errors"),
  "@excalidraw/excalidraw/i18n": () => import("@excalidraw/excalidraw/i18n"),
  "@excalidraw/excalidraw/reactUtils": () =>
    import("@excalidraw/excalidraw/reactUtils"),
};

const realSetImmediate = setImmediate;
const nextTurn = () => new Promise<void>((r) => realSetImmediate(() => r()));

export const createRoomSimulation = async (
  opts: {
    /** ms, one way */
    latency?: number;
    /** of the store, bytes per ms and client */
    bandwidth?: number;
    /** skip the full scenes everyone sends when somebody joins */
    quietJoins?: boolean;
    /** import the app from elsewhere (e.g. an older version) */
    appDir?: string;
  } = {},
) => {
  const { latency = 20, bandwidth = Infinity } = opts;
  const roomId = `room${Math.random().toString(36).slice(2)}`;
  const shared = new Map<string, object>();
  for (const [id, load] of Object.entries(SHARED_MODULES)) {
    shared.set(id, await load());
  }

  // --- real async work (crypto, compression) that simulated time waits for

  let working = 0;
  const track = <T extends object>(target: T, method: keyof T) => {
    const original = target[method] as unknown as Handler;
    return vi
      .spyOn(target as any, method as any)
      .mockImplementation(async function (this: unknown, ...args: any[]) {
        working++;
        try {
          return await original.apply(this, args);
        } finally {
          working--;
        }
      });
  };
  const spies = [
    track(window.crypto.subtle, "encrypt"),
    track(window.crypto.subtle, "decrypt"),
    track(window.crypto.subtle, "importKey"),
    track(Response.prototype, "arrayBuffer"),
  ];
  const settle = async () => {
    const start = performance.now();
    for (let idle = 0; idle < 4; idle++) {
      await nextTurn();
      if (working) {
        idle = -1;
        if (performance.now() - start > 30_000) {
          throw new Error(`${working} operations never finished`);
        }
      }
    }
  };

  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // --- the store

  const store = {
    version: 0,
    data: null as Uint8Array<ArrayBuffer> | null,
    /** what to do instead of answering */
    failure: null as null | "error" | "hang",
    extraLatency: 0,
  };
  const stats = {
    uploads: 0,
    conflicts: 0,
    downloads: 0,
    bytes: 0,
    byClient: new Map<number, number>(),
  };
  const resetStats = () => {
    stats.uploads = stats.conflicts = stats.downloads = stats.bytes = 0;
    stats.byClient.clear();
  };

  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const client = clients[Number(new URL(url).hostname.split(".")[1])];
    const checkOnline = () => {
      if (!client.online || client.crashed) {
        throw new TypeError("Failed to fetch");
      }
    };
    const body = init.body as Uint8Array<ArrayBuffer> | undefined;
    checkOnline();
    if (init.method === "PUT") {
      stats.uploads++;
      stats.bytes += body!.byteLength;
      stats.byClient.set(client.id, (stats.byClient.get(client.id) || 0) + 1);
    } else {
      stats.downloads++;
    }
    await wait(
      latency + store.extraLatency + (body?.byteLength ?? 0) / bandwidth,
    );
    checkOnline();
    if (store.failure === "hang") {
      await new Promise(() => {});
    }
    if (store.failure === "error") {
      return new Response("{}", { status: 500 });
    }
    if (init.method === "PUT") {
      const ifVersion = Number(
        (init.headers as Record<string, string>)["X-If-Version"],
      );
      const isConflict = ifVersion !== store.version;
      if (isConflict) {
        stats.conflicts++;
      } else {
        store.version++;
        store.data = body!.slice();
      }
      const { version } = store;
      await wait(latency);
      checkOnline();
      return new Response(JSON.stringify({ version }), {
        status: isConflict ? 409 : 200,
      });
    }
    const { version, data } = store;
    stats.bytes += data?.byteLength ?? 0;
    await wait(latency + (data?.byteLength ?? 0) / bandwidth);
    checkOnline();
    return data
      ? new Response(data.slice(), { headers: { "X-Version": `${version}` } })
      : new Response("{}", { status: 404 });
  });

  // --- the socket server

  let nextSocketId = 0;
  const members: FakeSocket[] = [];
  const announceMembers = () => {
    const ids = members.map((member) => member.id);
    members.forEach((member) => member.receive("room-user-change", ids));
  };

  class FakeSocket {
    id = "";
    isClosed = false;
    private handlers: [string, Handler][] = [];
    private unsent: any[][] = [];

    constructor(private client: Client) {
      setTimeout(this.connect, latency);
    }

    get connected() {
      return !!this.id && !this.isClosed && this.client.online;
    }

    connect = () => {
      if (this.isClosed || !this.client.online) {
        return;
      }
      // (ids sort in a different order than people joined)
      this.id = `s${(nextSocketId++ * 7919) % 1000}`;
      this.receive("init-room");
      this.unsent.splice(0).forEach((args) => this.send(args));
    };

    /** the connection was lost, and the server noticed */
    disconnect = () => {
      const index = members.indexOf(this);
      if (index >= 0) {
        members.splice(index, 1);
        announceMembers();
      }
    };

    receive = (event: string, ...args: any[]) => {
      setTimeout(() => {
        if (!this.isClosed && this.client.online && !this.client.crashed) {
          this.handlers
            .filter(([name]) => name === event)
            .forEach(([, handler]) => handler(...args));
        }
      }, latency);
    };

    on = (event: string, handler: Handler) => {
      this.handlers.push([event, handler]);
    };
    once = this.on;
    off = (event: string, handler?: Handler) => {
      this.handlers = this.handlers.filter(
        ([name, fn]) => name !== event || (handler && fn !== handler),
      );
    };

    emit = (...args: any[]) => {
      if (this.client.crashed) {
        return;
      }
      if (this.client.online) {
        this.send(args);
      } else if (args[0] !== "server-volatile-broadcast") {
        // like socket.io, sent once reconnected
        this.unsent.push(args);
      }
    };

    private send = ([event, room, ...payload]: any[]) => {
      if (event === "join-room") {
        const others = members.slice();
        members.push(this);
        if (!others.length) {
          this.receive("first-in-room");
        } else if (!opts.quietJoins) {
          others.forEach((member) => member.receive("new-user", this.id));
        }
        announceMembers();
      } else if (event.endsWith("broadcast") && room === roomId) {
        members.forEach((member) => {
          if (member !== this) {
            member.receive("client-broadcast", ...payload);
          }
        });
      } else if (event.endsWith("broadcast")) {
        // to one person
        members
          .find((member) => member !== this && member.id === room)
          ?.receive("client-broadcast", ...payload);
      }
    };

    close = () => {
      this.isClosed = true;
      this.disconnect();
    };
  }

  // --- the people

  class Client {
    online = true;
    crashed = false;
    collab: any;
    socket!: FakeSocket;
    elements: readonly OrderedExcalidrawElement[] = [];
    appState: Record<string, any> = {};
    /** every "couldn't save" (etc.) dialog shown */
    dialogs: string[] = [];
    getErrorIndicator: () => string | null = () => null;

    constructor(public id: number) {}

    /** the parts of the editor that Collab uses */
    api = {
      getSceneElementsIncludingDeleted: () => this.elements,
      getSceneElements: () => this.elements.filter((el) => !el.isDeleted),
      getAppState: () => this.appState,
      getFiles: () => ({}),
      addFiles: () => {},
      resetScene: () => this.api.updateScene({ elements: [] }),
      updateScene: ({
        elements,
      }: {
        elements?: readonly OrderedExcalidrawElement[];
      }) => {
        if (elements) {
          this.elements = elements;
        }
        // (App.onChange)
        if (this.collab?.isCollaborating()) {
          this.collab.syncElements(this.elements);
        }
      },
    };

    load = async (appDir: string) => {
      vi.resetModules();
      vi.stubEnv(
        "VITE_APP_ROOM_STORAGE_URL",
        `https://client.${this.id}.test/api`,
      );
      vi.stubEnv("VITE_APP_FIREBASE_CONFIG", "{}");
      // (never used: the socket library is mocked below)
      vi.stubEnv("VITE_APP_WS_SERVER_URL", "http://127.0.0.1:1");
      for (const [id, module] of shared) {
        vi.doMock(id, () => module);
      }
      const nothing = () => ({});
      vi.doMock("firebase/app", () => ({ initializeApp: nothing }));
      vi.doMock("firebase/firestore", () => ({
        getFirestore: nothing,
        doc: nothing,
        getDoc: async () => ({ exists: () => false }),
        runTransaction: nothing,
        Bytes: {},
      }));
      vi.doMock("firebase/storage", () => ({
        getStorage: nothing,
        ref: nothing,
        uploadBytes: nothing,
      }));
      vi.doMock("socket.io-client", () => ({
        default: () => (this.socket = new FakeSocket(this)),
      }));
      const { default: Collab } = await import(`${appDir}/collab/Collab.tsx`);
      const { appJotaiStore } = await import(`${appDir}/app-jotai.ts`);
      const { collabErrorIndicatorAtom } = await import(
        `${appDir}/collab/CollabError.tsx`
      );
      this.getErrorIndicator = () =>
        appJotaiStore.get(collabErrorIndicatorAtom).message;
      this.collab = new Collab({ excalidrawAPI: this.api });
      this.collab.setState = (state: any) => {
        if (state.errorMessage) {
          this.dialogs.push(state.errorMessage);
        }
        Object.assign(this.collab.state, state);
      };
      this.collab.state.username = `client ${this.id}`;
      // loaded on demand, which simulated time can't wait for
      await import("socket.io-client");
    };

    join = async () => {
      const started = this.collab.startCollaboration({
        roomId,
        roomKey: ROOM_KEY,
      });
      // (the socket library is loaded on demand)
      let hasFailed = false;
      started.catch(() => (hasFailed = true));
      while (!this.socket && !hasFailed) {
        if (this.collab.portal.socket) {
          throw new Error("Not using the simulated socket server");
        }
        await nextTurn();
      }
      if (hasFailed) {
        await started;
      }
      started.then((scene: { elements: any } | null) => {
        if (scene) {
          // (App.initializeScene)
          this.api.updateScene({
            elements: restoreElements(scene.elements, null, {
              repairBindings: true,
              deleteInvisibleElements: true,
            }),
          });
        }
      });
    };

    add = (...elements: ExcalidrawElement[]) => {
      this.api.updateScene({
        elements: [
          ...this.elements,
          ...elements,
        ] as readonly OrderedExcalidrawElement[],
      });
    };

    edit = (id: string, changes: Record<string, unknown>) => {
      this.api.updateScene({
        elements: this.elements.map((el) =>
          el.id === id
            ? ({
                ...el,
                ...changes,
                version: el.version + 1,
                versionNonce: Math.floor(Math.random() * 2 ** 31),
                updated: Date.now(),
              } as OrderedExcalidrawElement)
            : el,
        ),
      });
    };

    get = (id: string) => arrayToMap(this.elements).get(id);

    /** the tab is gone at once: nothing more is sent, others see them leave */
    crash = () => {
      this.crashed = true;
      this.socket?.close();
      this.collab.queueSaveToFirebase.cancel();
      this.collab.queueBroadcastAllElements.cancel();
      this.collab.cancelBackupSave?.();
    };

    goOffline = () => {
      this.online = false;
      this.socket.disconnect();
    };

    goOnline = () => {
      this.online = true;
      this.socket.connect();
    };

    /** leaves the room, keeping the page open */
    leave = () => this.collab.stopCollaboration(false);
  }

  const clients: Client[] = [];

  const addClient = async (appDir = opts.appDir ?? "../..") => {
    const client = new Client(clients.length);
    clients.push(client);
    await client.load(appDir);
    return client;
  };

  const run = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += TICK) {
      vi.advanceTimersByTime(TICK);
      await settle();
    }
  };

  return {
    roomId,
    store,
    stats,
    resetStats,
    clients,
    addClient,
    run,
    /** the room as anyone opening its link would get it */
    getStored: async (): Promise<Map<string, ExcalidrawElement>> => {
      if (!store.data) {
        return new Map();
      }
      const { decodeRoomScene } = await import("../../data/roomStorage");
      return arrayToMap(await decodeRoomScene(store.data, ROOM_KEY));
    },
    /** puts a scene in the store, as if saved earlier */
    seed: async (elements: readonly ExcalidrawElement[]) => {
      const { encodeRoomScene } = await import("../../data/roomStorage");
      store.data = await encodeRoomScene(elements, ROOM_KEY);
      store.version = 1;
    },
    stop: () => {
      clients.forEach((client) => client.crash());
      spies.forEach((spy) => spy.mockRestore());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.resetModules();
    },
  };
};

export type RoomSimulation = Awaited<ReturnType<typeof createRoomSimulation>>;
