import type { Collaborator } from "@excalidraw/excalidraw/types";

import {
  PRESENTATION_HEARTBEAT,
  broadcastPresentation,
  canBroadcastPresentation,
} from "./presentationSync";

import type { InkStroke } from "./inkStrokes";
import type {
  InkPart,
  InkSync,
  PresentationMessage,
  PresentationState,
  RemotePresentationMessage,
} from "./presentationSync";

/**
 * Sending ink to the room, each point once.
 *
 * The presenter numbers its strokes and sends their points as they're drawn
 * (`ink`). What's on the slide is sent as a list of stroke numbers and point
 * counts (`sync`), on every change and as the heartbeat. A viewer that lacks
 * some of it (it joined late, or messages got lost) asks for just that
 * (`want`), which also tells the presenter that it understands all this.
 *
 * Everyone else in the room is sent whole strokes, as before there was
 * `sync` (which older versions ignore).
 */

type Stream = { num: number; slideId: string; stroke: InkStroke; sent: number };

type Member = {
  since: number;
  /** understands `sync` */
  streams: boolean;
  /** wasn't sent the last state, as it may turn out to understand `sync` */
  owed: boolean;
};

const DRAFT_INTERVAL = 50;
const TICK_INTERVAL = 500;
/** how long someone has to answer before they're sent whole strokes */
const ANSWER_TIME = 1500;
/** collects what several viewers ask for (or one is about to receive) */
const WANT_DELAY = 100;
/** ask again if nothing of what we asked for arrived for this long */
const WANT_RETRY = 4000;
const POINTS_PER_MESSAGE = 500;

/** The presenter's side. */
export class InkSender {
  private streams: Stream[] = [];
  private streamsById = new Map<string, Stream>();
  private state: PresentationState | null = null;
  private drawing: Stream | null = null;
  private draftTimer = 0;
  private seq = 0;
  private lastSyncAt = -Infinity;
  private members = new Map<string, Member>();
  private ownSocketIds = new Set<string>();
  /** stroke number → the first point someone lacks */
  private wanted = new Map<number, number>();
  private wantedBy = new Set<string>();
  private wantTimer = 0;

  constructor(
    private readonly sessionId: string,
    private readonly getRoom: () => ReadonlyMap<string, Collaborator>,
  ) {}

  start() {
    const timer = window.setInterval(this.tick, TICK_INTERVAL);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(this.draftTimer);
      window.clearTimeout(this.wantTimer);
      this.draftTimer = this.wantTimer = 0;
      broadcastPresentation({ kind: "end", sessionId: this.sessionId });
    };
  }

  setState(state: PresentationState) {
    this.state = state;
    this.sendSync(false);
  }

  /** the stroke being drawn, `null` when done (it's in the next state then) */
  setDraft(stroke: InkStroke | null) {
    if (!stroke) {
      this.drawing = null;
      window.clearTimeout(this.draftTimer);
      this.draftTimer = 0;
      return;
    }
    this.drawing = this.getStream(stroke);
    this.draftTimer ||= window.setTimeout(() => {
      this.draftTimer = 0;
      this.sendDraft();
    }, DRAFT_INTERVAL);
  }

  receive(message: RemotePresentationMessage) {
    if (message.kind !== "want" || message.sessionId !== this.sessionId) {
      return;
    }
    const member = this.members.get(message.socketId);
    this.members.set(message.socketId, {
      since: member?.since ?? performance.now(),
      streams: true,
      owed: false,
    });
    if (!message.ink.length) {
      return;
    }
    this.wantedBy.add(message.socketId);
    for (const [num, from] of message.ink) {
      this.wanted.set(num, Math.min(from, this.wanted.get(num) ?? from));
    }
    this.wantTimer ||= window.setTimeout(this.sendWanted, WANT_DELAY);
  }

  private tick = () => {
    if (!this.state || !canBroadcastPresentation()) {
      return;
    }
    const joined = this.updateMembers();
    if (
      joined ||
      performance.now() - this.lastSyncAt >
        PRESENTATION_HEARTBEAT - TICK_INTERVAL ||
      [...this.members.values()].some(
        (member) => member.owed && this.needsWholeStrokes(member),
      )
    ) {
      this.sendSync(!joined);
    }
  };

  private updateMembers() {
    const room = this.getRoom();
    let joined = false;
    for (const [socketId, { isCurrentUser }] of room) {
      if (isCurrentUser) {
        // (stays in the room for a while after we lost the connection)
        this.ownSocketIds.add(socketId);
      } else if (
        !this.members.has(socketId) &&
        !this.ownSocketIds.has(socketId)
      ) {
        joined = true;
        this.members.set(socketId, {
          since: performance.now(),
          streams: false,
          owed: false,
        });
      }
    }
    for (const socketId of this.members.keys()) {
      if (!room.has(socketId)) {
        this.members.delete(socketId);
      }
    }
    return joined;
  }

  private isAnswerDue(member: Member) {
    return !member.streams && performance.now() - member.since < ANSWER_TIME;
  }

  private needsWholeStrokes(member: Member) {
    return (
      !member.streams &&
      // without ink there's no harm in sending it to everyone right away
      (!this.isAnswerDue(member) || !this.state?.strokes.length)
    );
  }

  /** sends to those who don't understand `sync` */
  private sendWhole(message: PresentationMessage, volatile: boolean) {
    const socketIds = [...this.members.keys()].filter((socketId) =>
      this.needsWholeStrokes(this.members.get(socketId)!),
    );
    if (socketIds.length) {
      // once for all of them, even though the others get it as well
      broadcastPresentation(
        message,
        volatile,
        socketIds.length === 1 ? socketIds[0] : undefined,
      );
    }
  }

  private sendSync(volatile: boolean) {
    if (!this.state || !canBroadcastPresentation()) {
      return;
    }
    this.updateMembers();
    this.lastSyncAt = performance.now();

    const { strokes, ...state } = this.state;
    const streams = strokes.map((stroke) => this.getStream(stroke));
    // the end of strokes that were just finished
    this.sendParts(
      streams.flatMap((stream) =>
        this.takeParts(stream, stream.sent, stream.stroke.pointTimes.length),
      ),
    );

    const members = [...this.members.values()];
    const sync: InkSync = {
      seq: ++this.seq,
      ink: streams.map(({ num, sent }) => [num, sent]),
      drawing: this.drawing && [this.drawing.num, this.drawing.sent],
      done: this.drawing ? this.drawing.num - 1 : this.streams.length - 1,
      ask: members.some((member) => this.isAnswerDue(member)),
    };
    broadcastPresentation({ kind: "sync", state, sync }, volatile);

    this.sendWhole(
      { kind: "state", state: this.state, sync },
      volatile && !members.some((member) => member.owed),
    );
    for (const member of members) {
      member.owed = !member.streams && !this.needsWholeStrokes(member);
    }
  }

  private sendDraft() {
    const { drawing } = this;
    if (!drawing || !canBroadcastPresentation()) {
      return;
    }
    this.sendParts(
      this.takeParts(drawing, drawing.sent, drawing.stroke.pointTimes.length),
      // a viewer that misses some asks for it
      true,
    );
    this.sendWhole(
      { kind: "draft", sessionId: this.sessionId, stroke: drawing.stroke },
      true,
    );
  }

  private sendWanted = () => {
    this.wantTimer = 0;
    const streams = new Set(
      this.state?.strokes.map((stroke) => this.getStream(stroke)),
    );
    if (this.drawing) {
      streams.add(this.drawing);
    }
    this.sendParts(
      [...streams].flatMap((stream) => {
        const from = this.wanted.get(stream.num);
        return from === undefined
          ? []
          : this.takeParts(stream, from, stream.sent);
      }),
      false,
      this.wantedBy.size === 1 ? [...this.wantedBy][0] : undefined,
    );
    this.wanted.clear();
    this.wantedBy.clear();
  };

  private getStream(stroke: InkStroke) {
    let stream = this.streamsById.get(stroke.element.id);
    if (stream) {
      stream.stroke = stroke;
    } else {
      stream = {
        num: this.streams.length,
        slideId: this.state?.slideId ?? "",
        stroke,
        sent: 0,
      };
      this.streams.push(stream);
      this.streamsById.set(stroke.element.id, stream);
    }
    return stream;
  }

  private takeParts(stream: Stream, start: number, end: number) {
    const { num, slideId, stroke } = stream;
    const { points, pressures, ...element } = stroke.element;
    const parts: InkPart[] = [];
    for (let from = start; from < end; from += POINTS_PER_MESSAGE) {
      const to = Math.min(end, from + POINTS_PER_MESSAGE);
      parts.push({
        num,
        from,
        points: points.slice(from, to),
        pressures: pressures.slice(from, to),
        pointTimes: stroke.pointTimes.slice(from, to),
        ...(from === 0 && { head: { slideId, element, start: stroke.start } }),
      });
    }
    stream.sent = Math.max(stream.sent, end);
    return parts;
  }

  private sendParts(parts: InkPart[], volatile = false, to?: string) {
    let batch: InkPart[] = [];
    let size = 0;
    parts.forEach((part, index) => {
      batch.push(part);
      size += part.points.length;
      const next = parts[index + 1];
      if (!next || size + next.points.length > POINTS_PER_MESSAGE) {
        broadcastPresentation(
          { kind: "ink", sessionId: this.sessionId, parts: batch },
          volatile,
          to,
        );
        batch = [];
        size = 0;
      }
    });
  }
}

type Session = {
  /** of the presenter (changes when they reconnect) */
  socketId: string;
  state: Omit<PresentationState, "strokes"> | null;
  sync: InkSync | null;
  strokes: Map<number, { slideId: string; stroke: InkStroke }>;
  /** how many points each stroke has, as far as we know */
  counts: Map<number, number>;
  /** strokes we asked for, and when to ask again */
  asked: Map<number, number>;
  shouldAnswer: boolean;
  answeredAt: number;
  timer: number;
};

/** more presentations at the same time than this aren't remembered */
const MAX_SESSIONS = 4;

/**
 * The viewers' side: turns what's received into `state`s with all the ink, and
 * whole `draft`s.
 */
export class InkReceiver {
  private sessions = new Map<string, Session>();

  constructor(private readonly send = broadcastPresentation) {}

  stop() {
    this.sessions.forEach((session) => window.clearTimeout(session.timer));
    this.sessions.clear();
  }

  receive(message: RemotePresentationMessage): RemotePresentationMessage[] {
    switch (message.kind) {
      case "want":
        return [];
      case "end": {
        window.clearTimeout(this.sessions.get(message.sessionId)?.timer);
        this.sessions.delete(message.sessionId);
        return [message];
      }
      case "draft":
        // (meant for older versions if there's a session)
        return this.sessions.has(message.sessionId) ? [] : [message];
      case "ink": {
        const session = this.getSession(message.sessionId, message.socketId);
        const changed = message.parts.filter((part) => addPart(session, part));
        this.ask(message.sessionId, session);
        const isDraft = (num: number) => num > (session.sync?.done ?? -1);
        return changed.length
          ? this.show(
              message,
              session,
              changed.every((part) => isDraft(part.num)),
            )
          : [];
      }
      case "sync":
        return this.receiveSync(message, message.state, message.sync);
      case "state": {
        const { sync } = message;
        const { strokes, ...state } = message.state;
        if (!sync) {
          // a presenter with an older version
          return [message];
        }
        const session = this.getSession(state.sessionId, message.socketId);
        strokes.forEach((stroke, index) => {
          const [num] = sync.ink[index];
          const { points } = stroke.element;
          if (points.length > getCount(session, num)) {
            session.strokes.set(num, { slideId: state.slideId, stroke });
            session.asked.delete(num);
          }
        });
        // tell the presenter that we don't need this
        session.shouldAnswer ||=
          performance.now() - session.answeredAt > PRESENTATION_HEARTBEAT;
        return this.receiveSync(message, state, sync);
      }
      default:
        return [message];
    }
  }

  private receiveSync(
    message: RemotePresentationMessage,
    state: Omit<PresentationState, "strokes">,
    sync: InkSync,
  ) {
    const session = this.getSession(state.sessionId, message.socketId);
    if (session.sync && sync.seq < session.sync.seq) {
      // overtaken by a newer one (decrypting takes longer for large messages)
      return [];
    }
    session.state = state;
    session.sync = sync;
    session.shouldAnswer ||= sync.ask;
    for (const [num, count] of [
      ...sync.ink,
      ...(sync.drawing ? [sync.drawing] : []),
    ]) {
      expectPoints(session, num, count);
    }
    this.ask(state.sessionId, session);
    return this.show(message, session);
  }

  private getSession(sessionId: string, socketId: string) {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        socketId,
        state: null,
        sync: null,
        strokes: new Map(),
        counts: new Map(),
        asked: new Map(),
        shouldAnswer: false,
        answeredAt: -Infinity,
        timer: 0,
      };
      this.sessions.set(sessionId, session);
      if (this.sessions.size > MAX_SESSIONS) {
        const [[oldestId, oldest]] = this.sessions;
        window.clearTimeout(oldest.timer);
        this.sessions.delete(oldestId);
      }
    }
    session.socketId = socketId;
    return session;
  }

  /** what the messages would have been with whole strokes */
  private show(
    { socketId, username }: RemotePresentationMessage,
    { state, sync, strokes }: Session,
    draftOnly = false,
  ): RemotePresentationMessage[] {
    if (!state || !sync) {
      return [];
    }
    // (after what's done, there's at most the one being drawn)
    const drawing = strokes.get(Math.max(sync.done + 1, ...strokes.keys()));
    const draft = drawing?.slideId === state.slideId ? drawing.stroke : null;
    const { sessionId } = state;
    return [
      ...(draftOnly
        ? []
        : [
            {
              kind: "state" as const,
              state: {
                ...state,
                strokes: sync.ink.flatMap(
                  ([num]) => strokes.get(num)?.stroke ?? [],
                ),
              },
              socketId,
              username,
            },
          ]),
      { kind: "draft", sessionId, stroke: draft, socketId, username },
    ];
  }

  /** asks for the points we lack, once those underway had time to arrive */
  private ask(sessionId: string, session: Session) {
    const hasSomethingToSay = () =>
      session.shouldAnswer || getMissing(session).length > 0;
    if (session.timer || !hasSomethingToSay()) {
      return;
    }
    session.timer = window.setTimeout(() => {
      session.timer = 0;
      if (!hasSomethingToSay()) {
        return;
      }
      const now = performance.now();
      const ink = getMissing(session);
      ink.forEach(([num]) => session.asked.set(num, now + WANT_RETRY));
      session.shouldAnswer = false;
      session.answeredAt = now;
      this.send({ kind: "want", sessionId, ink }, false, session.socketId);
    }, WANT_DELAY);
  }
}

const getCount = (session: Session, num: number) =>
  session.strokes.get(num)?.stroke.pointTimes.length ?? 0;

const expectPoints = (session: Session, num: number, count: number) =>
  session.counts.set(num, Math.max(count, session.counts.get(num) ?? 0));

/** strokes on the slide (or being drawn) that we should ask for, and from
 * which point */
const getMissing = (session: Session) => {
  const now = performance.now();
  const missing: [num: number, from: number][] = [];
  const check = (num: number) => {
    const count = getCount(session, num);
    if (
      count < (session.counts.get(num) ?? 0) &&
      (session.asked.get(num) ?? -Infinity) <= now
    ) {
      missing.push([num, count]);
    }
  };
  session.sync?.ink.forEach(([num]) => check(num));
  for (const num of session.counts.keys()) {
    if (num > (session.sync?.done ?? -1)) {
      check(num);
    }
  }
  return missing;
};

/** @returns whether there was something new in it */
const addPart = (session: Session, part: InkPart) => {
  const { num, from, points, pressures, pointTimes, head } = part;
  expectPoints(session, num, from + points.length);
  const count = getCount(session, num);
  const known = session.strokes.get(num);
  const skip = count - from;
  if (skip < 0 || skip >= points.length || (!known && !head)) {
    return false;
  }
  const slideId = known?.slideId ?? head!.slideId;
  const stroke: InkStroke = known?.stroke ?? {
    element: { ...head!.element, points: [], pressures: [] },
    start: head!.start,
    pointTimes: [],
    // (only matters to the presenter)
    kept: false,
  };
  session.strokes.set(num, {
    slideId,
    stroke: {
      ...stroke,
      element: {
        ...stroke.element,
        points: [...stroke.element.points, ...points.slice(skip)],
        pressures: [...stroke.element.pressures, ...pressures.slice(skip)],
      },
      pointTimes: [...stroke.pointTimes, ...pointTimes.slice(skip)],
    },
  });
  if (session.asked.has(num)) {
    // what we asked for is arriving, however slowly
    const retryAt = performance.now() + WANT_RETRY;
    session.asked.forEach((_, asked) => session.asked.set(asked, retryAt));
    if (getCount(session, num) >= session.counts.get(num)!) {
      session.asked.delete(num);
    }
  }
  return true;
};
