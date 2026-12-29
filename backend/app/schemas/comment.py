from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, StringConstraints

CommentText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class CommentCreate(BaseModel):
    kind: Literal["slide", "pin", "patch", "annotation"]
    text: CommentText
    x: float | None = None  # a pin's place, in Level-0 pixels
    y: float | None = None
    patch_id: int | None = None
    annotation_id: int | None = None


class ReplyCreate(BaseModel):
    text: CommentText


class CommentUpdate(BaseModel):
    text: CommentText | None = None
    resolved: bool | None = None


class ReplyOut(BaseModel):
    id: int
    text: str
    author: str | None
    created_at: datetime
    edited_at: datetime | None
    can_edit: bool
    can_delete: bool


class CommentOut(ReplyOut):
    slide_id: int
    kind: str
    patch_id: int | None
    patch_index: int | None  # the patch it is on
    annotation_id: int | None
    original_removed: bool  # the patch or annotation it was made on is gone
    x: float | None
    y: float | None
    width: float | None
    height: float | None
    from_note: bool
    resolved: bool
    resolved_by: str | None
    resolved_at: datetime | None
    replies: list[ReplyOut] = []
