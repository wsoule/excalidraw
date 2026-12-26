// Getting the scene to somebody who joined a room.
//
// The server can't read scenes, so a peer has to send it. It asks one peer at
// a time, and passes the (encrypted) answer on to the people who joined, only.
// Clients say in `join-room` that they answer `scene-request`; rooms with
// nobody who does work like excalidraw-room: every peer is told about the
// `new-user`, and sends the scene to the whole room.

import { randomUUID } from "node:crypto";

/** a peer that doesn't react at all in this time is asleep or gone (ms) */
const ACK_TIMEOUT = 2_000;
/** how long a peer that did react can take before we ask another, too (ms) */
const DELIVERY_TIMEOUT = 15_000;

/** encrypted data, passed on as is. Anything else the server would have to walk
 * to encode it, and data nested deep enough would stop the process */
const isEncrypted = (value) =>
  typeof value === "string" || Buffer.isBuffer(value);

/** @param {import("socket.io").Server} io */
export const createSceneRequests = (
  io,
  { ackTimeout = ACK_TIMEOUT, deliveryTimeout = DELIVERY_TIMEOUT } = {},
) => {
  // per room: who still needs to be asked for, the request we're waiting on,
  // and who already failed to deliver. While a request is running newcomers
  // queue up, and share the next one (the one running may predate them).
  const rooms = new Map();
  // by id. Includes requests we stopped waiting on: a late scene is still good
  // if nobody else delivered one.
  const requests = new Map();
  // peers that failed to deliver last time, asked last
  const slowPeers = new WeakSet();

  const isInRoom = (id, roomID) =>
    !!io.sockets.adapter.rooms.get(roomID)?.has(id);

  const pickPeer = (roomID, room) => {
    const missingScene = new Set(room.queue);
    for (const request of requests.values()) {
      if (request.roomID === roomID) {
        request.newcomers.forEach((id) => missingScene.add(id));
      }
    }
    const rank = (peer) =>
      (missingScene.has(peer.id) ? 2 : 0) + (slowPeers.has(peer) ? 1 : 0);

    return Array.from(io.sockets.adapter.rooms.get(roomID) || [])
      .map((id) => io.sockets.sockets.get(id))
      .filter(
        (peer) =>
          peer?.data.answersSceneRequests &&
          !room.tried.has(peer.id) &&
          // needs somebody else to send it to
          room.queue.size > (room.queue.has(peer.id) ? 1 : 0),
      )
      .sort((a, b) => rank(a) - rank(b))[0];
  };

  const askNext = (roomID) => {
    const room = rooms.get(roomID);
    if (!room || room.request) {
      return;
    }
    for (const id of room.queue) {
      if (!isInRoom(id, roomID)) {
        room.queue.delete(id);
      }
    }
    if (!room.queue.size) {
      rooms.delete(roomID);
      return;
    }

    const peer = pickPeer(roomID, room);
    if (!peer) {
      rooms.delete(roomID);
      for (const id of io.sockets.adapter.rooms.get(roomID)) {
        const oldPeer = io.sockets.sockets.get(id);
        if (oldPeer && !oldPeer.data.answersSceneRequests) {
          for (const newcomer of room.queue) {
            if (newcomer !== id) {
              oldPeer.emit("new-user", newcomer);
            }
          }
        }
      }
      return;
    }

    const newcomers = new Set(room.queue);
    newcomers.delete(peer.id);
    room.queue = new Set(room.queue.has(peer.id) ? [peer.id] : []);

    const request = { id: randomUUID(), roomID, peer, newcomers };
    requests.set(request.id, request);
    room.request = request;
    request.timer = setTimeout(() => giveUpOn(request), ackTimeout);

    peer.emit("scene-request", request.id, (accepted) => {
      if (accepted !== true) {
        // doesn't have the scene either
        requests.delete(request.id);
        giveUpOn(request);
      } else if (room.request === request) {
        clearTimeout(request.timer);
        request.timer = setTimeout(() => giveUpOn(request), deliveryTimeout);
      }
    });
  };

  /** stop waiting, and ask somebody else */
  const giveUpOn = (request) => {
    clearTimeout(request.timer);
    const room = rooms.get(request.roomID);
    if (room?.request !== request) {
      return;
    }
    room.request = null;
    room.tried.add(request.peer.id);
    if (requests.has(request.id)) {
      slowPeers.add(request.peer);
    }
    request.newcomers.forEach((id) => room.queue.add(id));
    askNext(request.roomID);
  };

  /** nobody waits for this one anymore */
  const finish = (request) => {
    clearTimeout(request.timer);
    requests.delete(request.id);
    const room = rooms.get(request.roomID);
    if (room?.request === request) {
      room.request = null;
      room.tried.clear();
      askNext(request.roomID);
    }
  };

  /** the newcomer has the scene, or left */
  const settle = (id, roomID) => {
    rooms.get(roomID)?.queue.delete(id);
    for (const request of Array.from(requests.values())) {
      if (
        request.roomID === roomID &&
        request.newcomers.delete(id) &&
        !request.newcomers.size
      ) {
        finish(request);
      }
    }
  };

  return {
    /** call when `newcomer` joined a room others are in */
    request: (newcomer, roomID) => {
      if (!rooms.has(roomID)) {
        rooms.set(roomID, {
          queue: new Set(),
          request: null,
          tried: new Set(),
        });
      }
      rooms.get(roomID).queue.add(newcomer.id);
      askNext(roomID);
    },

    /** a peer's answer: only taken from the peer we asked */
    respond: (peer, requestId, encryptedData, iv) => {
      if (!isEncrypted(encryptedData) || !isEncrypted(iv)) {
        return;
      }
      const request = requests.get(requestId);
      if (request?.peer !== peer || !isInRoom(peer.id, request.roomID)) {
        return;
      }
      const { roomID } = request;
      if (rooms.get(roomID)?.request === request) {
        slowPeers.delete(peer);
      }
      for (const id of Array.from(request.newcomers)) {
        if (isInRoom(id, roomID)) {
          // not `io.to(id)`, which is a room that others could have joined
          io.sockets.sockets
            .get(id)
            ?.emit("client-broadcast", encryptedData, iv);
        }
        settle(id, roomID);
      }
    },

    /** call when a client is gone from a room */
    leave: (socket, roomID) => {
      settle(socket.id, roomID);
      for (const request of Array.from(requests.values())) {
        if (request.peer === socket && request.roomID === roomID) {
          requests.delete(request.id);
          giveUpOn(request);
        }
      }
    },
  };
};
