import type { AnnotationClass } from "../../types/api";
import type { ShapeStyle } from "./shapePainting";
import type { LayerShape } from "./ShapeLayer";

export const UNCLASSED_COLOR = "#94a3b8";

export function colorByClass(classes: AnnotationClass[], fallback = UNCLASSED_COLOR): (classId: number | null) => string {
  const colors = new Map<number | null, string>(classes.map((c) => [c.id, c.color_hex]));
  return (classId) => colors.get(classId) ?? fallback;
}

/** An annotation's look on the whole slide: the same as ShapeLayer gives it as SVG. */
export function annotationStyle(shape: LayerShape, color: string): ShapeStyle {
  const dash = shape.type === "freehand" || shape.type === "freehand_line" ? [4, 2] : shape.unsure ? [3, 3] : undefined;
  return { color, fillOpacity: shape.excluded ? 0.024 : 0.25, strokeOpacity: shape.excluded ? 0.4 : 1, dash };
}
