import { useEffect, useRef, useState } from "react";
import { useCan } from "../stores/authStore";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button, Card, IconButton, StatusPill } from "../components/primitives";
import { ExportAllMenu } from "../features/export/ExportAllMenu";
import { EditProjectModal } from "../features/projects/EditProjectModal";
import { AddSlideModal } from "../features/slides/AddSlideModal";
import { DatasetImportModal } from "../features/import/DatasetImportModal";
import { DeleteSlideModal, type DeleteTarget } from "../features/slides/DeleteSlideModal";
import { CommentCount, SlidePicture } from "../features/slides/SlideSidebar";
import { ProjectChecklist } from "../features/projects/ProjectChecklist";
import { VersionsPanel } from "../features/versions/VersionsPanel";
import { slideNextStep } from "../utils/nextStep";
import { getProject, listSlides } from "../services/api";
import type { ProjectDetail, Slide } from "../types/api";
import { useContextStore } from "../stores/contextStore";
import { useUiStore } from "../stores/uiStore";

export function ProjectDashboardPage() {
  const canManage = useCan().manage;
  const { projectId } = useParams();
  const pid = Number(projectId);
  const navigate = useNavigate();
  const pushToast = useUiStore((s) => s.pushToast);
  const setActiveProject = useContextStore((s) => s.setActiveProject);

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [slides, setSlides] = useState<Slide[]>([]);
  const [revision, setRevision] = useState(0); // goes up with every reload of the project
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [filterTab, setFilterTab] = useState<"all" | "needs_annotation" | "needs_review" | "completed">("all");

  useEffect(() => {
    setProject(null); // show "Loading..." only when opening a project, never on later refreshes
    refresh();
  }, [pid]);

  // Updates in place. It must not swap the page for a loading state, or the
  // add-slides dialog (and its import report) would be unmounted mid-use.
  function refresh() {
    Promise.all([getProject(pid), listSlides(pid)])
      .then(([p, s]) => {
        setProject(p);
        setSlides(s);
        setActiveProject(p);
        setRevision((n) => n + 1);
      })
      .catch(() => pushToast("Failed to load project", "error"));
  }

  const [rowsShown, setRowsShown] = useState(ROW_STEP);
  const filteredSlides = slides.filter((s) => {
    if (filterTab === "all") return true;
    // Nothing drawn yet, on the whole slide or in patches.
    if (filterTab === "needs_annotation") return s.status !== "error" && !(s.annotation_count || s.annotated_patch_count);
    if (filterTab === "needs_review") return s.status === "annotating";
    if (filterTab === "completed") return s.status === "reviewed";
    return true;
  });

  if (!project) {
    return <div className="p-space-xl text-center text-on-surface-variant">Loading...</div>;
  }

  const config = project.active_config;
  const isImage = project.project_type === "image";
  const stats = project.stats;

  return (
    <div className="max-w-[1720px] mx-auto px-gutter sm:px-margin py-space-lg flex flex-col gap-space-lg">
      <div>
        <div className="text-label-sm text-on-surface-variant mb-1">
          <Link to="/projects" className="hover:underline">
            Projects
          </Link>{" "}
          &rsaquo; {project.slug} &rsaquo; Dashboard
        </div>
        <div className="flex items-center justify-between flex-wrap gap-space-sm">
          <div className="flex items-center gap-space-sm">
            <h1 className="font-headline-lg text-headline-lg text-on-surface">{project.name}</h1>
            <StatusPill status={project.status} />
          </div>
          <div className="flex items-center gap-space-sm">
            {isImage && stats.total_patches > 0 && (
              <Button variant="primary" icon="adjust" onClick={() => navigate(`/projects/${pid}/annotate`)}>
                Annotate
              </Button>
            )}
            {canManage && (
              <Button icon="add_photo_alternate" onClick={() => setAddOpen(true)}>
                {isImage ? "Add Images" : "Add WSI Slides"}
              </Button>
            )}
            {canManage && (
              <Button icon="dataset" onClick={() => setImportOpen(true)} title={`Import ${isImage ? "images" : "slides"} together with their annotation files, or annotation files for the ${isImage ? "images" : "slides"} already here`}>
                Import with Annotations
              </Button>
            )}
            {/* Slides annotated only on the whole slide: the Export page cuts patches at export time. */}
            {!isImage && !slides.some((s) => ["patches_generated", "annotating", "reviewed"].includes(s.status)) ? (
              <Button
                icon="download"
                onClick={() => navigate(`/projects/${pid}/export`)}
                disabled={!project.stats.total_annotations}
                title={project.stats.total_annotations ? "Export the annotations; patches are cut at export time" : "Annotate a slide first"}
              >
                Export
              </Button>
            ) : (
              <ExportAllMenu
                projectId={pid}
                slideCount={slides.length}
                projectType={project.project_type}
                optionsPath={`/projects/${pid}/export`}
                disabledReason={
                  slides.some((s) => ["patches_generated", "annotating", "reviewed"].includes(s.status))
                    ? undefined
                    : "Process at least one slide (generate patches) before exporting"
                }
              />
            )}
            {canManage && (
              <Button icon="edit" onClick={() => setEditOpen(true)}>
                Edit Details
              </Button>
            )}
            <Button icon="settings" onClick={() => navigate(`/projects/${pid}/settings`)}>
              Settings
            </Button>
          </div>
        </div>
      </div>

      {config && isImage && (
        <Card className="p-space-md bg-surface-container-low flex flex-wrap items-center gap-space-md text-label-md font-mono">
          <ChipKv k="Project Type" v="Images / patches" />
          <ChipKv k="Coordinates" v="image pixels (origin top-left)" />
          <ChipKv k="Classes" v={config.annotation_classes.map((c) => c.name).join(", ") || "none"} />
        </Card>
      )}

      {config && !isImage && (
        <Card className="p-space-md bg-surface-container-low flex flex-wrap items-center gap-space-md text-label-md font-mono">
          <ChipKv k="Tile Matrix" v={`${config.patch_width}x${config.patch_height}`} />
          <ChipKv k="Stride" v={`${config.stride_x}px`} />
          <ChipKv k="Tissue Threshold" v={`>=${Math.round(config.min_tissue_fraction * 100)}%`} />
          <ChipKv k="Target Mag" v={`${config.target_magnification}x`} />
          <ChipKv k="Coordinate Origin" v="L0 (Native Base)" />
          <ChipKv k="Segmentation" v={config.tissue_method} />
        </Card>
      )}

      <VersionsPanel projectId={pid} projectType={project.project_type} revision={revision} onSwitched={refresh} />

      <ProjectChecklist project={project} slides={slides} onAdd={() => setAddOpen(true)} />

      {/* Metrics */}
      {isImage ? (
        <div className="grid grid-cols-2 xl:grid-cols-5 gap-space-md">
          <Metric label="Total Images" value={stats.total_patches.toLocaleString()} sub={`${stats.slide_count.toLocaleString()} imported`} />
          <Metric label="Annotated" value={stats.annotated_patches.toLocaleString()} sub={pct(stats.annotated_patches, stats.total_patches)} />
          <Metric label="Remaining" value={Math.max(0, stats.total_patches - stats.annotated_patches).toLocaleString()} sub="still to annotate" />
          <Metric label="Reviewed QA" value={stats.reviewed_patches.toLocaleString()} sub={pct(stats.reviewed_patches, stats.total_patches)} />
          <Metric label="Flagged" value={stats.flagged_patches.toLocaleString()} sub="needs attention" />
        </div>
      ) : (
      <div className="grid grid-cols-2 xl:grid-cols-6 gap-space-md">
        <Metric
          label="Total Slides"
          value={String(project.stats.slide_count)}
          sub={`${project.stats.annotated_slide_count ?? 0} of them annotated`}
        />
        <Metric
          label="Annotations"
          value={(project.stats.total_annotations ?? 0).toLocaleString()}
          sub={project.stats.total_patches ? `${project.stats.annotated_patches.toLocaleString()} patches annotated` : "drawn on the slides"}
        />
        <Metric
          label="Total Patches"
          value={project.stats.total_patches.toLocaleString()}
          sub={project.stats.total_patches ? `${project.stats.processed_slide_count} slides cut into patches` : "optional"}
        />
        <Metric
          label="Tissue Extracted"
          value={project.stats.tissue_area_mm2 ? `${project.stats.tissue_area_mm2} mm²` : "--"}
          sub={project.stats.tissue_area_mm2 ? "across all slides" : "optional, for tissue-only patches"}
        />
        <Metric
          label="Reviewed QA"
          value={project.stats.reviewed_patches.toLocaleString()}
          sub={pct(project.stats.reviewed_patches, project.stats.total_patches)}
        />
        <Metric label="Flagged" value={project.stats.flagged_patches.toLocaleString()} sub="needs attention" />
      </div>
      )}

      {isImage && (
        <Card className="p-space-lg flex flex-col gap-space-md">
          <div className="flex items-center justify-between flex-wrap gap-space-sm">
            <div>
              <div className="font-headline-md text-headline-md">Images</div>
              <div className="text-body-sm text-on-surface-variant">
                Each image is annotated as it is, with coordinates in its own pixels. Browse them all, or jump straight in.
              </div>
            </div>
            <div className="flex items-center gap-space-sm">
              <Button icon="grid_on" onClick={() => navigate(`/projects/${pid}/images`)} disabled={stats.total_patches === 0}>
                Browse images
              </Button>
              <Button variant="primary" icon="adjust" onClick={() => navigate(`/projects/${pid}/annotate`)} disabled={stats.total_patches === 0}>
                {stats.annotated_patches > 0 ? "Continue annotating" : "Start annotating"}
              </Button>
            </div>
          </div>
          <div className="h-2 rounded-full bg-surface-container-high overflow-hidden" aria-label="Annotation progress">
            <div
              className="h-full bg-primary"
              style={{ width: `${stats.total_patches ? Math.min(100, (stats.annotated_patches / stats.total_patches) * 100) : 0}%` }}
            />
          </div>
          {stats.total_patches === 0 && (
            <div className="text-body-md text-on-surface-variant">
              No images yet. Click "Add Images" to upload images, a folder, or a .zip of them.
            </div>
          )}
        </Card>
      )}

      {/* Slide table */}
      {!isImage && (
      <Card>
        <div className="flex items-center gap-space-sm p-space-sm border-b border-outline-variant flex-wrap">
          {(
            [
              ["all", `All Slides (${slides.length})`],
              ["needs_annotation", "Needs Annotation"],
              ["needs_review", "Needs Review"],
              ["completed", "Completed"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setFilterTab(key)}
              className={`px-space-md py-1.5 rounded-full text-label-md ${
                filterTab === key ? "bg-primary text-on-primary" : "bg-surface-container-low text-on-surface-variant"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {filteredSlides.length === 0 ? (
          <div className="p-space-xl text-center text-on-surface-variant">
            {slides.length > 0
              ? "No slides in this list."
              : stats.slide_count > 0
                ? `This project has ${stats.slide_count.toLocaleString()} slides, but none are assigned to you. Ask a project manager or an administrator to assign them.`
                : 'No slides yet. Click "Add WSI Slides" to import a .svs/.tif/.tiff/.ndpi file.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-body-md">
              <thead className="bg-surface-container-low text-label-md text-on-surface-variant">
                <tr>
                  <th className="text-left px-space-md py-space-sm" colSpan={2}>Slide</th>
                  <th className="text-left px-space-md py-space-sm">Dimensions (L0)</th>
                  <th className="text-left px-space-md py-space-sm">Tissue %</th>
                  <th className="text-left px-space-md py-space-sm">Status</th>
                  <th className="text-left px-space-md py-space-sm">Next step</th>
                  <th className="text-left px-space-md py-space-sm">Open</th>
                </tr>
              </thead>
              <tbody>
                {filteredSlides.slice(0, rowsShown).map((s) => (
                  <SlideRow key={s.id} slide={s} projectId={pid} onDelete={() => setDeleteTarget(slideDeleteTarget(s))} />
                ))}
              </tbody>
            </table>
            {/* Rows are added as the end comes into view: a project of thousands of slides opens as fast as a small one. */}
            {rowsShown < filteredSlides.length && <MoreRows onVisible={() => setRowsShown((n) => n + ROW_STEP)} left={filteredSlides.length - rowsShown} />}
          </div>
        )}
      </Card>
      )}

      <EditProjectModal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        project={project}
        onSaved={(p) => {
          setEditOpen(false);
          setProject(p);
          setActiveProject(p);
        }}
      />

      <DeleteSlideModal target={deleteTarget} noun="slide" onClose={() => setDeleteTarget(null)} onDeleted={refresh} />

      <DatasetImportModal open={importOpen} onClose={() => setImportOpen(false)} projectId={pid} projectType={project.project_type} onImported={refresh} />

      <AddSlideModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        projectId={pid}
        projectType={project.project_type}
        configVersionId={project.active_config_version_id}
        onImported={refresh}
      />
    </div>
  );
}

function pct(n: number, total: number) {
  if (!total) return "0%";
  return `${Math.round((n / total) * 100)}%`;
}

function ChipKv({ k, v }: { k: string; v: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-on-surface-variant">{k}:</span>
      <span className="text-on-surface">{v}</span>
    </span>
  );
}

function Metric({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <Card className="p-space-md">
      <div className="text-label-md text-on-surface-variant">{label}</div>
      <div className="font-headline-lg text-headline-lg text-on-surface">{value}</div>
      <div className="text-body-sm text-on-surface-variant">{sub}</div>
    </Card>
  );
}

function slideDeleteTarget(s: Slide): DeleteTarget {
  const patches = s.patch_count ?? 0;
  const annotated = s.annotated_patch_count ?? 0;
  return {
    id: s.id,
    filename: s.filename,
    detail: patches ? `${patches.toLocaleString()} patches, ${annotated.toLocaleString()} of them annotated` : undefined,
  };
}

function SlideRow({ slide, projectId, onDelete }: { slide: Slide; projectId: number; onDelete: () => void }) {
  const navigate = useNavigate();
  const canManage = useCan().manage;
  const canAnnotate = ["patches_generated", "annotating", "reviewed"].includes(slide.status);
  const hasPatches = canAnnotate && (slide.patch_count ?? 0) > 0;
  // Exportable with patches, or -- cut at export time -- once something is drawn on the whole slide.
  const canExport = slide.status !== "error" && (hasPatches || (slide.annotation_count ?? 0) > 0 || (slide.comment_count ?? 0) > 0);
  const next = slideNextStep(slide);
  const open = (page: string) =>
    navigate(page === "export" ? `/projects/${projectId}/export?slides=${slide.id}` : `/projects/${projectId}/slides/${slide.id}/${page}`);
  return (
    <tr className="border-t border-outline-variant hover:bg-surface-container-low/50">
      <td className="pl-space-md py-space-sm w-16">
        <SlidePicture slide={slide} className="w-14 h-14" />
      </td>
      <td className="px-space-md py-space-sm">
        {slide.status === "error" ? (
          <div className="font-headline-sm text-headline-sm">{slide.filename}</div>
        ) : (
          <button
            className="font-headline-sm text-headline-sm text-left hover:text-primary hover:underline"
            onClick={() => open("workspace")}
            title="Open in the annotation workspace"
          >
            {slide.filename}
          </button>
        )}
        <div className="text-label-sm text-secondary font-mono">{slide.format}</div>
      </td>
      <td className="px-space-md py-space-sm font-mono text-label-md">
        {slide.width_l0 ? `${slide.width_l0.toLocaleString()} x ${slide.height_l0?.toLocaleString()}` : "--"}
      </td>
      <td className="px-space-md py-space-sm font-mono text-label-md">
        {slide.tissue_coverage_pct != null ? `${slide.tissue_coverage_pct}%` : "--"}
      </td>
      <td className="px-space-md py-space-sm">
        <div className="flex items-center gap-1.5 text-label-sm text-on-surface-variant">
          <StatusPill status={slide.status} />
          <CommentCount slide={slide} />
        </div>
        {slide.status === "error" && <div className="text-body-sm text-error mt-1">{slide.error_message}</div>}
      </td>
      <td className="px-space-md py-space-sm">
        <div className="flex items-center gap-space-sm">
          {next.target && (canManage || next.target !== "processing") && (
            <Button variant={next.tone === "done" ? "secondary" : "primary"} onClick={() => open(next.target!)}>
              {next.label}
            </Button>
          )}
          <span className={`text-body-sm ${next.tone === "problem" ? "text-error" : "text-on-surface-variant"}`}>
            {next.detail}
            {canManage && !hasPatches && slide.status !== "error" && (
              <>
                {" "}
                <button className="text-primary hover:underline" onClick={() => open("workspace?patches=choose")}>
                  Make patches
                </button>
              </>
            )}
          </span>
        </div>
      </td>
      <td className="px-space-md py-space-sm">
        <div className="flex items-center gap-0.5">
          {canManage && <IconButton icon="tune" onClick={() => open("processing")} title="Slide processing: tissue and patches" />}
          <IconButton
            icon="edit"
            onClick={() => open("workspace")}
            disabled={slide.status === "error"}
            title={canAnnotate ? "Annotation workspace" : "Annotation workspace (whole slide only until patches are generated)"}
          />
          <IconButton
            icon="file_download"
            onClick={() => open("export")}
            disabled={!canExport}
            title={canExport ? "Export this slide" : "Annotate it first"}
          />
          {canManage && <IconButton icon="delete" onClick={onDelete} title="Delete this slide and all its data" className="hover:!text-error" />}
        </div>
      </td>
    </tr>
  );
}

const ROW_STEP = 100;

/** Asks for more rows once it scrolls into view. */
function MoreRows({ onVisible, left }: { onVisible: () => void; left: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const callback = useRef(onVisible);
  callback.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && callback.current(), { rootMargin: "400px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [left]);
  return (
    <div ref={ref} className="p-space-md text-center text-body-sm text-on-surface-variant">
      {left.toLocaleString()} more slides...
    </div>
  );
}
