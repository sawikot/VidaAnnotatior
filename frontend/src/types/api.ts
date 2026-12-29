export type ProjectStatus = "active" | "review" | "completed";
/** "wsi": gigapixel slides tiled into virtual patches. "image": ordinary images annotated as they are. */
export type ProjectType = "wsi" | "image";
export type SlideStatus =
  | "imported"
  | "tissue_detected"
  | "patches_generated"
  | "annotating"
  | "reviewed"
  | "error";
export type PatchStatus = "unannotated" | "active" | "annotated" | "reviewed" | "skipped" | "flagged";
/** point, line, freehand_line (open path), rectangle, circle (centre + edge point), polygon, freehand (closed outline). */
export type GeometryType = "point" | "line" | "freehand_line" | "rectangle" | "circle" | "polygon" | "freehand";
export type ConfigStatus = "draft" | "locked" | "experimental" | "deprecated";

/** A patch grid: the patch size, stride, magnification and tissue threshold patches are cut with. */
export interface GridSpec {
  patch_width: number;
  patch_height: number;
  stride_x: number;
  stride_y: number;
  target_magnification: number | null;
  min_tissue_fraction: number;
  include_edge_patches: boolean;
  allow_partial_patches: boolean;
  /** Cut around the slide's annotations (of `area_class_ids`; empty: all) instead of its tissue. */
  annotation_area?: boolean;
  area_class_ids?: number[];
}

/** A grid a slide has (or its configuration's own grid, which it may not have generated yet). */
export interface PatchGrid {
  key: string;
  label: string;
  spec: GridSpec;
  patch_count: number;
  annotated_patch_count: number;
  active: boolean;
  is_default: boolean;
}

/** A patch size used somewhere in the project. */
export interface ProjectGrid {
  key: string;
  label: string;
  spec: GridSpec;
  slide_count: number;
  patch_count: number;
  annotated_patch_count: number;
  /** Drawn in its patches; kept as whole-slide annotations if it is removed. */
  annotation_count: number;
  /** The project's grid, used by Generate Coords. */
  is_default: boolean;
}

export interface GridRemoval {
  slides: number;
  patches: number;
  annotations_kept: number;
}

export type TissueSource = "auto" | "manual";
export type TissueRegionMode = "add" | "remove";
export type TissueRegionType = "rectangle" | "polygon" | "freehand" | "circle";

/** A hand-drawn area that adds tissue to the slide's mask or removes it, in Level-0 pixels. */
export interface TissueRegion {
  id: number;
  mode: TissueRegionMode;
  type: TissueRegionType;
  coordinates: [number, number][];
}

export interface TissueRegions {
  source: TissueSource;
  regions: TissueRegion[];
  tissue_area_mm2: number | null;
  tissue_coverage_pct: number | null;
  has_mask: boolean;
}

export interface AnnotationClass {
  id: number;
  name: string;
  color_hex: string;
  hotkey: string | null;
  /** The lab's own class id (e.g. a Cytomine term id), matched by imports; not the database id. */
  code: number | null;
  order_index: number;
}

export interface ConfigVersion {
  id: number;
  project_id: number;
  parent_version_id: number | null;
  version_label: string;
  status: ConfigStatus;
  title: string | null;
  created_by: string | null;
  config_hash: string | null;

  coordinate_system: string;
  target_magnification: number | null;
  target_level: number | null;
  mpp_handling: string;

  patch_width: number;
  patch_height: number;
  stride_x: number;
  stride_y: number;
  min_tissue_fraction: number;
  allow_partial_patches: boolean;
  include_edge_patches: boolean;

  tissue_method: string;
  tissue_params: Record<string, unknown>;
  enabled_tools: string[];

  allow_skip: boolean;
  allow_unsure: boolean;
  require_annotation: boolean;
  reviewer_mode: boolean;

  created_at: string;
  updated_at: string;
  annotation_classes: AnnotationClass[];
}

export interface ProjectStats {
  slide_count: number;
  processed_slide_count: number;
  total_patches: number;
  annotated_patches: number;
  reviewed_patches: number;
  flagged_patches: number;
  tissue_area_mm2: number;
  /** Everything drawn, on the whole slide or in patches. */
  total_annotations: number;
  annotated_slide_count: number;
}

// ---- Model training ----
export interface RecipeSetting {
  key: string;
  label: string;
  type: "int" | "float" | "choice" | "bool";
  default: string | number | boolean;
  min?: number;
  max?: number;
  choices?: { value: string; label: string }[];
  help?: string;
  /** Hidden until "Show advanced settings". */
  advanced?: boolean;
}
/** A model the trainer can train (trainer/recipes). */
export interface Recipe {
  id: string;
  name: string;
  task: "detection" | "classification" | "segmentation";
  description: string;
  builtin: boolean;
  /** It has training code. */
  trainable: boolean;
  /** Set when it can run a model file trained elsewhere: the file extensions it takes. */
  import: { extensions: string[] } | null;
  settings: RecipeSetting[];
}
/** A recipe as the Model recipes page shows it. */
export interface RecipeDetail extends Recipe {
  /** Why it cannot be used at all (a broken recipe.json, no code), in words; null when it is fine. */
  problem: string | null;
  /** Its last check by the trainer; null for built-in recipes and ones never checked. "stale": changed since. */
  check: {
    status: "queued" | "running" | "passed" | "failed" | "stale";
    at?: string;
    report?: { steps: { name: string; ok: boolean; detail: string }[]; log: string } | null;
  } | null;
  /** Built-in, or passed its check as it is now: it can be trained with. */
  usable: boolean;
  files: string[];
  has_predict: boolean;
  requirements: string[];
  /** Its extra packages and whether they are installed; only on a single recipe, null when it needs none. */
  packages?: { wanted: string[]; installed: boolean; bytes: number } | null;
}

export interface TrainerStatus {
  online: boolean;
  hardware: { device: string; gpus: { index: number; name: string; memory_mb: number }[]; problem?: string } | null;
}
/** How a training run's dataset is cut from the slides and which patches go into it. */
export interface DatasetOptions {
  /** Cut the slides afresh at this patch size (px); null: the patches as annotated. */
  patch_size: number | null;
  /** With a patch size: how far apart patches start; null: the size (no overlap). */
  stride: number | null;
  /** With a patch size: from the tissue only, or the whole slide. */
  area: "tissue" | "whole";
  /** Every annotated patch, or only those marked Reviewed. */
  use: "annotated" | "reviewed";
  /** Empty patches added for every 100 annotated ones (0: none). */
  empty_percent: number;
  empty_from: "any" | "reviewed";
  /** The classes to learn; null: all of them. */
  class_ids: number[] | null;
  /** What the patch images are written as. Runs from before this choice have none: they used JPEG. */
  image_format?: "png" | "jpg";
}
export interface TrainingReadiness {
  task: string;
  split_mode: SplitMode;
  split_unit?: SplitUnit;
  /** The classes that have examples with these options. */
  classes: { id: number; name: string }[];
  /** Every class of the project, to choose from. */
  project_classes: { id: number; name: string }[];
  sets: Record<string, { slides: number; images: number; empty: number; objects: number; per_class: Record<string, number> }>;
  /** What stands in the way of starting; empty when ready. */
  problems: string[];
  warnings: string[];
}
/** A figure a recipe gives with its scores; the app draws it. Shares are 0-1. */
export type ResultFigure =
  | {
      type: "curve";
      title: string;
      help?: string;
      x: string;
      y: string;
      series: { label: string; points: [number, number][] }[];
      /** A value of x worth pointing out (e.g. the confidence where F1 is best). */
      mark?: { x: number; label: string };
      /** Draw the line of pure guessing, corner to corner (ROC curves). */
      diagonal?: boolean;
    }
  | {
      type: "matrix";
      title: string;
      help?: string;
      rows: string;
      columns: string;
      row_labels: string[];
      column_labels: string[];
      values: number[][];
      /** "percent": the values are shares of each row, not counts. */
      format?: "percent";
    }
  | { type: "bars"; title: string; help?: string; labels: string[]; series: { label: string; values: number[] }[] };
/**
 * One set's final scores. Every plain number is a share (0-1) shown as a score; `counts` holds whole
 * numbers; `classes` is a row per class; `figures` only come with a single run, not the list of runs.
 */
export interface TrainingScores {
  ap50?: number;
  ap75?: number;
  ap?: number;
  accuracy?: number;
  balanced_accuracy?: number;
  miou?: number;
  dice?: number;
  pixel_accuracy?: number;
  precision?: number;
  recall?: number;
  f1?: number;
  auc?: number;
  best_confidence?: number;
  per_class?: Record<string, number>;
  counts?: Record<string, number>;
  classes?: ({ name: string } & Record<string, number | string>)[];
  figures?: ResultFigure[];
}
export interface RunUsage {
  /** Each graphics card as its driver reports it: everything on the card, not only this run. */
  gpus?: { index: number; load_pct: number | null; memory_used_mb: number | null; memory_total_mb: number; temperature_c: number | null }[];
  cpu_pct?: number;
  ram_used_mb?: number;
  ram_total_mb?: number;
  /** The run's own share of the memory: its process and the workers it started. */
  run_ram_mb?: number;
}

export interface TrainingRun {
  id: number;
  project_id: number;
  recipe_id: string;
  recipe_name: string;
  task: string;
  settings: Record<string, string | number | boolean>;
  dataset_options?: DatasetOptions | null;
  /** The saved version it trains on; null: the work as it was when its dataset was cut. */
  version_id?: number | null;
  /** Which, in words: "v2 · After review", or for the work "v3 · Name + unsaved changes". */
  version_label?: string | null;
  /** A split of its own, chosen when it was started; null: the project's split. */
  split_override?: RunSplit | null;
  status: "queued" | "preparing" | "running" | "done" | "failed" | "stopped";
  stop_requested: boolean;
  error: string | null;
  /** What the trainer is doing before the first epoch (installing packages, loading the network), in words. */
  stage?: string | null;
  /** What the machine is using right now, while the run is in progress; only what could be measured. */
  usage?: RunUsage | null;
  dataset: { classes: { id: number; name: string }[]; sets: Record<string, { slides: string[]; images: number; objects: number }> } | null;
  epoch: number;
  epochs: number;
  result: { primary_metric?: string; best_epoch?: number; val?: TrainingScores; test?: TrainingScores } | null;
  device: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  has_model: boolean;
  /** One entry per finished epoch; only on a single run. */
  metrics: Record<string, number>[] | null;
}

/** A model that can make suggestions in the project's annotation workspace. */
export interface TrainedModel {
  id: number;
  project_id: number;
  run_id: number | null;
  name: string;
  task: string;
  /** "run": trained in this project. "import": trained elsewhere and added as a file. */
  source: "run" | "import";
  /** Trained here: the project's classes (`id`). Added from elsewhere: its own classes, by place (`index`). */
  classes: { id?: number; index?: number; name: string }[];
  /** Added from elsewhere: its class (by place) -> the project's class id, or null when left out. */
  class_map: Record<string, number | null> | null;
  score: { metric?: string; val?: number; test?: number } | null;
}
/** A shape a model proposes in a patch; not an annotation until accepted. */
export interface Suggestion {
  id: number;
  patch_id: number;
  model_id: number;
  class_id: number | null;
  /** A shape, or "patch_label": no shape but a class proposed for the whole patch. */
  type: GeometryType | "patch_label";
  coordinates_patch_local: number[][];
  /** Only in a slide's list of suggestions. */
  coordinates_level0?: number[][];
  /** How sure the model is, 0-1. */
  score: number;
  status: "pending" | "accepted" | "rejected";
}

/** A model working through a whole slide in the background, and what is waiting on the slide. */
export interface SlideSuggestState {
  job: { model_id: number; status: "running" | "done" | "failed" | "stopped"; done: number; total: number; found: number; error: string | null } | null;
  /** Suggestions waiting for a decision anywhere on the slide, and the patches they are in. */
  pending: number;
  patches: number;
}

export type SplitName = "train" | "val" | "test";
export type SplitMode = "off" | "random" | "manual";
/** What a split deals out: whole slides, or (random only, not in an image project) each slide's patches. */
export type SplitUnit = "slide" | "patch";
/** How a project's slides are split into train / validation / test; the shares are percentages adding up to 100. */
export interface SplitSettings {
  mode: SplitMode;
  train: number;
  val: number;
  test: number;
  /** Absent: by slide. */
  unit?: SplitUnit;
}
/** The split with where each slide (or image) is. */
/** A split used by one training run in place of the project's (which it does not change). */
export type RunSplit =
  | { mode: "random"; train: number; val: number; test: number; seed: number; unit?: SplitUnit }
  /** Sets given by hand, for the slides where they differ from the project's (null: not used). */
  | { mode: "manual"; assignments: Record<number, SplitName | null> };

export interface DatasetSplit extends SplitSettings {
  slides: { slide_id: number; filename: string; split: SplitName | null }[];
  counts: Record<SplitName | "unassigned", number>;
}

export interface Project {
  id: number;
  slug: string;
  name: string;
  organ: string | null;
  description: string | null;
  team: string | null;
  status: ProjectStatus;
  project_type: ProjectType;
  /** Null: the project has no train / val / test split. */
  split_config: SplitSettings | null;
  active_config_version_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectDetail extends Project {
  stats: ProjectStats;
  active_config: ConfigVersion | null;
}

/** What an uploaded dataset holds, before anything is imported (POST .../imports/{id}/analyse). */
export interface DatasetImportPreview {
  image_project: boolean;
  /** An image project's folders with images (when there are several), and which were said to hold masks. */
  folders: { folder: string; images: number; masks: boolean }[];
  /** Images or slides the project does not have yet. */
  new_images: number;
  /** Uploaded again but already there: not added twice (annotations for them are still used). */
  already_in_project: number;
  skipped_images: { name: string; reason: string }[];
  skipped_image_count: number;
  files_not_understood: number;
  annotation_files: { format: string; name: string; count: number }[];
  shapes: number;
  /** Labels for a whole image (classification), from a table or the folder names. */
  image_labels: number;
  images_with_annotations: number;
  new_images_without_annotations: number;
  /** Images the project already had that get annotations from this upload. */
  existing_images_annotated: number;
  /** The files' labels ("" for shapes without one) and the class of the same name, if there is one. */
  labels: { label: string; shapes: number; images: number; class_id: number | null }[];
  classes: { id: number; name: string; color_hex: string }[];
  /** The images' folders were taken as their classes. */
  folder_labels: boolean;
  class_list: string | null;
  /** Annotation files (or parts of them) that could not be used, and why. */
  unmatched: { file: string; reason: string }[];
  unmatched_count: number;
  unreadable: Record<string, number>;
  warnings: string[];
}

export interface DatasetImportResult {
  images_imported: number;
  images_failed: { name: string; reason: string }[];
  annotations_imported: number;
  image_labels_set: number;
  classes_created: string[];
  /** Annotations not imported, by reason. */
  left_out: Record<string, number>;
}

/** A saved state of the project's work: its slides, tissue, patches, annotations, classes and settings. */
export interface ProjectVersion {
  id: number;
  /** 1, 2, 3... within the project. */
  number: number;
  name: string;
  note: string | null;
  /** The version the work was on when this one was saved. */
  parent_id: number | null;
  created_by: string | null;
  created_at: string;
  summary: { slides?: number; patches?: number; annotated_patches?: number; annotations?: number; suggestions?: number; classes?: number };
}

export interface ProjectVersions {
  /** The version the work is on; null when nothing is saved yet (or that version was deleted). */
  current_version_id: number | null;
  has_unsaved_changes: boolean;
  /** Newest first. */
  versions: ProjectVersion[];
}

export interface Slide {
  id: number;
  project_id: number;
  filename: string;
  source_type: "upload" | "path";
  format: string | null;
  status: SlideStatus;
  error_message: string | null;

  width_l0: number | null;
  height_l0: number | null;
  level_count: number | null;
  level_dimensions: [number, number][] | null;
  level_downsamples: number[] | null;
  mpp_x: number | null;
  mpp_y: number | null;
  magnification: number | null;

  tissue_area_mm2: number | null;
  tissue_coverage_pct: number | null;
  tissue_mask_path: string | null;
  /** Where the tissue mask starts: automatic detection, or empty (only hand-drawn regions). */
  tissue_source: TissueSource;
  /** Pass as `version` to image URLs: lets the browser keep this slide's tiles and patch images. */
  image_version: string;
  /** The patch grid shown and exported (see PatchGrid); null before any patches exist. */
  active_grid_key: string | null;
  /** The dataset split this slide is in, if any. */
  split?: SplitName | null;
  /** Progress in the active patch grid; only filled in by the project's slide list. */
  patch_count?: number | null;
  annotated_patch_count?: number | null;
  reviewed_patch_count?: number | null;
  /** Everything drawn on it, on the whole slide or in patches; only filled in by the project's slide list. */
  annotation_count?: number | null;
  /** Comments anywhere on it (replies not counted), and those not resolved; only filled in by the project's slide list. */
  comment_count?: number | null;
  open_comment_count?: number | null;
  active_config_version_id: number | null;

  created_at: string;
  updated_at: string;
}

export interface Patch {
  id: number;
  slide_id: number;
  config_version_id: number;
  patch_index: number;
  x: number;
  y: number;
  level: number;
  width: number;
  height: number;
  width_l0: number;
  height_l0: number;
  tissue_fraction: number;
  status: PatchStatus;
  patch_label: string | null;
  /** Set when the label is one of the project's classes (the label then fills the patch). */
  label_class_id?: number | null;
  unsure: boolean;
  flagged: boolean;
  excluded: boolean;
  notes: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PatchListResponse {
  total: number;
  items: Patch[];
}

/** Where the patch an annotation belongs to lies on the slide. */
export interface OwnerPatch {
  id: number;
  patch_index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  width_l0: number;
  height_l0: number;
}

/** An annotation drawn in another (overlapping) patch that reaches into the one on screen. */
export interface OverlappingAnnotation {
  annotation: GeometryAnnotation;
  owner: OwnerPatch;
}

export interface GeometryAnnotation {
  id: number;
  /** null: drawn on the whole slide (WSI mode); its coordinates_level0 are then the only coordinates that exist. */
  patch_id: number | null;
  slide_id: number;
  config_version_id: number;
  class_id: number | null;
  type: GeometryType;
  coordinates_patch_local: [number, number][];
  coordinates_level0: [number, number][];
  /** The patch it was drawn in, on the slide: [x0, y0, x1, y1]; null when drawn on the whole slide. */
  patch_bounds_l0?: [number, number, number, number] | null;
  /** The rectangle a Patch Label fills its patch with; linked to the label (see backend services/patch_labels.py). */
  whole_patch?: boolean;
  created_by: string | null;
  notes: string | null;
  unsure: boolean;
  flagged: boolean;
  excluded: boolean;
  created_at: string;
  updated_at: string;
}

/** "slide": about the slide as a whole; "pin": one spot of it. */
export type CommentKind = "slide" | "pin" | "patch" | "annotation";

export interface CommentReply {
  id: number;
  text: string;
  author: string | null;
  created_at: string;
  edited_at: string | null;
  can_edit: boolean;
  can_delete: boolean;
}

export interface SlideComment extends CommentReply {
  slide_id: number;
  kind: CommentKind;
  patch_id: number | null;
  patch_index: number | null;
  annotation_id: number | null;
  /** The patch or annotation it was made on is gone; it keeps its place. */
  original_removed: boolean;
  /** Level-0: the pin, or the box of the patch or annotation. Null for "slide". */
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  /** Made from the note box there was before comments: nobody recorded who wrote it. */
  from_note: boolean;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  replies: CommentReply[];
}

export interface ConfigUsage {
  patch_count: number;
  annotation_count: number;
  slide_count: number;
}

export interface SlideBatchImportResult {
  slides: Slide[];
  skipped: { name: string; reason: string }[];
  ignored_file_count: number;
  warnings: string[];
}

export interface WsiFormats {
  formats: { extension: string; description: string }[];
  archives: string[];
  max_upload_bytes: number;
  max_upload_files: number;
}

/** One image of an image project with the state of its single patch. */
export interface ImageSummary {
  slide_id: number;
  patch_id: number;
  filename: string;
  width: number;
  height: number;
  status: PatchStatus;
  unsure: boolean;
  flagged: boolean;
  excluded: boolean;
  annotation_count: number;
}

export interface ImageList {
  total: number;
  items: ImageSummary[];
}
