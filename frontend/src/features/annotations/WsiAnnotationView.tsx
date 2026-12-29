import OpenSeadragon from "openseadragon";
import { useAuthStore } from "../../stores/authStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../../components/primitives";
import {
  createAnnotation,
  createSlideAnnotation,
  deleteAnnotation,
  getPatch,
  listSlideAnnotations,
  updateAnnotation,
} from "../../services/api";
import { useAnnotationStore } from "../../stores/annotationStore";
import { ClassChips, visibleByClass } from "./ClassChips";
import { useUiStore } from "../../stores/uiStore";
import type { ConfigVersion, GeometryAnnotation, GeometryType, Slide, SlideComment, Suggestion } from "../../types/api";
import type { Point } from "../../utils/coordinates";
import type { BrushChange } from "../../utils/brush";
import { shapeBounds } from "../../utils/shapes";
import { level0ToLocal, toLevel0Shape } from "../../utils/slideProjection";
import { PatchGridOverlay } from "../viewer/PatchGridOverlay";
import { WsiViewer, type ViewportBbox } from "../viewer/WsiViewer";
import { AnnotationModeSwitch, type AnnotationMode } from "./AnnotationModeSwitch";
import { ToolOptions } from "./BrushOptions";
import { ImportAnnotationsButton } from "./ImportAnnotationsButton";
import { WsiSuggestionsPanel } from "../suggestions/WsiSuggestionsPanel";
import { ShapeLayer, type LayerShape } from "./ShapeLayer";
import { CommentComposer } from "../comments/CommentThread";
import { CommentMarks } from "../comments/CommentMarks";
import { CommentList, GeneralComments, SideTabs, TargetComments, type SideTab } from "../comments/CommentsPanel";
import { markBox, type Mark } from "../comments/commentView";
import { useFollowAnnotations, type SlideComments } from "../comments/useSlideComments";
import { COMMENT_TOOL, HOTKEYS, PAN_TOOL, visibleTools } from "./tools";
import { useAnnotationHistory } from "./useAnnotationHistory";
import { useViewCulling } from "./useViewCulling";
import { annotationStyle, colorByClass } from "./annotationStyle";
import { ShapeCanvas } from "./ShapeCanvas";
import { AnnotationList } from "./AnnotationList";

/** Where to bring the view when the whole-slide mode opens: a patch's footprint, or a shape to select. */
export interface WsiFocus {
  annotationId?: number;
  rect?: { x: number; y: number; width: number; height: number };
}

interface Props {
  slide: Slide;
  config: ConfigVersion;
  /** Shared with the patch view, which shows these projected into each patch. */
  slideAnnotations: GeometryAnnotation[];
  setSlideAnnotations: React.Dispatch<React.SetStateAction<GeometryAnnotation[]>>;
  comments: SlideComments;
  focus: WsiFocus | null;
  onModeChange: (mode: AnnotationMode) => void;
  /** Open the patch a patch-drawn annotation belongs to, with that annotation selected. */
  onOpenPatch: (patchId: number, annotationId: number) => void;
  /** Open a patch to go through a model's suggestions in it. */
  onReviewPatch: (patchId: number) => void;
  /** The slide has no patches yet: choosing the patch view leads to where they are generated. */
  noPatches?: boolean;
  /** An import made new classes: the configuration is to be read again. */
  onClassesCreated?: () => void;
}

type Fields = Partial<Pick<GeometryAnnotation, "type" | "class_id" | "unsure" | "flagged" | "coordinates_level0">>;

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/**
 * Annotating directly on the whole slide. Shapes are drawn in Level-0 pixels -- the master coordinate
 * space -- and stored as they are, belonging to no patch. Annotations drawn in patches appear faintly
 * for context; the patch view shows these the same way, projected into each patch.
 */
export function WsiAnnotationView({ slide, config, slideAnnotations, setSlideAnnotations, comments, focus, onModeChange, onOpenPatch, onReviewPatch, noPatches = false, onClassesCreated }: Props) {
  const pushToast = useUiStore((s) => s.pushToast);
  const annotatorName = useAuthStore((s) => s.user?.name ?? "");
  const tool = useAnnotationStore((s) => s.tool);
  const setTool = useAnnotationStore((s) => s.setTool);
  const activeClassId = useAnnotationStore((s) => s.activeClassId);
  const hiddenClassIds = useAnnotationStore((s) => s.hiddenClassIds);
  const setActiveClassId = useAnnotationStore((s) => s.setActiveClassId);
  const saveState = useAnnotationStore((s) => s.saveState);
  const setSaveState = useAnnotationStore((s) => s.setSaveState);
  const history = useAnnotationHistory();

  const classes = config.annotation_classes;
  const tools = useMemo(() => [PAN_TOOL, ...visibleTools(config.enabled_tools), COMMENT_TOOL], [config.enabled_tools]);
  const width = slide.width_l0 ?? 0;
  const height = slide.height_l0 ?? 0;

  const [patchDrawn, setPatchDrawn] = useState<GeometryAnnotation[]>([]);
  const [patchLoading, setPatchLoading] = useState<number | null>(null); // how many have arrived, while loading
  const [showPatchDrawn, setShowPatchDrawn] = useState(true);
  const [showGrid, setShowGrid] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]); // a model's, waiting anywhere on the slide
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [bbox, setBbox] = useState<ViewportBbox | null>(null);
  const [scale, setScale] = useState(0.05);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const viewerRef = useRef<OpenSeadragon.Viewer | null>(null);
  const [viewerReady, setViewerReady] = useState(false);
  const gestureRef = useRef(false);

  const [sideTab, setSideTab] = useState<SideTab>("objects");
  const [activeComment, setActiveComment] = useState<number | null>(null);
  const [newPin, setNewPin] = useState<Point | null>(null); // where a comment is being written, not posted yet
  const [showComments, setShowComments] = useState(true);
  const markedComments = comments.comments.filter((c) => c.kind !== "slide").length;
  const markAt = useRef<(at: Point) => Mark | null>(() => null);
  useFollowAnnotations(comments, slideAnnotations, patchDrawn);

  // Space held = pan, whatever tool is picked. The viewer asks (through blockPan) before each drag.
  const effectiveTool = spaceHeld ? "pan" : tool;
  const effectiveToolRef = useRef(effectiveTool);
  effectiveToolRef.current = effectiveTool;
  const blockPan = () => {
    const t = effectiveToolRef.current;
    return t !== "pan" && (t !== "select" || gestureRef.current);
  };

  // ---- ids: a recreated annotation (undo of a delete, redo of a create) gets a new database id, so undo/redo
  // commands refer to annotations by a stable key and look the current id up when they run.
  const keyToId = useRef(new Map<number, number>());
  const idToKey = useRef(new Map<number, number>());
  const nextKey = useRef(1);
  const keyOf = (id: number) => {
    let key = idToKey.current.get(id);
    if (key === undefined) {
      key = nextKey.current++;
      idToKey.current.set(id, key);
      keyToId.current.set(key, id);
    }
    return key;
  };
  const idOf = (key: number) => keyToId.current.get(key) as number;
  const rebind = (key: number, id: number) => {
    keyToId.current.set(key, id);
    idToKey.current.set(id, key);
  };

  const shapes = useMemo(() => {
    const own = visibleByClass(slideAnnotations, hiddenClassIds).map(toLevel0Shape);
    if (!showPatchDrawn) return own;
    const inPatches = visibleByClass(patchDrawn, hiddenClassIds).map((a) => {
      const b = a.patch_bounds_l0;
      return { ...toLevel0Shape(a), bounds: b ? { x0: b[0], y0: b[1], x1: b[2], y1: b[3] } : undefined };
    });
    return [...inPatches, ...own];
  }, [slideAnnotations, patchDrawn, showPatchDrawn, hiddenClassIds]);
  const culled = useViewCulling(shapes, bbox, scale, selectedId);
  // The selected shape is SVG, with its handles; all the others are painted on a canvas (see ShapeCanvas).
  const painted = useMemo(() => culled.detailed.filter((s) => s.id !== selectedId), [culled.detailed, selectedId]);
  const editable = useMemo(() => culled.detailed.filter((s) => s.id === selectedId), [culled.detailed, selectedId]);
  const colorOf = useMemo(() => colorByClass(classes), [classes]);
  const styleOf = useMemo(() => {
    const color = colorByClass(classes, "#38bdf8");
    return (s: LayerShape) => annotationStyle(s, color(s.class_id));
  }, [classes]);
  const suggested = useMemo(
    () =>
      suggestions
        .filter((s) => s.type !== "patch_label" && (s.coordinates_level0?.length ?? 0) >= 3)
        .map((s) => ({ id: s.id, type: "polygon" as const, points: s.coordinates_level0 as Point[], class_id: s.class_id, score: s.score })),
    [suggestions],
  );
  const culledSuggestions = useViewCulling(suggested, bbox, scale, null);
  const suggestionStyle = useCallback(
    (s: { class_id: number | null; score: number }) => ({ color: colorOf(s.class_id), fillOpacity: 0, dash: [6, 4], halo: true, tag: `${Math.round(s.score * 100)}%` }),
    [colorOf],
  );
  const isPatchDrawn = (id: number | null) => patchDrawn.some((a) => a.id === id);
  const selected = slideAnnotations.find((a) => a.id === selectedId) ?? patchDrawn.find((a) => a.id === selectedId) ?? null;
  const selectedInPatch = selected != null && selected.patch_id != null;

  useEffect(() => {
    setTool("pan"); // start on the safe tool: a stray drag must move the view, not draw
    setNewPin(null);
    setActiveComment(null);
    let cancelled = false;
    setPatchDrawn([]);
    setPatchLoading(0);
    // Light: this view draws in Level-0 only. Shown page by page, so a busy slide is usable at once.
    listSlideAnnotations(slide.id, "patch", { light: true, onPage: (soFar) => !cancelled && (setPatchDrawn(soFar), setPatchLoading(soFar.length)) })
      .then((list) => !cancelled && setPatchDrawn(list))
      .catch(() => undefined)
      .finally(() => !cancelled && setPatchLoading(null));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slide.id]);

  useEffect(() => {
    if (!activeClassId && classes.length) setActiveClassId(classes[0].id);
  }, [classes.length]);

  // ---- view: fit a patch or a shape when asked to
  function fitRect(x: number, y: number, w: number, h: number) {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const margin = Math.max(w, h) * 0.15;
    viewer.viewport.fitBounds(viewer.viewport.imageToViewportRectangle(new OpenSeadragon.Rect(x - margin, y - margin, w + 2 * margin, h + 2 * margin)));
  }

  useEffect(() => {
    if (!viewerReady || !focus) return;
    if (focus.annotationId != null) {
      const target = slideAnnotations.find((a) => a.id === focus.annotationId);
      if (target) {
        setSelectedId(target.id);
        setTool("select");
        const b = shapeBounds(target.type, target.coordinates_level0 as Point[]);
        fitRect(b.minX, b.minY, Math.max(b.maxX - b.minX, 200), Math.max(b.maxY - b.minY, 200));
        return;
      }
    }
    if (focus.rect) fitRect(focus.rect.x, focus.rect.y, focus.rect.width, focus.rect.height);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewerReady, focus]);

  // A stable callback: the viewer re-renders this view every frame of a pan, and the lists must not follow.
  const pickFromList = useCallback(
    (a: GeometryAnnotation) => {
      setTool("select");
      setSelectedId(a.id);
      const b = shapeBounds(a.type, a.coordinates_level0 as Point[]);
      const viewer = viewerRef.current;
      if (!viewer) return;
      const [w, h] = [Math.max(b.maxX - b.minX, 200), Math.max(b.maxY - b.minY, 200)];
      const margin = Math.max(w, h) * 0.15;
      viewer.viewport.fitBounds(viewer.viewport.imageToViewportRectangle(new OpenSeadragon.Rect(b.minX - margin, b.minY - margin, w + 2 * margin, h + 2 * margin)));
    },
    [setTool],
  );

  // ---- comments
  function openComment(id: number) {
    setSideTab("comments");
    setActiveComment(id);
  }

  function openMark(mark: Mark) {
    const box = markBox(mark);
    const viewer = viewerRef.current;
    const closeUp = viewer !== null && viewer.viewport.getZoom(true) >= viewer.viewport.getMaxZoom() * 0.95;
    // Neighbours put together because they are too close to tell apart from here: come closer.
    if (mark.mixed && !closeUp) fitRect(box.x, box.y, Math.max(box.width, 100), Math.max(box.height, 100));
    else openComment(mark.comments.find((c) => !c.resolved)?.id ?? mark.comments[0].id);
  }

  function placePin(at: Point) {
    const there = markAt.current(at);
    if (there) return openMark(there);
    setShowComments(true);
    setSideTab("comments");
    setActiveComment(null);
    setNewPin(at);
  }

  function goToComment(c: SlideComment) {
    setActiveComment(c.id);
    setShowComments(true);
    if (c.x == null || c.y == null) return;
    const shape = c.annotation_id != null ? (slideAnnotations.find((a) => a.id === c.annotation_id) ?? patchDrawn.find((a) => a.id === c.annotation_id)) : undefined;
    if (shape) return pickFromList(shape);
    const [w, h] = [Math.max(c.width ?? 0, c.kind === "pin" ? 1000 : 200), Math.max(c.height ?? 0, c.kind === "pin" ? 1000 : 200)];
    fitRect(c.x + (c.width ?? 0) / 2 - w / 2, c.y + (c.height ?? 0) / 2 - h / 2, w, h);
  }

  // ---- saving
  async function guarded(label: string, work: () => Promise<void>) {
    setSaveState("saving");
    try {
      await work();
      setSaveState("saved");
    } catch (e) {
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : `Failed to ${label}`, "error");
    }
  }

  async function createShape(type: GeometryType, points: Point[]) {
    if (!activeClassId) {
      pushToast("Select a diagnostic class first", "error");
      return;
    }
    const body = { type, class_id: activeClassId, coordinates_level0: points, created_by: annotatorName };
    await guarded("save annotation", async () => {
      const created = await createSlideAnnotation(slide.id, body);
      setSlideAnnotations((prev) => [...prev, created]);
      const key = keyOf(created.id);
      history.push({
        label: `create ${type}`,
        do: async () => {
          const again = await createSlideAnnotation(slide.id, body);
          rebind(key, again.id);
          setSlideAnnotations((prev) => [...prev, again]);
        },
        undo: async () => {
          const id = idOf(key);
          await deleteAnnotation(id);
          setSlideAnnotations((prev) => prev.filter((a) => a.id !== id));
        },
      });
    });
  }

  /** Change an existing annotation: it shows at once, saves, and can be undone. */
  async function editAnnotation(id: number, fields: Fields, label: string) {
    const inPatch = isPatchDrawn(id);
    const setList = inPatch ? setPatchDrawn : setSlideAnnotations;
    const target = (inPatch ? patchDrawn : slideAnnotations).find((a) => a.id === id);
    if (!target) return;
    const key = keyOf(id);
    const before = Object.fromEntries(Object.keys(fields).map((k) => [k, target[k as keyof Fields]])) as Fields;
    const send = async (f: Fields) => {
      const updated = await updateAnnotation(idOf(key), f);
      setList((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    };
    setList((prev) => prev.map((a) => (a.id === id ? { ...a, ...fields } : a)));
    setSaveState("saving");
    try {
      await send(fields);
      setSaveState("saved");
      history.push({ label, do: () => send(fields), undo: () => send(before) });
    } catch (e) {
      setList((prev) => prev.map((a) => (a.id === id ? target : a))); // put back what the server still has
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save the change", "error");
    }
  }

  const deleteSelected = () => (selected ? deleteOne(selected) : undefined);

  async function deleteOne(target: GeometryAnnotation) {
    const patchId = target.patch_id;
    const setList = patchId != null ? setPatchDrawn : setSlideAnnotations;
    const key = keyOf(target.id);
    const common = {
      type: target.type,
      class_id: target.class_id,
      created_by: target.created_by ?? annotatorName,
      notes: target.notes ?? undefined,
      unsure: target.unsure,
      flagged: target.flagged,
    };
    // Undo puts it back where it was: in its patch (in that patch's pixels), or on the whole slide.
    const recreate = () =>
      patchId != null
        ? getPatch(patchId).then((owner) =>
            createAnnotation(patchId, { ...common, coordinates_patch_local: (target.coordinates_level0 as Point[]).map((pt) => level0ToLocal(owner, pt)) }),
          )
        : createSlideAnnotation(slide.id, { ...common, coordinates_level0: target.coordinates_level0 as Point[] });
    await guarded("delete annotation", async () => {
      await deleteAnnotation(target.id);
      setList((prev) => prev.filter((a) => a.id !== target.id));
      setSelectedId((id) => (id === target.id ? null : id));
      history.push({
        label: "delete annotation",
        do: async () => {
          const id = idOf(key);
          await deleteAnnotation(id);
          setList((prev) => prev.filter((a) => a.id !== id));
        },
        undo: async () => {
          const again = await recreate();
          rebind(key, again.id);
          setList((prev) => [...prev, again]);
        },
      });
    });
  }

  /** A piece the eraser cut off a shape: a shape like the one it came from, kept where that one is kept. */
  async function createLike(source: GeometryAnnotation, points: Point[]) {
    const patchId = source.patch_id;
    const setList = patchId != null ? setPatchDrawn : setSlideAnnotations;
    const common = {
      type: "freehand" as const,
      class_id: source.class_id,
      created_by: annotatorName,
      notes: source.notes ?? undefined,
      unsure: source.unsure,
      flagged: source.flagged,
    };
    await guarded("save annotation", async () => {
      // A piece of a patch's shape stays in that patch, in that patch's pixels.
      const owner = patchId != null ? await getPatch(patchId) : null;
      const make = () =>
        owner
          ? createAnnotation(owner.id, { ...common, coordinates_patch_local: points.map((pt) => level0ToLocal(owner, pt)) })
          : createSlideAnnotation(slide.id, { ...common, coordinates_level0: points });
      const created = await make();
      setList((prev) => [...prev, created]);
      const key = keyOf(created.id);
      history.push({
        label: "split shape",
        do: async () => {
          const again = await make();
          rebind(key, again.id);
          setList((prev) => [...prev, again]);
        },
        undo: async () => {
          const id = idOf(key);
          await deleteAnnotation(id);
          setList((prev) => prev.filter((a) => a.id !== id));
        },
      });
    });
  }

  /** One brush stroke: it may reshape, split or remove several shapes, and is undone as one step. */
  async function applyBrush(changes: BrushChange[]) {
    const find = (id: number) => slideAnnotations.find((a) => a.id === id) ?? patchDrawn.find((a) => a.id === id);
    await history.batch("brush stroke", async () => {
      for (const change of changes) {
        if (change.kind === "create" && change.like === null) {
          await createShape("freehand", change.points);
          continue;
        }
        const target = find(change.kind === "create" ? (change.like as number) : change.id);
        if (!target) continue;
        if (change.kind === "edit") await editAnnotation(target.id, { type: change.type, coordinates_level0: change.points }, "brush");
        else if (change.kind === "delete") await deleteOne(target);
        else await createLike(target, change.points);
      }
    });
  }

  // ---- keys: tool hotkeys, class digits, undo/redo, hold Space to pan
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (isTyping(e.target)) return;
      if (e.key === " ") {
        e.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.shiftKey ? history.redo() : history.undo();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const picked = HOTKEYS[e.key.toLowerCase()];
      if (picked && tools.some((t) => t.id === picked)) setTool(picked);
      const classIdx = Number(e.key) - 1;
      if (!Number.isNaN(classIdx) && classes[classIdx]) setActiveClassId(classes[classIdx].id);
    }
    const onKeyUp = (e: KeyboardEvent) => e.key === " " && setSpaceHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tools, classes]);

  const saveLabel = { idle: "", saving: "Saving...", saved: "Saved", error: "Error saving" }[saveState];

  /** Shapes arrived from outside the drawing tools (an import, accepted suggestions): they land on the slide and
   * in its patches, so show both again, and drop undo steps that predate them. */
  function afterImport() {
    history.reset();
    listSlideAnnotations(slide.id, "slide", { light: true }).then(setSlideAnnotations).catch(() => undefined);
    listSlideAnnotations(slide.id, "patch", { light: true }).then(setPatchDrawn).catch(() => undefined);
  }

  if (!width || !height) {
    return <div className="p-space-xl text-center text-slate-400 bg-[#0a0f1d] h-[calc(100vh-3.5rem)]">This slide has no known size yet; re-import it.</div>;
  }

  return (
    <div className="flex flex-col h-[calc(100vh-3.5rem)] bg-[#0a0f1d] text-white overflow-hidden">
      {/* Strip */}
      <div className="bg-[#0b1329] border-b border-[#1e293b] px-space-md py-1.5 flex items-center gap-space-md text-body-sm flex-wrap">
        <span className="font-headline-sm">{slide.filename}</span>
        <AnnotationModeSwitch mode="wsi" onChange={onModeChange} patchTitle={noPatches ? "No patches yet: choose the full slide or its tissue area to cut into patches" : undefined} />
        {noPatches && <span className="text-label-sm text-amber-300">No patches yet · whole-slide annotation only</span>}
        <span className="font-mono text-label-sm text-cyan-300">
          {width.toLocaleString()} × {height.toLocaleString()} px · Level-0
        </span>
        <ImportAnnotationsButton slide={slide} onImported={afterImport} onClassesCreated={onClassesCreated} />
        <div className="flex-1" />
        <span className="text-slate-400">{slideAnnotations.length} slide-level object{slideAnnotations.length === 1 ? "" : "s"}</span>
        <IconButton icon="undo" onClick={() => history.undo()} disabled={!history.canUndo} title="Undo (Ctrl+Z)" />
        <IconButton icon="redo" onClick={() => history.redo()} disabled={!history.canRedo} title="Redo (Ctrl+Shift+Z)" />
        <span
          className={`px-space-sm py-0.5 rounded-full text-label-sm ${
            saveState === "error" ? "bg-red-950 text-red-300" : saveState === "saving" ? "bg-slate-800 text-slate-300" : "bg-emerald-950 text-emerald-300"
          }`}
        >
          {saveLabel}
        </span>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {/* Center: toolbar + the slide */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-[#070d1e]">
          <div className="mx-auto mt-space-sm max-w-[calc(100%-1rem)] shrink-0 z-20 bg-[#0f172a]/95 rounded-xl shadow-2xl flex flex-wrap items-center justify-center gap-1 p-1">
            {tools.map((t) => (
              <IconButton key={t.id} icon={t.icon} active={effectiveTool === t.id} onClick={() => setTool(t.id)} title={`${t.label} (${t.key})`} />
            ))}
            <div className="w-px h-6 bg-slate-700 mx-1" />
            <ClassChips classes={classes} />
            <div className="w-px h-6 bg-slate-700 mx-1" />
            <ToggleChip label="Patch grid" checked={showGrid} onChange={setShowGrid} />
            <ToggleChip label={patchLoading != null ? `Patch annotations (loading ${patchLoading}…)` : `Patch annotations (${patchDrawn.length})`} checked={showPatchDrawn} onChange={setShowPatchDrawn} />
            <ToggleChip label={`Comment marks (${markedComments})`} checked={showComments} onChange={setShowComments} />
          </div>

          <ToolOptions tool={tool} />

          <div className="relative flex-1 min-h-0 mt-space-sm">
            <div className="absolute inset-0">
            <WsiViewer
              slideId={slide.id}
              version={slide.image_version}
              className="w-full h-full"
              keyboardNav={false}
              blockPan={blockPan}
              onViewportChange={(b, _zoom, s) => {
                setBbox(b);
                setScale(s);
              }}
              onViewerReady={(v) => {
                viewerRef.current = v;
                setViewerReady(true);
              }}
            >
              {showGrid && <PatchGridOverlay slideId={slide.id} bbox={bbox} />}
              <ShapeCanvas box={culled.box} scale={culled.scale} shapes={painted} styleOf={styleOf} markers={culled.markers} markerSize={culled.markerSize} markerColor={colorOf} />
              <ShapeLayer
                width={width}
                height={height}
                scale={scale}
                tool={effectiveTool}
                shapes={shapes}
                drawnShapes={editable}
                pickable={painted}
                classes={classes}
                selectedId={selectedId}
                onSelect={(id) => {
                  setSelectedId(id);
                  if (id !== null) setSideTab("objects"); // where it is edited
                }}
                onPin={placePin}
                onShapeComplete={createShape}
                onShapeEdit={(id, points) => editAnnotation(id, { coordinates_level0: points }, "edit shape")}
                onDeleteSelected={deleteSelected}
                onBrush={applyBrush}
                gestureRef={gestureRef}
                resetKey={slide.id}
              />
              <CommentMarks
                comments={showComments ? comments.comments : NO_COMMENTS}
                scale={scale}
                activeId={activeComment}
                draft={newPin}
                pressable={effectiveTool === "pan" || effectiveTool === "select"}
                onOpen={openMark}
                markAt={markAt}
              />
              {suggested.length > 0 && (
                <ShapeCanvas box={culledSuggestions.box} scale={culledSuggestions.scale} shapes={culledSuggestions.detailed} styleOf={suggestionStyle} markers={culledSuggestions.markers} markerSize={culledSuggestions.markerSize} markerColor={colorOf} />
              )}
            </WsiViewer>
            </div>
            <div className="absolute top-3 left-3 z-10 px-space-sm py-1 rounded bg-black/50 text-label-sm text-slate-300 pointer-events-none">
              {effectiveTool === "pan" ? "Drag to move around · scroll to zoom" : "Hold Space to move around · scroll to zoom"}
              {culled.markerCount > 0 && <div className="text-amber-300">{culled.markerCount.toLocaleString()} small objects shown as dots · zoom in to edit them</div>}
            </div>
          </div>
        </div>

        {/* Right: objects + editor */}
        <div className="w-80 bg-surface border-l border-[#1e293b] text-on-surface p-space-md flex flex-col gap-space-md overflow-y-auto">
          <GeneralComments key={slide.id} store={comments} startOpen />
          <SideTabs tab={sideTab} onChange={setSideTab} comments={comments.comments} />
          {sideTab === "comments" && (
            <CommentList key={`list-${slide.id}`} store={comments} activeId={activeComment} onGo={goToComment}>
              {newPin && (
                <div className="rounded bg-surface-container-low p-space-sm flex flex-col gap-1" data-testid="new-pin">
                  <div className="text-label-sm text-on-surface-variant font-mono">
                    Pin at X={Math.round(newPin[0]).toLocaleString()} Y={Math.round(newPin[1]).toLocaleString()}
                  </div>
                  <CommentComposer
                    key={newPin.join()}
                    placeholder="Comment on this spot..."
                    autoFocus
                    onCancel={() => setNewPin(null)}
                    onPost={async (text) => {
                      const made = await comments.add({ kind: "pin", text, x: newPin[0], y: newPin[1] });
                      if (made) {
                        setNewPin(null);
                        setActiveComment(made.id);
                        setTool("pan"); // the next click must not place another
                      }
                      return made;
                    }}
                  />
                </div>
              )}
            </CommentList>
          )}
          {/* Kept, not rebuilt: a model's suggestions stay as they are while comments are read. */}
          <div className={`flex-col gap-space-md ${sideTab === "objects" ? "flex" : "hidden"}`}>
          <h2 className="font-headline-sm text-headline-sm">Whole-slide annotations</h2>
          <p className="text-body-sm text-on-surface-variant">
            Drawn on the slide itself and stored in Level-0 pixels, so they are not tied to any patch. Patch views show them too.
          </p>

          <WsiSuggestionsPanel projectId={slide.project_id} slideId={slide.id} onShown={setSuggestions} onAccepted={afterImport} onOpenPatch={onReviewPatch} />

          <div>
            <div className="text-label-md text-on-surface-variant mb-1">Objects on the slide ({slideAnnotations.length})</div>
            <AnnotationList
              annotations={slideAnnotations}
              classes={classes}
              slideId={slide.id}
              slideWidth={width}
              slideHeight={height}
              imageVersion={slide.image_version}
              selectedId={selectedId}
              onPick={pickFromList}
            />
            {slideAnnotations.length === 0 && (
              <div className="text-body-sm text-on-surface-variant">Nothing yet. Pick a tool above and draw on the slide.</div>
            )}
          </div>

          {showPatchDrawn && patchDrawn.length > 0 && (
            <div>
              <div className="text-label-md text-on-surface-variant mb-1">Drawn in patches ({patchDrawn.length})</div>
              <AnnotationList
                annotations={patchDrawn}
                classes={classes}
                slideId={slide.id}
                slideWidth={width}
                slideHeight={height}
                imageVersion={slide.image_version}
                selectedId={selectedId}
                onPick={pickFromList}
              />

            </div>
          )}

          {selected && (
            <div className="rounded-lg bg-surface-container-low p-space-sm flex flex-col gap-space-sm" data-testid="selected-object">
              <div className="flex items-center justify-between">
                <span className="text-label-md font-headline-sm capitalize">
                  Edit {selected.type.replace("_", " ")} #{selected.id}
                </span>
                <button className="text-label-sm text-error hover:underline" onClick={deleteSelected}>
                  Delete
                </button>
              </div>
              <label className="flex flex-col gap-1 text-label-sm text-on-surface-variant">
                Class
                <select
                  className="input"
                  value={selected.class_id ?? ""}
                  onChange={(e) => editAnnotation(selected.id, { class_id: e.target.value === "" ? null : Number(e.target.value) }, "change class")}
                >
                  <option value="">Unclassified</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-space-sm text-body-md cursor-pointer">
                <input type="checkbox" className="w-4 h-4" checked={selected.unsure} onChange={(e) => editAnnotation(selected.id, { unsure: e.target.checked }, "mark unsure")} />
                Unsure about this object
              </label>
              <label className="flex items-center gap-space-sm text-body-md cursor-pointer">
                <input type="checkbox" className="w-4 h-4" checked={selected.flagged} onChange={(e) => editAnnotation(selected.id, { flagged: e.target.checked }, "flag object")} />
                Flag this object
              </label>
              <TargetComments key={selected.id} store={comments} target={{ annotationId: selected.id }} noun="annotation" />
              {selectedInPatch && (
                <div className="flex items-center justify-between gap-space-sm text-label-sm text-on-surface-variant">
                  <span>Drawn in patch {selected.patch_id}; it stays inside that patch.</span>
                  <button
                    className="text-primary hover:underline shrink-0"
                    onClick={() => selected.patch_id != null && onOpenPatch(selected.patch_id, selected.id)}
                  >
                    Open in patch view
                  </button>
                </div>
              )}
              <p className="text-label-sm text-on-surface-variant">
                Drag the shape to move it, or its handles to reshape it. Double-click an outline to add a point, a point to remove it.
              </p>
            </div>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}

const NO_COMMENTS: SlideComment[] = [];

function ToggleChip({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      aria-pressed={checked}
      onClick={() => onChange(!checked)}
      className={`px-space-sm h-8 rounded text-label-md ${checked ? "bg-[#1e293b] text-white" : "text-slate-500 hover:text-slate-300"}`}
    >
      {label}
    </button>
  );
}
