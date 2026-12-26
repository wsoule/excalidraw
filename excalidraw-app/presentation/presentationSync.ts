import type { InkStroke } from "./inkStrokes";

/**
 * Presenting to the people in a live-collaboration room: the presenter
 * broadcasts what they're showing (over the room's end-to-end encrypted
 * socket), and everyone else renders the same slides from their own copy of
 * the scene.
 */

export type PresentationState = {
  /** a presentation session (changes when presenting starts again) */
  sessionId: string;
  slideId: string;
  slideNumber: number;
  slideCount: number;
  /** replay the drawing on this visit of the slide */
  play: boolean;
  /** changes whenever the slide is (re)entered or replayed */
  token: number;
  /** the presenter finished this visit's replay early */
  finished: boolean;
  /** replay is on (for the presenter, and for the slide) */
  replay: boolean;
  /** finished ink on this slide */
  strokes: readonly InkStroke[];
};

/** a point in slide coordinates (frame-local) */
export type SlidePoint = readonly [number, number];

/** the ink on the slide, as of a state (see `inkStream.ts`) */
export type InkSync = {
  /** later ones have higher numbers */
  seq: number;
  /**
   * finished strokes on the slide: their numbers, how many points they have,
   * and a checksum
   */
  ink: [num: number, count: number, sum: number][];
  /** the stroke being drawn, and how many points were sent */
  drawing: [num: number, count: number] | null;
  /** strokes up to this number aren't being drawn anymore */
  done: number;
  /** the presenter wants to know who understands this */
  ask: boolean;
};

/** some of a stroke's points, starting with number `from` */
export type InkPart = {
  num: number;
  from: number;
  points: InkStroke["element"]["points"];
  pressures: InkStroke["element"]["pressures"];
  pointTimes: InkStroke["pointTimes"];
  /** the rest of the stroke (with the first points) */
  head?: {
    slideId: string;
    element: Omit<InkStroke["element"], "points" | "pressures">;
    start: InkStroke["start"];
  };
};

export type PresentationMessage =
  /** a state without the strokes */
  | {
      kind: "sync";
      state: Omit<PresentationState, "strokes">;
      sync: InkSync;
    }
  | { kind: "ink"; sessionId: string; parts: InkPart[] }
  /** from viewers: strokes they lack points of, and from which point */
  | { kind: "want"; sessionId: string; ink: [num: number, from: number][] }
  /** (with `sync` unless it's from an older version) */
  | { kind: "state"; state: PresentationState; sync?: InkSync }
  /** ink being drawn */
  | { kind: "draft"; sessionId: string; stroke: InkStroke | null }
  | {
      kind: "laser";
      sessionId: string;
      /** a trail's next point, or `null` when the pointer is lifted */
      point: SlidePoint | null;
    }
  | { kind: "end"; sessionId: string };

export type RemotePresentationMessage = PresentationMessage & {
  socketId: string;
  username: string;
};

type Sender = (
  message: PresentationMessage,
  volatile: boolean,
  to?: string,
) => void;
type Listener = (message: RemotePresentationMessage) => void;

let sender: Sender | null = null;
const listeners = new Set<Listener>();

/** set by the collaboration session while connected */
export const setPresentationSender = (nextSender: Sender | null) => {
  sender = nextSender;
};

export const canBroadcastPresentation = () => !!sender;

/**
 * @param volatile may be dropped (frequent updates that the next one
 *   supersedes)
 * @param to socket id, if it's for one person only
 */
export const broadcastPresentation = (
  message: PresentationMessage,
  volatile = false,
  to?: string,
) => {
  sender?.(message, volatile, to);
};

export const receivePresentationMessage = (
  message: RemotePresentationMessage,
) => {
  listeners.forEach((listener) => listener(message));
};

export const onPresentationMessage = (listener: Listener) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** the presenter repeats the state at least this often (for late joiners) */
export const PRESENTATION_HEARTBEAT = 2_000;
/** stop following when the presenter has been silent for this long */
export const PRESENTATION_TIMEOUT = 8_000;
