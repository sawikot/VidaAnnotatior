import OpenSeadragon from "openseadragon";
import { useContext, useEffect, useMemo, useRef } from "react";
import type { Patch, SlideComment } from "../../types/api";
import type { Point } from "../../utils/coordinates";
import { level0ToLocal } from "../../utils/slideProjection";
import { ViewerContext } from "../viewer/viewerContext";
import { MARK_COLORS, markCell, markColor, marksOf, type Mark } from "./commentView";

const RADIUS = 11; // screen px

interface Props {
  comments: SlideComment[];
  /** Screen pixels per Level-0 pixel. */
  scale: number;
  activeId: number | null;
  /** Where a new pin is about to go. */
  draft: Point | null;
  /** Whether pressing a mark opens it (not while a shape is being drawn). */
  pressable: boolean;
  onOpen: (mark: Mark) => void;
  /** Filled in with a lookup of the mark at a Level-0 spot, for tools that take the press themselves. */
  markAt: React.MutableRefObject<(at: Point) => Mark | null>;
}

/**
 * The comments' marks on the whole slide. All on one canvas the size of the screen, a few circles a frame,
 * so that they cost nothing beside the slide itself; far apart enough to press, or grouped.
 */
export function CommentMarks({ comments, scale, activeId, draft, pressable, onOpen, markAt }: Props) {
  const viewer = useContext(ViewerContext);
  const cell = markCell(scale);
  const marks = useMemo(() => marksOf(comments, cell), [comments, cell]);
  const state = useRef({ marks, activeId, draft, pressable, onOpen });
  state.current = { marks, activeId, draft, pressable, onOpen };
  const paint = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!viewer) return;
    const canvas = document.createElement("canvas");
    canvas.dataset.layer = "comments";
    canvas.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none";
    viewer.canvas.appendChild(canvas);
    const toScreen = (x: number, y: number) => viewer.viewport.imageToViewerElementCoordinates(new OpenSeadragon.Point(x, y));

    /** Where a mark is drawn: a pin stands on its spot, the others are centred on theirs. */
    const centre = (mark: Mark) => {
      const at = toScreen(mark.x, mark.y);
      return isPin(mark.comments) ? { x: at.x, y: at.y - RADIUS * 1.6 } : { x: at.x, y: at.y };
    };
    const hit = (p: { x: number; y: number }): Mark | null => {
      let best: Mark | null = null;
      let nearest = RADIUS + 3;
      for (const mark of state.current.marks) {
        const c = centre(mark);
        const d = Math.hypot(c.x - p.x, c.y - p.y);
        if (d <= nearest) [best, nearest] = [mark, d];
      }
      return best;
    };
    markAt.current = ([x, y]) => (viewer.world.getItemCount() === 0 ? null : hit(toScreen(x, y)));

    paint.current = () => {
      const { marks: all, activeId: active, draft: newPin } = state.current;
      const { x: w, y: h } = viewer.viewport?.getContainerSize() ?? { x: 0, y: 0 };
      if (viewer.world.getItemCount() === 0) return;
      const seen = all.map((mark) => ({ mark, at: centre(mark) })).filter(({ at }) => at.x > -30 && at.y > -30 && at.x < w + 30 && at.y < h + 30);
      canvas.style.display = seen.length || newPin ? "block" : "none";
      if (!seen.length && !newPin) return;
      const density = window.devicePixelRatio || 1;
      const [cw, ch] = [Math.round(w * density), Math.round(h * density)];
      if (canvas.width !== cw || canvas.height !== ch) [canvas.width, canvas.height] = [cw, ch];
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(density, 0, 0, density, 0, 0);
      ctx.clearRect(0, 0, w, h);
      for (const { mark, at } of seen) {
        const on = mark.comments.some((c) => c.id === active);
        drawMark(ctx, at, markColor(mark.comments), isPin(mark.comments), mark.comments.length, on);
      }
      if (newPin) {
        const at = toScreen(newPin[0], newPin[1]);
        drawMark(ctx, { x: at.x, y: at.y - RADIUS * 1.6 }, MARK_COLORS.pin, true, 1, true);
      }
    };
    const follow = () => paint.current();
    const press = (event: OpenSeadragon.CanvasClickEvent) => {
      if (!event.quick || !state.current.pressable) return;
      const mark = hit(event.position);
      if (mark) state.current.onOpen(mark);
    };
    const hover = (e: PointerEvent) => {
      if (e.buttons) return;
      const box = viewer.canvas.getBoundingClientRect();
      const on = state.current.pressable && hit({ x: e.clientX - box.left, y: e.clientY - box.top }) !== null;
      viewer.canvas.classList.toggle("over-comment", on);
    };
    viewer.addHandler("update-viewport", follow); // with every frame of the slide
    viewer.addHandler("resize", follow);
    viewer.addHandler("canvas-click", press);
    viewer.canvas.addEventListener("pointermove", hover);
    canvas.addEventListener("contextrestored", follow);
    paint.current();
    return () => {
      viewer.removeHandler("update-viewport", follow);
      viewer.removeHandler("resize", follow);
      viewer.removeHandler("canvas-click", press);
      viewer.canvas?.removeEventListener("pointermove", hover);
      viewer.canvas?.classList.remove("over-comment");
      canvas.remove();
      paint.current = () => undefined;
      markAt.current = () => null;
    };
  }, [viewer, markAt]);

  useEffect(() => paint.current(), [viewer, marks, activeId, draft]);
  return null;
}

const isPin = (comments: SlideComment[]) => comments[0].kind === "pin";

function drawMark(ctx: CanvasRenderingContext2D, { x, y }: { x: number; y: number }, color: string, pin: boolean, count: number, active: boolean) {
  const r = active ? RADIUS + 2 : RADIUS;
  ctx.fillStyle = color;
  ctx.strokeStyle = active ? "#fde047" : "#ffffff";
  ctx.lineWidth = active ? 3 : 2;
  ctx.beginPath();
  if (pin) {
    ctx.arc(x, y, r, Math.PI * 0.8, Math.PI * 0.2);
    ctx.lineTo(x, y + RADIUS * 1.6);
    ctx.closePath();
  } else {
    ctx.arc(x, y, r, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  if (count > 1) {
    ctx.font = `600 ${count > 99 ? 9 : 11}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(count > 999 ? "999+" : String(count), x, y + 0.5);
  } else {
    // a small speech bubble
    ctx.beginPath();
    ctx.roundRect(x - 5, y - 4.5, 10, 7, 2);
    ctx.moveTo(x - 3, y + 2);
    ctx.lineTo(x - 3, y + 5);
    ctx.lineTo(x + 0.5, y + 2);
    ctx.fill();
  }
}

/** The marks inside one patch, as SVG in the patch's own pixels: pins, and annotations with comments. */
export function PatchCommentMarks({ comments, patch, scale, activeId, onOpen }: { comments: SlideComment[]; patch: Patch; scale: number; activeId: number | null; onOpen: (comment: SlideComment) => void }) {
  const inside = comments.filter(
    (c) => (c.kind === "pin" || c.kind === "annotation") && c.x != null && c.y != null &&
      c.x < patch.x + patch.width_l0 && c.x + (c.width ?? 0) >= patch.x && c.y < patch.y + patch.height_l0 && c.y + (c.height ?? 0) >= patch.y,
  );
  const r = RADIUS / scale;
  return (
    <>
      {marksOf(inside, 0).map((mark) => {
        const [px, py] = level0ToLocal(patch, [mark.x, mark.y]);
        // the corner of a shape that reaches out of the patch is marked at the patch's edge
        const x = Math.min(patch.width - r, Math.max(r, px));
        const y = Math.min(patch.height - r, Math.max(r, py));
        const on = mark.comments.some((c) => c.id === activeId);
        return (
          <g
            key={`${mark.x},${mark.y}`}
            data-testid="patch-comment-mark"
            className="cursor-pointer"
            style={{ pointerEvents: "all" }}
            onPointerDown={(e) => {
              e.stopPropagation();
              onOpen(mark.comments[0]);
            }}
          >
            <title>{mark.comments[0].text.slice(0, 200)}</title>
            <circle cx={x} cy={y} r={r} fill={markColor(mark.comments)} stroke={on ? "#fde047" : "#ffffff"} strokeWidth={(on ? 3 : 2) / scale} />
            <text x={x} y={y} fill="#ffffff" fontSize={11 / scale} fontWeight={600} textAnchor="middle" dominantBaseline="central" style={{ userSelect: "none" }}>
              {mark.comments.length > 1 ? mark.comments.length : "…"}
            </text>
          </g>
        );
      })}
    </>
  );
}
