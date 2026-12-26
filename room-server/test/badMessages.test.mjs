// Any client can send any message: one that makes no sense must not stop the
// process (which serves every room), or reach people it wasn't meant for.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { io as connect } from "socket.io-client";

let base;
let server;
let dataDir;
let sockets;

beforeEach(async () => {
  // not the range server.test.mjs picks from: files run at the same time
  const port = 41_000 + Math.floor(Math.random() * 5000);
  base = `http://127.0.0.1:${port}`;
  sockets = [];
  dataDir = await mkdtemp(path.join(tmpdir(), "room-server-"));
  server = spawn(
    process.execPath,
    [fileURLToPath(new URL("../server.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        MAX_SCENE_BYTES: String(1024 * 1024),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  await new Promise((resolve, reject) => {
    server.once("exit", () => reject(new Error("server didn't start")));
    server.stdout.on("data", (data) => {
      if (String(data).includes("listening")) {
        resolve();
      }
    });
  });
});

afterEach(async () => {
  sockets.forEach((socket) => socket.close());
  server.kill();
  await rm(dataDir, { recursive: true, force: true });
});

/** rejects (instead of waiting forever) when the server stops */
const orServerStops = async (promise) => {
  let onExit;
  const stopped = new Promise((_, reject) => {
    onExit = (code) => reject(new Error(`the server stopped (exit ${code})`));
    server.once("exit", onExit);
    if (server.exitCode !== null) {
      onExit(server.exitCode);
    }
  });
  try {
    return await Promise.race([promise, stopped]);
  } finally {
    server.off("exit", onExit);
  }
};

const nextEvent = (socket, event) =>
  orServerStops(
    new Promise((resolve) => socket.once(event, (...args) => resolve(args))),
  );

const joinRoom = async (roomId, transport = "websocket") => {
  const socket = connect(base, {
    transports: [transport],
    forceNew: true,
    reconnection: false,
  });
  sockets.push(socket);
  const received = [];
  socket.onAny((...message) => received.push(message));
  await nextEvent(socket, "init-room");
  socket.emit("join-room", roomId);
  await nextEvent(socket, "room-user-change");
  return { socket, received };
};

const follow = (socket, socketId, action = "FOLLOW") =>
  socket.emit("user-follow", {
    userToFollow: { socketId, username: "someone" },
    action,
  });

/** resolves once the server has handled everything `socket` sent before */
const flush = async (socket) => {
  const back = nextEvent(socket, "user-follow-room-change");
  follow(socket, socket.id);
  await back;
};

const ack = () => {};

const ODD_VALUES = [
  null,
  undefined,
  7,
  true,
  {},
  { toString: null, valueOf: null },
  [],
  [null],
  [[null]],
  ["work"],
  new Uint8Array([1]),
];

/**
 * Two people work in a room while somebody else, in a room of their own,
 * sends each of `messages`. The two must get each other's edits and nothing
 * else, and nobody gets disconnected.
 */
const sendWhileOthersWork = async (messages) => {
  const a = await joinRoom("work");
  const b = await joinRoom("work");
  const sender = await joinRoom("elsewhere");
  await Promise.all([flush(a.socket), flush(b.socket)]);
  a.received.length = b.received.length = 0;

  const edits = [];
  for (const message of messages) {
    sender.socket.emit(...message);
    await flush(sender.socket);

    const edit = `edit ${edits.length}`;
    const received = nextEvent(b.socket, "client-broadcast");
    a.socket.emit("server-broadcast", "work", edit, "iv");
    await received;
    edits.push(["client-broadcast", edit, "iv"]);
  }
  assert.equal(sender.socket.connected, true);
  // leaving goes through every room that was joined
  sender.socket.close();

  const aToldOfC = nextEvent(a.socket, "room-user-change");
  const c = await joinRoom("work");
  await aToldOfC;
  assert.deepEqual(c.received.at(-1), [
    "room-user-change",
    [a.socket.id, b.socket.id, c.socket.id],
  ]);
  assert.deepEqual(b.received.slice(0, edits.length), edits);
  assert.deepEqual(
    a.received.filter(([event]) => event !== "new-user"),
    [c.received.at(-1)],
  );
  assert.equal(server.exitCode, null);
};

test("user-follow without a payload doesn't stop the server", () =>
  sendWhileOthersWork([["user-follow", null]]));

test("ignores odd user-follow messages", () =>
  sendWhileOthersWork([
    ["user-follow"],
    ["user-follow", ack],
    ...["", "x", ...ODD_VALUES].flatMap((value) => [
      ["user-follow", value],
      ["user-follow", value, ack],
      ["user-follow", { userToFollow: value, action: "FOLLOW" }],
      ...["FOLLOW", "UNFOLLOW"].map((action) => [
        "user-follow",
        { userToFollow: { socketId: value }, action },
      ]),
      ["user-follow", { userToFollow: { socketId: "x" }, action: value }],
    ]),
  ]));

test("ignores odd join-room messages, also when leaving", () =>
  sendWhileOthersWork([
    ["join-room"],
    ["join-room", ack],
    ...ODD_VALUES.flatMap((value) => [
      ["join-room", value],
      ["join-room", value, ack],
      ["join-room", value, "not a function"],
    ]),
  ]));

for (const event of ["server-broadcast", "server-volatile-broadcast"]) {
  test(`ignores odd ${event} messages`, () =>
    sendWhileOthersWork([
      [event],
      [event, ack],
      [event, "work"],
      [event, "work", ack],
      [event, "work", "data"],
      [event, "work", "data", ack],
      ...ODD_VALUES.flatMap((value) => [
        [event, value],
        [event, value, "data", "iv"],
        [event, value, "data", "iv", ack],
      ]),
      // (binary is valid here)
      ...ODD_VALUES.slice(0, -1).flatMap((value) => [
        [event, "work", value, "iv"],
        [event, "work", "data", value],
      ]),
    ]));
}

test("survives very long and unusual room ids", async () => {
  await sendWhileOthersWork(
    ["x".repeat(900_000), "", " ", "__proto__", "../..", "\0", "🙂"].flatMap(
      (roomId) => [
        ["join-room", roomId],
        ["server-broadcast", roomId, "data", "iv"],
        ["server-volatile-broadcast", roomId, "data", "iv"],
      ],
    ),
  );
});

/** socket.io-client can't encode these, so this speaks its wire format */
const sendRaw = async (packet) => {
  const socket = new WebSocket(
    `${base.replace("http", "ws")}/socket.io/?EIO=4&transport=websocket`,
  );
  sockets.push(socket);
  const waitFor = (prefix) =>
    orServerStops(
      new Promise((resolve) => {
        const onMessage = ({ data }) => {
          if (String(data).startsWith(prefix)) {
            socket.removeEventListener("message", onMessage);
            resolve();
          }
        };
        socket.addEventListener("message", onMessage);
      }),
    );
  await waitFor("0");
  const ready = waitFor('42["init-room"');
  socket.send("40");
  await ready;
  // answered once the packet before it was handled
  const back = waitFor('42["first-in-room"');
  socket.send(packet);
  socket.send('42["join-room","raw"]');
  await back;
};

test("survives deeply nested values", async () => {
  const a = await joinRoom("work");
  const b = await joinRoom("work");
  await flush(b.socket);
  b.received.length = 0;

  const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
  for (const args of [
    `"join-room",${deep}`,
    `"user-follow",${deep}`,
    `"user-follow",{"action":"FOLLOW","userToFollow":{"socketId":${deep}}}`,
    ...["server-broadcast", "server-volatile-broadcast"].flatMap((event) => [
      `"${event}",${deep},"data","iv"`,
      `"${event}","work",${deep},"iv"`,
      `"${event}","work","data",${deep}`,
    ]),
  ]) {
    await sendRaw(`42[${args}]`);
    sockets.pop().close();
  }

  const received = nextEvent(b.socket, "client-broadcast");
  a.socket.emit("server-broadcast", "work", "edit", "iv");
  await received;
  assert.deepEqual(b.received, [["client-broadcast", "edit", "iv"]]);
});

// -----------------------------------------------------------------------------
// what must not change
// -----------------------------------------------------------------------------

for (const transport of ["websocket", "polling"]) {
  test(`relays valid messages to the others in the room only (${transport})`, async () => {
    const a = await joinRoom("work", transport);
    const b = await joinRoom("work", transport);
    const outsider = await joinRoom("elsewhere");
    await Promise.all([a, b, outsider].map(({ socket }) => flush(socket)));
    [a, b, outsider].forEach(({ received }) => (received.length = 0));

    for (const event of ["server-broadcast", "server-volatile-broadcast"]) {
      const received = nextEvent(b.socket, "client-broadcast");
      // what the app sends: an ArrayBuffer and a Uint8Array
      a.socket.emit(
        event,
        "work",
        new Uint8Array([1, 2, 3]).buffer,
        new Uint8Array([4, 5]),
      );
      const [data, iv] = await received;
      assert.deepEqual(new Uint8Array(data), new Uint8Array([1, 2, 3]));
      assert.deepEqual(new Uint8Array(iv), new Uint8Array([4, 5]));
    }
    // empty is odd, but still binary
    const received = nextEvent(b.socket, "client-broadcast");
    a.socket.emit(
      "server-broadcast",
      "work",
      new Uint8Array(0),
      new Uint8Array(0),
    );
    assert.equal((await received)[0].length, 0);

    await Promise.all([flush(a.socket), flush(outsider.socket)]);
    for (const { socket, received } of [a, outsider]) {
      assert.deepEqual(received, [["user-follow-room-change", [socket.id]]]);
    }
  });
}

test("follows, unfollows, and tells when the last follower left", async () => {
  const followed = await joinRoom("work");
  const follower = await joinRoom("work");
  const { id } = followed.socket;

  for (const [action, followers] of [
    ["FOLLOW", [follower.socket.id]],
    ["UNFOLLOW", []],
    ["FOLLOW", [follower.socket.id]],
  ]) {
    const change = nextEvent(followed.socket, "user-follow-room-change");
    follow(follower.socket, id, action);
    assert.deepEqual(await change, [followers]);
  }

  const users = nextEvent(followed.socket, "room-user-change");
  const unfollow = nextEvent(followed.socket, "broadcast-unfollow");
  follower.socket.close();
  assert.deepEqual(await users, [[id]]);
  await unfollow;
});
