import { describe, expect, it } from "vitest";
import type { Point } from "./coordinates";
import { pickShape } from "./pick";

const square = (id: number, x: number, side: number) => ({
  id,
  type: "polygon" as const,
  points: [[x, 0], [x + side, 0], [x + side, side], [x, side]] as Point[],
});

describe("pickShape", () => {
  it("finds the shape under the pointer, the top one where they overlap", () => {
    const shapes = [square(1, 0, 100), square(2, 50, 100)];
    expect(pickShape(shapes, [20, 20], 1)?.id).toBe(1);
    expect(pickShape(shapes, [75, 20], 1)?.id).toBe(2);
    expect(pickShape(shapes, [300, 20], 1)).toBeNull();
  });

  it("picks lines and points from a few screen pixels away, whatever the zoom", () => {
    const line = { id: 3, type: "line" as const, points: [[0, 0], [100, 0]] as Point[] };
    const dot = { id: 4, type: "point" as const, points: [[500, 500]] as Point[] };
    expect(pickShape([line, dot], [50, 5], 1)?.id).toBe(3);
    expect(pickShape([line, dot], [50, 5], 0.1)).toBeNull();
    expect(pickShape([line, dot], [500, 560], 10)?.id).toBe(4);
  });
});
