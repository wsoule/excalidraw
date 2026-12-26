import type { Collaborator } from "@excalidraw/excalidraw/types";

import {
  PRESENTATION_HEARTBEAT,
  PRESENTATION_TIMEOUT,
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
 *
 * The server doesn't say who a message is from, so whoever is in the room can
 * pretend to be the presenter. What they send may show up for a moment, but
 * must neither break anything nor stay.
 */

type Stream = {
  num: number;
  slideId: string;
  stroke: InkStroke;
  /** how many points */
  sent: number;
  /** once finished */
  sum: number | null;
};

type Member = {
  /** until when they can answer whether they understand `sync` */
  answerDue: number;
  /** was sent a `sync` */
  synced: boolean;
  /** understands `sync` */
  streams: boolean;
  /** wasn't sent the last state, as it may turn out to understand `sync` */
  owed: boolean;
  /** what they were sent when they asked, per stroke */
  answers: Map<number, Answer>;
};

/** points `start` up to `end` were sent, and aren't again before `until` */
type Answer = {
  start: number;
  end: number;
  until: number;
  wait: number;
  /** ...except once, all of them */
  repeated: boolean;
};

const DRAFT_INTERVAL = 50;
const TICK_INTERVAL = 500;
/** how long someone has to answer before they're sent whole strokes */
const ANSWER_TIME = 1500;
/** who joins on a slow connection may get the whole scene before our question */
const JOINING_ANSWER_TIME = 5000;
/** collects what several viewers ask for (or one is about to receive) */
const WANT_DELAY = 100;
/** ask again if nothing of what we asked for arrived for this long */
const WANT_RETRY = 4000;
const POINTS_PER_MESSAGE = 500;
/**
 * don't send someone the same points again for this long (less than
 * `WANT_RETRY`), twice as long each time...
 */
const ANSWER_WAIT = 3000;
/** ...up to this. Asking later than that is like the first time */
const MAX_ANSWER_WAIT = 15_000;
/** `want`s of people we don't know (yet) */
const MAX_UNKNOWN = 100;
const UNKNOWN_TIMEOUT = 10_000;
/** a `sync` with a lower number than the last one isn't just late after this */
const SYNC_ORDER_TIMEOUT = 4000;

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
  /** from people who aren't in the list of members (yet) */
  private unknown = new Map<
    string,
    { message: RemotePresentationMessage; until: number }
  >();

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
    if (
      message.kind !== "want" ||
      message.sessionId !== this.sessionId ||
      !Array.isArray(message.ink)
    ) {
      return;
    }
    const { socketId } = message;
    this.updateMembers();
    const member = this.members.get(socketId);
    if (!member) {
      // they may have joined just now
      if (this.unknown.size < MAX_UNKNOWN || this.unknown.has(socketId)) {
        const until = performance.now() + UNKNOWN_TIMEOUT;
        this.unknown.set(socketId, { message, until });
      }
      return;
    }
    member.streams = true;
    member.owed = false;
    for (const want of message.ink) {
      if (!Array.isArray(want)) {
        continue;
      }
      const [num, from] = want;
      const stream = isCount(num) ? this.streams[num] : undefined;
      if (!stream || !isCount(from) || from >= stream.sent) {
        continue;
      }
      const start = this.getAnswerStart(member, stream, from);
      if (start !== null) {
        this.wanted.set(num, Math.min(start, this.wanted.get(num) ?? start));
        this.wantedBy.add(socketId);
        this.wantTimer ||= window.setTimeout(this.sendWanted, WANT_DELAY);
      }
    }
  }

  /** @returns the first point to send, `null` if they were sent all of it */
  private getAnswerStart({ answers }: Member, stream: Stream, from: number) {
    const now = performance.now();
    const end = stream.sent;
    const answer = answers.get(stream.num);
    if (answer && now < answer.until) {
      if (from < answer.start && !answer.repeated) {
        // They can't use the later points without these. (All of it, as
        // somebody else may be asking in their name for what they don't lack.)
        answers.set(stream.num, { ...answer, start: 0, end, repeated: true });
        return 0;
      }
      if (answer.end === end) {
        return null;
      }
      const start = Math.max(from, answer.end);
      answer.end = end;
      return start;
    }
    const wait =
      answer && now < answer.until + MAX_ANSWER_WAIT
        ? Math.min(answer.wait * 2, MAX_ANSWER_WAIT)
        : ANSWER_WAIT;
    answers.set(stream.num, {
      start: from,
      end,
      until: now + wait,
      wait,
      repeated: false,
    });
    return from;
  }

  private tick = () => {
    if (!this.state || !canBroadcastPresentation()) {
      return;
    }
    this.updateMembers();
    for (const [socketId, { message, until }] of this.unknown) {
      if (this.members.has(socketId)) {
        this.unknown.delete(socketId);
        this.receive(message);
      } else if (performance.now() > until) {
        this.unknown.delete(socketId);
      }
    }
    const members = [...this.members.values()];
    const joined = members.some((member) => !member.synced);
    if (
      joined ||
      performance.now() - this.lastSyncAt >
        PRESENTATION_HEARTBEAT - TICK_INTERVAL ||
      members.some((member) => member.owed && this.needsWholeStrokes(member))
    ) {
      this.sendSync(!joined);
    }
  };

  private updateMembers() {
    const room = this.getRoom();
    for (const [socketId, { isCurrentUser }] of room) {
      if (isCurrentUser) {
        // (stays in the room for a while after we lost the connection)
        this.ownSocketIds.add(socketId);
      } else if (
        !this.members.has(socketId) &&
        !this.ownSocketIds.has(socketId)
      ) {
        this.members.set(socketId, {
          answerDue:
            performance.now() + (this.seq ? JOINING_ANSWER_TIME : ANSWER_TIME),
          synced: false,
          streams: false,
          owed: false,
          answers: new Map(),
        });
      }
    }
    for (const socketId of this.members.keys()) {
      if (!room.has(socketId)) {
        this.members.delete(socketId);
      }
    }
  }

  private isAnswerDue(member: Member) {
    return !member.streams && performance.now() < member.answerDue;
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
      ink: streams.map((stream) => [
        stream.num,
        stream.sent,
        (stream.sum ??= getChecksum(stream.stroke)),
      ]),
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
      member.synced = true;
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
        sum: null,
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
  syncedAt: number;
  strokes: Map<
    number,
    { slideId: string; stroke: InkStroke; sum: number | null }
  >;
  /** the stroke being drawn, and how many points it has, as far as we know */
  drawing: InkSync["drawing"];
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
    if (
      typeof message.socketId !== "string" ||
      typeof message.username !== "string"
    ) {
      return [];
    }
    switch (message.kind) {
      case "want":
        return [];
      case "end": {
        window.clearTimeout(this.sessions.get(message.sessionId)?.timer);
        this.sessions.delete(message.sessionId);
        return [message];
      }
      case "draft":
        // (meant for older versions if they stream, too)
        return !this.isStreaming(message.sessionId) &&
          (message.stroke === null || isStroke(message.stroke))
          ? [message]
          : [];
      case "ink": {
        const { sessionId, parts } = message;
        if (!Array.isArray(parts) || !parts.every(isPart)) {
          return [];
        }
        const session = this.getSession(sessionId, message.socketId);
        const changed = parts.filter((part) => addPart(session, part));
        this.ask(sessionId, session);
        return changed.length
          ? this.show(
              message,
              session,
              changed.every(({ num }) => num === session.drawing?.[0]),
            )
          : [];
      }
      case "sync":
        return isState(message.state) && isSync(message.sync)
          ? this.receiveSync(message, message.state, message.sync)
          : [];
      case "state": {
        const { sync } = message;
        if (
          !isState(message.state) ||
          !Array.isArray(message.state.strokes) ||
          !message.state.strokes.every(isStroke)
        ) {
          return [];
        }
        const { strokes, ...state } = message.state;
        if (sync === undefined) {
          // a presenter with an older version
          return this.isStreaming(state.sessionId) ? [] : [message];
        }
        if (!isSync(sync) || strokes.length !== sync.ink.length) {
          return [];
        }
        const session = this.getSession(state.sessionId, message.socketId);
        strokes.forEach((stroke, index) => {
          const [num] = sync.ink[index];
          if (stroke.pointTimes.length > getCount(session, num)) {
            const { slideId } = state;
            session.strokes.set(num, { slideId, stroke, sum: null });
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

  private isStreaming(sessionId: string) {
    const session = this.sessions.get(sessionId);
    return (
      !!session?.sync &&
      performance.now() - session.syncedAt < PRESENTATION_TIMEOUT
    );
  }

  private receiveSync(
    message: RemotePresentationMessage,
    state: Omit<PresentationState, "strokes">,
    sync: InkSync,
  ) {
    const session = this.getSession(state.sessionId, message.socketId);
    const now = performance.now();
    if (
      session.sync &&
      sync.seq < session.sync.seq &&
      now - session.syncedAt < SYNC_ORDER_TIMEOUT
    ) {
      // overtaken by a newer one (decrypting takes longer for large messages)
      return [];
    }
    session.state = state;
    session.sync = sync;
    session.syncedAt = now;
    session.drawing = sync.drawing;
    session.shouldAnswer ||= sync.ask;
    for (const [num, count, sum] of sync.ink) {
      const known = session.strokes.get(num);
      if (known && getCount(session, num) >= count) {
        known.sum ??= getChecksum(known.stroke);
        if (known.sum !== sum) {
          // not from the presenter: ask for all of it, but not all the time
          session.strokes.delete(num);
          session.asked.set(num, now + WANT_RETRY);
        }
      }
    }
    this.ask(state.sessionId, session);
    return this.show(message, session);
  }

  private getSession(sessionId: string, socketId: string) {
    const session: Session = this.sessions.get(sessionId) ?? {
      socketId,
      state: null,
      sync: null,
      syncedAt: 0,
      strokes: new Map(),
      drawing: null,
      asked: new Map(),
      shouldAnswer: false,
      answeredAt: -Infinity,
      timer: 0,
    };
    session.socketId = socketId;
    // the last one used is last
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
    if (this.sessions.size > MAX_SESSIONS) {
      const [[oldestId, oldest]] = this.sessions;
      window.clearTimeout(oldest.timer);
      this.sessions.delete(oldestId);
    }
    return session;
  }

  /** what the messages would have been with whole strokes */
  private show(
    { socketId, username }: RemotePresentationMessage,
    { state, sync, strokes, drawing }: Session,
    draftOnly = false,
  ): RemotePresentationMessage[] {
    if (!state || !sync) {
      return [];
    }
    const drawn = drawing && strokes.get(drawing[0]);
    const draft = drawn?.slideId === state.slideId ? drawn.stroke : null;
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

/** strokes on the slide (or being drawn) that we should ask for, and from
 * which point */
const getMissing = (session: Session) => {
  const now = performance.now();
  const missing: [num: number, from: number][] = [];
  for (const [num, count] of [
    ...(session.sync?.ink ?? []),
    ...(session.drawing ? [session.drawing] : []),
  ]) {
    const known = getCount(session, num);
    if (known < count && (session.asked.get(num) ?? -Infinity) <= now) {
      missing.push([num, known]);
    }
  }
  return missing;
};

/** @returns whether there was something new in it */
const addPart = (session: Session, part: InkPart) => {
  const { num, from, points, pressures, pointTimes, head } = part;
  const end = from + points.length;
  const [drawingNum, drawingCount] = session.drawing ?? [-1, 0];
  if (num > (session.sync?.done ?? -1) && num >= drawingNum) {
    session.drawing = [
      num,
      num === drawingNum ? Math.max(end, drawingCount) : end,
    ];
  }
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
    sum: null,
  });
  if (session.asked.has(num)) {
    // what we asked for is arriving, however slowly
    const retryAt = performance.now() + WANT_RETRY;
    session.asked.forEach((_, asked) => session.asked.set(asked, retryAt));
    const expected =
      session.drawing?.[0] === num
        ? session.drawing[1]
        : session.sync?.ink.find(([listed]) => listed === num)?.[1] ?? 0;
    if (getCount(session, num) >= expected) {
      session.asked.delete(num);
    }
  }
  return true;
};

/**
 * Of everything that's sent of a stroke, to notice lost or mixed-up points. It
 * doesn't stop a forger, who can send a `sync` with any checksum as well.
 */
const getChecksum = ({ element, start, pointTimes }: InkStroke) => {
  const { points, pressures, ...head } = element;
  const json = JSON.stringify([head, start, points, pressures, pointTimes]);
  let sum = 0;
  for (let i = 0; i < json.length; i++) {
    sum = (Math.imul(sum, 31) + json.charCodeAt(i)) | 0;
  }
  return sum;
};

// what others send could be anything

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const isState = (state: Omit<PresentationState, "strokes">) =>
  isObject(state) &&
  typeof state.sessionId === "string" &&
  typeof state.slideId === "string" &&
  [state.slideNumber, state.slideCount, state.token].every(Number.isFinite) &&
  [state.play, state.finished, state.replay].every(
    (value) => typeof value === "boolean",
  );

const isSync = (sync: InkSync) =>
  isObject(sync) &&
  isCount(sync.seq) &&
  (sync.done === -1 || isCount(sync.done)) &&
  Array.isArray(sync.ink) &&
  sync.ink.every(
    (entry) =>
      Array.isArray(entry) &&
      entry.length === 3 &&
      isCount(entry[0]) &&
      isCount(entry[1]) &&
      Number.isSafeInteger(entry[2]),
  ) &&
  (sync.drawing === null ||
    (Array.isArray(sync.drawing) &&
      sync.drawing.length === 2 &&
      sync.drawing.every(isCount)));

const arePoints = (
  points: InkPart["points"],
  pressures: InkPart["pressures"],
  pointTimes: InkPart["pointTimes"],
) =>
  Array.isArray(points) &&
  Array.isArray(pressures) &&
  Array.isArray(pointTimes) &&
  points.length > 0 &&
  points.length === pointTimes.length &&
  // (none if they're simulated)
  (!pressures.length || pressures.length === points.length) &&
  points.every(
    (point) =>
      Array.isArray(point) &&
      point.length === 2 &&
      point.every(Number.isFinite),
  ) &&
  pressures.every(Number.isFinite) &&
  pointTimes.every(Number.isFinite);

const isHead = (
  element: NonNullable<InkPart["head"]>["element"],
  start: number,
) =>
  isObject(element) &&
  element.type === "freedraw" &&
  typeof element.id === "string" &&
  typeof element.strokeColor === "string" &&
  [element.x, element.y, element.strokeWidth, start].every(Number.isFinite);

const isPart = (part: InkPart) =>
  isObject(part) &&
  isCount(part.num) &&
  isCount(part.from) &&
  arePoints(part.points, part.pressures, part.pointTimes) &&
  (part.head === undefined ||
    (part.from === 0 &&
      isObject(part.head) &&
      typeof part.head.slideId === "string" &&
      isHead(part.head.element, part.head.start)));

const isStroke = (stroke: InkStroke) =>
  isObject(stroke) &&
  isHead(stroke.element, stroke.start) &&
  arePoints(stroke.element.points, stroke.element.pressures, stroke.pointTimes);
