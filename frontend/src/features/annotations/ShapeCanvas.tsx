import OpenSeadragon from "openseadragon";
import { useContext, useEffect, useRef } from "react";
import type { GeometryType } from "../../types/api";
import type { Point } from "../../utils/coordinates";
import { simplifyPoints } from "../../utils/displayPoints";
import { circleGeometry, isLineShape } from "../../utils/shapes";
import type { Box, MarkerSet } from "../../utils/viewCulling";
import { ViewerContext } from "../viewer/viewerContext";
import type { PaintItem, PaintJob, ShapeStyle } from "./shapePainting";

interface Paintable {
  id: number;
  type: GeometryType;
  points: Point[];
}

interface Props<T extends Paintable> {
  /** The part of the slide to paint (more than is on screen, so a pan has something to show), and at what scale. */
  box: Box | null;
  scale: number;
  shapes: T[];
  /** Must keep its identity while nothing about the look changes: a new one repaints everything. */
  styleOf: (shape: T) => ShapeStyle;
  markers?: MarkerSet[];
  markerSize?: number;
  markerColor?: (classId: number | null) => string;
}

const MAX_PIXELS = 16_000_000; // 64 MB; a larger view (4K, high density) is painted a little coarser

/**
 * Shapes painted into a picture a little larger than the screen, which is moved and scaled with the slide.
 *
 * As SVG, the browser repaints every outline on every frame of a pan, on the graphics card. A thousand
 * translucent outlines took hundreds of milliseconds a frame, and could hang the card long enough for Chrome
 * to reset it (the page goes black). The picture is painted once per view, in the background; moving it
 * costs next to nothing.
 */
export function ShapeCanvas<T extends Paintable>({ box, scale, shapes, styleOf, markers, markerSize = 0, markerColor }: Props<T>) {
  const viewer = useContext(ViewerContext);
  const layer = useRef<Layer | null>(null);

  useEffect(() => {
    if (!viewer) return;
    const canvas = document.createElement("canvas");
    canvas.dataset.layer = "shapes";
    canvas.width = canvas.height = 0;
    canvas.style.cssText = "position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none;will-change:transform";
    // Under the SVG overlay, which holds what is being drawn or edited.
    viewer.canvas.insertBefore(canvas, viewer.overlaysContainer);
    const worker = new Worker(new URL("./shapePainter.worker.ts", import.meta.url), { type: "module" });
    const own: Layer = { canvas, box: null, worker, busy: null, waiting: null };
    worker.onmessage = ({ data }: MessageEvent<{ id: number; picture: ImageBitmap | null }>) => {
      const done = own.busy;
      own.busy = null;
      if (own.waiting) send(own, own.waiting);
      own.waiting = null;
      if (!done || !data.picture) return;
      // The last picture stays up until this moment, so nothing blinks while the next one is painted.
      canvas.width = data.picture.width;
      canvas.height = data.picture.height;
      canvas.getContext("bitmaprenderer")?.transferFromImageBitmap(data.picture);
      own.box = done.box;
      place(viewer, own);
    };
    // A picture that failed must not hold up the ones after it.
    worker.onerror = () => {
      own.busy = null;
      if (own.waiting) send(own, own.waiting);
      own.waiting = null;
    };
    const follow = () => place(viewer, own);
    for (const event of FOLLOW) viewer.addHandler(event, follow);
    layer.current = own;
    return () => {
      for (const event of FOLLOW) viewer.removeHandler(event, follow);
      worker.terminate();
      canvas.remove();
      layer.current = null;
    };
  }, [viewer]);

  useEffect(() => {
    const own = layer.current;
    if (!own || !box) return;
    const request = { box, job: makeJob(box, scale, shapes, styleOf, markers ?? [], markerSize, markerColor) };
    // One picture at a time, and only the latest of those asked for meanwhile.
    if (own.busy) own.waiting = request;
    else send(own, request);
  }, [viewer, box, scale, shapes, styleOf, markers, markerSize, markerColor]);

  return null;
}

const FOLLOW = ["animation", "update-viewport", "resize"] as const;

interface Request {
  box: Box;
  job: PaintJob;
}

interface Layer {
  canvas: HTMLCanvasElement;
  /** The part of the slide the picture on screen shows. */
  box: Box | null;
  worker: Worker;
  busy: Request | null;
  waiting: Request | null;
}

function send(layer: Layer, request: Request) {
  layer.busy = request;
  layer.worker.postMessage(request.job, [request.job.coords.buffer]);
}

/** Put a painted picture where its part of the slide is right now (mid-animation included). */
function place(viewer: OpenSeadragon.Viewer, { canvas, box }: Layer) {
  if (!box || viewer.world.getItemCount() === 0 || canvas.width === 0) return;
  const a = viewer.viewport.imageToViewerElementCoordinates(new OpenSeadragon.Point(box.x0, box.y0));
  const b = viewer.viewport.imageToViewerElementCoordinates(new OpenSeadragon.Point(box.x1, box.y1));
  canvas.style.transform = `matrix(${(b.x - a.x) / canvas.width},0,0,${(b.y - a.y) / canvas.height},${a.x},${a.y})`;
}

let lastJob = 0;

function makeJob<T extends Paintable>(
  box: Box,
  scale: number,
  shapes: T[],
  styleOf: (shape: T) => ShapeStyle,
  markers: MarkerSet[],
  markerSize: number,
  markerColor?: (classId: number | null) => string,
): PaintJob {
  const width = (box.x1 - box.x0) * scale;
  const height = (box.y1 - box.y0) * scale;
  const xy: number[] = [];
  const add = (points: Point[]) => {
    for (const [x, y] of points) xy.push((x - box.x0) * scale, (y - box.y0) * scale);
  };
  const dots = markers.map((set) => {
    const from = xy.length;
    for (let i = 0; i < set.points.length; i += 2) xy.push((set.points[i] - box.x0) * scale, (set.points[i + 1] - box.y0) * scale);
    return { color: markerColor?.(set.classId) ?? "#94a3b8", from, to: xy.length };
  });
  const items: PaintItem[] = [];
  for (const shape of shapes) {
    const { type, points } = shape;
    if (points.length === 0) continue;
    const from = xy.length;
    if (type === "circle") {
      const { cx, cy, r } = circleGeometry(points);
      add([[cx, cy]]);
      xy.push(r * scale, r * scale);
    } else {
      add(simplifyPoints(points, 0.75 / scale)); // detail under a screen pixel is left out
    }
    const kind = type === "point" || type === "circle" ? type : isLineShape(type) ? "line" : "area";
    items.push({ kind, style: styleOf(shape), from, to: xy.length });
  }
  return {
    id: ++lastJob,
    width,
    height,
    density: Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / Math.max(1, width * height))),
    coords: Float32Array.from(xy),
    items,
    dots,
    dotSide: markerSize * scale,
  };
}
