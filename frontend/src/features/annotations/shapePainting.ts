/** Painting shapes on a canvas, in the background (shapePainter.worker.ts). Everything here is in screen
 * pixels from the picture's top left corner, already simplified for the zoom it is painted for. */

/** How a shape is painted. Widths and dashes are in screen pixels. */
export interface ShapeStyle {
  color: string;
  fillOpacity: number;
  strokeOpacity?: number;
  strokeWidth?: number;
  dash?: number[];
  /** A dark line under the coloured one, so it stays visible on any tissue. */
  halo?: boolean;
  /** A small label at the shape's top left corner, where the shape is large enough to carry one. */
  tag?: string;
}

export interface PaintItem {
  /** "circle": the coordinates are its centre, then its radius twice. */
  kind: "point" | "line" | "area" | "circle";
  style: ShapeStyle;
  /** Where its x, y pairs are in `coords`: first index, and one past the last. */
  from: number;
  to: number;
}

export interface PaintJob {
  id: number;
  width: number;
  height: number;
  /** Canvas pixels per screen pixel. */
  density: number;
  coords: Float32Array;
  items: PaintItem[];
  dots: { color: string; from: number; to: number }[];
  dotSide: number;
}

const POINT_RADIUS = 6;
const TAG_MIN_PX = 28; // a smaller shape gets no tag: it would hide the shape itself

/** The picture of a job. `willReadFrequently` keeps it in memory, off the graphics card: a thousand large
 * translucent outlines can hang the card long enough for Chrome to reset it. */
export function paintJob(job: PaintJob): ImageBitmap | null {
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(job.width * job.density)), Math.max(1, Math.round(job.height * job.density)));
  const g = canvas.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  g.scale(job.density, job.density);
  g.lineJoin = "round";
  g.lineCap = "round";
  for (const { color, from, to } of job.dots) {
    g.fillStyle = color;
    for (let i = from; i < to; i += 2) g.fillRect(job.coords[i] - job.dotSide / 2, job.coords[i + 1] - job.dotSide / 2, job.dotSide, job.dotSide);
  }
  for (const item of job.items) paintItem(g, item, job.coords);
  return canvas.transferToImageBitmap();
}

function paintItem(g: OffscreenCanvasRenderingContext2D, { kind, style, from, to }: PaintItem, c: Float32Array) {
  g.beginPath();
  if (kind === "point") {
    g.arc(c[from], c[from + 1], POINT_RADIUS, 0, Math.PI * 2);
    g.globalAlpha = 1;
    g.fillStyle = style.color;
    g.fill();
    g.setLineDash([]);
    g.strokeStyle = "white";
    g.lineWidth = 1.5;
    g.stroke();
    return;
  }
  if (kind === "circle") {
    g.arc(c[from], c[from + 1], c[from + 2], 0, Math.PI * 2);
  } else {
    g.moveTo(c[from], c[from + 1]);
    for (let i = from + 2; i < to; i += 2) g.lineTo(c[i], c[i + 1]);
    if (kind === "area") g.closePath();
  }
  if (style.fillOpacity > 0 && kind !== "line") {
    g.globalAlpha = style.fillOpacity;
    g.fillStyle = style.color;
    g.fill();
  }
  const lineWidth = style.strokeWidth ?? 2;
  g.globalAlpha = style.strokeOpacity ?? 1;
  if (style.halo) {
    g.setLineDash([]);
    g.strokeStyle = "#0f172a";
    g.lineWidth = lineWidth + 1.5;
    g.stroke();
  }
  g.setLineDash(style.dash ?? []);
  g.strokeStyle = style.color;
  g.lineWidth = lineWidth;
  g.stroke();
  if (style.tag && kind === "area") paintTag(g, style.tag, c, from, to);
}

function paintTag(g: OffscreenCanvasRenderingContext2D, tag: string, c: Float32Array, from: number, to: number) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity;
  for (let i = from; i < to; i += 2) {
    x0 = Math.min(x0, c[i]);
    x1 = Math.max(x1, c[i]);
    y0 = Math.min(y0, c[i + 1]);
  }
  if (x1 - x0 < TAG_MIN_PX) return;
  g.globalAlpha = 1;
  g.fillStyle = "#0f172a";
  g.fillRect(x0, y0 - 16, tag.length * 7 + 8, 15);
  g.fillStyle = "#fff";
  g.font = "11px ui-monospace, monospace";
  g.fillText(tag, x0 + 4, y0 - 4.5);
}
