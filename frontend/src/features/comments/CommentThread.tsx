import { useEffect, useRef, useState } from "react";
import { MaterialIcon } from "../../components/MaterialIcon";
import type { CommentReply, SlideComment } from "../../types/api";
import { MARK_COLORS, formatTime, targetLabel } from "./commentView";
import type { SlideComments } from "./useSlideComments";

const MAX_LENGTH = 4000;

/** Where a comment is written. What was typed stays until it has been saved. */
export function CommentComposer({
  placeholder,
  onPost,
  onCancel,
  initial = "",
  label = "Post",
  autoFocus = false,
}: {
  placeholder: string;
  onPost: (text: string) => Promise<unknown>;
  onCancel?: () => void;
  initial?: string;
  label?: string;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ready = text.trim() !== "" && !busy;

  async function post() {
    if (!ready) return;
    setBusy(true);
    const saved = await onPost(text.trim());
    setBusy(false);
    if (saved) setText("");
  }

  return (
    <div className="flex flex-col gap-1">
      <textarea
        className="input !h-auto min-h-[3.25rem] resize-y py-1.5"
        rows={2}
        maxLength={MAX_LENGTH}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void post();
          if (e.key === "Escape") onCancel?.();
        }}
      />
      {(text !== "" || onCancel) && (
        <div className="flex items-center justify-end gap-space-sm">
          {onCancel && (
            <button className="text-label-md text-on-surface-variant hover:underline" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button
            className="h-7 px-space-md rounded bg-primary text-on-primary text-label-md disabled:opacity-40"
            disabled={!ready}
            onClick={() => void post()}
            title="Ctrl+Enter"
          >
            {busy ? "Saving..." : label}
          </button>
        </div>
      )}
    </div>
  );
}

/** A comment with its replies. */
export function CommentThread({
  comment,
  store,
  active = false,
  showTarget = false,
  onGo,
}: {
  comment: SlideComment;
  store: SlideComments;
  /** Picked on the slide: brought into view and outlined. */
  active?: boolean;
  /** Say what it is about, where the place in the page does not. */
  showTarget?: boolean;
  /** Show the spot it is about. */
  onGo?: (comment: SlideComment) => void;
}) {
  const [replying, setReplying] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) root.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div
      ref={root}
      data-testid="comment"
      data-comment-id={comment.id}
      className={`rounded bg-surface-container-lowest shadow-sm p-space-sm flex flex-col gap-1.5 ${active ? "ring-2 ring-primary" : ""}`}
    >
      {(showTarget || comment.resolved || comment.original_removed) && (
        <div className="flex items-center gap-1.5 flex-wrap text-label-sm">
          {showTarget && comment.kind !== "slide" && (
            <button className="flex items-center gap-1 text-primary hover:underline" onClick={() => onGo?.(comment)} title="Show it on the slide">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: MARK_COLORS[comment.kind] }} />
              {targetLabel(comment)}
            </button>
          )}
          {comment.original_removed && (
            <span className="text-on-surface-variant" title={`The ${comment.kind} this was written on is gone; the comment stays at its place.`}>
              original removed
            </span>
          )}
          {comment.resolved && (
            <span className="ml-auto flex items-center gap-0.5 text-emerald-700" title={comment.resolved_at ? formatTime(comment.resolved_at) : undefined}>
              <MaterialIcon name="check_circle" className="!text-[14px]" />
              Resolved{comment.resolved_by ? ` by ${comment.resolved_by}` : ""}
            </span>
          )}
        </div>
      )}
      <Entry entry={comment} fromNote={comment.from_note} store={store} replies={comment.replies.length} dim={comment.resolved} />
      {comment.replies.length > 0 && (
        <div className="flex flex-col gap-1.5 border-l-2 border-outline-variant pl-space-sm">
          {comment.replies.map((r) => (
            <Entry key={r.id} entry={r} store={store} dim={comment.resolved} />
          ))}
        </div>
      )}
      {replying ? (
        <CommentComposer
          placeholder="Reply..."
          label="Reply"
          autoFocus
          onCancel={() => setReplying(false)}
          onPost={async (text) => {
            const saved = await store.reply(comment.id, text);
            if (saved) setReplying(false);
            return saved;
          }}
        />
      ) : (
        <div className="flex items-center gap-space-md text-label-sm">
          <button className="text-primary hover:underline" onClick={() => setReplying(true)}>
            Reply
          </button>
          <button className="text-primary hover:underline" onClick={() => void store.setResolved(comment.id, !comment.resolved)}>
            {comment.resolved ? "Reopen" : "Resolve"}
          </button>
        </div>
      )}
    </div>
  );
}

function Entry({ entry, store, fromNote = false, replies = 0, dim }: { entry: CommentReply; store: SlideComments; fromNote?: boolean; replies?: number; dim: boolean }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="group flex flex-col gap-0.5">
      <div className="flex items-baseline gap-1.5 text-label-sm text-on-surface-variant">
        <span className="text-label-md text-on-surface truncate">{fromNote ? "Earlier note" : (entry.author ?? "Unknown")}</span>
        {!fromNote && <span className="shrink-0">{formatTime(entry.created_at)}</span>}
        {entry.edited_at && (
          <span className="shrink-0" title={formatTime(entry.edited_at)}>
            (edited)
          </span>
        )}
      </div>
      {editing ? (
        <CommentComposer
          placeholder="Edit the comment"
          label="Save"
          initial={entry.text}
          autoFocus
          onCancel={() => setEditing(false)}
          onPost={async (text) => {
            const saved = await store.edit(entry.id, text);
            if (saved) setEditing(false);
            return saved;
          }}
        />
      ) : (
        <>
          <p className={`text-body-sm whitespace-pre-wrap break-words ${dim ? "text-on-surface-variant" : ""}`}>{entry.text}</p>
          {(entry.can_edit || entry.can_delete) && (
            <div className="flex items-center gap-space-md text-label-sm text-on-surface-variant">
              {confirming ? (
                <>
                  <span>{replies > 0 ? `Delete with ${replies} repl${replies === 1 ? "y" : "ies"}?` : "Delete?"}</span>
                  <button className="text-error hover:underline" onClick={() => void store.remove(entry.id).then((done) => !done && setConfirming(false))}>
                    Yes, delete
                  </button>
                  <button className="hover:underline" onClick={() => setConfirming(false)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  {entry.can_edit && (
                    <button className="hover:underline" onClick={() => setEditing(true)}>
                      Edit
                    </button>
                  )}
                  {entry.can_delete && (
                    <button className="hover:underline" onClick={() => setConfirming(true)}>
                      Delete
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
