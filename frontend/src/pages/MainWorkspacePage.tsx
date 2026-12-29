import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAuthStore, useCan } from "../stores/authStore";
import { OTHER_PATCH_LABELS } from "../features/patches/labels";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { MaterialIcon } from "../components/MaterialIcon";
import { IconButton } from "../components/primitives";
import { AnnotationCanvas } from "../features/annotations/AnnotationCanvas";
import { ToolOptions } from "../features/annotations/BrushOptions";
import { useAnnotationHistory } from "../features/annotations/useAnnotationHistory";
import { ImportAnnotationsButton } from "../features/annotations/ImportAnnotationsButton";
import { SuggestionOverlay } from "../features/suggestions/SuggestionOverlay";
import { SuggestionsPanel } from "../features/suggestions/SuggestionsPanel";
import { neighbour, progress, type ImageFilter } from "../features/images/imageNav";
import { AnnotationModeSwitch, rememberMode, rememberedMode, type AnnotationMode } from "../features/annotations/AnnotationModeSwitch";
import { WsiAnnotationView, type WsiFocus } from "../features/annotations/WsiAnnotationView";
import { PatchAreaChoice } from "../features/annotations/PatchAreaChoice";
import { ClassChips, visibleByClass } from "../features/annotations/ClassChips";
import { HOTKEYS, PAN_TOOL, visibleTools as toolsFor } from "../features/annotations/tools";
import { PatchGridOverlay, PATCH_STATUS_COLORS } from "../features/viewer/PatchGridOverlay";
import { WsiViewer, type ViewportBbox } from "../features/viewer/WsiViewer";
import { GridSwitcher } from "../features/grids/GridSwitcher";
import {
  generatePatches,
  createAnnotation,
  createSlideAnnotation,
  deleteAnnotation,
  dynamicPatchUrl,
  getConfig,
  getPatch,
  getProject,
  getSlide,
  listImages,
  listOverlappingAnnotations,
  listPatchAnnotations,
  listSlideAnnotations,
  listPatches,
  nextPatch,
  thumbnailUrl,
  updateAnnotation,
  updatePatch,
} from "../services/api";
import { useAnnotationStore } from "../stores/annotationStore";
import { useContextStore } from "../stores/contextStore";
import { useUiStore } from "../stores/uiStore";
import type { ConfigVersion, GeometryAnnotation, GeometryType, ImageSummary, OverlappingAnnotation, Patch, Slide, SlideComment, Suggestion } from "../types/api";
import type { Point } from "../utils/coordinates";
import type { BrushChange } from "../utils/brush";
import type { LayerShape } from "../features/annotations/ShapeLayer";
import { PatchCommentMarks } from "../features/comments/CommentMarks";
import { CommentList, GeneralComments, SideTabs, TargetComments, type SideTab } from "../features/comments/CommentsPanel";
import { useFollowAnnotations, useSlideComments } from "../features/comments/useSlideComments";
import { SlideSidebar } from "../features/slides/SlideSidebar";
import { level0ToLocal, localToLevel0, localToLocal, projectSlideShapes } from "../utils/slideProjection";

type AnnotationFields = Partial<
  Pick<GeometryAnnotation, "type" | "class_id" | "unsure" | "flagged" | "coordinates_patch_local" | "coordinates_level0">
>;

/** Patch-label fills first, so they are drawn beneath -- and picked after -- the shapes inside them. */
function underFills(list: GeometryAnnotation[]): GeometryAnnotation[] {
  return list.some((a) => a.whole_patch) ? [...list.filter((a) => a.whole_patch), ...list.filter((a) => !a.whole_patch)] : list;
}

export function MainWorkspacePage() {
  const { projectId, slideId } = useParams();
  const pid = Number(projectId);
  const sid = Number(slideId);
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const pushToast = useUiStore((s) => s.pushToast);
  const annotatorName = useAuthStore((s) => s.user?.name ?? "");
  const canManage = useCan().manage;
  const setActiveSlide = useContextStore((s) => s.setActiveSlide);

  const tool = useAnnotationStore((s) => s.tool);
  const setTool = useAnnotationStore((s) => s.setTool);
  const activeClassId = useAnnotationStore((s) => s.activeClassId);
  const hiddenClassIds = useAnnotationStore((s) => s.hiddenClassIds);
  const setActiveClassId = useAnnotationStore((s) => s.setActiveClassId);
  const saveState = useAnnotationStore((s) => s.saveState);
  const setSaveState = useAnnotationStore((s) => s.setSaveState);

  const [slide, setSlide] = useState<Slide | null>(null);
  const [config, setConfig] = useState<ConfigVersion | null>(null);
  const [patch, setPatch] = useState<Patch | null>(null);
  const [annotations, setAnnotations] = useState<GeometryAnnotation[]>([]);
  // Annotations drawn in overlapping patches (stride < patch size) that reach into this one.
  const [borrowed, setBorrowed] = useState<OverlappingAnnotation[]>([]);
  const [selectedAnnId, setSelectedAnnId] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [totals, setTotals] = useState({ total: 0, done: 0 });
  const [bbox, setBbox] = useState<ViewportBbox | null>(null);
  const [minimapScale, setMinimapScale] = useState<number>();
  const [gridRefresh, setGridRefresh] = useState(0);
  const comments = useSlideComments(sid);
  const [sideTab, setSideTab] = useState<SideTab>("objects");
  const [activeComment, setActiveComment] = useState<number | null>(null);
  // A model's suggestions for this patch (features/suggestions): drawn dashed, not annotations.
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [highlightedSuggestion, setHighlightedSuggestion] = useState<number | null>(null);

  // Image projects: every image is a slide with one patch, so moving on means moving to
  // another slide. The whole (light) image list is held here to make that instant.
  const [isImage, setIsImage] = useState<boolean | null>(null);
  const [images, setImages] = useState<ImageSummary[]>([]);
  const [overrides, setOverrides] = useState<Record<number, Partial<ImageSummary>>>({});
  const [listFilter, setListFilter] = useState<ImageFilter>("any");
  const [areaEl, setAreaEl] = useState<HTMLDivElement | null>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });

  const history = useAnnotationHistory();
  // Undoing a delete (or redoing a create) makes the annotation again, under another id. So the steps of
  // the history name annotations by a key that stays, and look the id of the moment up when they run.
  const keys = useRef({ idOf: new Map<number, number>(), keyOf: new Map<number, number>(), next: 1 });
  const bind = (key: number, id: number) => {
    keys.current.idOf.set(key, id);
    keys.current.keyOf.set(id, key);
  };
  /** `fresh`: just created -- whatever had this id before is gone (the database hands ids out again). */
  const keyOf = (id: number, fresh = false) => {
    let key = fresh ? undefined : keys.current.keyOf.get(id);
    if (key === undefined) {
      key = keys.current.next++;
      bind(key, id);
    }
    return key;
  };
  const idOf = (key: number) => keys.current.idOf.get(key) as number;

  // Annotate one patch at a time ("patch"), or directly on the whole slide ("wsi"). Image projects have
  // no whole slide to speak of: an image is its own patch.
  const [mode, setModeState] = useState<AnnotationMode>(() => {
    const asked = searchParams.get("mode");
    return asked === "wsi" || asked === "patch" ? asked : rememberedMode();
  });
  const [slideAnnotations, setSlideAnnotations] = useState<GeometryAnnotation[]>([]); // drawn on the whole slide
  const [wsiFocus, setWsiFocus] = useState<WsiFocus | null>(null);
  const [noPatches, setNoPatches] = useState(false);
  // The whole-slide view has taken over the page: it was chosen, or the slide has no patches yet and
  // so can only be annotated as a whole (the remembered choice is left as it was).
  const wsiActive = !isImage && (mode === "wsi" || noPatches);
  const pendingSelect = useRef<number | null>(null); // an annotation to select once its patch has loaded
  useFollowAnnotations(comments, annotations, borrowed, slideAnnotations);

  function setMode(next: AnnotationMode) {
    setModeState(next);
    rememberMode(next);
    history.reset();
    // Pick up changes made elsewhere (another tab, another annotator) each time the view changes.
    listSlideAnnotations(sid, "slide", { light: true }).then(setSlideAnnotations).catch(() => undefined);
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set("mode", next);
      return params;
    });
  }

  /** Patch view asked for on a slide that has no patches: ask whether to cut the full slide or its tissue. */
  const [choosingArea, setChoosingArea] = useState(false);
  function toPatchGeneration() {
    if (!canManage) {
      pushToast("This slide has no patches yet. Ask a project manager to generate them; until then it is annotated as a whole.", "info");
      return;
    }
    setChoosingArea(true);
  }

  // From the dashboard's "Make patches": ask right away (once we know the slide has none).
  useEffect(() => {
    if (searchParams.get("patches") !== "choose" || !noPatches) return;
    if (canManage) setChoosingArea(true);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("patches");
        return next;
      },
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noPatches]);

  async function cutWholeSlide() {
    if (!slide?.active_config_version_id) {
      pushToast("This slide has no configuration", "error");
      return;
    }
    try {
      const res = await generatePatches(sid, slide.active_config_version_id, undefined, true);
      await afterGridChange();
      setChoosingArea(false);
      setMode("patch");
      pushToast(`Generated ${res.kept.toLocaleString()} patches over the whole slide`, "success");
    } catch (e) {
      pushToast(e instanceof Error ? e.message : "Patch generation failed", "error");
    }
  }

  function toTissueProcessing() {
    setChoosingArea(false);
    // Slide Processing brings you back here, in patch view, once the patches are generated.
    navigate(`/projects/${pid}/slides/${sid}/processing?area=tissue&return=workspace`);
  }

  function showPatchOnSlide() {
    setWsiFocus(patch ? { rect: { x: patch.x, y: patch.y, width: patch.width_l0, height: patch.height_l0 } } : null);
    setMode("wsi");
  }

  function showAnnotationOnSlide(annotationId: number) {
    setWsiFocus({ annotationId });
    setMode("wsi");
  }

  async function openPatchFromSlide(patchId: number, annotationId: number) {
    try {
      if (patch?.id === patchId) {
        // Already the patch on screen: nothing will reload, so select the annotation right away.
        setSelectedAnnId(annotationId);
        setTool("select");
      } else {
        pendingSelect.current = annotationId; // selected once that patch's annotations have loaded
        setPatch(await getPatch(patchId));
      }
      setMode("patch");
    } catch {
      pendingSelect.current = null;
      pushToast("Could not open that patch", "error");
    }
  }

  /** Open another patch of this slide (e.g. the next one a model left suggestions in). */
  async function openPatchById(patchId: number, fromSlideView = false) {
    try {
      if (patch?.id !== patchId) setPatch(await getPatch(patchId));
      if (fromSlideView) setMode("patch");
    } catch {
      pushToast("Could not open that patch", "error");
    }
  }

  useEffect(() => {
    let cancelled = false;
    setSlideAnnotations([]);
    // Shown page by page: on a busy slide the first shapes appear while the rest are still arriving.
    listSlideAnnotations(sid, "slide", { light: true, onPage: (soFar) => !cancelled && setSlideAnnotations(soFar) })
      .then((list) => !cancelled && setSlideAnnotations(list))
      .catch(() => !cancelled && setSlideAnnotations([]));
    return () => {
      cancelled = true;
    };
  }, [sid]);

  useEffect(() => {
    getProject(pid)
      .then((p) => {
        setIsImage(p.project_type === "image");
        if (p.project_type === "image") {
          listImages(pid).then((r) => {
            setImages(r.items);
            setOverrides({});
          });
        }
      })
      .catch(() => setIsImage(false));
  }, [pid]);

  // The row of the image being edited always reflects the live local state; rows of images
  // already left keep what was last true, so "next unannotated" never returns to one just done.
  useEffect(() => {
    if (!isImage || !patch || patch.slide_id !== sid) return;
    setOverrides((o) => ({
      ...o,
      [sid]: { status: patch.status, flagged: patch.flagged, unsure: patch.unsure, excluded: patch.excluded, annotation_count: annotations.length },
    }));
  }, [isImage, patch, annotations.length, sid]);

  const imagesLive = useMemo(() => images.map((i) => (overrides[i.slide_id] ? { ...i, ...overrides[i.slide_id] } : i)), [images, overrides]);

  useEffect(() => {
    if (!areaEl) return;
    const observer = new ResizeObserver(() => setArea({ w: areaEl.clientWidth, h: areaEl.clientHeight }));
    observer.observe(areaEl);
    setArea({ w: areaEl.clientWidth, h: areaEl.clientHeight });
    return () => observer.disconnect();
  }, [areaEl]);

  useEffect(() => {
    getSlide(sid).then((s) => {
      setSlide(s);
      setActiveSlide(s);
      if (s.active_config_version_id) getConfig(s.active_config_version_id).then(setConfig);
    });
    return () => setActiveSlide(null);
  }, [sid]);

  // Initial patch load: from ?patch=<id> or the first patch in the slide.
  useEffect(() => {
    const paramId = searchParams.get("patch");
    (async () => {
      if (paramId) {
        // Fetched by id, not searched for in a page of the slide's patches: a large slide has far
        // more patches than any one page holds, and a patch past it would silently open patch #0.
        const wanted = await getPatch(Number(paramId)).catch(() => null);
        if (wanted && wanted.slide_id === sid) {
          setPatch(wanted);
          setNoPatches(false);
          // Opened on the whole slide (e.g. from the gallery): zoom to where this patch lies.
          if (mode === "wsi") setWsiFocus({ rect: { x: wanted.x, y: wanted.y, width: wanted.width_l0, height: wanted.height_l0 } });
          return;
        }
      }
      const list = await listPatches(sid, { limit: 1 });
      setPatch(list.items[0] ?? null);
      setNoPatches(list.items.length === 0);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  useEffect(() => {
    if (!patch) return;
    listPatchAnnotations(patch.id).then((list) => {
      setAnnotations(list);
      if (pendingSelect.current !== null) {
        // arrived from the whole-slide view by pressing one of this patch's own annotations
        if ([...list, ...slideAnnotations].some((a) => a.id === pendingSelect.current)) {
          setSelectedAnnId(pendingSelect.current);
          setTool("select");
        }
        pendingSelect.current = null;
      }
    });
    history.reset();
    if (pendingSelect.current === null) setSelectedAnnId(null);
    if (isImage !== true) {
      // Replace, not push: which patch is open is not a step of its own, so Back leaves the workspace.
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("patch", String(patch.id));
          return next;
        },
        { replace: true },
      );
      refreshTotals();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patch?.id]);

  // Fetch the next patch's image in the background while this one is annotated, so moving on
  // (D, or Next) shows it at once: the browser keeps it, as it is asked for with the slide's version.
  useEffect(() => {
    if (!patch || isImage !== false || !slide || patch.slide_id !== sid) return;
    let cancelled = false;
    const version = slide.image_version;
    nextPatch(sid, patch.patch_index, "next")
      .then((next) => {
        if (cancelled || !next) return;
        const img = new Image();
        img.src = dynamicPatchUrl(sid, next.x, next.y, next.width, next.height, next.level, version);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patch?.id, isImage, slide?.image_version, sid]);

  useEffect(() => {
    if (!patch || isImage !== false || patch.slide_id !== sid) {
      setBorrowed([]);
      return;
    }
    let cancelled = false;
    listOverlappingAnnotations(patch.id)
      .then((list) => !cancelled && setBorrowed(list))
      .catch(() => !cancelled && setBorrowed([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patch?.id, isImage, mode]);

  /** After switching patch size: open the patch of the new grid at the same spot of the slide. */
  async function afterGridChange() {
    const cur = patch;
    let next: Patch | null = null;
    if (cur) {
      const cx = Math.round(cur.x + cur.width_l0 / 2);
      const cy = Math.round(cur.y + cur.height_l0 / 2);
      next = (await listPatches(sid, { bbox: `${cx},${cy},${cx + 1},${cy + 1}`, limit: 1 })).items[0] ?? null;
    }
    next = next ?? (await listPatches(sid, { limit: 1 })).items[0] ?? null;
    getSlide(sid).then(setSlide).catch(() => undefined);
    setPatch(next);
    setNoPatches(next === null);
    setGridRefresh((n) => n + 1);
    comments.reload(); // those on the patches that were replaced
  }

  function openComment(c: SlideComment) {
    setSideTab("comments");
    setActiveComment(c.id);
  }

  /** Show what a comment is about: its patch, or the patch it lies in -- or, where there is none, the spot on the slide. */
  async function goToComment(c: SlideComment) {
    setActiveComment(c.id);
    const annotationId = c.annotation_id;
    const here = annotationId != null && (annotations.some((a) => a.id === annotationId) || borrowedEntry(annotationId) || onSlide.some((a) => a.id === annotationId));
    if (here) {
      setTool("select");
      setSelectedAnnId(annotationId);
      return;
    }
    if (isImage || c.x == null || c.y == null) return;
    if (c.patch_id != null) return openPatchById(c.patch_id);
    const [cx, cy] = [Math.floor(c.x + (c.width ?? 0) / 2), Math.floor(c.y + (c.height ?? 0) / 2)];
    const there = (await listPatches(sid, { bbox: `${cx},${cy},${cx + 1},${cy + 1}`, limit: 1 }).catch(() => null))?.items[0];
    if (there) {
      if (there.id !== patch?.id) {
        pendingSelect.current = annotationId;
        setPatch(there);
      }
      return;
    }
    setWsiFocus({ rect: { x: c.x, y: c.y, width: Math.max(c.width ?? 0, 1000), height: Math.max(c.height ?? 0, 1000) } });
    setMode("wsi");
  }

  /** Shapes arrived from outside the drawing tools -- an import, or accepted suggestions: they land in this
   * patch, its neighbours and on the whole slide, so reload all three. */
  /** The classes changed under the page (an import made new ones). */
  function reloadConfig() {
    if (slide?.active_config_version_id) getConfig(slide.active_config_version_id).then(setConfig).catch(() => undefined);
  }

  function afterImport() {
    const cur = patch;
    history.reset();
    listSlideAnnotations(sid, "slide", { light: true }).then(setSlideAnnotations).catch(() => undefined);
    if (!cur) return;
    listPatchAnnotations(cur.id).then(setAnnotations).catch(() => undefined);
    getPatch(cur.id).then(setPatch).catch(() => undefined); // its status may have changed
    if (!isImage) {
      listOverlappingAnnotations(cur.id).then(setBorrowed).catch(() => undefined);
      refreshTotals();
      setGridRefresh((n) => n + 1);
    }
  }

  function refreshTotals() {
    listPatches(sid, { limit: 1 }).then((r) => setTotals((t) => ({ ...t, total: r.total })));
    listPatches(sid, { status: "annotated,reviewed", limit: 1 }).then((r) => setTotals((t) => ({ ...t, done: r.total })));
  }

  const classes = config?.annotation_classes ?? [];
  const borrowedEntry = (id: number | null) => borrowed.find((o) => o.annotation.id === id) ?? null;
  const slideLevel = (id: number | null) => slideAnnotations.find((a) => a.id === id) ?? null;
  const selectedAnn =
    annotations.find((a) => a.id === selectedAnnId) ?? borrowedEntry(selectedAnnId)?.annotation ?? slideLevel(selectedAnnId) ?? null;
  const selectedIsSlideLevel = slideLevel(selectedAnnId) !== null;
  const selectedOwner = borrowedEntry(selectedAnnId)?.owner ?? null;

  // The project's configuration decides which drawing tools are offered; Select is always there.
  const visibleTools = [PAN_TOOL, ...toolsFor(config?.enabled_tools)]; // Pan: drag to move the patch around
  useEffect(() => {
    // The remembered tool is switched off in this project.
    if (config && !wsiActive && !visibleTools.some((t) => t.id === tool)) setTool("select");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.id, tool, wsiActive]);

  useEffect(() => {
    if (!activeClassId && classes.length) setActiveClassId(classes[0].id);
  }, [classes.length]);

  // Every patch opens fitted to the window, whatever its size (a 2048 px patch shrinks to fit, a small
  // crop is enlarged); `zoom` is a multiplier on that fit. Out to half the fit, in to 4 (images: 8)
  // screen pixels per patch pixel.
  const fitZoom =
    patch && area.w > 0 ? Math.max(0.02, Math.min(8, (area.w - 48) / patch.width, (area.h - 48) / patch.height)) : 1;
  const effectiveZoom = fitZoom * zoom;
  const MIN_ZOOM = 0.5;
  const maxZoom = Math.max(1, (isImage ? 8 : 4) / fitZoom);
  const clampZoom = (z: number) => Math.min(maxZoom, Math.max(MIN_ZOOM, z));

  // The patch moves freely in the view, like the whole slide: `offset` is where its top-left corner lies
  // in the view (screen px), set straight on the element so a drag does not re-render the page.
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const offset = useRef({ x: 0, y: 0 });
  const layout = useRef({ ez: effectiveZoom, w: 0, h: 0, areaW: 0, areaH: 0 });
  layout.current = { ez: effectiveZoom, w: (patch?.width ?? 0) * effectiveZoom, h: (patch?.height ?? 0) * effectiveZoom, areaW: area.w, areaH: area.h };

  function placePatch(x: number, y: number) {
    const { w, h, areaW, areaH } = layout.current;
    const keep = 64; // a part of the patch always stays in view
    offset.current = {
      x: Math.min(areaW - keep, Math.max(keep - w, x)),
      y: Math.min(areaH - keep, Math.max(keep - h, y)),
    };
    const el = canvasWrapRef.current;
    if (el) el.style.transform = `translate3d(${offset.current.x}px, ${offset.current.y}px, 0)`;
  }
  const centerPatch = () => placePatch((layout.current.areaW - layout.current.w) / 2, (layout.current.areaH - layout.current.h) / 2);

  // Zoom eases to its target about a point: the patch pixel under the cursor stays under the cursor.
  const zoomRef = useRef({ zoom, clampZoom, fitZoom });
  zoomRef.current = { zoom, clampZoom, fitZoom };
  const zoomTarget = useRef<number | null>(null);
  const zoomAnchor = useRef<{ px: number; py: number; sx: number; sy: number } | null>(null);
  const zoomFrame = useRef(0);
  const recenter = useRef(true);

  function zoomAt(factor: number, clientX?: number, clientY?: number) {
    const { zoom: z, clampZoom: clamp } = zoomRef.current;
    const target = clamp((zoomTarget.current ?? z) * factor);
    const box = areaEl?.getBoundingClientRect();
    if (box) {
      const sx = (clientX ?? box.left + box.width / 2) - box.left; // buttons zoom about the middle of the view
      const sy = (clientY ?? box.top + box.height / 2) - box.top;
      const ez = layout.current.ez;
      zoomAnchor.current = { px: (sx - offset.current.x) / ez, py: (sy - offset.current.y) / ez, sx, sy };
    }
    zoomTarget.current = target;
    if (!zoomFrame.current) zoomFrame.current = requestAnimationFrame(stepZoom);
  }

  function stepZoom() {
    zoomFrame.current = 0;
    const target = zoomTarget.current;
    if (target === null) return;
    const z = zoomRef.current.zoom;
    const near = Math.abs(Math.log(target / z)) < 0.004;
    const next = near ? target : Math.exp(Math.log(z) + (Math.log(target) - Math.log(z)) * 0.35);
    zoomRef.current.zoom = next;
    setZoom(next);
    if (near) zoomTarget.current = null;
    else zoomFrame.current = requestAnimationFrame(stepZoom);
  }

  function fitPatch() {
    cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = 0;
    zoomTarget.current = null;
    zoomAnchor.current = null;
    recenter.current = true;
    setZoom(1);
    centerPatch(); // when the zoom is already 1 nothing re-renders
  }

  useEffect(() => () => cancelAnimationFrame(zoomFrame.current), []);
  // Each patch opens in the middle of the view (also back from the whole-slide view: a new view element).
  const placedFor = useRef<{ patchId?: number; el: HTMLDivElement | null; areaW?: number; areaH?: number }>({ el: null });

  useLayoutEffect(() => {
    if (placedFor.current.patchId !== patch?.id || placedFor.current.el !== canvasWrapRef.current) recenter.current = true;
    // Resized while showing the whole patch (Fit): it fits the new size, so it goes back to the middle.
    if (zoom === 1 && !zoomAnchor.current && (placedFor.current.areaW !== area.w || placedFor.current.areaH !== area.h)) recenter.current = true;
    const anchor = zoomAnchor.current;
    if (recenter.current && area.w > 0 && patch) {
      recenter.current = false;
      zoomAnchor.current = null;
      centerPatch();
      placedFor.current = { patchId: patch.id, el: canvasWrapRef.current, areaW: area.w, areaH: area.h };
    } else if (anchor) {
      placePatch(anchor.sx - anchor.px * effectiveZoom, anchor.sy - anchor.py * effectiveZoom);
      if (zoomTarget.current === null) zoomAnchor.current = null;
    } else {
      placePatch(offset.current.x, offset.current.y); // the view was resized: keep the patch in it
    }
    placedFor.current = { ...placedFor.current, areaW: area.w, areaH: area.h };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveZoom, area.w, area.h, patch?.id, patch?.slide_id, areaEl]);

  // Mouse: the wheel zooms about the cursor; dragging moves the patch around -- with the Pan tool (H),
  // or with the middle button in any tool.
  const toolRef = useRef(tool);
  toolRef.current = tool;
  useEffect(() => {
    if (!areaEl) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY; // lines -> pixels
      zoomAt(Math.exp(-delta * 0.002), e.clientX, e.clientY);
    };
    let drag: { x: number; y: number; id: number } | null = null;
    const onDown = (e: PointerEvent) => {
      const panning = e.button === 1 || (e.button === 0 && toolRef.current === "pan");
      if (!panning) return;
      e.preventDefault(); // no autoscroll cursor, no text selection
      e.stopPropagation(); // a pan, not the start of a shape
      drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      areaEl.setPointerCapture(e.pointerId);
      areaEl.style.cursor = "grabbing";
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      placePatch(offset.current.x + e.clientX - drag.x, offset.current.y + e.clientY - drag.y);
      drag = { ...drag, x: e.clientX, y: e.clientY };
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      areaEl.style.cursor = "";
    };
    areaEl.addEventListener("wheel", onWheel, { passive: false });
    areaEl.addEventListener("pointerdown", onDown, true);
    areaEl.addEventListener("pointermove", onMove);
    areaEl.addEventListener("pointerup", onUp);
    areaEl.addEventListener("pointercancel", onUp);
    return () => {
      areaEl.removeEventListener("wheel", onWheel);
      areaEl.removeEventListener("pointerdown", onDown, true);
      areaEl.removeEventListener("pointermove", onMove);
      areaEl.removeEventListener("pointerup", onUp);
      areaEl.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [areaEl]);

  // Whole-slide annotations as they lie in this patch; edited here, they may be moved anywhere on the slide.
  const onSlide = useMemo<LayerShape[]>(() => {
    if (!patch || isImage || !slide?.width_l0 || !slide.height_l0) return [];
    const sx = patch.width_l0 / patch.width;
    const sy = patch.height_l0 / patch.height;
    const bounds = { x0: -patch.x / sx, y0: -patch.y / sy, x1: (slide.width_l0 - patch.x) / sx, y1: (slide.height_l0 - patch.y) / sy };
    return projectSlideShapes(visibleByClass(slideAnnotations, hiddenClassIds), patch).map((shape) => ({ ...shape, bounds }));
  }, [slideAnnotations, patch, isImage, slide?.width_l0, slide?.height_l0, hiddenClassIds]);

  // Overlapping patches' annotations, in this patch's pixels. Each is kept inside its own patch when moved.
  const borrowedShapes = useMemo<LayerShape[]>(() => {
    if (!patch) return [];
    const sx = patch.width_l0 / patch.width;
    const sy = patch.height_l0 / patch.height;
    return borrowed.filter(({ annotation: a }) => visibleByClass([a], hiddenClassIds).length).map(({ annotation: a, owner }) => ({
      id: a.id,
      type: a.type,
      points: (a.coordinates_level0 as [number, number][]).map((pt) => level0ToLocal(patch, pt)),
      class_id: a.class_id,
      unsure: a.unsure,
      excluded: a.excluded,
      bounds: {
        x0: (owner.x - patch.x) / sx,
        y0: (owner.y - patch.y) / sy,
        x1: (owner.x + owner.width_l0 - patch.x) / sx,
        y1: (owner.y + owner.height_l0 - patch.y) / sy,
      },
    }));
  }, [borrowed, patch, hiddenClassIds]);

  const patchOrigin = useMemo(() => {
    if (!patch) return null;
    return { x: patch.x, y: patch.y, level: patch.level, downsample: patch.width_l0 / patch.width };
  }, [patch]);

  async function handleShapeComplete(type: GeometryType, points: Point[]) {
    if (!patch || patch.slide_id !== sid) return;
    if (!activeClassId) {
      pushToast("Select a diagnostic class first", "error");
      return;
    }
    setSaveState("saving");
    try {
      const created = await createAnnotation(patch.id, {
        type,
        class_id: activeClassId,
        coordinates_patch_local: points,
        created_by: annotatorName,
      });
      setAnnotations((prev) => [...prev, created]);
      setSaveState("saved");
      const key = keyOf(created.id, true);
      history.push({
        label: `create ${type}`,
        do: async () => {
          const recreated = await createAnnotation(patch.id, {
            type,
            class_id: activeClassId,
            coordinates_patch_local: points,
            created_by: annotatorName,
          });
          bind(key, recreated.id);
          setAnnotations((prev) => [...prev, recreated]);
        },
        undo: async () => {
          const id = idOf(key);
          await deleteAnnotation(id);
          setAnnotations((prev) => prev.filter((a) => a.id !== id));
        },
      });
      setPatch((p) => (p && p.status === "unannotated" ? { ...p, status: "annotated" } : p));
      setGridRefresh((n) => n + 1);
    } catch (e) {
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save annotation", "error");
    }
  }

  /**
   * Changes an existing annotation -- its shape, class, flags or notes. The screen updates at once,
   * the save follows, and the change goes on the undo stack (undo puts the previous values back).
   */
  async function editAnnotation(id: number, fields: AnnotationFields, label: string) {
    const target = annotations.find((a) => a.id === id);
    if (!target || patch?.slide_id !== sid) return;
    const before = Object.fromEntries(Object.keys(fields).map((key) => [key, target[key as keyof AnnotationFields]])) as AnnotationFields;
    const replace = (updated: GeometryAnnotation) => setAnnotations((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    const key = keyOf(id);
    const send = async (f: AnnotationFields) => replace(await updateAnnotation(idOf(key), f));

    setSaveState("saving");
    replace({ ...target, ...fields });
    try {
      await send(fields);
      if (target.whole_patch) syncPatchLabel();
      setSaveState("saved");
      history.push({ label, do: () => send(fields), undo: () => send(before) });
    } catch (e) {
      replace(target); // the save failed: put it back to what the server still has
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save the change", "error");
    }
  }

  /** Like editAnnotation, for an annotation of an overlapping patch; `fields` are in its owner's pixels. */
  async function editBorrowed(id: number, fields: AnnotationFields, label: string) {
    const entry = borrowedEntry(id);
    if (!entry || patch?.slide_id !== sid) return;
    const target = entry.annotation;
    const before = Object.fromEntries(Object.keys(fields).map((key) => [key, target[key as keyof AnnotationFields]])) as AnnotationFields;
    const replace = (updated: GeometryAnnotation) =>
      setBorrowed((prev) => prev.map((o) => (o.annotation.id === updated.id ? { ...o, annotation: updated } : o)));
    const key = keyOf(id);
    const send = async (f: AnnotationFields) => replace(await updateAnnotation(idOf(key), f));

    const shown = { ...target, ...fields };
    if (fields.coordinates_patch_local) {
      shown.coordinates_level0 = (fields.coordinates_patch_local as Point[]).map((pt) => localToLevel0(entry.owner, pt));
    }
    setSaveState("saving");
    replace(shown);
    try {
      await send(fields);
      setSaveState("saved");
      history.push({ label, do: () => send(fields), undo: () => send(before) });
    } catch (e) {
      replace(target);
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save the change", "error");
    }
  }

  /** Like editAnnotation, for an annotation drawn on the whole slide (Level-0 coordinates only). */
  async function editSlideLevel(id: number, fields: AnnotationFields, label: string) {
    const target = slideLevel(id);
    if (!target || patch?.slide_id !== sid) return;
    const before = Object.fromEntries(Object.keys(fields).map((key) => [key, target[key as keyof AnnotationFields]])) as AnnotationFields;
    const replace = (updated: GeometryAnnotation) => setSlideAnnotations((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    const key = keyOf(id);
    const send = async (f: AnnotationFields) => replace(await updateAnnotation(idOf(key), f));

    setSaveState("saving");
    replace({ ...target, ...fields });
    try {
      await send(fields);
      setSaveState("saved");
      history.push({ label, do: () => send(fields), undo: () => send(before) });
    } catch (e) {
      replace(target);
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save the change", "error");
    }
  }

  const editAny = (id: number, fields: AnnotationFields, label: string) =>
    borrowedEntry(id) ? editBorrowed(id, fields, label) : slideLevel(id) ? editSlideLevel(id, fields, label) : editAnnotation(id, fields, label);

  /** A shape's new points -- and, when the brush reworked it into another kind of shape, its new type. */
  const handleShapeEdit = (id: number, points: Point[], type?: GeometryType) => {
    const kind = type ? { type } : {};
    const entry = borrowedEntry(id);
    if (entry && patch) {
      // Drawn in this patch's pixels; stored in the pixels of the patch it belongs to.
      return editBorrowed(id, { ...kind, coordinates_patch_local: points.map((pt) => localToLocal(patch, entry.owner, pt)) }, "edit shape");
    }
    if (slideLevel(id) && patch) {
      return editSlideLevel(id, { ...kind, coordinates_level0: points.map((pt) => localToLevel0(patch, pt)) }, "edit shape");
    }
    return editAnnotation(id, { ...kind, coordinates_patch_local: points }, "edit shape");
  };

  /** A piece the eraser cut off a shape: a shape like the one it came from, kept where that one is kept. */
  async function createLike(sourceId: number, points: Point[]) {
    if (!patch || patch.slide_id !== sid) return;
    const entry = borrowedEntry(sourceId);
    const onWholeSlide = slideLevel(sourceId);
    const source = entry?.annotation ?? onWholeSlide ?? annotations.find((a) => a.id === sourceId);
    if (!source) return;
    const common = {
      type: "freehand" as const,
      class_id: source.class_id,
      created_by: annotatorName,
      notes: source.notes ?? undefined,
      unsure: source.unsure,
      flagged: source.flagged,
    };
    const make = () =>
      onWholeSlide
        ? createSlideAnnotation(sid, { ...common, coordinates_level0: points.map((pt) => localToLevel0(patch, pt)) })
        : entry
          ? createAnnotation(entry.owner.id, { ...common, coordinates_patch_local: points.map((pt) => localToLocal(patch, entry.owner, pt)) })
          : createAnnotation(patch.id, { ...common, coordinates_patch_local: points });
    const add = (a: GeometryAnnotation) =>
      onWholeSlide
        ? setSlideAnnotations((prev) => [...prev, a])
        : entry
          ? setBorrowed((prev) => [...prev, { owner: entry.owner, annotation: a }])
          : setAnnotations((prev) => [...prev, a]);
    const drop = (id: number) =>
      onWholeSlide
        ? setSlideAnnotations((prev) => prev.filter((a) => a.id !== id))
        : entry
          ? setBorrowed((prev) => prev.filter((o) => o.annotation.id !== id))
          : setAnnotations((prev) => prev.filter((a) => a.id !== id));
    setSaveState("saving");
    try {
      const created = await make();
      add(created);
      setSaveState("saved");
      const key = keyOf(created.id, true);
      history.push({
        label: "split shape",
        do: async () => {
          const recreated = await make();
          bind(key, recreated.id);
          add(recreated);
        },
        undo: async () => {
          const id = idOf(key);
          await deleteAnnotation(id);
          drop(id);
        },
      });
    } catch (e) {
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to save annotation", "error");
    }
  }

  /** One brush stroke: it may reshape, split or remove several shapes, and is undone as one step. */
  async function handleBrush(changes: BrushChange[]) {
    await history.batch("brush stroke", async () => {
      for (const change of changes) {
        if (change.kind === "edit") await handleShapeEdit(change.id, change.points, change.type);
        else if (change.kind === "delete") await deleteById(change.id);
        else if (change.like === null) await handleShapeComplete("freehand", change.points);
        else await createLike(change.like, change.points);
      }
    });
  }

  const handleDeleteSelected = () => (selectedAnnId ? deleteById(selectedAnnId) : undefined);

  async function deleteById(id: number) {
    const onWholeSlide = slideLevel(id);
    if (onWholeSlide) return deleteSlideLevel(onWholeSlide);
    const entry = borrowedEntry(id); // an overlapping patch's annotation, deleted from that patch
    const target = entry?.annotation ?? annotations.find((a) => a.id === id);
    const patchId = target?.patch_id; // the patch view only ever holds patch-drawn annotations
    if (!target || patchId == null) return;
    const drop = (id: number) =>
      entry ? setBorrowed((prev) => prev.filter((o) => o.annotation.id !== id)) : setAnnotations((prev) => prev.filter((a) => a.id !== id));
    const add = (a: GeometryAnnotation) =>
      entry ? setBorrowed((prev) => [...prev, { owner: entry.owner, annotation: a }]) : setAnnotations((prev) => [...prev, a]);
    const key = keyOf(target.id); // undo recreates it under another id; redo must delete that one
    setSaveState("saving");
    try {
      await deleteAnnotation(target.id);
      drop(target.id);
      if (target.whole_patch && !entry) syncPatchLabel();
      setSelectedAnnId((selected) => (selected === target.id ? null : selected));
      setSaveState("saved");
      history.push({
        label: "delete annotation",
        do: async () => {
          const gone = idOf(key);
          await deleteAnnotation(gone);
          drop(gone);
        },
        undo: async () => {
          const recreated = await createAnnotation(patchId, {
            type: target.type,
            class_id: target.class_id,
            coordinates_patch_local: target.coordinates_patch_local,
            created_by: target.created_by ?? annotatorName,
          });
          bind(key, recreated.id);
          add(recreated);
        },
      });
      setGridRefresh((n) => n + 1);
    } catch (e) {
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to delete annotation", "error");
    }
  }

  async function deleteSlideLevel(target: GeometryAnnotation) {
    const copy = {
      type: target.type,
      class_id: target.class_id,
      coordinates_level0: target.coordinates_level0 as [number, number][],
      created_by: target.created_by ?? annotatorName,
      notes: target.notes ?? undefined,
      unsure: target.unsure,
      flagged: target.flagged,
    };
    const key = keyOf(target.id); // undo recreates it under another id; redo must delete that one
    setSaveState("saving");
    try {
      await deleteAnnotation(target.id);
      setSlideAnnotations((prev) => prev.filter((a) => a.id !== target.id));
      setSelectedAnnId((selected) => (selected === target.id ? null : selected));
      setSaveState("saved");
      history.push({
        label: "delete annotation",
        do: async () => {
          const gone = idOf(key);
          await deleteAnnotation(gone);
          setSlideAnnotations((prev) => prev.filter((a) => a.id !== gone));
        },
        undo: async () => {
          const recreated = await createSlideAnnotation(sid, copy);
          bind(key, recreated.id);
          setSlideAnnotations((prev) => [...prev, recreated]);
        },
      });
    } catch (e) {
      setSaveState("error");
      pushToast(e instanceof Error ? e.message : "Failed to delete annotation", "error");
    }
  }

  async function goToPatch(direction: "next" | "prev", filter: "any" | "unannotated" | "annotated" | "flagged" = "any") {
    if (!patch) return;
    if (isImage) {
      const target = neighbour(imagesLive, sid, direction, filter);
      if (!target) {
        pushToast(`No more ${filter === "any" ? "" : filter + " "}images in that direction`, "info");
        return;
      }
      navigate(`/projects/${pid}/slides/${target.slide_id}/workspace`);
      return;
    }
    const target = await nextPatch(sid, patch.patch_index, direction, filter);
    if (!target) {
      pushToast(`No more ${filter === "any" ? "" : filter + " "}patches in that direction`, "info");
      return;
    }
    setPatch(target);
  }

  /** A Patch Label's whole-patch shape was edited or deleted, which changes the label: show the new one. */
  function syncPatchLabel() {
    if (!patch) return;
    const id = patch.id;
    getPatch(id)
      .then((fresh) => setPatch((p) => (p && p.id === id ? fresh : p)))
      .catch(() => undefined);
  }

  async function persistPatchFields(fields: Partial<Patch>, advance = false) {
    if (!patch || patch.slide_id !== sid) return;
    setSaveState("saving");
    try {
      const updated = await updatePatch(patch.id, fields as never);
      setPatch(updated);
      if ("patch_label" in fields) setAnnotations(await listPatchAnnotations(patch.id));
      setSaveState("saved");
      setGridRefresh((n) => n + 1);
      if (advance) goToPatch("next"); // Skip / Validate: on to the next patch (or image)
    } catch {
      setSaveState("error");
    }
  }

  useEffect(() => {
    if (wsiActive) return; // the whole-slide view owns the keyboard: Space pans there, it must not jump patches
    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      const picked = !e.ctrlKey && !e.metaKey && !e.altKey ? HOTKEYS[e.key.toLowerCase()] : undefined;
      if (picked && visibleTools.some((t) => t.id === picked)) setTool(picked);

      const classIdx = Number(e.key) - 1;
      if (!Number.isNaN(classIdx) && classes[classIdx]) setActiveClassId(classes[classIdx].id);

      if (e.key === "a" || e.key === "ArrowLeft") goToPatch("prev");
      if (e.key === "d" || e.key === "ArrowRight") goToPatch("next");
      if (e.key === " ") {
        e.preventDefault();
        goToPatch("next", "unannotated");
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        e.shiftKey ? history.redo() : history.undo();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patch, classes, imagesLive, isImage, sid, wsiActive]);

  if (!slide || !config || isImage === null) {
    return <div className="p-space-xl text-center text-slate-400 bg-[#0a0f1d] h-[calc(100vh-3.5rem)]">Loading workspace...</div>;
  }

  if (wsiActive) {
    return (
      <>
      <PatchAreaChoice open={choosingArea} onClose={() => setChoosingArea(false)} onWholeSlide={cutWholeSlide} onTissue={toTissueProcessing} />
      <div className="flex h-[calc(100vh-3.5rem)] overflow-hidden">
      <SlideSidebar projectId={pid} currentId={sid} currentComments={comments.comments} />
      <div className="flex-1 min-w-0">
      <WsiAnnotationView
        slide={slide}
        config={config}
        slideAnnotations={slideAnnotations}
        setSlideAnnotations={setSlideAnnotations}
        comments={comments}
        focus={wsiFocus}
        noPatches={noPatches}
        onModeChange={(next) => (next !== "patch" ? undefined : noPatches ? toPatchGeneration() : setMode("patch"))}
        onOpenPatch={openPatchFromSlide}
        onReviewPatch={(id) => void openPatchById(id, true)}
        onClassesCreated={reloadConfig}
      />
      </div>
      </div>
      </>
    );
  }

  if (!patch || !patchOrigin) {
    // (A slide without patches never gets here: it opens in the whole-slide view above.)
    return noPatches ? (
      <div className="p-space-xl text-center text-slate-300 bg-[#0a0f1d] h-[calc(100vh-3.5rem)]">This image is not ready to annotate yet.</div>
    ) : (
      <div className="p-space-xl text-center text-slate-400 bg-[#0a0f1d] h-[calc(100vh-3.5rem)]">Loading workspace...</div>
    );
  }

  const imageUrl = dynamicPatchUrl(sid, patch.x, patch.y, patch.width, patch.height, patch.level, slide.image_version);
  const switching = patch.slide_id !== sid; // the next image is still loading
  const prog = isImage ? progress(imagesLive) : totals;
  const noun = isImage ? "Image" : "Patch";
  const saveLabel = { idle: "", saving: "Saving...", saved: "Saved", error: "Error saving" }[saveState];

  return (
    <div className="flex flex-col h-[calc(100vh-3.5rem)] bg-[#0a0f1d] text-white overflow-hidden">
      {/* Precision strip */}
      <div className="bg-[#0b1329] border-b border-[#1e293b] px-space-md py-1.5 flex items-center gap-space-md text-body-sm flex-wrap">
        <span className="font-headline-sm">{switching ? "Loading..." : slide.filename}</span>
        {!isImage && <AnnotationModeSwitch mode="patch" onChange={(next) => (next === "wsi" ? showPatchOnSlide() : undefined)} />}
        {!isImage && (
          <GridSwitcher slideId={sid} configVersionId={slide.active_config_version_id} refreshKey={slide.active_grid_key} onChanged={afterGridChange} />
        )}
        {isImage ? (
          <span className="font-mono text-label-sm text-cyan-300">
            {patch.width.toLocaleString()} × {patch.height.toLocaleString()} px
          </span>
        ) : (
          <>
            <span className="text-slate-500">Patch #{patch.patch_index} &middot; id {patch.id}</span>
            <span className="font-mono text-label-sm text-cyan-300">
              L0: X={patch.x.toLocaleString()} Y={patch.y.toLocaleString()}
            </span>
          </>
        )}
        <ImportAnnotationsButton slide={slide} onImported={afterImport} onClassesCreated={reloadConfig} />
        <div className="flex-1" />
        <span className="text-slate-400">
          {isImage ? "Progress" : "Slide Progress"}: {prog.total ? Math.round((prog.done / prog.total) * 100) : 0}% ({prog.done}/{prog.total})
        </span>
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
        {!isImage && <SlideSidebar projectId={pid} currentId={sid} currentComments={comments.comments} />}
        {/* Left: navigator */}
        <div className="w-64 bg-[#0f172a] border-r border-[#1e293b] flex flex-col overflow-hidden">
          {isImage ? (
            <ImageList images={imagesLive} currentId={sid} filter={listFilter} onFilter={setListFilter} onOpen={(id) => navigate(`/projects/${pid}/slides/${id}/workspace`)} />
          ) : (
            <>
              <div className="h-44 relative border-b border-[#1e293b]">
                <WsiViewer slideId={sid} version={slide.image_version} className="w-full h-full" showNavigator={false} showControls={false} onViewportChange={(b, _zoom, s) => { setBbox(b); setMinimapScale(s); }}>
                  <PatchGridOverlay slideId={sid} bbox={bbox} activePatchId={patch.id} activePatch={patch} scale={minimapScale} refreshKey={gridRefresh} onPatchClick={(p) => setPatch(p)} />
                </WsiViewer>
              </div>
              <div className="p-space-sm flex flex-col gap-space-sm overflow-y-auto text-body-sm">
                <div className="text-label-sm text-slate-400">Patch Status Legend</div>
                {Object.entries(PATCH_STATUS_COLORS).map(([status, color]) => (
                  <div key={status} className="flex items-center gap-2 text-label-sm capitalize text-slate-300">
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: color }} />
                    {status}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Center: canvas */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-[#070d1e]">
          <div className="mx-auto mt-space-sm max-w-[calc(100%-1rem)] shrink-0 z-20 bg-[#0f172a]/95 rounded-xl shadow-2xl flex flex-wrap items-center justify-center gap-1 p-1">
            {visibleTools.map((t) => (
              <IconButton key={t.id} icon={t.icon} active={tool === t.id} onClick={() => setTool(t.id)} title={`${t.label} (${t.key})`} />
            ))}
            <div className="w-px h-6 bg-slate-700 mx-1" />
            <ClassChips classes={classes} />
            <div className="w-px h-6 bg-slate-700 mx-1" />
            <IconButton icon="zoom_in" onClick={() => zoomAt(1.25)} title="Zoom in (mouse wheel)" />
            <IconButton icon="zoom_out" onClick={() => zoomAt(1 / 1.25)} title="Zoom out (mouse wheel)" />
            <button onClick={fitPatch} className="text-label-md text-slate-300 px-space-sm" title="Show the whole patch">
              Fit
            </button>
            <span className="font-mono text-label-sm text-slate-400 w-12 text-right" title="Screen pixels per patch pixel">
              {Math.round(effectiveZoom * 100)}%
            </span>
          </div>
          <ToolOptions tool={tool} />

          <div ref={setAreaEl} className={`relative flex-1 min-h-0 overflow-hidden ${tool === "pan" ? "cursor-grab" : ""}`}>
            <div ref={canvasWrapRef} className="absolute left-0 top-0 will-change-transform">
            {switching ? (
              <span className="text-slate-500">Loading image...</span>
            ) : (
            <AnnotationCanvas
              key={patch.id}
              imageUrl={imageUrl}
              patchWidth={patch.width}
              patchHeight={patch.height}
              tool={tool}
              zoom={effectiveZoom}
              annotations={underFills(visibleByClass(annotations, hiddenClassIds))}
              borrowed={[...onSlide, ...borrowedShapes]}
              classes={classes}
              selectedId={selectedAnnId}
              onSelect={(id) => {
                setSelectedAnnId(id);
                if (id !== null) setSideTab("objects"); // where it is edited
              }}
              onShapeComplete={handleShapeComplete}
              onShapeEdit={handleShapeEdit}
              onDeleteSelected={handleDeleteSelected}
              onBrush={handleBrush}
            >
              <SuggestionOverlay suggestions={suggestions} classes={classes} scale={effectiveZoom} highlightId={highlightedSuggestion} />
              <PatchCommentMarks comments={comments.comments} patch={patch} scale={effectiveZoom} activeId={activeComment} onOpen={openComment} />
            </AnnotationCanvas>
            )}
            </div>
          </div>
        </div>

        {/* Right: QC panel */}
        <div className="w-80 bg-surface border-l border-[#1e293b] text-on-surface p-space-md flex flex-col gap-space-md overflow-y-auto">
          <GeneralComments key={sid} store={comments} startOpen={isImage} noun={isImage ? "image" : "slide"} />
          <SideTabs tab={sideTab} onChange={setSideTab} comments={comments.comments} />
          {sideTab === "comments" && <CommentList key={`list-${sid}`} store={comments} activeId={activeComment} onGo={(c) => void goToComment(c)} isImage={isImage} />}
          {/* Kept, not rebuilt: a model's suggestions stay as they are while comments are read. */}
          <div className={`flex-col gap-space-md flex-1 ${sideTab === "objects" ? "flex" : "hidden"}`}>
          <h2 className="font-headline-sm text-headline-sm">Annotation & QC</h2>

          <div>
            <div className="text-label-md text-on-surface-variant mb-1">{noun} Label</div>
            <select
              className="input"
              value={patch.patch_label ?? ""}
              onChange={(e) => persistPatchFields({ patch_label: e.target.value || null })}
            >
              <option value="">-- unset --</option>
              {classes.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name}
                </option>
              ))}
              {OTHER_PATCH_LABELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
            <div className="text-label-sm text-on-surface-variant mt-1">
              A class fills the whole {noun.toLowerCase()} with that class; Mixed and Artifact are labels only.
            </div>
          </div>

          {!switching && (
            <SuggestionsPanel
              projectId={pid}
              patchId={patch.id}
              patchIndex={patch.patch_index}
              slideId={isImage ? null : sid}
              classes={classes}
              noun={noun}
              onShown={setSuggestions}
              onHighlight={setHighlightedSuggestion}
              onAccepted={afterImport}
              onOpenPatch={(id) => void openPatchById(id)}
            />
          )}

          <div>
            <div className="text-label-md text-on-surface-variant mb-1">Objects in {noun} ({annotations.length})</div>
            <div className="flex flex-col gap-1">
              {annotations.map((a) => {
                const cls = classes.find((c) => c.id === a.class_id);
                return (
                  <div
                    key={a.id}
                    onClick={() => {
                      setTool("select"); // objects can only be edited with the Select tool
                      setSelectedAnnId(a.id);
                    }}
                    className={`flex items-center justify-between px-space-sm py-1.5 rounded bg-surface-container-lowest shadow-sm cursor-pointer ${
                      selectedAnnId === a.id ? "ring-1 ring-primary" : ""
                    }`}
                  >
                    <span className="flex items-center gap-1.5 text-label-md">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cls?.color_hex ?? "#94a3b8" }} />
                      {cls?.name ?? "Unclassed"} #{a.id}
                    </span>
                    <span className="text-label-sm text-on-surface-variant capitalize">
                      {a.whole_patch ? `whole ${noun.toLowerCase()} (label)` : a.type.replace("_", " ")}
                    </span>
                  </div>
                );
              })}
              {annotations.length === 0 && <div className="text-body-sm text-on-surface-variant">No objects yet -- draw one with the tools above.</div>}
            </div>
          </div>

          {borrowed.length > 0 && (
            <div data-testid="from-overlapping-patches">
              <div className="text-label-md text-on-surface-variant mb-1">From overlapping patches ({borrowed.length})</div>
              <div className="flex flex-col gap-1">
                {borrowed.map(({ annotation: a, owner }) => {
                  const cls = classes.find((c) => c.id === a.class_id);
                  return (
                    <div
                      key={a.id}
                      onClick={() => {
                        setTool("select");
                        setSelectedAnnId(a.id);
                      }}
                      className={`flex items-center justify-between px-space-sm py-1.5 rounded bg-surface-container-lowest shadow-sm cursor-pointer ${
                        selectedAnnId === a.id ? "ring-1 ring-primary" : ""
                      }`}
                    >
                      <span className="flex items-center gap-1.5 text-label-md">
                        <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cls?.color_hex ?? "#94a3b8" }} />
                        {cls?.name ?? "Unclassed"} #{a.id}
                      </span>
                      <span className="text-label-sm text-on-surface-variant">patch #{owner.patch_index}</span>
                    </div>
                  );
                })}
              </div>
              <p className="text-label-sm text-on-surface-variant mt-1">
                Drawn in a neighbouring patch that shares this area. Edit them here; they stay in the patch they were drawn in.
              </p>
            </div>
          )}

          {onSlide.length > 0 && (
            <div data-testid="from-the-slide">
              <div className="text-label-md text-on-surface-variant mb-1">From the whole slide ({onSlide.length})</div>
              <div className="flex flex-col gap-1">
                {onSlide.map((a) => {
                  const cls = classes.find((c) => c.id === a.class_id);
                  return (
                    <button
                      key={a.id}
                      onClick={() => {
                        setTool("select");
                        setSelectedAnnId(a.id);
                      }}
                      className={`flex items-center justify-between px-space-sm py-1.5 rounded bg-surface-container-low text-left hover:bg-surface-container ${
                        selectedAnnId === a.id ? "ring-1 ring-primary" : ""
                      }`}
                    >
                      <span className="flex items-center gap-1.5 text-label-md">
                        <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cls?.color_hex ?? "#94a3b8" }} />
                        {cls?.name ?? "Unclassed"} #{a.id}
                      </span>
                      <span className="text-label-sm text-on-surface-variant capitalize">{a.type.replace("_", " ")}</span>
                    </button>
                  );
                })}
              </div>
              <p className="text-label-sm text-on-surface-variant mt-1">Drawn on the whole slide; shown here as they lie in this patch. Edit them here or on the whole slide.</p>
            </div>
          )}

          {selectedAnn && (
            <div className="rounded-lg bg-surface-container-low p-space-sm flex flex-col gap-space-sm" data-testid="selected-object">
              <div className="flex items-center justify-between">
                <span className="text-label-md font-headline-sm capitalize">
                  Edit {selectedAnn.type.replace("_", " ")} #{selectedAnn.id}
                </span>
                <button className="text-label-sm text-error hover:underline" onClick={handleDeleteSelected}>
                  Delete
                </button>
              </div>
              <label className="flex flex-col gap-1 text-label-sm text-on-surface-variant">
                Class
                <select
                  className="input"
                  value={selectedAnn.class_id ?? ""}
                  onChange={(e) => editAny(selectedAnn.id, { class_id: e.target.value === "" ? null : Number(e.target.value) }, "change class")}
                >
                  <option value="">Unclassified</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <Checkbox label="Unsure about this object" checked={selectedAnn.unsure} onChange={(v) => editAny(selectedAnn.id, { unsure: v }, "mark unsure")} />
              <Checkbox label="Flag this object" checked={selectedAnn.flagged} onChange={(v) => editAny(selectedAnn.id, { flagged: v }, "flag object")} />
              <TargetComments key={selectedAnn.id} store={comments} target={{ annotationId: selectedAnn.id }} noun="annotation" />
              {selectedIsSlideLevel && (
                <div className="flex items-center justify-between gap-space-sm text-label-sm text-on-surface-variant">
                  <span>Drawn on the whole slide; changes are saved there.</span>
                  <button className="text-primary hover:underline shrink-0" onClick={() => showAnnotationOnSlide(selectedAnn.id)}>
                    Show on whole slide
                  </button>
                </div>
              )}
              {selectedOwner && (
                <p className="text-label-sm text-on-surface-variant">
                  Belongs to patch #{selectedOwner.patch_index}, which overlaps this one; changes are saved there. It can be moved
                  anywhere within that patch.
                </p>
              )}
              <p className="text-label-sm text-on-surface-variant">
                Drag the shape to move it, or its handles to reshape it. Double-click an outline to add a point, a point to remove it.
              </p>
            </div>
          )}

          {!isImage && !switching && <TargetComments key={patch.id} store={comments} target={{ patchId: patch.id }} noun="patch" />}

          <div className="flex flex-col gap-1.5">
            <div className="text-label-md text-on-surface-variant">Quality Assurance Flags</div>
            <Checkbox label="Mark as Ambiguous / Unsure" checked={patch.unsure} onChange={(v) => persistPatchFields({ unsure: v })} />
            <Checkbox label="Flag for Second Pathologist Review" checked={patch.flagged} onChange={(v) => persistPatchFields({ flagged: v })} />
            <Checkbox label={isImage ? "Exclude from Model Training (Blur/Artifact)" : "Exclude from Model Training (Blur/Fold)"} checked={patch.excluded} onChange={(v) => persistPatchFields({ excluded: v })} />
          </div>

          <div className="flex flex-col gap-space-sm mt-auto pt-space-sm border-t border-outline-variant">
            {(patch.status === "reviewed" || patch.status === "skipped") && (
              <div className="flex items-center justify-between gap-space-sm text-label-md" data-testid="review-state">
                <span className={`flex items-center gap-1 ${patch.status === "reviewed" ? "text-emerald-700" : "text-on-surface-variant"}`}>
                  <MaterialIcon name={patch.status === "reviewed" ? "verified" : "skip_next"} className="!text-[16px]" />
                  {patch.status === "reviewed" ? `Validated${patch.reviewed_by ? ` by ${patch.reviewed_by}` : ""}` : "Skipped"}
                </span>
                <button
                  className="text-primary hover:underline"
                  title={patch.status === "reviewed" ? "Take the validation back" : "Put it back in the queue"}
                  onClick={() => persistPatchFields({ status: annotations.length || patch.patch_label ? "annotated" : "unannotated" })}
                >
                  Undo
                </button>
              </div>
            )}
            <div className="flex items-center gap-space-sm">
              <button
                className="flex-1 h-8 rounded bg-surface-container-high text-label-md disabled:opacity-50"
                disabled={patch.status === "skipped"}
                title={`Mark this ${noun.toLowerCase()} skipped and go to the next one`}
                onClick={() => persistPatchFields({ status: "skipped" }, true)}
              >
                Skip
              </button>
              <button
                className="flex-1 h-8 rounded bg-primary-container text-on-primary-container text-label-md disabled:opacity-50"
                disabled={patch.status === "reviewed"}
                title={`Mark this ${noun.toLowerCase()} checked and correct, and go to the next one`}
                onClick={() => persistPatchFields({ status: "reviewed", reviewed_by: annotatorName }, true)}
              >
                Validate
              </button>
            </div>
          </div>
          </div>
        </div>
      </div>

      {/* Bottom footer */}
      <div className="bg-[#0b1329] border-t border-[#1e293b] px-space-md py-space-sm flex items-center justify-between flex-wrap gap-space-sm">
        <Link
          to={isImage ? `/projects/${pid}/images` : `/projects/${pid}/slides/${sid}/gallery`}
          className="text-label-md text-slate-400 hover:text-white flex items-center gap-1"
        >
          <MaterialIcon name="grid_on" className="!text-[16px]" />
          {isImage ? "All images" : "Gallery"}
        </Link>
        <div className="flex items-center gap-space-sm">
          <button onClick={() => goToPatch("prev")} className="px-space-md h-8 rounded bg-surface-container-high text-on-surface text-label-md">
            &larr; Prev (A)
          </button>
          <button onClick={() => goToPatch("next")} className="px-space-md h-8 rounded bg-[#0284c7] text-white text-label-md">
            Next (D) &rarr;
          </button>
          <button onClick={() => goToPatch("next", "unannotated")} className="px-space-md h-8 rounded bg-surface-container-high text-on-surface text-label-md">
            Next Unannotated (Space)
          </button>
          <button
            onClick={() => goToPatch("next", "annotated")}
            title={`Go to the next ${noun.toLowerCase()} that has annotations`}
            className="px-space-md h-8 rounded bg-emerald-900/60 text-emerald-300 text-label-md"
          >
            Next Annotated
          </button>
          <button onClick={() => goToPatch("next", "flagged")} className="px-space-md h-8 rounded bg-amber-900/60 text-amber-300 text-label-md">
            Next Flagged
          </button>
        </div>
        <button
          onClick={() => navigate(`/projects/${pid}/export`)}
          className="text-label-md text-slate-400 hover:text-white flex items-center gap-1"
        >
          <MaterialIcon name="code" className="!text-[16px]" />
          Export
        </button>
      </div>
    </div>
  );
}

function Checkbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-space-sm text-body-md cursor-pointer">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="w-4 h-4" />
      {label}
    </label>
  );
}

const FILTERS: { key: ImageFilter; label: string }[] = [
  { key: "any", label: "All" },
  { key: "unannotated", label: "To do" },
  { key: "flagged", label: "Flagged" },
];

/** The project's images as a scrollable list; the current one is highlighted and kept in view. */
function ImageList({
  images,
  currentId,
  filter,
  onFilter,
  onOpen,
}: {
  images: ImageSummary[];
  currentId: number;
  filter: ImageFilter;
  onFilter: (f: ImageFilter) => void;
  onOpen: (slideId: number) => void;
}) {
  const shown = images.filter((i) => (filter === "unannotated" ? i.status === "unannotated" : filter === "flagged" ? i.flagged : true));
  const currentRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    currentRow.current?.scrollIntoView({ block: "nearest" });
  }, [currentId, filter]);

  return (
    <>
      <div className="p-space-sm border-b border-[#1e293b] flex flex-col gap-space-sm">
        <div className="text-label-sm text-slate-400">Images ({shown.length.toLocaleString()})</div>
        <div className="flex bg-[#0b1329] rounded p-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => onFilter(f.key)}
              className={`flex-1 py-1 rounded text-label-sm ${filter === f.key ? "bg-[#1e293b] text-white" : "text-slate-400 hover:text-white"}`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        {shown.map((img) => {
          const current = img.slide_id === currentId;
          return (
            <button
              key={img.slide_id}
              ref={current ? currentRow : undefined}
              onClick={() => onOpen(img.slide_id)}
              style={{ contentVisibility: "auto", containIntrinsicSize: "48px" }}
              className={`w-full flex items-center gap-space-sm px-space-sm py-1 text-left border-l-2 ${
                current ? "bg-[#1e293b] border-cyan-400" : "border-transparent hover:bg-[#162036]"
              }`}
            >
              <img src={thumbnailUrl(img.slide_id, 96)} alt="" loading="lazy" className="w-10 h-10 rounded object-cover bg-[#0b1329] shrink-0" />
              <span className="flex-1 min-w-0">
                <span className="block truncate text-label-md text-slate-200" title={img.filename}>
                  {img.filename}
                </span>
                <span className="block text-label-sm text-slate-500">
                  {img.annotation_count} object{img.annotation_count === 1 ? "" : "s"}
                </span>
              </span>
              {img.flagged && <MaterialIcon name="flag" className="!text-[14px] text-red-400" />}
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                title={img.status}
                style={{ backgroundColor: PATCH_STATUS_COLORS[img.status] ?? "#64748b" }}
              />
            </button>
          );
        })}
        {shown.length === 0 && <div className="p-space-md text-body-sm text-slate-500">Nothing here.</div>}
      </div>
    </>
  );
}
