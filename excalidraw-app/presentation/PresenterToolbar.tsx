import { INK_COLORS } from "./inkStrokes";
import { formatDuration } from "./presentationRecording";

export type PresenterTool = "pen" | "laser";

const Icon = ({ children }: { children: React.ReactNode }) => (
  <svg
    viewBox="0 0 24 24"
    width="22"
    height="22"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const icons = {
  prev: (
    <Icon>
      <path d="M15 5l-7 7 7 7" />
    </Icon>
  ),
  next: (
    <Icon>
      <path d="M9 5l7 7-7 7" />
    </Icon>
  ),
  close: (
    <Icon>
      <path d="M6 6l12 12M18 6L6 18" />
    </Icon>
  ),
  grid: (
    <Icon>
      <path d="M4 5h6v5H4zM14 5h6v5h-6zM4 14h6v5H4zM14 14h6v5h-6z" />
    </Icon>
  ),
  move: (
    <Icon>
      <path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3" />
    </Icon>
  ),
  pen: (
    <Icon>
      <path d="M4 20l1-4L16 5l3 3L8 19zM14 7l3 3" />
    </Icon>
  ),
  laser: (
    <Icon>
      <circle cx="12" cy="12" r="3" fill="currentColor" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
    </Icon>
  ),
  undo: (
    <Icon>
      <path d="M8 5L4 9l4 4M4 9h10a5 5 0 010 10h-3" />
    </Icon>
  ),
  more: (
    <Icon>
      <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3.5" />
    </Icon>
  ),
};

/** The presenter's controls: moving around, one tool, and a menu. */
export const PresenterToolbar = (props: {
  index: number;
  count: number;
  onPrev: () => void;
  onNext: () => void;
  onOverview: () => void;
  onExit: () => void;

  tool: PresenterTool | null;
  onTool: (tool: PresenterTool) => void;
  /** things on the slide can be dragged */
  moving: boolean;
  onMove: () => void;

  inkColor: string;
  onInkColor: (color: string) => void;
  hasInk: boolean;
  onUndo: () => void;
  onClear: () => void;
  onKeep: () => void;

  menuOpen: boolean;
  onMenu: (open: boolean) => void;
  canReplay: boolean;
  onReplay: () => void;
  animate: boolean;
  onAnimate: () => void;
  onClean: () => void;
  onSync: () => void;
  /** ms, or null when not recording */
  recordingTime: number | null;
  onRecord: () => void;
  /** null when it can't (or needn't) be entered */
  onFullscreen: (() => void) | null;
}) => {
  const menuItem = (
    label: string,
    hint: string,
    onSelect: () => void,
    opts: { disabled?: boolean; checked?: boolean; keepOpen?: boolean } = {},
  ) => (
    <button
      type="button"
      role={opts.checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={opts.checked}
      disabled={opts.disabled}
      onClick={() => {
        if (!opts.keepOpen) {
          props.onMenu(false);
        }
        onSelect();
      }}
    >
      <span>
        {label}
        <small>{hint}</small>
      </span>
      {opts.checked !== undefined && (
        <b aria-hidden="true">{opts.checked ? "On" : "Off"}</b>
      )}
    </button>
  );

  return (
    <>
      {props.menuOpen && (
        <>
          <div
            className="presentation-mode__backdrop"
            onClick={() => props.onMenu(false)}
          />
          <div className="presentation-mode__menu" role="menu">
            {menuItem(
              "Animate drawings",
              "Slides draw themselves as you made them",
              props.onAnimate,
              { checked: props.animate, keepOpen: true },
            )}
            {menuItem("Replay this slide", "Draw it again", props.onReplay, {
              disabled: !props.canReplay,
            })}
            {menuItem(
              "Hide controls",
              "Double-tap the top-right corner to bring them back",
              props.onClean,
            )}
            {menuItem(
              props.recordingTime === null ? "Record" : "Stop recording",
              "Export it as a video afterwards",
              props.onRecord,
            )}
            {menuItem(
              "Sync flash",
              "Flash and chirp, to line up a camera recording",
              props.onSync,
            )}
            {props.onFullscreen &&
              menuItem("Fullscreen", "Fill the screen", props.onFullscreen)}
          </div>
        </>
      )}

      <div className="presentation-mode__bar">
        <button
          type="button"
          className="presentation-mode__exit"
          onClick={props.onExit}
          aria-label="Exit presentation"
          title="Exit (Esc)"
        >
          {icons.close}
        </button>
        <span className="presentation-mode__divider" />

        <button
          type="button"
          onClick={props.onPrev}
          disabled={props.index === 0}
          aria-label="Previous slide"
          title="Previous (←)"
        >
          {icons.prev}
        </button>
        <button
          type="button"
          className="presentation-mode__counter"
          onClick={props.onOverview}
          aria-label={`Slide ${props.index + 1} of ${
            props.count
          }. Show all slides`}
          title="All slides (G)"
        >
          {icons.grid}
          <span>
            {props.index + 1} / {props.count}
          </span>
        </button>
        <button
          type="button"
          onClick={props.onNext}
          disabled={props.index === props.count - 1}
          aria-label="Next slide"
          title="Next (→ / Space)"
        >
          {icons.next}
        </button>
        <span className="presentation-mode__divider" />

        <button
          type="button"
          className="presentation-mode__tool"
          onClick={props.onMove}
          aria-pressed={props.moving && !props.tool}
          title="Drag things on this slide (M)"
        >
          {icons.move}
          <span>Move</span>
        </button>
        <button
          type="button"
          className="presentation-mode__tool"
          onClick={() => props.onTool("pen")}
          aria-pressed={props.tool === "pen"}
          title="Draw on the slide (D)"
        >
          {icons.pen}
          <span>Pen</span>
        </button>
        <button
          type="button"
          className="presentation-mode__tool"
          onClick={() => props.onTool("laser")}
          aria-pressed={props.tool === "laser"}
          title="Laser pointer (L)"
        >
          {icons.laser}
          <span>Laser</span>
        </button>

        {(props.tool === "pen" || props.hasInk) && (
          <span className="presentation-mode__ink-tools">
            {INK_COLORS.map(({ name, color }) => (
              <button
                key={color}
                type="button"
                className="presentation-mode__color"
                aria-label={`${name} ink`}
                aria-pressed={props.inkColor === color}
                title={name}
                onClick={() => props.onInkColor(color)}
              >
                <i style={{ background: color }} />
              </button>
            ))}
            <button
              type="button"
              disabled={!props.hasInk}
              onClick={props.onUndo}
              aria-label="Undo ink"
              title="Undo (Ctrl+Z)"
            >
              {icons.undo}
            </button>
            <button
              type="button"
              className="presentation-mode__pill"
              disabled={!props.hasInk}
              onClick={props.onClear}
              title="Remove this slide's new ink (E)"
            >
              Clear
            </button>
            <button
              type="button"
              className="presentation-mode__pill"
              disabled={!props.hasInk}
              onClick={props.onKeep}
              title="Save this slide's ink into the drawing (K)"
            >
              Keep
            </button>
          </span>
        )}
        <span className="presentation-mode__divider" />

        {props.recordingTime !== null && (
          <button
            type="button"
            className="presentation-mode__pill presentation-mode__record"
            onClick={props.onRecord}
            aria-label="Stop recording"
            title="Stop recording (Shift+R)"
          >
            ■ {formatDuration(props.recordingTime)}
          </button>
        )}
        <button
          type="button"
          onClick={() => props.onMenu(!props.menuOpen)}
          aria-label="More"
          aria-haspopup="menu"
          aria-expanded={props.menuOpen}
          title="More"
        >
          {icons.more}
        </button>
      </div>
    </>
  );
};

/** Every slide at a glance; tap one to go there. */
export const SlideOverview = ({
  slides,
  urls,
  index,
  onSelect,
  onClose,
}: {
  slides: readonly { id: string; name: string | null }[];
  urls: readonly (string | null)[];
  index: number;
  onSelect: (index: number) => void;
  onClose: () => void;
}) => (
  <div
    className="presentation-mode__overview"
    data-presenter-ui
    role="dialog"
    aria-label="All slides"
    onPointerDown={(event) => event.stopPropagation()}
    onPointerMove={(event) => event.stopPropagation()}
    onPointerUp={(event) => event.stopPropagation()}
    onClick={(event) => event.target === event.currentTarget && onClose()}
  >
    <button
      type="button"
      className="presentation-mode__overview-close"
      onClick={onClose}
      aria-label="Close"
    >
      {icons.close}
    </button>
    <div className="presentation-mode__grid">
      {slides.map((slide, slideIndex) => (
        <button
          // a slide can be shown more than once
          key={`${slide.id}:${slideIndex}`}
          type="button"
          aria-current={slideIndex === index}
          ref={
            slideIndex === index
              ? (node) => node?.scrollIntoView({ block: "center" })
              : undefined
          }
          onClick={() => onSelect(slideIndex)}
        >
          <span className="presentation-mode__thumb">
            {urls[slideIndex] && (
              <img src={urls[slideIndex]!} alt="" draggable={false} />
            )}
          </span>
          <span className="presentation-mode__thumb-label">
            {slideIndex + 1}. {slide.name || "Untitled"}
          </span>
        </button>
      ))}
    </div>
  </div>
);
