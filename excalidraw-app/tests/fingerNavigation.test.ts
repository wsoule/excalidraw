import { FingerNavigation } from "../presentation/fingerNavigation";

const at = (clientX: number, clientY = 100, pointerId = 1) => ({
  pointerId,
  clientX,
  clientY,
});

describe("changing slides with a finger", () => {
  const right = window.innerWidth - 10;

  const gesture = (
    from: ReturnType<typeof at>,
    to: ReturnType<typeof at>,
    duration = 100,
  ) => {
    const fingers = new FingerNavigation();
    fingers.fingerDown(from, 0);
    return fingers.fingerUp(to, duration);
  };

  it("taps the sides and swipes", () => {
    expect(gesture(at(right), at(right))).toBe("next");
    expect(gesture(at(10), at(10))).toBe("prev");
    expect(gesture(at(300), at(200))).toBe("next");
    expect(gesture(at(200), at(300))).toBe("prev");
  });

  it("ignores a resting or sliding palm", () => {
    expect(gesture(at(right), at(right), 2000)).toBe(null);
    expect(gesture(at(right), at(right, 140))).toBe(null);
  });

  it("ignores a palm that lands before, with or right after the pen", () => {
    const fingers = new FingerNavigation();
    fingers.fingerDown(at(right), 0);
    fingers.penUsed(100);
    expect(fingers.fingerUp(at(right), 200)).toBe(null);
    fingers.fingerDown(at(right), 600);
    expect(fingers.fingerUp(at(right), 700)).toBe(null);
    fingers.fingerDown(at(right), 1500);
    expect(fingers.fingerUp(at(right), 1600)).toBe("next");
  });

  it("ignores more than one finger", () => {
    const fingers = new FingerNavigation();
    fingers.fingerDown(at(right, 100, 1), 0);
    fingers.fingerDown(at(right, 200, 2), 10);
    expect(fingers.fingerUp(at(right, 200, 2), 50)).toBe(null);
    expect(fingers.fingerUp(at(right, 100, 1), 60)).toBe(null);
  });
});
