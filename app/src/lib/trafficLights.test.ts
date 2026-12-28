import { describe, expect, test } from "vitest";
import { trafficLights } from "./trafficLights";

describe("trafficLights", () => {
  test("at the default strip (40pt, no zoom) they sit where the window always put them", () => {
    expect(trafficLights(1, 1)).toEqual({ x: 16, y: 25, room: 88 });
  });

  test("a taller strip moves them down to stay centred, and a little further in", () => {
    const zoomed = trafficLights(1, 1.8); // 180%, the most
    expect(zoomed.y).toBeCloseTo(41, 3);
    expect(zoomed.x).toBeGreaterThan(16);
    // A larger interface makes the strip taller too.
    expect(trafficLights(22 / 13, 1).y).toBeCloseTo(38.846, 3);
  });

  test("a strip shrunk by zooming out keeps them in, and leaves them room", () => {
    const small = trafficLights(1, 0.6); // 60%, the least
    expect(small.y).toBeGreaterThanOrEqual(0);
    expect(small.x).toBe(16);
    // The room is in CSS px, which zooming out shrinks: still wide enough for them.
    expect(small.room * 0.6).toBeGreaterThanOrEqual(small.x + 60);
    expect(trafficLights(24 / 13, 0.6).room * 0.6).toBeGreaterThanOrEqual(trafficLights(24 / 13, 0.6).x + 60);
  });
});
