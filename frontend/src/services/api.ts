import { optionsQuery, selectionQuery, summaryQuery, type ExportOptions, type ExportSummary } from "../utils/exportOptions";
import type {
  ConfigUsage,
  ConfigVersion,
  DatasetImportPreview,
  DatasetImportResult,
  DatasetOptions,
  DatasetSplit,
  GeometryAnnotation,
  GeometryType,
  GridRemoval,
  GridSpec,
  OverlappingAnnotation,
  PatchGrid,
  ProjectGrid,
  Patch,
  ImageList,
  PatchListResponse,
  PatchStatus,
  Project,
  ProjectDetail,
  ProjectVersions,
  Recipe,
  RunSplit,
  RecipeDetail,
  Slide,
  SlideBatchImportResult,
  SlideComment,
  SlideSuggestState,
  SplitName,
  SplitSettings,
  Suggestion,
  TrainedModel,
  TissueRegion,
  TissueRegions,
  TissueSource,
  TrainerStatus,
  TrainingReadiness,
  TrainingRun,
  WsiFormats,
} from "../types/api";

// Same address as the page (the dev server proxies /api to the backend; in production the backend
// serves the page), so the sign-in cookie reaches every request -- images and tiles included.
export const API_BASE = import.meta.env.VITE_API_BASE ?? "/api";

let onUnauthorized: () => void = () => undefined;
/** Called when the server answers 401 (not signed in, or the session ended). */
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

/** FastAPI returns `detail` as a string for our own errors and as a list of
 * {loc, msg} objects for request-validation errors -- flatten both to text. */
function describeDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d: { loc?: unknown[]; msg?: string }) => {
        const field = Array.isArray(d.loc) ? d.loc.slice(1).join(".") : "";
        return field ? `${field}: ${d.msg}` : String(d.msg ?? JSON.stringify(d));
      })
      .join("; ");
  }
  return JSON.stringify(detail);
}

export class ApiError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, detail: unknown) {
    super(describeDetail(detail));
    this.status = status;
    this.detail = detail;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers:
      options.body && !(options.body instanceof FormData)
        ? { "Content-Type": "application/json", ...options.headers }
        : options.headers,
  });
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/")) onUnauthorized();
    let detail: unknown;
    try {
      detail = await res.json();
    } catch {
      detail = await res.text();
    }
    throw new ApiError(res.status, (detail as { detail?: unknown })?.detail ?? detail);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (!entries.length) return "";
  return "?" + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
}

// ---- Projects ----
export const listProjects = () => request<Project[]>("/projects");
/** `?version=` on a read: a saved version of the project instead of the work as it is now (not opened by it). */
const withVersion = (path: string, version?: number | null) =>
  version == null ? path : `${path}${path.includes("?") ? "&" : "?"}version=${version}`;

export const getProject = (id: number, version?: number | null) => request<ProjectDetail>(withVersion(`/projects/${id}`, version));
export const createProject = (payload: unknown) =>
  request<ProjectDetail>("/projects", { method: "POST", body: JSON.stringify(payload) });
export const updateProject = (id: number, payload: unknown) =>
  request<ProjectDetail>(`/projects/${id}`, { method: "PUT", body: JSON.stringify(payload) });
export const deleteProject = (id: number) => request<void>(`/projects/${id}`, { method: "DELETE" });

// ---- Versions of a project's work ----
export const listProjectVersions = (projectId: number) => request<ProjectVersions>(`/projects/${projectId}/versions`);
export const saveProjectVersion = (projectId: number, payload: { name: string | null; note: string | null }) =>
  request<ProjectVersions>(`/projects/${projectId}/versions`, { method: "POST", body: JSON.stringify(payload) });
/** Opens a version: the project then shows what it holds. Unsaved changes are refused unless discarded. */
export const openProjectVersion = (projectId: number, versionId: number, discardChanges: boolean) =>
  request<ProjectVersions>(`/projects/${projectId}/versions/${versionId}/switch`, {
    method: "POST",
    body: JSON.stringify({ discard_changes: discardChanges }),
  });
export const updateProjectVersion = (projectId: number, versionId: number, payload: { name: string; note: string | null }) =>
  request<ProjectVersions>(`/projects/${projectId}/versions/${versionId}`, { method: "PUT", body: JSON.stringify(payload) });
export const deleteProjectVersion = (projectId: number, versionId: number) =>
  request<ProjectVersions>(`/projects/${projectId}/versions/${versionId}`, { method: "DELETE" });

// ---- Config versions ----
export const getConfig = (id: number) => request<ConfigVersion>(`/configs/${id}`);
export const updateConfig = (id: number, payload: unknown) =>
  request<ConfigVersion>(`/configs/${id}`, { method: "PUT", body: JSON.stringify(payload) });
export interface ClassSyncItem {
  id?: number;
  name: string;
  color_hex: string;
  code: number | null;
}
export const getConfigUsage = (id: number) => request<ConfigUsage>(`/configs/${id}/usage`);

// ---- Slides ----
/** With a version: that version's slides, under the ids they have in it (only meaningful with the same version). */
export const listSlides = (projectId: number, version?: number | null) =>
  request<Slide[]>(withVersion(`/projects/${projectId}/slides`, version));
export const getSlide = (id: number) => request<Slide>(`/slides/${id}`);
export const deleteSlide = (id: number) => request<void>(`/slides/${id}`, { method: "DELETE" });
export const getWsiFormats = () => request<WsiFormats>("/wsi-formats");

export const importSlideByPath = (projectId: number, path: string, configVersionId?: number) =>
  request<SlideBatchImportResult>(`/projects/${projectId}/slides/import-path`, {
    method: "POST",
    body: JSON.stringify({ path, config_version_id: configVersionId }),
  });

export interface UploadItem {
  file: File;
  /** Path relative to the picked folder (or just the file name). Sent in a
   * manifest because browsers only transmit a bare name per file part -- this
   * is what keeps a folder's structure (e.g. Slide.mrxs next to Slide/). */
  path: string;
}

export class UploadAborted extends Error {
  constructor() {
    super("Upload cancelled");
  }
}

/** Uploads any mix of slide files, folder contents and .zip archives in one
 * request. Uses XMLHttpRequest rather than fetch because fetch can't report
 * upload progress, which matters for multi-gigabyte slides. */
export function uploadSlides(
  projectId: number,
  items: UploadItem[],
  opts: {
    configVersionId?: number;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    /** Fired when every byte has been sent; the server is then still unpacking/reading. */
    onSent?: () => void;
  } = {},
): { promise: Promise<SlideBatchImportResult>; abort: () => void } {
  return sendFiles<SlideBatchImportResult>(`/projects/${projectId}/slides/upload${qs({ config_version_id: opts.configVersionId })}`, items, opts);
}

/** Sends files with their paths (a manifest) to an upload route, reporting progress. */
function sendFiles<T>(
  path: string,
  items: UploadItem[],
  opts: { onProgress?: (sentBytes: number, totalBytes: number) => void; onSent?: () => void } = {},
): { promise: Promise<T>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<T>((resolve, reject) => {
    const form = new FormData();
    for (const item of items) form.append("files", item.file, item.file.name);
    form.append("manifest", JSON.stringify(items.map((i) => i.path)));

    xhr.open("POST", `${API_BASE}${path}`);
    // Firefox fires the upload's "load" only once the server answers, not when the last byte is
    // sent. A big slide then sits at 100% while the server reads it, which looks like a stalled
    // upload -- so reaching 100% counts as sent too.
    let sent = false;
    const markSent = () => {
      if (sent) return;
      sent = true;
      opts.onSent?.();
    };
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      opts.onProgress?.(e.loaded, e.total);
      if (e.total > 0 && e.loaded >= e.total) markSent();
    };
    xhr.upload.onload = markSent;
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error body */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as T);
      else reject(new ApiError(xhr.status, (body as { detail?: unknown } | null)?.detail ?? (xhr.responseText || xhr.statusText)));
    };
    xhr.onerror = () => reject(new Error("Network error -- is the backend running?"));
    xhr.onabort = () => reject(new UploadAborted());
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}

// ---- Importing a dataset: images or slides with their annotations ----
/** What to do with a label of the files: a class (by id), make a class of that name, import without a class, or leave out. */
export type ImportLabelChoice = number | "new" | "skip" | "unlabeled";
export const startDatasetImport = (projectId: number) => request<{ id: string }>(`/projects/${projectId}/imports`, { method: "POST" });
export const sendDatasetImportFiles = (
  projectId: number,
  importId: string,
  items: UploadItem[],
  opts: { onProgress?: (sentBytes: number, totalBytes: number) => void; onSent?: () => void } = {},
) => sendFiles<{ files: number; skipped: { name: string; reason: string }[]; warnings: string[] }>(`/projects/${projectId}/imports/${importId}/files`, items, opts);
/** `maskFolders`: folders of the upload (as the preview lists them) whose images are masks, said by hand. */
export const analyseDatasetImport = (projectId: number, importId: string, maskFolders: string[] = []) =>
  request<DatasetImportPreview>(`/projects/${projectId}/imports/${importId}/analyse`, {
    method: "POST",
    body: JSON.stringify({ mask_folders: maskFolders }),
  });
/** `newNames`: for labels made into classes, the class's name when it is not the label itself. */
export const commitDatasetImport = (
  projectId: number,
  importId: string,
  labelMap: Record<string, ImportLabelChoice>,
  folderLabels: boolean,
  newNames: Record<string, string> = {},
) =>
  request<DatasetImportResult>(`/projects/${projectId}/imports/${importId}/commit`, {
    method: "POST",
    body: JSON.stringify({ label_map: labelMap, folder_labels: folderLabels, new_names: newNames }),
  });
export const cancelDatasetImport = (projectId: number, importId: string) =>
  request<void>(`/projects/${projectId}/imports/${importId}`, { method: "DELETE" });

// A slide's pixels never change, so image URLs carrying its `image_version` are cached by the browser for good
// (the server says so only when the version matches -- an id reused after a delete gets a new one).
const versionParam = (version?: string) => (version ? `&v=${encodeURIComponent(version)}` : "");
export const thumbnailUrl = (slideId: number, maxSize = 512, version?: string) =>
  `${API_BASE}/slides/${slideId}/thumbnail?max_size=${maxSize}${versionParam(version)}`;
export const dynamicPatchUrl = (slideId: number, x: number, y: number, width: number, height: number, level = 0, version?: string) =>
  `${API_BASE}/slides/${slideId}/patch?x=${x}&y=${y}&width=${width}&height=${height}&level=${level}${versionParam(version)}`;
/** A small picture of a Level-0 square of the slide. */
export const regionPreviewUrl = (slideId: number, x: number, y: number, side: number, size = 96, version?: string) =>
  `${API_BASE}/slides/${slideId}/region-preview?x=${x}&y=${y}&side=${side}&size=${size}${versionParam(version)}`;
/**
 * A patch preview for cards and thumbnails: the same area, read from the coarsest level of the slide's
 * pyramid that still gives at least `minSide` pixels across -- far less to read and send than full size.
 */
export function patchPreviewUrl(
  slide: Pick<Slide, "id" | "level_downsamples" | "image_version">,
  patch: Pick<Patch, "x" | "y" | "width" | "height" | "width_l0" | "height_l0" | "level">,
  minSide = 320,
): string {
  const downsamples = slide.level_downsamples ?? [];
  let level = patch.level;
  let width = patch.width;
  let height = patch.height;
  downsamples.forEach((ds, i) => {
    const w = Math.round(patch.width_l0 / ds);
    if (w >= minSide && w < width) {
      level = i;
      width = w;
      height = Math.round(patch.height_l0 / ds);
    }
  });
  return dynamicPatchUrl(slide.id, patch.x, patch.y, width, height, level, slide.image_version);
}

/** OpenSeadragon repeats the descriptor's query string on every tile URL, so the version reaches the tiles too. */
export const dziUrl = (slideId: number, version?: string) =>
  `${API_BASE}/slides/${slideId}/dzi.dzi${version ? `?v=${encodeURIComponent(version)}` : ""}`;
export const tissueMaskUrl = (slideId: number) => `${API_BASE}/slides/${slideId}/tissue-mask.png`;
/** The tissue mask's edges as closed rings in Level-0 pixels (outer edges and holes). */
export const getTissueMaskOutline = (slideId: number) => request<{ rings: [number, number][][] }>(`/slides/${slideId}/tissue-mask/outline`);

// ---- Processing ----
export const listGrids = (slideId: number) => request<PatchGrid[]>(`/slides/${slideId}/grids`);
export const listProjectGrids = (projectId: number, version?: number | null) =>
  request<ProjectGrid[]>(withVersion(`/projects/${projectId}/grids`, version));
/** Remove a patch size (from every slide, or one); its annotations are kept as whole-slide annotations. */
/** Cut every slide with tissue into another patch size (optionally making it the project's grid). */
export const addProjectGrid = (projectId: number, grid: GridSpec, makeDefault: boolean) =>
  request<{ grid_key: string; grid_label: string; slides: number; patches: number; skipped: { slide_id: number; slide: string; reason: string }[] }>(
    `/projects/${projectId}/grids`,
    { method: "POST", body: JSON.stringify({ grid, make_default: makeDefault }) },
  );
export const removeProjectGrid = (projectId: number, gridKey: string) =>
  request<GridRemoval>(`/projects/${projectId}/grids/${encodeURIComponent(gridKey)}`, { method: "DELETE" });
export const removeSlideGrid = (slideId: number, gridKey: string) =>
  request<GridRemoval>(`/slides/${slideId}/grids/${encodeURIComponent(gridKey)}`, { method: "DELETE" });
export const setActiveGrid = (slideId: number, gridKey: string) =>
  request<Slide>(`/slides/${slideId}/active-grid`, { method: "PUT", body: JSON.stringify({ grid_key: gridKey }) });
export const getTissueRegions = (slideId: number) => request<TissueRegions>(`/slides/${slideId}/tissue-regions`);
export const setTissueRegions = (slideId: number, source: TissueSource, regions: Omit<TissueRegion, "id">[]) =>
  request<TissueRegions>(`/slides/${slideId}/tissue-regions`, {
    method: "PUT",
    body: JSON.stringify({ source, regions: regions.map(({ mode, type, coordinates }) => ({ mode, type, coordinates })) }),
  });
export const detectTissue = (
  slideId: number,
  params: { method?: string; otsu_sensitivity?: number; morph_open_px?: number; morph_close_px?: number; min_component_px?: number },
) =>
  request<{ tissue_area_mm2: number | null; tissue_coverage_pct: number; mask_url: string }>(
    `/slides/${slideId}/detect-tissue`,
    { method: "POST", body: JSON.stringify(params) },
  );
/** Cut the slide's patches -- with the configuration's grid, or with `grid` (another patch size ...). */
/** Without `grid` the slide is re-cut at the patch size it is on (the project's for a slide with none).
 * `wholeSlide`: true -- the entire slide up to its edges, whatever the tissue (no tissue detection needed);
 * false -- only the tissue; left out -- as the grid is. */
/** What Generate Coords' "Annotated area" works from, and whether the annotations changed since patches were cut that way. */
export interface AnnotationArea {
  annotation_count: number;
  classes: { class_id: number | null; count: number }[];
  /** The slide's patches were cut around its annotations (of `class_ids`; empty: all). */
  active: boolean;
  class_ids: number[];
  /** Since then: places an annotation now reaches without a patch, and patches none reaches any more. */
  missing: number;
  removable: number;
  stale: boolean;
}
export const getAnnotationArea = (slideId: number) => request<AnnotationArea>(`/slides/${slideId}/annotation-area`);

export type PatchArea = "tissue" | "whole" | "annotations";

export const generatePatches = (
  slideId: number,
  configVersionId: number,
  grid?: GridSpec,
  wholeSlide?: boolean,
  area?: { area: PatchArea; classIds?: number[] },
) =>
  request<{
    total_candidates: number;
    kept: number;
    excluded: number;
    grid_key: string;
    grid_label: string;
    preserved: number;
    /** The slide's earlier grids this one replaced, and the annotations moved from their patches to the whole slide. */
    replaced_grids: number;
    replaced_patches: number;
    annotations_moved_to_slide: number;
  }>(`/slides/${slideId}/generate-patches`, {
    method: "POST",
    body: JSON.stringify({
      config_version_id: configVersionId,
      ...(grid ? { grid } : {}),
      ...(wholeSlide !== undefined ? { whole_slide: wholeSlide } : {}),
      ...(area ? { area: area.area, ...(area.classIds ? { area_class_ids: area.classIds } : {}) } : {}),
    }),
  });

// ---- Images (image projects) ----
/** With no `limit`, every image of the project: fetched page by page, as one request returns at
 *  most a page and a project can hold more images than that. */
export async function listImages(projectId: number, params: { status?: string; limit?: number; offset?: number } = {}): Promise<ImageList> {
  if (params.limit !== undefined) return request<ImageList>(`/projects/${projectId}/images${qs(params)}`);
  const pageSize = 20_000;
  const items: ImageList["items"] = [];
  for (let offset = params.offset ?? 0; ; offset += pageSize) {
    const page = await request<ImageList>(`/projects/${projectId}/images${qs({ ...params, limit: pageSize, offset })}`);
    for (const i of page.items) items.push(i);
    if (page.items.length < pageSize) return { total: page.total, items };
  }
}

// ---- Patches ----
export const listPatches = (
  slideId: number,
  params: {
    bbox?: string;
    status?: string;
    flagged?: boolean;
    /** A patch label (any case); "-" for patches with none. */
    label?: string;
    sort?: PatchSort;
    limit?: number;
    offset?: number;
  } = {},
) => request<PatchListResponse>(`/slides/${slideId}/patches${qs(params)}`);

export type PatchSort = "index" | "tissue_desc" | "tissue_asc";
/** The label filter's value for patches that have no label. */
export const NO_LABEL = "-";

/** How many patches carry each label (null: no label), in the slide's current patch size. */
export const getPatchLabelCounts = (slideId: number) =>
  request<{ label: string | null; count: number }[]>(`/slides/${slideId}/patches/label-counts`);

/** The same label for many patches of one slide at once (null removes it); as setting it on each one. */
export const labelPatches = (slideId: number, patchIds: number[], label: string | null) =>
  request<{ updated: number }>(`/slides/${slideId}/patches/label`, { method: "POST", body: JSON.stringify({ patch_ids: patchIds, label }) });
export const nextPatch = (
  slideId: number,
  currentIndex: number,
  direction: "next" | "prev",
  filter: "any" | "unannotated" | "annotated" | "flagged" | "skipped" = "any",
) =>
  request<Patch | null>(
    `/slides/${slideId}/patches/next${qs({ current_index: currentIndex, direction, filter })}`,
  );
export const getPatch = (id: number) => request<Patch>(`/patches/${id}`);
export const updatePatch = (
  id: number,
  payload: Partial<{
    status: PatchStatus;
    patch_label: string | null;
    unsure: boolean;
    flagged: boolean;
    excluded: boolean;
    notes: string | null;
    reviewed_by: string | null;
  }>,
) => request<Patch>(`/patches/${id}`, { method: "PUT", body: JSON.stringify(payload) });

// ---- Annotations ----
export const listPatchAnnotations = (patchId: number) =>
  request<GeometryAnnotation[]>(`/patches/${patchId}/annotations`);
/** Annotations drawn in other patches that reach into this one (patches overlap when stride < size). */
export const listOverlappingAnnotations = (patchId: number) =>
  request<OverlappingAnnotation[]>(`/patches/${patchId}/overlapping-annotations`);
/** "patch": drawn in a patch; "slide": drawn on the whole slide (WSI mode); "all" (default): both.
 * `light` leaves out patch-local coordinates (sent empty), for views that draw in Level-0 only.
 * `onPage` gets everything so far after each page, so a view can show shapes while the rest arrive. */
export async function listSlideAnnotations(
  slideId: number,
  scope: "all" | "patch" | "slide" = "all",
  opts: { light?: boolean; onPage?: (soFar: GeometryAnnotation[]) => void } = {},
) {
  const pageSize = 5000;
  const all: GeometryAnnotation[] = [];
  const scopeParam = scope === "all" ? "" : `&scope=${scope}`;
  const lightParam = opts.light ? "&light=true" : "";
  for (let afterId = 0; ; ) {
    const page = await request<GeometryAnnotation[]>(`/slides/${slideId}/annotations?limit=${pageSize}&after_id=${afterId}${scopeParam}${lightParam}`);
    for (const a of page) all.push(a);
    if (page.length < pageSize) return all;
    opts.onPage?.([...all]);
    afterId = page[page.length - 1].id;
  }
}
/** An annotation drawn directly on the whole slide: Level-0 pixel coordinates, belonging to no patch. */
export const createSlideAnnotation = (
  slideId: number,
  payload: {
    type: GeometryType;
    class_id: number | null;
    coordinates_level0: [number, number][];
    created_by?: string;
    notes?: string;
    unsure?: boolean;
    flagged?: boolean;
  },
) => request<GeometryAnnotation>(`/slides/${slideId}/annotations`, { method: "POST", body: JSON.stringify(payload) });
export const createAnnotation = (
  patchId: number,
  payload: {
    type: GeometryType;
    class_id: number | null;
    coordinates_patch_local: [number, number][];
    created_by?: string;
    notes?: string;
    unsure?: boolean;
    flagged?: boolean;
    excluded?: boolean;
  },
) => request<GeometryAnnotation>(`/patches/${patchId}/annotations`, { method: "POST", body: JSON.stringify(payload) });
export const updateAnnotation = (
  id: number,
  payload: Partial<{
    class_id: number | null;
    /** With new points: a shape the brush reworked into another kind. */
    type: GeometryType;
    coordinates_patch_local: [number, number][];
    /** For a slide-level annotation (which has no patch-local coordinates). */
    coordinates_level0: [number, number][];
    notes: string | null;
    unsure: boolean;
    flagged: boolean;
    excluded: boolean;
  }>,
) => request<GeometryAnnotation>(`/annotations/${id}`, { method: "PUT", body: JSON.stringify(payload) });
export const deleteAnnotation = (id: number) => request<void>(`/annotations/${id}`, { method: "DELETE" });

// ---- Comments ----
export type NewComment =
  | { kind: "slide"; text: string }
  | { kind: "pin"; text: string; x: number; y: number }
  | { kind: "patch"; text: string; patch_id: number }
  | { kind: "annotation"; text: string; annotation_id: number };
export const listComments = (slideId: number) => request<SlideComment[]>(`/slides/${slideId}/comments`);
export const createComment = (slideId: number, payload: NewComment) =>
  request<SlideComment>(`/slides/${slideId}/comments`, { method: "POST", body: JSON.stringify(payload) });
/** These answer with the whole thread. */
export const replyToComment = (id: number, text: string) =>
  request<SlideComment>(`/comments/${id}/replies`, { method: "POST", body: JSON.stringify({ text }) });
export const updateComment = (id: number, payload: { text?: string; resolved?: boolean }) =>
  request<SlideComment>(`/comments/${id}`, { method: "PUT", body: JSON.stringify(payload) });
export const deleteComment = (id: number) => request<void>(`/comments/${id}`, { method: "DELETE" });

export interface ImportAnnotationsResult {
  total: number;
  imported: number;
  imported_to_patches: number;
  imported_on_slide: number;
  skipped_no_matching_patch: number;
  skipped_unknown_class: number;
  skipped_duplicate: number;
  skipped_invalid_shape: number;
  skipped_outside_slide: number;
  /** Only the area covered by patches was asked for. */
  skipped_outside_patch_area: number;
  /** Their label was mapped to "skip". */
  skipped_by_choice: number;
  /** Classes made for labels mapped to "new". */
  classes_created?: string[];
}
/** What to do with the shapes carrying one label of the file: a class id, no class, or leave them out. */
/** A class (by id), a class made for the label ("new"), no class, or left out. */
export type ImportLabelTarget = number | "new" | "skip" | "unlabeled";
export interface ImportEntry {
  type: GeometryType;
  label: string | null;
  coordinates: number[][];
  source_patch: { x: number; y: number } | null;
  unsure: boolean;
  flagged: boolean;
}
/** An annotation file read and converted by the server, before anything is saved. */
export interface ParsedAnnotations {
  format: string;
  format_name: string;
  annotations: ImportEntry[];
  /** `label` is "" for shapes without one; `class_id` is the class of that name, if any. */
  labels: { label: string; count: number; class_id: number | null }[];
  classes: { id: number; name: string; color_hex: string; code: number | null }[];
  shape_counts: Record<string, number>;
  linked_to_patches: number;
  outside_slide: number;
  bounds: [number, number, number, number] | null;
  slide_size: [number | null, number | null];
  image_project: boolean;
  /** What the slide's patches cover: all of it, or its tissue only. Null: no patches, or an image. */
  patch_grid: "whole" | "tissue" | null;
  /** Label -> shapes on the slide but where it has no patch. */
  outside_patches: Record<string, number>;
  /** Every coordinate was multiplied by this; `scale_note` says why when it was worked out from the file. */
  scale: number;
  scale_auto: boolean;
  scale_note: string | null;
  unreadable: Record<string, number>;
  warnings: string[];
}
/** `scale` left out: the server works it out from the file (1 unless the file shows otherwise). */
export const parseAnnotationFile = (slideId: number, file: File, scale?: number) => {
  const form = new FormData();
  form.append("file", file);
  if (scale !== undefined) form.append("scale", String(scale));
  return request<ParsedAnnotations>(`/slides/${slideId}/import-annotations/parse`, { method: "POST", body: form });
};
export const importAnnotations = (
  slideId: number,
  payload: {
    annotations: unknown[];
    config_version_id?: number;
    created_by?: string;
    label_map?: Record<string, ImportLabelTarget>;
    /** For labels mapped to "new": the class's name, when it is not the label itself. */
    new_names?: Record<string, string>;
    assign_to_patches?: boolean;
    /** "patches": leave out shapes lying where the slide has no patch. */
    area?: "slide" | "patches";
  },
) =>
  request<ImportAnnotationsResult>(`/slides/${slideId}/import-annotations`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

// ---- Model recipes (administrators change them; everyone reads) ----
export const listAllRecipes = () => request<RecipeDetail[]>("/recipes");
export const getRecipe = (id: string) => request<RecipeDetail>(`/recipes/${id}`);
/** A copy of `sourceId`, or (without one) the blank template. */
export const createRecipe = (name: string, task?: string, sourceId?: string) =>
  request<RecipeDetail>("/recipes", { method: "POST", body: JSON.stringify({ name, task, source_id: sourceId }) });
export const uploadRecipe = (file: File, name: string) => {
  const form = new FormData();
  form.append("file", file);
  form.append("name", name);
  return request<RecipeDetail>("/recipes/upload", { method: "POST", body: form });
};
export const deleteRecipe = (id: string) => request<void>(`/recipes/${id}`, { method: "DELETE" });
export const recipeDownloadUrl = (id: string) => `${API_BASE}/recipes/${id}/download`;
export const getRecipeFile = (id: string, name: string) =>
  request<{ name: string; content: string; versions: { id: string; saved_at: string }[] }>(`/recipes/${id}/files/${encodeURIComponent(name)}`);
export const saveRecipeFile = (id: string, name: string, content: string) =>
  request<RecipeDetail>(`/recipes/${id}/files/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ content }) });
export const deleteRecipeFile = (id: string, name: string) => request<RecipeDetail>(`/recipes/${id}/files/${encodeURIComponent(name)}`, { method: "DELETE" });
export const getRecipeFileVersion = (id: string, name: string, version: string) =>
  request<{ content: string }>(`/recipes/${id}/files/${encodeURIComponent(name)}/versions/${version}`);
/** Ask the trainer to try the recipe as it is now; its `check` then goes queued -> running -> passed | failed. */
export const checkRecipe = (id: string) => request<RecipeDetail>(`/recipes/${id}/check`, { method: "POST" });
export const removeRecipePackages = (id: string) => request<RecipeDetail>(`/recipes/${id}/packages`, { method: "DELETE" });

// ---- Model training ----
export const listRecipes = () => request<Recipe[]>("/training/recipes");
export const getTrainerStatus = () => request<TrainerStatus>("/training/status");
/** The dataset options as the server takes them in an address: only what differs from the defaults. */
function datasetQuery(o?: DatasetOptions): string {
  if (!o) return "";
  const params = new URLSearchParams();
  if (o.patch_size) {
    params.set("patch_size", String(o.patch_size));
    if (o.stride) params.set("stride", String(o.stride));
    params.set("area", o.area);
  }
  if (o.use !== "annotated") params.set("use", o.use);
  if (o.empty_percent > 0) {
    params.set("empty_percent", String(o.empty_percent));
    params.set("empty_from", o.empty_from);
  }
  if (o.class_ids) params.set("classes", o.class_ids.join(","));
  const text = params.toString();
  return text ? `&${text}` : "";
}
/** `split`: a split for the run alone, in place of the project's (which is not changed). */
export const getTrainingReadiness = (projectId: number, task = "detection", dataset?: DatasetOptions, version?: number | null, split?: RunSplit | null) =>
  request<TrainingReadiness>(
    withVersion(
      `/projects/${projectId}/training/readiness?task=${task}${datasetQuery(dataset)}${split ? `&split=${encodeURIComponent(JSON.stringify(split))}` : ""}`,
      version,
    ),
  );
export const listTrainingRuns = (projectId: number) => request<TrainingRun[]>(`/projects/${projectId}/training/runs`);
/** `versionId`: train on that saved version; left out, on the work as it is when the run starts. */
export const startTrainingRun = (
  projectId: number,
  recipeId: string,
  settings: Record<string, unknown>,
  dataset?: DatasetOptions,
  versionId?: number | null,
  split?: RunSplit | null,
) =>
  request<TrainingRun>(`/projects/${projectId}/training/runs`, {
    method: "POST",
    body: JSON.stringify({ recipe_id: recipeId, settings, dataset: dataset ?? {}, version_id: versionId ?? null, split: split ?? null }),
  });
export const getTrainingRun = (runId: number) => request<TrainingRun>(`/training/runs/${runId}`);
export const stopTrainingRun = (runId: number) => request<TrainingRun>(`/training/runs/${runId}/stop`, { method: "POST" });
export const deleteTrainingRun = (runId: number) => request<void>(`/training/runs/${runId}`, { method: "DELETE" });
export const getTrainingLog = (runId: number, tail = 300) =>
  fetch(`${API_BASE}/training/runs/${runId}/log?tail=${tail}`, { credentials: "include" }).then((r) => (r.ok ? r.text() : ""));
export const trainingModelUrl = (runId: number) => `${API_BASE}/training/runs/${runId}/model`;

// ---- Trained models and their suggestions ----
export const listProjectModels = (projectId: number) => request<TrainedModel[]>(`/projects/${projectId}/models`);
export const listImporters = () => request<Recipe[]>("/training/importers");
/** Add a model file trained elsewhere; the trainer opens it once, so this can take a while. */
export const importModel = (
  projectId: number,
  file: File,
  importerId: string,
  options: { name?: string; settings?: Record<string, unknown>; classNames?: string } = {},
) => {
  const form = new FormData();
  form.append("file", file);
  form.append("importer_id", importerId);
  form.append("name", options.name ?? "");
  form.append("settings", JSON.stringify(options.settings ?? {}));
  form.append("class_names", options.classNames ?? "");
  return request<TrainedModel>(`/projects/${projectId}/models/import`, { method: "POST", body: form });
};
export const updateModel = (modelId: number, payload: { name?: string; class_map?: Record<string, number | null> }) =>
  request<TrainedModel>(`/models/${modelId}`, { method: "PUT", body: JSON.stringify(payload) });
export const deleteModel = (modelId: number) => request<void>(`/models/${modelId}`, { method: "DELETE" });
export const listPatchSuggestions = (patchId: number) => request<Suggestion[]>(`/patches/${patchId}/suggestions`);
/** Ask a model what it sees in the patch; answers with the patch's waiting suggestions. Can take a while the first time. */
export const suggestForPatch = (patchId: number, modelId: number) =>
  request<Suggestion[]>(`/patches/${patchId}/suggest`, { method: "POST", body: JSON.stringify({ model_id: modelId }) });
export const acceptSuggestion = (id: number) => request<GeometryAnnotation>(`/suggestions/${id}/accept`, { method: "POST" });
export const rejectSuggestion = (id: number) => request<void>(`/suggestions/${id}/reject`, { method: "POST" });
export const acceptSuggestions = (patchId: number, minScore: number) =>
  request<GeometryAnnotation[]>(`/patches/${patchId}/suggestions/accept`, { method: "POST", body: JSON.stringify({ min_score: minScore }) });
export const clearSuggestions = (patchId: number) => request<void>(`/patches/${patchId}/suggestions`, { method: "DELETE" });

// ---- A model over a whole slide ----
export const getSlideSuggestState = (slideId: number) => request<SlideSuggestState>(`/slides/${slideId}/suggest`);
export const startSlideSuggest = (slideId: number, modelId: number, scope: "unannotated" | "all") =>
  request<SlideSuggestState>(`/slides/${slideId}/suggest`, { method: "POST", body: JSON.stringify({ model_id: modelId, scope }) });
export const stopSlideSuggest = (slideId: number) => request<SlideSuggestState>(`/slides/${slideId}/suggest`, { method: "DELETE" });
/** Every suggestion waiting on the slide, the surest first: fetched page by page, as one request
 *  returns at most a page and a model run over a large slide can leave far more. */
export async function listSlideSuggestions(slideId: number) {
  const pageSize = 5000;
  const all: Suggestion[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await request<Suggestion[]>(`/slides/${slideId}/suggestions?limit=${pageSize}&offset=${offset}`);
    for (const s of page) all.push(s);
    if (page.length < pageSize) return all;
  }
}
/** The next patch (after the one with this number, wrapping round) that has suggestions waiting. */
export const nextPatchWithSuggestions = (slideId: number, afterPatchIndex?: number) =>
  request<{ patch_id: number | null }>(`/slides/${slideId}/suggestions/next${afterPatchIndex === undefined ? "" : `?after=${afterPatchIndex}`}`);
export const acceptSlideSuggestions = (slideId: number, minScore: number) =>
  request<SlideSuggestState & { accepted: number }>(`/slides/${slideId}/suggestions/accept`, { method: "POST", body: JSON.stringify({ min_score: minScore }) });
export const clearSlideSuggestions = (slideId: number) => request<SlideSuggestState>(`/slides/${slideId}/suggestions`, { method: "DELETE" });

// ---- Train / val / test split ----
export interface SplitUpdate extends SplitSettings {
  /** Random: deal every slide out again. */
  reshuffle?: boolean;
  /** Manual: slide id -> its set, or null for none. Slides not named keep theirs. */
  assignments?: Record<number, SplitName | null>;
}
export const getSplit = (projectId: number, version?: number | null) =>
  request<DatasetSplit>(withVersion(`/projects/${projectId}/split`, version));
export const saveSplit = (projectId: number, payload: SplitUpdate) =>
  request<DatasetSplit>(`/projects/${projectId}/split`, { method: "PUT", body: JSON.stringify(payload) });

// ---- Export ----
export const exportSlideUrl = (slideId: number, formatId: string, options?: ExportOptions) =>
  `${API_BASE}/slides/${slideId}/export/${formatId}${options ? optionsQuery(options) : ""}`;
/** One file per processed slide of the project (zipped), or one combined file; see `projectDownloadKind`. */
export const exportProjectUrl = (projectId: number, formatId: string, options?: ExportOptions) =>
  `${API_BASE}/projects/${projectId}/export/${formatId}${options ? optionsQuery(options, { project: true }) : ""}`;

/** What an export with these options would cover (counts only; nothing is rendered). */
export const getExportSummary = (scope: "slide" | "project", id: number, options: ExportOptions, formats?: string | string[], slides?: number[], version?: number | null) =>
  request<ExportSummary>(withVersion(`/${scope === "slide" ? "slides" : "projects"}/${id}/export-summary${summaryQuery(options, formats, slides)}`, version));

/** The export screen's download: the chosen slides, in one or several formats (see `selectionDownloadKind`). */
export const exportSelectionUrl = (projectId: number, options: ExportOptions, formats: string[], slides: number[], allSlides: number, version?: number | null) =>
  withVersion(`${API_BASE}/projects/${projectId}/export${selectionQuery(options, formats, slides, allSlides)}`, version);

/**
 * Starts a download the browser itself carries out: the server's file streams straight to disk, under
 * the server's file name, with no copy in memory. Call it directly from the click handler -- Chrome only
 * lets a page start a download while it is still handling the user's click, so fetching the file first
 * and saving it afterwards is silently blocked there for anything that takes a few seconds to build.
 */
export function startDownload(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

// ---- Signing in, users, project members ----
export type UserRole = "admin" | "manager" | "annotator";

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: UserRole;
  is_active: boolean;
  has_password: boolean;
  project_count: number;
  /** The first administrator: always an administrator, never disabled or removed. */
  is_owner: boolean;
}

export interface ProjectMemberInfo {
  id: number;
  name: string;
  email: string;
  role: UserRole;
  is_active: boolean;
  /** Annotators can be limited to some slides (or images); everyone else always has all. */
  all_slides: boolean;
  slide_ids: number[];
}

export interface SlideAccess {
  all_slides: boolean;
  slide_ids: number[];
}

export interface UserCreated {
  user: AuthUser;
  /** Present when no password was given: the person sets one from /set-password?token=... */
  password_link_token: string | null;
}

const post = <T,>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

export const getAuthStatus = () => request<{ needs_setup: boolean; user: AuthUser | null }>("/auth/status");
export const setupAdmin = (body: { name: string; email: string; password: string }) => post<AuthUser>("/auth/setup", body);
export const login = (email: string, password: string) => post<AuthUser>("/auth/login", { email, password });
export const logout = () => request<void>("/auth/logout", { method: "POST" });
export const changePassword = (current_password: string, new_password: string) =>
  post<void>("/auth/password", { current_password, new_password });
export const getPasswordLink = (token: string) => request<AuthUser>(`/auth/password-link/${encodeURIComponent(token)}`);
export const submitPasswordLink = (token: string, password: string) => post<AuthUser>("/auth/password-link", { token, password });

export const listUsers = () => request<AuthUser[]>("/users");
export const createUser = (body: { name: string; email: string; role: UserRole; password?: string }) => post<UserCreated>("/users", body);
export const updateUser = (id: number, body: { name?: string; role?: UserRole; is_active?: boolean }) =>
  request<AuthUser>(`/users/${id}`, { method: "PUT", body: JSON.stringify(body) });
export const deleteUser = (id: number) => request<void>(`/users/${id}`, { method: "DELETE" });
export const newPasswordLink = (id: number) => post<UserCreated>(`/users/${id}/password-link`, {});

export const listMembers = (projectId: number) => request<ProjectMemberInfo[]>(`/projects/${projectId}/members`);
export const addMember = (projectId: number, userId: number, access?: SlideAccess) =>
  post<ProjectMemberInfo[]>(`/projects/${projectId}/members`, { user_id: userId, ...access });
export const setMemberSlides = (projectId: number, userId: number, access: SlideAccess) =>
  request<ProjectMemberInfo[]>(`/projects/${projectId}/members/${userId}/slides`, { method: "PUT", body: JSON.stringify(access) });
export const removeMember = (projectId: number, userId: number) =>
  request<ProjectMemberInfo[]>(`/projects/${projectId}/members/${userId}`, { method: "DELETE" });

/** The address a password link opens (shown to the administrator to pass on). */
export const passwordLinkUrl = (token: string) => `${window.location.origin}/set-password?token=${encodeURIComponent(token)}`;

// ---- The app's version, switching versions (administrators; needs the Docker install) ----
export interface ReleaseInfo {
  version: string;
  name: string;
  notes: string;
  published_at: string | null;
  prerelease: boolean;
  url: string | null;
}

export interface DataBackup {
  id: string;
  from_version: string | null;
  to_version: string;
  created_at: string;
}

export interface UpdaterStatus {
  state: "idle" | "pulling" | "switching" | "done" | "failed";
  target: string | null;
  message: string;
  log: string[];
  current_version: string | null;
  has_token: boolean;
  repo: string;
  backups: DataBackup[];
}

export interface SystemVersion {
  version: string;
  can_update: boolean;
  updater: UpdaterStatus | null;
  updater_error: string | null;
}

export const getSystemVersion = () => request<SystemVersion>("/system/version");
export const listReleases = () => request<ReleaseInfo[]>("/system/releases");
export const switchVersion = (version: string, restoreBackup: string | null) =>
  post<UpdaterStatus>("/system/update", { version, restore_backup: restoreBackup });
