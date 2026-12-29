import type { CommentKind, SlideComment } from "../../types/api";

export type CommentFilter = "all" | Exclude<CommentKind, "slide">;

/** Comments tied to a spot, as the list shows them: newest first. (Those about the whole slide have a box of their own.) */
export function listed(comments: SlideComment[], filter: CommentFilter, unresolvedOnly: boolean): SlideComment[] {
  return comments
    .filter((c) => c.kind !== "slide" && (filter === "all" || c.kind === filter) && !(unresolvedOnly && c.resolved))
    .sort((a, b) => b.id - a.id);
}

export const about = (comments: SlideComment[], target: { kind: "slide" } | { patchId: number } | { annotationId: number }) =>
  comments.filter((c) =>
    "patchId" in target ? c.kind === "patch" && c.patch_id === target.patchId : "annotationId" in target ? c.kind === "annotation" && c.annotation_id === target.annotationId : c.kind === "slide",
  );

export function targetLabel(c: SlideComment, wholeName = "Whole slide"): string {
  switch (c.kind) {
    case "slide":
      return wholeName;
    case "pin":
      return "Pin";
    case "patch":
      return c.patch_index != null ? `Patch #${c.patch_index}` : "Patch";
    case "annotation":
      return c.annotation_id != null ? `Annotation #${c.annotation_id}` : "Annotation";
  }
}

/** The server's times are UTC, sent without saying so. */
export const parseTime = (iso: string) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
export const formatTime = (iso: string) => parseTime(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** What is drawn on the slide for the comments at one spot. */
export interface Mark {
  /** Level-0. */
  x: number;
  y: number;
  /** Everything there, oldest first: one comment, several on the same thing, or neighbours too close to tell apart. */
  comments: SlideComment[];
  /** Neighbours were put together: zooming in tells them apart. */
  mixed: boolean;
}

/** A pin marks its spot; a patch is marked at its top left corner, an annotation at its top right. */
function spotOf(c: SlideComment): [number, number] | null {
  if (c.kind === "slide" || c.x == null || c.y == null) return null;
  return c.kind === "annotation" ? [c.x + (c.width ?? 0), c.y] : [c.x, c.y];
}

/** One mark per spot, and one for all the spots sharing a cell of `cell` Level-0 pixels (0: none shared). */
export function marksOf(comments: SlideComment[], cell: number): Mark[] {
  const cells = new Map<string, Mark>();
  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    const spot = spotOf(c);
    if (!spot) continue;
    const [x, y] = spot;
    const key = cell > 0 ? `${Math.floor(x / cell)},${Math.floor(y / cell)}` : `${x},${y}`;
    const mark = cells.get(key);
    if (!mark) {
      cells.set(key, { x, y, comments: [c], mixed: false });
      continue;
    }
    if (mark.x !== x || mark.y !== y) mark.mixed = true;
    mark.comments.push(c);
  }
  return [...cells.values()];
}

/** The cell that keeps marks about `px` screen pixels apart. In steps of two, so marks do not regroup on every frame of a zoom. */
export const markCell = (scale: number, px = 26) => 2 ** Math.round(Math.log2(px / Math.max(scale, 1e-6)));

/** The Level-0 box around everything in a mark. */
export function markBox(mark: Mark) {
  const spots = mark.comments.map((c) => spotOf(c) as [number, number]);
  const xs = spots.map((s) => s[0]);
  const ys = spots.map((s) => s[1]);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export const MARK_COLORS: Record<Exclude<CommentKind, "slide">, string> = { pin: "#f59e0b", patch: "#0891b2", annotation: "#7c3aed" };
export const RESOLVED_COLOR = "#64748b";

export function markColor(comments: SlideComment[]): string {
  const open = comments.find((c) => !c.resolved);
  return open && open.kind !== "slide" ? MARK_COLORS[open.kind] : RESOLVED_COLOR;
}
