from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, TimestampMixin

KINDS = ("slide", "pin", "patch", "annotation")


class Comment(TimestampMixin, Base):
    """What someone wrote about a slide as a whole ("slide"), one spot of it ("pin"), a patch or an annotation.

    A reply is a comment with a ``parent_id``; replies hang from the first comment, never from each other.
    A comment keeps the place it was made at (Level-0 pixels), so it outlives its patch or annotation: when
    that is deleted the link is emptied by the database and the comment stays where it was."""

    __tablename__ = "comments"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    slide_id: Mapped[int] = mapped_column(ForeignKey("slides.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(20))
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("comments.id", ondelete="CASCADE"), index=True, default=None)
    # Indexed: deleting a grid's patches makes the database look here once per patch.
    patch_id: Mapped[int | None] = mapped_column(ForeignKey("patches.id", ondelete="SET NULL"), index=True, default=None)
    annotation_id: Mapped[int | None] = mapped_column(ForeignKey("geometry_annotations.id", ondelete="SET NULL"), index=True, default=None)

    # Level-0: the pin, or the box of the patch or annotation. Empty for "slide" and for replies.
    x: Mapped[float | None] = mapped_column(Float, default=None)
    y: Mapped[float | None] = mapped_column(Float, default=None)
    width: Mapped[float | None] = mapped_column(Float, default=None)
    height: Mapped[float | None] = mapped_column(Float, default=None)

    text: Mapped[str] = mapped_column(Text)
    author: Mapped[str | None] = mapped_column(String(120), default=None)  # the name, kept when the account goes
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True, default=None)
    edited_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # Made from the single note box patches and annotations had before comments: nobody recorded who wrote it.
    from_note: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")

    resolved: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    resolved_by: Mapped[str | None] = mapped_column(String(120), default=None)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
