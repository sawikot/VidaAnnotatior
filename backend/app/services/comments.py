"""Comments on slides, spots, patches and annotations (models/comment.py): keeping them at their place
as what they are about moves, goes and comes back, and turning the notes from before into comments."""
from __future__ import annotations

from sqlalchemy import func, insert, select, update
from sqlalchemy.orm import Session

from app.models.annotation import GeometryAnnotation
from app.models.comment import Comment
from app.models.patch import Patch
from app.models.project import Project
from app.models.slide import Slide
from app.services.annotation_import import shape_bounds

_SAME_PLACE = 1.0  # Level-0 px: outlines are stored thinned, which moves them by less


def annotation_box(annotation) -> dict:  # noqa: ANN001
    x0, y0, x1, y1 = shape_bounds(annotation.type, annotation.coordinates_level0)
    return {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}


def patch_box(patch) -> dict:  # noqa: ANN001
    return {"x": patch.x, "y": patch.y, "width": patch.width_l0, "height": patch.height_l0}


def follow_annotation(db: Session, annotation: GeometryAnnotation) -> None:
    """The annotation was moved or reshaped: its comments go with it. Not committed."""
    db.execute(
        update(Comment).where(Comment.annotation_id == annotation.id).values(**annotation_box(annotation)).execution_options(synchronize_session=False)
    )


def rejoin_annotation(db: Session, annotation: GeometryAnnotation) -> None:
    """Undoing a delete makes the annotation again under another id: comments left behind by one with
    exactly this box belong to it again. Not committed."""
    box = annotation_box(annotation)
    db.execute(
        update(Comment)
        .where(
            Comment.slide_id == annotation.slide_id, Comment.kind == "annotation", Comment.annotation_id.is_(None), Comment.parent_id.is_(None),
            *(func.abs(getattr(Comment, side) - value) < _SAME_PLACE for side, value in box.items()),
        )
        .values(annotation_id=annotation.id)
        .execution_options(synchronize_session=False)
    )


def rejoin_patches(db: Session, slide: Slide) -> None:
    """New patches were cut: a comment whose patch was deleted belongs to a new one at exactly the same
    place, if there is one. Not committed."""
    left = select(Comment).where(Comment.slide_id == slide.id, Comment.kind == "patch", Comment.patch_id.is_(None), Comment.parent_id.is_(None))
    for comment in db.scalars(left):
        comment.patch_id = db.scalar(
            select(Patch.id).where(
                Patch.slide_id == slide.id, Patch.x == comment.x, Patch.y == comment.y,
                Patch.width_l0 == comment.width, Patch.height_l0 == comment.height,
            ).order_by(Patch.id.desc()).limit(1)
        )
    db.flush()


def carry_over_notes(db: Session, project_id: int | None = None) -> int:
    """Turn every patch and annotation note (of one project, or all) into the first comment there. The
    notes themselves are left as they are. An image is one patch, so its note is about the whole image.
    Returns how many were made. Not committed."""
    batch: list[dict] = []

    def put(row, kind: str, **where) -> None:  # noqa: ANN001
        batch.append({
            "slide_id": row.slide_id, "kind": kind, "patch_id": None, "annotation_id": None, "x": None, "y": None, "width": None, "height": None,
            "text": row.notes.strip(), "from_note": True, "created_at": row.updated_at, "updated_at": row.updated_at, **where,
        })  # fmt: skip

    in_scope = [Slide.project_id == project_id] if project_id is not None else []
    patches = (
        select(Patch.id, Patch.slide_id, Patch.x, Patch.y, Patch.width_l0, Patch.height_l0, Patch.notes, Patch.updated_at, Project.project_type)
        .join(Slide, Patch.slide_id == Slide.id).join(Project, Slide.project_id == Project.id)
        .where(func.trim(Patch.notes) != "", *in_scope).order_by(Patch.id)
    )
    for row in db.execute(patches):
        if row.project_type == "image":
            put(row, "slide")
        else:
            put(row, "patch", patch_id=row.id, **patch_box(row))
    a = GeometryAnnotation
    annotations = (
        select(a.id, a.slide_id, a.type, a.coordinates_level0, a.notes, a.updated_at)
        .join(Slide, a.slide_id == Slide.id).where(func.trim(a.notes) != "", *in_scope).order_by(a.id)
    )
    for row in db.execute(annotations):
        if row.notes.strip():
            put(row, "annotation", annotation_id=row.id, **annotation_box(row))
    batch = [row for row in batch if row["text"]]
    if batch:
        db.execute(insert(Comment), batch)
    return len(batch)


def note_texts(db: Session, slide: Slide) -> dict[int, str]:
    """Patch id -> what was written on it, replies left out: the patch table's ``notes`` column. An image's
    patch has what was written about the image."""
    out: dict[int, list[str]] = {}
    rows = select(Comment).where(Comment.slide_id == slide.id, Comment.parent_id.is_(None), Comment.kind.in_(("patch", "slide"))).order_by(Comment.id)
    only = db.scalar(select(Patch.id).where(Patch.slide_id == slide.id).limit(1)) if slide.project.project_type == "image" else None
    for comment in db.scalars(rows):
        patch_id = comment.patch_id if comment.kind == "patch" else only
        if patch_id is not None:
            out.setdefault(patch_id, []).append(comment.text)
    return {patch_id: "; ".join(texts) for patch_id, texts in out.items()}
