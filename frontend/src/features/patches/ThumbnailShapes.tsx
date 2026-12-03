import { memo } from "react";
import { circleGeometry, isLineShape } from "../../utils/shapes";
import { level0ToLocal, type PatchFrame } from "../../utils/slideProjection";
import type { BoxedAnnotation } from "../../utils/boxedAnnotations";

const FALLBACK = "#ef4444";

/**
 * The annotations that reach one patch, drawn read-only over its thumbnail, as the Overview shows them.
 * Laid out like the thumbnail (`object-cover`), so the shapes stay on the tissue they mark.
 */
export const ThumbnailShapes = memo(function ThumbnailShapes({
  frame,
  annotations,
  colors,
}: {
  frame: PatchFrame;
  annotations: BoxedAnnotation[];
  colors: Map<number, string>;
}) {
  const right = frame.x + frame.width_l0;
  const bottom = frame.y + frame.height_l0;
  const shapes = annotations.filter((a) => !(a.box.maxX < frame.x || a.box.minX > right || a.box.maxY < frame.y || a.box.minY > bottom));
  if (shapes.length === 0) return null;
  const pointRadius = Math.max(frame.width, frame.height) / 60;

  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none"
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden
    >
      {shapes.map((a, i) => {
        const color = (a.classId != null && colors.get(a.classId)) || FALLBACK;
        const local = a.points.map((p) => level0ToLocal(frame, p));
        const stroke = { stroke: color, strokeWidth: 1.5, vectorEffect: "non-scaling-stroke" as const };
        if (a.type === "point") return <circle key={i} cx={local[0][0]} cy={local[0][1]} r={pointRadius} fill={color} stroke="white" strokeWidth={1} vectorEffect="non-scaling-stroke" />;
        if (isLineShape(a.type)) return <polyline key={i} points={local.map((p) => p.join(",")).join(" ")} fill="none" {...stroke} />;
        if (a.type === "circle" && local.length >= 2) {
          const { cx, cy, r } = circleGeometry(local);
          return <circle key={i} cx={cx} cy={cy} r={r} fill={color} fillOpacity={0.15} {...stroke} />;
        }
        return <polygon key={i} points={local.map((p) => p.join(",")).join(" ")} fill={color} fillOpacity={0.15} {...stroke} />;
      })}
    </svg>
  );
});
