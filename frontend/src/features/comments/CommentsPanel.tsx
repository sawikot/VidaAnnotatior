import { useEffect, useMemo, useState } from "react";
import { MaterialIcon } from "../../components/MaterialIcon";
import type { SlideComment } from "../../types/api";
import { CommentComposer, CommentThread } from "./CommentThread";
import { about, listed, type CommentFilter } from "./commentView";
import type { SlideComments } from "./useSlideComments";

const PAGE = 50;

/** Remarks about the slide as a whole. Open in the whole-slide view; one line in the patch view until opened. */
export function GeneralComments({ store, startOpen, noun = "slide" }: { store: SlideComments; startOpen: boolean; noun?: string }) {
  const [open, setOpen] = useState(startOpen);
  const all = about(store.comments, { kind: "slide" });
  const [showResolved, setShowResolved] = useState(false);
  const resolved = all.filter((c) => c.resolved).length;
  const shown = all.filter((c) => showResolved || !c.resolved);
  return (
    <section className="rounded-lg bg-surface-container-low p-space-sm flex flex-col gap-space-sm" data-testid="general-comments">
      {startOpen ? (
        <h2 className="text-label-lg font-headline-sm">General comments ({all.length})</h2>
      ) : (
        <button className="flex items-center justify-between text-label-lg font-headline-sm" onClick={() => setOpen(!open)} aria-expanded={open}>
          General comments ({all.length})
          <MaterialIcon name={open ? "expand_less" : "expand_more"} className="!text-[18px]" />
        </button>
      )}
      {open && (
        <>
          {shown.length > 0 && (
            <div className="flex flex-col gap-1.5 max-h-60 overflow-y-auto">
              {shown.map((c) => (
                <CommentThread key={c.id} comment={c} store={store} />
              ))}
            </div>
          )}
          {resolved > 0 && (
            <button className="text-label-sm text-primary hover:underline self-start" onClick={() => setShowResolved(!showResolved)}>
              {showResolved ? "Hide resolved" : `Show ${resolved} resolved`}
            </button>
          )}
          <CommentComposer placeholder={`Comment on the whole ${noun}...`} onPost={(text) => store.add({ kind: "slide", text })} />
        </>
      )}
    </section>
  );
}

/** What was said about one patch or one annotation, and a box to say more. */
export function TargetComments({ store, target, noun }: { store: SlideComments; target: { patchId: number } | { annotationId: number }; noun: string }) {
  const comments = about(store.comments, target);
  return (
    <div className="flex flex-col gap-1.5" data-testid={`comments-on-${"patchId" in target ? "patch" : "annotation"}`}>
      <div className="text-label-md text-on-surface-variant">
        Comments on this {noun} ({comments.length})
      </div>
      {comments.map((c) => (
        <CommentThread key={c.id} comment={c} store={store} />
      ))}
      <CommentComposer
        placeholder={`Comment on this ${noun}...`}
        onPost={(text) => store.add("patchId" in target ? { kind: "patch", text, patch_id: target.patchId } : { kind: "annotation", text, annotation_id: target.annotationId })}
      />
    </div>
  );
}

const FILTERS: [CommentFilter, string][] = [
  ["all", "All"],
  ["pin", "WSI"],
  ["patch", "Patch"],
  ["annotation", "Annotation"],
];

/** Every comment tied to a spot of the slide; pressing what one is about shows it. */
export function CommentList({
  store,
  activeId,
  onGo,
  isImage = false,
  children,
}: {
  store: SlideComments;
  activeId: number | null;
  onGo: (comment: SlideComment) => void;
  /** An image has no patches or pins of its own: only its annotations are listed. */
  isImage?: boolean;
  /** Shown above the list (a pin being placed). */
  children?: React.ReactNode;
}) {
  const [filter, setFilter] = useState<CommentFilter>("all");
  const [unresolved, setUnresolved] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const shown = useMemo(() => listed(store.comments, filter, unresolved), [store.comments, filter, unresolved]);
  const activeAt = activeId === null ? -1 : shown.findIndex((c) => c.id === activeId);

  // One picked on the slide is shown whatever the list was limited to.
  useEffect(() => {
    if (activeId === null || !store.comments.some((c) => c.id === activeId)) return;
    if (!listed(store.comments, filter, unresolved).some((c) => c.id === activeId)) {
      setFilter("all");
      setUnresolved(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const chip = (on: boolean) => `h-7 px-space-sm rounded-full text-label-sm ${on ? "bg-primary text-on-primary" : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"}`;
  return (
    <div className="flex flex-col gap-space-sm" data-testid="comment-list">
      <div className="flex flex-wrap gap-1">
        {!isImage &&
          FILTERS.map(([id, name]) => (
            <button key={id} aria-pressed={filter === id} className={chip(filter === id)} onClick={() => setFilter(id)}>
              {name}
            </button>
          ))}
        <button aria-pressed={unresolved} className={chip(unresolved)} onClick={() => setUnresolved(!unresolved)}>
          Unresolved
        </button>
      </div>
      {children}
      {shown.slice(0, Math.max(limit, activeAt + 1)).map((c) => (
        <CommentThread key={c.id} comment={c} store={store} active={c.id === activeId} showTarget onGo={onGo} />
      ))}
      {shown.length > Math.max(limit, activeAt + 1) && (
        <button className="text-label-md text-primary hover:underline" onClick={() => setLimit(limit + PAGE)}>
          Show more ({(shown.length - Math.max(limit, activeAt + 1)).toLocaleString()} left)
        </button>
      )}
      {shown.length === 0 && !children && (
        <p className="text-body-sm text-on-surface-variant">
          {filter !== "all" || unresolved
            ? "No comments match this filter."
            : isImage
              ? "No comments yet. Select an annotation to comment on it."
              : "No comments yet. Use the Comment tool on the whole slide, or select an annotation, to add one."}
        </p>
      )}
    </div>
  );
}

export type SideTab = "objects" | "comments";

export function SideTabs({ tab, onChange, comments }: { tab: SideTab; onChange: (tab: SideTab) => void; comments: SlideComment[] }) {
  const open = comments.filter((c) => c.kind !== "slide" && !c.resolved).length;
  const each = (id: SideTab, name: string) => (
    <button
      role="tab"
      aria-selected={tab === id}
      onClick={() => onChange(id)}
      className={`flex-1 h-8 text-label-md border-b-2 ${tab === id ? "border-primary text-primary" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
    >
      {name}
    </button>
  );
  return (
    <div role="tablist" className="flex border-b border-outline-variant shrink-0">
      {each("objects", "Annotations")}
      {each("comments", open > 0 ? `Comments (${open} open)` : "Comments")}
    </div>
  );
}
