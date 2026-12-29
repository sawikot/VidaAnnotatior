import type { GeometryType } from "../types/api";
import { containsPoint } from "./brush";
import type { Point } from "./coordinates";
import { isAreaShape } from "./shapes";

const LINE_REACH_PX = 7;
const POINT_REACH_PX = 8;

function distanceToSegment([px, py]: Point, [ax, ay]: Point, [bx, by]: Point): number {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** The shape under the pointer, the one painted last (on top) first. `unit` is one screen pixel in the
 * shapes' units: lines and points can be picked from a few pixels away. */
export function pickShape<T extends { type: GeometryType; points: Point[] }>(shapes: T[], at: Point, unit: number): T | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const { type, points } = shapes[i];
    if (points.length === 0) continue;
    if (type === "point") {
      if (Math.hypot(points[0][0] - at[0], points[0][1] - at[1]) <= POINT_REACH_PX * unit) return shapes[i];
    } else if (isAreaShape(type)) {
      if (containsPoint(type, points, at)) return shapes[i];
    } else if (points.some((p, j) => j > 0 && distanceToSegment(at, points[j - 1], p) <= LINE_REACH_PX * unit)) {
      return shapes[i];
    }
  }
  return null;
}
