import { useEffect, useMemo, useState } from "react";
import { cullShapes, indexShapes, type Box, type CullableShape } from "../../utils/viewCulling";

/** How far past the screen shapes are prepared, as a share of its size, so a small pan needs no new work. */
const PADDING = 0.5;
/** How much of that margin may be used up before the next area is prepared: ahead of need, not at the edge. */
const USE_UP = 0.6;
const RESCALE_AT = 1.5;
/** Once the zoom has rested this long, shapes are worked out for exactly that zoom, so they are sharp. */
const SETTLE_MS = 150;

const around = (view: Box, scale: number) => {
  const padX = (view.x1 - view.x0) * PADDING;
  const padY = (view.y1 - view.y0) * PADDING;
  return { box: { x0: view.x0 - padX, y0: view.y0 - padY, x1: view.x1 + padX, y1: view.y1 + padY }, scale };
};
/** `box` without the part of its margin that must stay in reserve. */
const shrink = (box: Box, view: Box): Box => {
  const keepX = (view.x1 - view.x0) * PADDING * (1 - USE_UP);
  const keepY = (view.y1 - view.y0) * PADDING * (1 - USE_UP);
  return { x0: box.x0 + keepX, y0: box.y0 + keepY, x1: box.x1 - keepX, y1: box.y1 - keepY };
};
const inside = (inner: Box, outer: Box) => inner.x0 >= outer.x0 && inner.y0 >= outer.y0 && inner.x1 <= outer.x1 && inner.y1 <= outer.y1;

/** The shapes to draw for the current view, and the area (`box`) and scale they were worked out for. The viewer reports every animation frame; this reworks them only
 * when the view leaves the padded area or the zoom changes noticeably. */
export function useViewCulling<T extends CullableShape>(shapes: T[], view: Box | null, scale: number, keepId: number | null) {
  const [region, setRegion] = useState<{ box: Box; scale: number } | null>(null);
  let current = region;
  if (view) {
    const ratio = region ? Math.max(scale / region.scale, region.scale / scale) : Infinity;
    if (!region || ratio > RESCALE_AT || !inside(view, shrink(region.box, view))) {
      current = around(view, scale);
      setRegion(current); // adjusting state to a prop, during render
    }
  }
  const resting = !view || !current || current.scale === scale;
  useEffect(() => {
    if (resting || !view) return;
    const timer = setTimeout(() => setRegion(around(view, scale)), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [resting, view, scale]);
  const indexed = useMemo(() => indexShapes(shapes), [shapes]);
  const culled = useMemo(() => cullShapes(indexed, current?.box ?? null, current?.scale ?? scale, keepId), [indexed, current, keepId]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...culled, box: current?.box ?? null, scale: current?.scale ?? scale };
}
