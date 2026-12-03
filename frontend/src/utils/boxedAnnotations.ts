import type { GeometryAnnotation, GeometryType } from "../types/api";
import type { Point } from "./coordinates";
import { shapeBounds, type Bounds } from "./shapes";

/** A slide's annotation with its Level-0 box worked out once, so each thumbnail can pick its own quickly. */
export interface BoxedAnnotation {
  type: GeometryType;
  points: Point[];
  classId: number | null;
  box: Bounds;
}

/** Every annotation of a slide (drawn in a patch or on the whole slide), ready for `ThumbnailShapes`. */
export function boxAnnotations(annotations: GeometryAnnotation[]): BoxedAnnotation[] {
  const out: BoxedAnnotation[] = [];
  for (const a of annotations) {
    const points = a.coordinates_level0 as Point[];
    if (points.length === 0) continue;
    out.push({ type: a.type, points, classId: a.class_id, box: shapeBounds(a.type, points) });
  }
  return out;
}
