import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createComment, deleteComment, listComments, replyToComment, updateComment, type NewComment } from "../../services/api";
import { useUiStore } from "../../stores/uiStore";
import type { SlideComment } from "../../types/api";

export interface SlideComments {
  comments: SlideComment[];
  /** These say whether it worked; what went wrong is shown to the person. */
  add: (comment: NewComment) => Promise<SlideComment | null>;
  reply: (id: number, text: string) => Promise<boolean>;
  edit: (id: number, text: string) => Promise<boolean>;
  setResolved: (id: number, resolved: boolean) => Promise<boolean>;
  remove: (id: number) => Promise<boolean>;
  reload: () => void;
}

/** The slide's comments. Read again when the window is returned to, as others write them too. */
export function useSlideComments(slideId: number): SlideComments {
  const pushToast = useUiStore((s) => s.pushToast);
  const [comments, setComments] = useState<SlideComment[]>([]);
  const changes = useRef(0); // a list asked for before a change was made must not undo it on screen
  const current = useRef(slideId);
  current.current = slideId;

  const reload = useCallback(() => {
    const at = changes.current;
    listComments(slideId)
      .then((list) => {
        if (current.current !== slideId) return;
        if (changes.current !== at) reload();
        else setComments(list);
      })
      .catch(() => undefined); // what is on screen stays
  }, [slideId]);

  useEffect(() => {
    setComments([]);
    reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);

  return useMemo(() => {
    async function attempt<T>(work: () => Promise<T>, show: (result: T, before: SlideComment[]) => SlideComment[]): Promise<T | null> {
      try {
        const result = await work();
        changes.current++;
        if (current.current === slideId) setComments((before) => show(result, before));
        return result ?? (true as T);
      } catch (e) {
        pushToast(e instanceof Error ? e.message : "The comment could not be saved", "error");
        return null;
      }
    }
    const replace = (thread: SlideComment, before: SlideComment[]) => before.map((c) => (c.id === thread.id ? thread : c));
    return {
      comments,
      reload,
      add: (comment) => attempt(() => createComment(slideId, comment), (made, before) => [...before, made]),
      reply: async (id, text) => (await attempt(() => replyToComment(id, text), replace)) !== null,
      edit: async (id, text) => (await attempt(() => updateComment(id, { text }), replace)) !== null,
      setResolved: async (id, resolved) => (await attempt(() => updateComment(id, { resolved }), replace)) !== null,
      remove: async (id) =>
        (await attempt(
          () => deleteComment(id),
          (_, before) => before.filter((c) => c.id !== id).map((c) => (c.replies.some((r) => r.id === id) ? { ...c, replies: c.replies.filter((r) => r.id !== id) } : c)),
        )) !== null,
    };
  }, [comments, reload, slideId, pushToast]);
}

/** Annotations were moved, deleted or brought back: the server moves their comments along, so read them again. */
export function useFollowAnnotations({ comments, reload }: SlideComments, ...lists: unknown[]) {
  const concerned = useRef(false);
  concerned.current = comments.some((c) => c.kind === "annotation");
  useEffect(() => {
    if (!concerned.current) return;
    const timer = setTimeout(reload, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, lists);
}
