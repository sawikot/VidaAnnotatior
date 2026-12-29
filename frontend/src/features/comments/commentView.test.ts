import { describe, expect, it } from "vitest";
import type { SlideComment } from "../../types/api";
import { RESOLVED_COLOR, about, listed, markBox, markCell, markColor, marksOf, parseTime, targetLabel } from "./commentView";

let id = 0;
const comment = (over: Partial<SlideComment>): SlideComment => ({
  id: ++id, slide_id: 1, kind: "pin", text: "t", author: "Ann", created_at: "2026-01-02T03:04:05", edited_at: null, can_edit: true, can_delete: true,
  patch_id: null, patch_index: null, annotation_id: null, original_removed: false, x: 0, y: 0, width: 0, height: 0, from_note: false,
  resolved: false, resolved_by: null, resolved_at: null, replies: [], ...over,
});

describe("the list", () => {
  const general = comment({ kind: "slide", x: null, y: null });
  const pin = comment({});
  const patch = comment({ kind: "patch", patch_id: 7, patch_index: 3, resolved: true });
  const shape = comment({ kind: "annotation", annotation_id: 9 });
  const all = [general, pin, patch, shape];

  it("has everything tied to a spot, newest first, by kind and by whether it is open", () => {
    expect(listed(all, "all", false)).toEqual([shape, patch, pin]);
    expect(listed(all, "all", true)).toEqual([shape, pin]);
    expect(listed(all, "patch", false)).toEqual([patch]);
    expect(listed(all, "patch", true)).toEqual([]);
  });

  it("finds what was said about one thing", () => {
    expect(about(all, { kind: "slide" })).toEqual([general]);
    expect(about(all, { patchId: 7 })).toEqual([patch]);
    expect(about(all, { annotationId: 9 })).toEqual([shape]);
    expect(about(all, { annotationId: 7 })).toEqual([]);
  });

  it("names the target, also once it is gone", () => {
    expect(all.map((c) => targetLabel(c))).toEqual(["Whole slide", "Pin", "Patch #3", "Annotation #9"]);
    expect(targetLabel(comment({ kind: "patch", original_removed: true }))).toBe("Patch");
  });
});

describe("marks on the slide", () => {
  it("puts several comments on one thing in one mark, which zooming in cannot split", () => {
    const [mark] = marksOf([comment({ x: 5, y: 5 }), comment({ x: 5, y: 5 })], 100);
    expect(mark.comments).toHaveLength(2);
    expect(mark.mixed).toBe(false);
  });

  it("groups neighbours when zoomed out and tells them apart close up", () => {
    const two = [comment({ x: 10, y: 10 }), comment({ x: 60, y: 40 })];
    const [mark, ...rest] = marksOf(two, 128);
    expect(rest).toEqual([]);
    expect(mark.mixed).toBe(true);
    expect(markBox(mark)).toEqual({ x: 10, y: 10, width: 50, height: 30 });
    expect(marksOf(two, 16)).toHaveLength(2);
  });

  it("marks an annotation at its top right corner and leaves out comments on the whole slide", () => {
    const marks = marksOf([comment({ kind: "annotation", x: 10, y: 20, width: 30, height: 5 }), comment({ kind: "slide", x: null, y: null })], 0);
    expect(marks.map((m) => [m.x, m.y])).toEqual([[40, 20]]);
  });

  it("changes cells in steps, not with every bit of zoom", () => {
    expect(markCell(0.1)).toBe(256);
    expect(markCell(0.105)).toBe(256);
    expect(markCell(1)).toBe(32);
  });

  it("is grey only when everything there is resolved", () => {
    const done = comment({ resolved: true });
    expect(markColor([done])).toBe(RESOLVED_COLOR);
    expect(markColor([done, comment({})])).not.toBe(RESOLVED_COLOR);
  });
});

it("reads the server's times as UTC", () => {
  expect(parseTime("2026-01-02T03:04:05").toISOString()).toBe("2026-01-02T03:04:05.000Z");
  expect(parseTime("2026-01-02T03:04:05+00:00").toISOString()).toBe("2026-01-02T03:04:05.000Z");
});
