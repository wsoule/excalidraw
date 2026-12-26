import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { io as connect } from "socket.io-client";

const PORT = 39_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = "https://example.github.io";
let server;
let dataDir;

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "room-server-"));
  server = spawn(
    process.execPath,
    [fileURLToPath(new URL("../server.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: dataDir,
        CORS_ORIGIN: ORIGIN,
        MAX_SCENE_BYTES: String(1024 * 1024),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  await new Promise((resolve) =>
    server.stdout.on("data", (data) => {
      if (String(data).includes("listening")) {
        resolve();
      }
    }),
  );
});

after(async () => {
  server.kill();
  await rm(dataDir, { recursive: true, force: true });
});

const sceneUrl = (roomId) => `${BASE}/api/rooms/${roomId}/scene`;
const put = (roomId, body, ifVersion) =>
  fetch(sceneUrl(roomId), {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-If-Version": String(ifVersion),
    },
    body,
  });

test("stores scenes with compare-and-set versions", async () => {
  assert.equal((await fetch(sceneUrl("room1"))).status, 404);

  const created = await put("room1", new Uint8Array([1, 2, 3]), 0);
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { version: 1 });

  // stale version: rejected with the current one
  const stale = await put("room1", new Uint8Array([9]), 0);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { version: 1 });

  assert.equal((await put("room1", new Uint8Array([4, 5]), 1)).status, 200);

  const loaded = await fetch(sceneUrl("room1"));
  assert.equal(loaded.status, 200);
  assert.equal(loaded.headers.get("x-version"), "2");
  assert.deepEqual(
    new Uint8Array(await loaded.arrayBuffer()),
    new Uint8Array([4, 5]),
  );
});

test("only one of two concurrent writes with the same version wins", async () => {
  await put("race", new Uint8Array([0]), 0);
  const results = await Promise.all([
    put("race", new Uint8Array([1]), 1),
    put("race", new Uint8Array([2]), 1),
  ]);
  assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
});

test("rejects oversized scenes, bad room ids and missing versions", async () => {
  const big = await put("big", new Uint8Array(1024 * 1024 + 1), 0).catch(
    // the server may close the connection while the body is still sent
    () => ({ status: 413 }),
  );
  assert.equal(big.status, 413);
  assert.equal((await fetch(sceneUrl("bad.id"))).status, 404);
  assert.equal(
    (
      await fetch(sceneUrl("room2"), {
        method: "PUT",
        body: new Uint8Array([1]),
      })
    ).status,
    400,
  );
});

test("allows the configured origin (CORS)", async () => {
  const preflight = await fetch(sceneUrl("room1"), {
    method: "OPTIONS",
    headers: {
      Origin: ORIGIN,
      "Access-Control-Request-Method": "PUT",
      "Access-Control-Request-Headers": "x-if-version",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(
    preflight.headers.get("access-control-allow-headers"),
    /X-If-Version/i,
  );
  const other = await fetch(sceneUrl("room1"), {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("relays room messages between clients (excalidraw-room protocol)", async () => {
  const join = () =>
    new Promise((resolve) => {
      const socket = connect(BASE, {
        transports: ["websocket"],
        extraHeaders: { Origin: ORIGIN },
      });
      socket.on("init-room", () => socket.emit("join-room", "relay"));
      socket.on("room-user-change", (users) => resolve({ socket, users }));
    });
  const a = await join();
  const bJoined = join();
  const newUser = new Promise((resolve) => a.socket.on("new-user", resolve));
  const b = await bJoined;
  assert.equal(b.users.length, 2);
  assert.equal(await newUser, b.socket.id);

  const received = new Promise((resolve) =>
    b.socket.on("client-broadcast", (data, iv) => resolve([data, iv])),
  );
  a.socket.emit(
    "server-broadcast",
    "relay",
    new Uint8Array([7]),
    new Uint8Array([8]),
  );
  const [data, iv] = await received;
  assert.deepEqual(new Uint8Array(data), new Uint8Array([7]));
  assert.deepEqual(new Uint8Array(iv), new Uint8Array([8]));

  a.socket.close();
  b.socket.close();
});

const nextEvent = (socket, event) =>
  new Promise((resolve) => socket.once(event, (...args) => resolve(args)));

/** resolves once the server has handled everything `socket` sent before */
const flush = async (socket) => {
  const back = nextEvent(socket, "user-follow-room-change");
  socket.emit("user-follow", {
    userToFollow: { socketId: socket.id },
    action: "FOLLOW",
  });
  await back;
};

const joinRoom = async (roomId, options) => {
  const socket = connect(BASE, {
    transports: ["websocket"],
    extraHeaders: { Origin: ORIGIN },
    forceNew: true,
  });
  const received = [];
  socket.onAny((event, ...args) => received.push([event, ...args]));
  await nextEvent(socket, "init-room");
  if (roomId) {
    socket.emit("join-room", roomId, options);
    await nextEvent(socket, "room-user-change");
  }
  return {
    socket,
    events: (name) => received.filter(([event]) => event === name),
  };
};

const NEW_CLIENT = { sceneRequests: true };

test("asks one peer for the scene, for the newcomer only", async () => {
  const a = await joinRoom("ask", NEW_CLIENT);
  const b = await joinRoom("ask", NEW_CLIENT);
  const outsider = await joinRoom(null);

  a.socket.on("scene-request", (requestId, accept) => {
    accept(true);
    // only the peer that was asked can answer
    outsider.socket.emit("scene-response", requestId, "fake", "iv");
    b.socket.emit("scene-response", requestId, "fake", "iv");
    Promise.all([flush(outsider.socket), flush(b.socket)]).then(() =>
      a.socket.emit("scene-response", requestId, "scene", "iv"),
    );
  });
  // wait for b's own request to be over
  while (!b.events("client-broadcast").length) {
    const requestId = a.events("scene-request")[0]?.[1];
    if (requestId) {
      a.socket.emit("scene-response", requestId, "scene for b", "iv");
    }
    await flush(b.socket);
  }

  const c = await joinRoom("ask", NEW_CLIENT);
  while (!c.events("client-broadcast").length) {
    await flush(c.socket);
  }
  await Promise.all([flush(b.socket), flush(outsider.socket)]);

  assert.deepEqual(c.events("client-broadcast"), [
    ["client-broadcast", "scene", "iv"],
  ]);
  assert.equal(a.events("scene-request").length, 2);
  assert.equal(b.events("scene-request").length, 0);
  assert.equal(b.events("client-broadcast").length, 1);
  assert.equal(outsider.events("client-broadcast").length, 0);
  assert.equal(outsider.events("scene-request").length, 0);
  // nobody else is told, and joining twice doesn't ask again
  c.socket.emit("join-room", "ask", NEW_CLIENT);
  await flush(c.socket);
  await flush(a.socket);
  assert.equal(a.events("new-user").length, 0);
  assert.equal(a.events("scene-request").length, 2);

  [a, b, c, outsider].forEach(({ socket }) => socket.close());
});

test("can't listen in on what is sent to one client", async () => {
  const a = await joinRoom("private", NEW_CLIENT);
  const spy = await joinRoom(null);
  const { id } = a.socket;
  for (const roomId of [
    id,
    [id],
    [[id]],
    ["private"],
    { 0: id, length: 1 },
    { toString: id },
    `follow@${id}`,
    `${id}\n`,
    "",
    7,
    true,
    null,
    undefined,
  ]) {
    spy.socket.emit("join-room", roomId, NEW_CLIENT);
  }
  await flush(spy.socket);
  const other = await joinRoom("private", NEW_CLIENT);
  other.socket.emit("server-broadcast", id, "secret", "iv");
  other.socket.emit("server-broadcast", `follow@${id}`, "bounds", "iv");
  other.socket.emit("server-broadcast", "private", "to the room", "iv");
  await flush(other.socket);
  await Promise.all([flush(a.socket), flush(spy.socket)]);

  assert.deepEqual(
    a.events("client-broadcast").map(([, data]) => data),
    ["secret", "to the room"],
  );
  assert.deepEqual(spy.events("client-broadcast"), []);
  assert.deepEqual(spy.events("room-user-change"), []);
  assert.deepEqual(spy.events("first-in-room"), []);
  assert.equal(a.events("scene-request").length, 1);
  [a, spy, other].forEach(({ socket }) => socket.close());
});

test("joins every room id a share link can have", async () => {
  for (const roomId of [
    "0123456789abcdef0123",
    "a",
    "My_room-1",
    "x".repeat(100),
  ]) {
    const { socket, events } = await joinRoom(roomId, NEW_CLIENT);
    assert.deepEqual(events("room-user-change"), [
      ["room-user-change", [socket.id]],
    ]);
    socket.close();
  }
});

test("survives odd messages", async () => {
  const a = await joinRoom("odd", null);
  const b = await joinRoom("odd", "options");
  const odd = [null, undefined, 1, "x", [], [null], {}, { peer: null }];
  for (const value of odd) {
    a.socket.emit("scene-response", value, value, value);
    b.socket.emit("join-room", value, value);
    b.socket.emit("join-room", "odd", value);
  }
  a.socket.emit("scene-response");
  a.socket.emit("scene-response", () => {});
  b.socket.emit("join-room");
  b.socket.emit("join-room", () => {});
  await Promise.all([flush(a.socket), flush(b.socket)]);

  // a peer we did ask answers with nonsense: only the newcomer gets it
  const peer = await joinRoom("odd2", NEW_CLIENT);
  peer.socket.on("scene-request", (requestId, accept) => {
    accept({ accepted: true });
    peer.socket.emit("scene-response", [requestId], "wrong id", "iv");
    peer.socket.emit("scene-response", { id: requestId }, "wrong id", "iv");
  });
  const newcomer = await joinRoom("odd2", NEW_CLIENT);
  await Promise.all([flush(peer.socket), flush(newcomer.socket)]);
  assert.deepEqual(newcomer.events("client-broadcast"), []);

  assert.equal((await fetch(BASE)).status, 200);
  assert.equal(server.exitCode, null);
  [a, b, peer, newcomer].forEach(({ socket }) => socket.close());
});

test("passes on only encrypted data as a scene", async () => {
  const peer = await joinRoom("shape", NEW_CLIENT);
  peer.socket.on("scene-request", (requestId, accept) => {
    accept(true);
    for (const bad of [null, undefined, 1, true, [], [[]], {}, { a: [1] }]) {
      peer.socket.emit("scene-response", requestId, bad, "iv");
      peer.socket.emit("scene-response", requestId, "scene", bad);
    }
    // still waited for: what came before didn't count as an answer
    peer.socket.emit(
      "scene-response",
      requestId,
      new Uint8Array([1, 2]),
      new Uint8Array([3]),
    );
  });
  const newcomer = await joinRoom("shape", NEW_CLIENT);
  while (!newcomer.events("client-broadcast").length) {
    await flush(newcomer.socket);
  }
  await flush(peer.socket);
  await flush(newcomer.socket);

  assert.deepEqual(
    newcomer
      .events("client-broadcast")
      .map(([, data, iv]) => [
        [...new Uint8Array(data)],
        [...new Uint8Array(iv)],
      ]),
    [[[1, 2], [3]]],
  );
  [peer, newcomer].forEach(({ socket }) => socket.close());
});

test("tells everyone if nobody answers scene requests (older clients)", async () => {
  const a = await joinRoom("old");
  const b = await joinRoom("old");
  const c = await joinRoom("old", NEW_CLIENT);
  await Promise.all([flush(a.socket), flush(b.socket)]);

  assert.deepEqual(
    a.events("new-user").map(([, id]) => id),
    [b.socket.id, c.socket.id],
  );
  assert.deepEqual(
    b.events("new-user").map(([, id]) => id),
    [c.socket.id],
  );
  [a, b, c].forEach(({ socket }) => socket.close());
});
