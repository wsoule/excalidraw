import { vi } from "vitest";

import { installPalmGuard } from "../palmGuard";

describe("palm guard", () => {
  let canvas: HTMLCanvasElement;
  let seen: string[];
  let uninstall: () => void;

  const fire = (type: string, pointerType: string, pointerId: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { pointerType, pointerId });
    canvas.dispatchEvent(event);
  };

  beforeEach(() => {
    // jsdom doesn't have it
    vi.stubGlobal(
      "PointerEvent",
      class extends Event {
        constructor(type: string, init: PointerEventInit) {
          super(type, init);
          Object.assign(this, {
            pointerId: init.pointerId,
            pointerType: init.pointerType,
          });
        }
      },
    );
    const events: string[] = [];
    seen = events;
    canvas = document.createElement("canvas");
    document.body.append(canvas);
    for (const type of [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
    ]) {
      canvas.addEventListener(type, (event) =>
        events.push(`${type} ${(event as PointerEvent).pointerId}`),
      );
    }
    uninstall = installPalmGuard();
  });

  afterEach(() => {
    uninstall();
    vi.unstubAllGlobals();
    canvas.remove();
  });

  it("ends a resting palm's touch when the pen lands", () => {
    fire("pointerdown", "touch", 1);
    fire("pointerdown", "pen", 2);
    fire("pointermove", "touch", 1);
    fire("pointerup", "touch", 1);
    fire("pointerup", "pen", 2);
    expect(seen).toEqual([
      "pointerdown 1",
      "pointercancel 1",
      "pointerdown 2",
      "pointerup 2",
    ]);
  });

  it("hides a palm that lands while drawing", () => {
    fire("pointerdown", "pen", 2);
    fire("pointerdown", "touch", 1);
    fire("pointerup", "touch", 1);
    fire("pointermove", "pen", 2);
    fire("pointerup", "pen", 2);
    expect(seen).toEqual(["pointerdown 2", "pointermove 2", "pointerup 2"]);
  });

  it("leaves touches alone without a pen", () => {
    fire("pointerdown", "touch", 1);
    fire("pointerdown", "touch", 3);
    fire("pointerup", "touch", 1);
    fire("pointerup", "touch", 3);
    expect(seen).toHaveLength(4);
  });
});
