"""Comments on a slide, a spot of it, a patch or an annotation. Everyone who can open the slide may
comment, reply and resolve; a comment's text is its author's alone, and only its author or a manager
may delete it. Who may reach the slide at all is api/access.py's business, as everywhere."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.access import current_user
from app.api.deps import get_slide_or_404
from app.database.base import utcnow
from app.database.session import get_db
from app.models.annotation import GeometryAnnotation
from app.models.comment import Comment
from app.models.patch import Patch
from app.models.slide import Slide
from app.models.user import User
from app.schemas.comment import CommentCreate, CommentOut, CommentUpdate, ReplyCreate, ReplyOut
from app.services.comments import annotation_box, patch_box

router = APIRouter(tags=["comments"])


def get_comment_or_404(comment_id: int, db: Session = Depends(get_db)) -> Comment:
    comment = db.get(Comment, comment_id)
    if comment is None:
        raise HTTPException(status_code=404, detail=f"Comment {comment_id} not found")
    return comment


def _may_delete(comment: Comment, replies: list[Comment], user: User) -> bool:
    """Its author -- unless others have replied, as their words would go with it -- or a manager."""
    if user.can_manage:
        return True
    return comment.author_id == user.id and all(r.author_id == user.id for r in replies)


def _out(db: Session, comments: list[Comment], replies: list[Comment], user: User) -> list[CommentOut]:
    under: dict[int, list[Comment]] = {}
    for reply in replies:
        under.setdefault(reply.parent_id, []).append(reply)
    indexes = dict(
        db.query(Patch.id, Patch.patch_index).join(Comment, Comment.patch_id == Patch.id).filter(Comment.slide_id.in_({c.slide_id for c in comments}))
    ) if any(c.patch_id is not None for c in comments) else {}

    def common(c: Comment) -> dict:
        return dict(
            id=c.id, text=c.text, author=c.author, created_at=c.created_at, edited_at=c.edited_at,
            can_edit=c.author_id == user.id, can_delete=_may_delete(c, under.get(c.id, []), user),
        )

    return [
        CommentOut(
            **common(c), slide_id=c.slide_id, kind=c.kind, patch_id=c.patch_id, patch_index=indexes.get(c.patch_id), annotation_id=c.annotation_id,
            original_removed=(c.kind == "patch" and c.patch_id is None) or (c.kind == "annotation" and c.annotation_id is None),
            x=c.x, y=c.y, width=c.width, height=c.height, from_note=c.from_note,
            resolved=c.resolved, resolved_by=c.resolved_by, resolved_at=c.resolved_at,
            replies=[ReplyOut(**common(r)) for r in under.get(c.id, [])],
        )
        for c in comments
    ]


def _thread(db: Session, comment: Comment, user: User) -> CommentOut:
    """The whole thread a comment or reply is in, as it is now."""
    top = comment if comment.parent_id is None else db.get(Comment, comment.parent_id)
    replies = db.query(Comment).filter(Comment.parent_id == top.id).order_by(Comment.id).all()
    return _out(db, [top], replies, user)[0]


@router.get("/slides/{slide_id}/comments", response_model=list[CommentOut])
def list_comments(slide: Slide = Depends(get_slide_or_404), db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Every comment of the slide with its replies, oldest first."""
    rows = db.query(Comment).filter(Comment.slide_id == slide.id).order_by(Comment.id).all()
    return _out(db, [c for c in rows if c.parent_id is None], [c for c in rows if c.parent_id is not None], user)


@router.post("/slides/{slide_id}/comments", response_model=CommentOut, status_code=201)
def create_comment(
    payload: CommentCreate, slide: Slide = Depends(get_slide_or_404), db: Session = Depends(get_db), user: User = Depends(current_user)
):
    comment = Comment(slide_id=slide.id, kind=payload.kind, text=payload.text, author=user.name, author_id=user.id)
    if payload.kind == "pin":
        if payload.x is None or payload.y is None:
            raise HTTPException(status_code=422, detail="A pin needs a place on the slide (x and y)")
        if not (0 <= payload.x <= (slide.width_l0 or 0) and 0 <= payload.y <= (slide.height_l0 or 0)):
            raise HTTPException(status_code=422, detail="That spot is outside the slide")
        comment.x, comment.y, comment.width, comment.height = payload.x, payload.y, 0, 0
    elif payload.kind in ("patch", "annotation"):
        model, target_id = (Patch, payload.patch_id) if payload.kind == "patch" else (GeometryAnnotation, payload.annotation_id)
        target = db.get(model, target_id) if target_id is not None else None
        if target is None or target.slide_id != slide.id:
            raise HTTPException(status_code=422, detail=f"There is no such {payload.kind} on this slide")
        setattr(comment, f"{payload.kind}_id", target.id)
        box = patch_box(target) if payload.kind == "patch" else annotation_box(target)
        for side, value in box.items():
            setattr(comment, side, value)
    db.add(comment)
    db.commit()
    return _thread(db, comment, user)


@router.post("/comments/{comment_id}/replies", response_model=CommentOut, status_code=201)
def reply_to_comment(
    payload: ReplyCreate, comment: Comment = Depends(get_comment_or_404), db: Session = Depends(get_db), user: User = Depends(current_user)
):
    """Answers with the whole thread. A reply to a reply joins the same thread."""
    reply = Comment(slide_id=comment.slide_id, kind=comment.kind, parent_id=comment.parent_id or comment.id, text=payload.text, author=user.name, author_id=user.id)
    db.add(reply)
    db.commit()
    return _thread(db, reply, user)


@router.put("/comments/{comment_id}", response_model=CommentOut)
def update_comment(
    payload: CommentUpdate, comment: Comment = Depends(get_comment_or_404), db: Session = Depends(get_db), user: User = Depends(current_user)
):
    if payload.text is not None and payload.text != comment.text:
        if comment.author_id != user.id:
            raise HTTPException(status_code=403, detail="Only the person who wrote a comment can change it.")
        comment.text = payload.text
        comment.edited_at = utcnow()
    if payload.resolved is not None and payload.resolved != comment.resolved:
        if comment.parent_id is not None:
            raise HTTPException(status_code=422, detail="Resolve the comment, not one of its replies")
        comment.resolved = payload.resolved
        comment.resolved_by = user.name if payload.resolved else None
        comment.resolved_at = utcnow() if payload.resolved else None
    db.commit()
    return _thread(db, comment, user)


@router.delete("/comments/{comment_id}", status_code=204, response_model=None)
def delete_comment(comment: Comment = Depends(get_comment_or_404), db: Session = Depends(get_db), user: User = Depends(current_user)):
    """A comment goes with its replies."""
    replies = db.query(Comment).filter(Comment.parent_id == comment.id).all()
    if not _may_delete(comment, replies, user):
        own = comment.author_id == user.id
        raise HTTPException(
            status_code=403,
            detail="Others have replied, so only a project manager can delete this comment. You can resolve it instead."
            if own else "Only the person who wrote a comment, or a project manager, can delete it.",
        )
    if comment.from_note:  # the old note it came from goes too, or the patch table would still list it
        for target in (db.get(Patch, comment.patch_id) if comment.patch_id else None,
                       db.get(GeometryAnnotation, comment.annotation_id) if comment.annotation_id else None):
            if target is not None:
                target.notes = None
    db.query(Comment).filter(Comment.parent_id == comment.id).delete(synchronize_session=False)
    db.delete(comment)
    db.commit()
