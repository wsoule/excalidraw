import { API } from "@excalidraw/excalidraw/tests/helpers/api";

import {
  clampMove,
  getDraggables,
  pickDraggable,
} from "../presentation/liveDrag";

const rect = (
  id: string,
  [x, y, width, height]: number[],
  props: Record<string, unknown> = {},
) =>
  API.createElement({
    type: "rectangle",
    id,
    x,
    y,
    width,
    height,
    frameId: "slide",
    ...props,
  });

describe("dragging on live slides", () => {
  it("moves groups as one, and leaves out locked and other slides' things", () => {
    const draggables = getDraggables(
      [
        rect("a", [0, 0, 10, 10], { groupIds: ["tank"] }),
        rect("b", [40, 40, 10, 10], { groupIds: ["tank"] }),
        rect("axis", [0, 0, 100, 1], { locked: true }),
        rect("elsewhere", [0, 0, 10, 10], { frameId: "other" }),
      ],
      "slide",
    );
    expect(draggables.map(({ ids }) => [...ids])).toEqual([["a", "b"]]);
    expect(draggables[0].bounds).toEqual([0, 0, 50, 50]);
  });

  it("grabs a thing by its empty middle, the smallest first", () => {
    const draggables = getDraggables(
      [rect("small", [40, 40, 20, 20]), rect("big", [0, 0, 100, 100])],
      "slide",
    );
    const pick = (x: number, y: number) => {
      const picked = pickDraggable(draggables, { x, y }, 16);
      return picked && [...picked.ids][0];
    };
    expect(pick(50, 50)).toBe("small");
    expect(pick(10, 10)).toBe("big");
    // near misses count, far ones don't
    expect(pick(110, 50)).toBe("big");
    expect(pick(130, 50)).toBe(null);
  });

  it("keeps things on the slide", () => {
    const frame = { x: 0, y: 0, width: 100, height: 100 };
    expect(clampMove([10, 10, 30, 30], frame, { x: 500, y: -500 })).toEqual({
      x: 80,
      y: -20,
    });
    expect(clampMove([10, 10, 30, 30], frame, { x: 5, y: 5 })).toEqual({
      x: 5,
      y: 5,
    });
  });
});
