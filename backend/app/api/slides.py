from __future__ import annotations

import errno
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.access import visible_slides
from app.api.deps import forbid_for_image_project, get_project_or_404, get_slide_or_404, project_view
from app.core.config import get_settings
from app.database.session import get_db
from app.models.annotation import GeometryAnnotation
from app.models.comment import Comment
from app.models.config_version import ProjectConfigVersion
from app.models.patch import Patch
from app.models.project import Project
from app.models.slide import Slide
from app.schemas.slide import (
    SkippedItemOut,
    SlideBatchImportResult,
    SlideImportPathRequest,
    SlideOut,
    WsiFormatOut,
    WsiFormatsOut,
)
from app.services import reader_cache, versioning
from app.services.patch_grid import IMAGE_GRID_KEY, active_grid_filter, grid_key_of
from app.services.tissue_mask import auto_mask_path
from app.services.image_import import IMAGE_EXTENSIONS, ImageDiscovery, ImageItem, discover_images
from app.services.deepzoom_service import DeepZoomAdapter, purge_slide_tiles, render_region_preview_bytes, render_thumbnail_bytes, render_tile_bytes
from app.services.multipart_stream import ReceivedFile, receive_multipart
from app.services.wsi_bundles import (
    ARCHIVE_EXTENSIONS,
    PRIMARY_EXTENSIONS,
    ArchiveError,
    Discovery,
    SlideBundle,
    UnsafePathError,
    discover_bundles,
    extract_zip,
    install_bundle,
    safe_parts,
    slide_dir_name,
)

router = APIRouter(tags=["slides"])


def _extract_and_store_metadata(db: Session, slide: Slide) -> None:
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        meta = reader.get_metadata()
        slide.width_l0 = meta.width
        slide.height_l0 = meta.height
        slide.level_count = meta.level_count
        slide.level_dimensions = [list(d) for d in meta.level_dimensions]
        slide.level_downsamples = meta.level_downsamples
        slide.mpp_x = meta.mpp_x
        slide.mpp_y = meta.mpp_y
        slide.magnification = meta.magnification
        slide.status = "imported"
        slide.error_message = None
    except Exception as exc:  # noqa: BLE001
        slide.status = "error"
        slide.error_message = f"Failed to read WSI metadata: {exc}"
    db.commit()


@router.get("/projects/{project_id}/slides", response_model=list[SlideOut])
def list_slides(view: tuple[Session, Project] = Depends(project_view), scope: set[int] | None = Depends(visible_slides)):
    """The project's slides, each with its progress in its active grid (patches, annotated, reviewed),
    so a list can say what each slide needs next. With ``?version=``: the slides of that saved version."""
    db, project = view
    slides = db.query(Slide).filter(Slide.project_id == project.id).order_by(Slide.created_at.desc()).all()
    if scope is not None:
        slides = [s for s in slides if s.id in scope]
    drawn = dict(
        db.query(GeometryAnnotation.slide_id, func.count(GeometryAnnotation.id))
        .filter(GeometryAnnotation.slide_id.in_([s.id for s in slides]))
        .group_by(GeometryAnnotation.slide_id)
        .all()
    )
    commented = {
        slide_id: (total, total - int(resolved or 0))
        for slide_id, total, resolved in db.query(Comment.slide_id, func.count(Comment.id), func.sum(Comment.resolved))
        .join(Slide, Comment.slide_id == Slide.id)
        .filter(Slide.project_id == project.id, Comment.parent_id.is_(None))
        .group_by(Comment.slide_id)
    }
    out = []
    for slide in slides:
        rows = dict(
            active_grid_filter(db.query(Patch.status, func.count(Patch.id)).filter(Patch.slide_id == slide.id), slide)
            .group_by(Patch.status)
            .all()
        )
        item = SlideOut.model_validate(slide)
        item.patch_count = sum(rows.values())
        item.annotated_patch_count = rows.get("annotated", 0) + rows.get("reviewed", 0)
        item.reviewed_patch_count = rows.get("reviewed", 0)
        item.annotation_count = drawn.get(slide.id, 0)
        item.comment_count, item.open_comment_count = commented.get(slide.id, (0, 0))
        out.append(item)
    return out


@router.get("/wsi-formats", response_model=WsiFormatsOut)
def get_wsi_formats():
    """What the importer accepts -- the UI builds its hints from this so the
    list of formats lives in exactly one place."""
    settings = get_settings()
    return WsiFormatsOut(
        formats=[WsiFormatOut(extension=e, description=d) for e, d in PRIMARY_EXTENSIONS.items()],
        archives=sorted(ARCHIVE_EXTENSIONS),
        max_upload_bytes=settings.max_upload_bytes,
        max_upload_files=settings.max_upload_files,
    )


def _register_bundle(
    db: Session,
    project: Project,
    bundle: SlideBundle,
    config_version_id: int | None,
    source_type: str,
    move: bool,
) -> Slide | SkippedItemOut:
    """Store one bundle in its own directory and create its Slide row. If
    OpenSlide can't actually open it, nothing is left behind and the reason is
    returned instead."""
    settings = get_settings()
    slide_dir = settings.wsi_storage_dir / str(project.id) / slide_dir_name(bundle.primary.stem)
    try:
        primary = install_bundle(bundle, slide_dir, move=move)
    except OSError as exc:
        shutil.rmtree(slide_dir, ignore_errors=True)
        return SkippedItemOut(name=bundle.name, reason=f"could not store the files: {exc}")

    slide = Slide(
        project_id=project.id,
        filename=bundle.name,
        file_path=primary.relative_to(settings.wsi_storage_dir).as_posix(),
        source_type=source_type,
        format=bundle.primary.suffix.lower(),
        status="imported",
        active_config_version_id=config_version_id or project.active_config_version_id,
    )
    db.add(slide)
    db.commit()
    db.refresh(slide)

    _extract_and_store_metadata(db, slide)
    db.refresh(slide)
    if slide.status == "error":
        reason = slide.error_message or "could not be read"
        reader_cache.invalidate(slide.id)
        db.delete(slide)
        db.commit()
        shutil.rmtree(slide_dir, ignore_errors=True)
        return SkippedItemOut(name=bundle.name, reason=reason)
    return slide


def _import_discovered(
    db: Session,
    project: Project,
    discovery: Discovery,
    config_version_id: int | None,
    source_type: str,
    move: bool,
    warnings: list[str],
    skipped: list[SkippedItemOut],
) -> SlideBatchImportResult:
    slides: list[Slide] = []
    for item in discovery.skipped:
        skipped.append(SkippedItemOut(name=item.name, reason=item.reason))
    for bundle in discovery.bundles:
        outcome = _register_bundle(db, project, bundle, config_version_id, source_type, move)
        if isinstance(outcome, Slide):
            slides.append(outcome)
        else:
            skipped.append(outcome)
    return SlideBatchImportResult(
        slides=slides, skipped=skipped, ignored_file_count=discovery.ignored_files, warnings=warnings
    )


def _register_image(
    db: Session, project: Project, item: ImageItem, source_type: str, move: bool
) -> Slide | SkippedItemOut:
    """One image becomes one slide whose Level-0 grid is the image itself, holding a
    single virtual patch that covers all of it. Annotating it therefore needs no tissue
    detection or patch generation, and every coordinate is simply an image pixel."""
    settings = get_settings()
    if project.active_config_version_id is None:
        return SkippedItemOut(name=item.name, reason="the project has no configuration to annotate against")

    image_dir = settings.wsi_storage_dir / str(project.id) / slide_dir_name(item.path.stem)
    try:
        image_dir.mkdir(parents=True)
        stored = image_dir / item.path.name
        (shutil.move if move else shutil.copy2)(item.path, stored)
    except OSError as exc:
        shutil.rmtree(image_dir, ignore_errors=True)
        return SkippedItemOut(name=item.name, reason=f"could not store the file: {exc}")

    try:
        slide = Slide(
            project_id=project.id,
            filename=item.name,
            file_path=stored.relative_to(settings.wsi_storage_dir).as_posix(),
            source_type=source_type,
            format=stored.suffix.lower(),
            status="patches_generated",  # nothing to detect or generate: the image is its own patch
            width_l0=item.width,
            height_l0=item.height,
            level_count=1,
            level_dimensions=[[item.width, item.height]],
            level_downsamples=[1.0],
            active_config_version_id=project.active_config_version_id,
            active_grid_key=IMAGE_GRID_KEY,
        )
        db.add(slide)
        db.flush()
        db.add(
            Patch(
                slide_id=slide.id,
                config_version_id=project.active_config_version_id,
                grid_key=IMAGE_GRID_KEY,
                patch_index=0,
                x=0,
                y=0,
                level=0,
                width=item.width,
                height=item.height,
                width_l0=item.width,
                height_l0=item.height,
                tissue_fraction=1.0,
                status="unannotated",
            )
        )
        db.commit()
    except Exception:  # noqa: BLE001 - never leave a stored file without its rows
        db.rollback()
        shutil.rmtree(image_dir, ignore_errors=True)
        raise
    db.refresh(slide)
    return slide


def _import_images(
    db: Session,
    project: Project,
    discovery: ImageDiscovery,
    source_type: str,
    move: bool,
    warnings: list[str],
    skipped: list[SkippedItemOut],
) -> SlideBatchImportResult:
    slides: list[Slide] = []
    skipped.extend(SkippedItemOut(name=i.name, reason=i.reason) for i in discovery.skipped)
    for item in discovery.items:
        outcome = _register_image(db, project, item, source_type, move)
        if isinstance(outcome, Slide):
            slides.append(outcome)
        else:
            skipped.append(outcome)
    return SlideBatchImportResult(
        slides=slides, skipped=skipped, ignored_file_count=discovery.ignored_files, warnings=warnings
    )


def _place_upload(received: ReceivedFile, target: Path) -> None:
    """Move a received file to its final spot. Both sit inside the same staging folder,
    so this is a rename, not a second copy of what may be a multi-gigabyte slide."""
    target.parent.mkdir(parents=True, exist_ok=True)
    os.replace(received.path, target)


def _ingest_uploads(
    db: Session,
    project: Project,
    uploads: list[ReceivedFile],
    names: list[str],
    config_version_id: int | None,
    staging: Path,
) -> SlideBatchImportResult:
    """Sort what was received into slides/images. ``staging`` holds the received files and is
    the caller's to delete afterwards."""
    settings = get_settings()
    tree = staging / "tree"
    archives = staging / "archives"
    tree.mkdir(parents=True)
    archives.mkdir()

    skipped: list[SkippedItemOut] = []
    warnings: list[str] = []
    seen: set[tuple[str, ...]] = set()
    for index, (upload, raw_name) in enumerate(zip(uploads, names)):
        try:
            parts = safe_parts(raw_name)
        except UnsafePathError as exc:
            skipped.append(SkippedItemOut(name=raw_name, reason=f"unsafe file name ({exc})"))
            continue
        key = tuple(p.lower() for p in parts)
        if key in seen:
            skipped.append(SkippedItemOut(name=raw_name, reason="the same file was selected twice"))
            continue
        seen.add(key)

        if Path(parts[-1]).suffix.lower() in ARCHIVE_EXTENSIONS:
            archive_path = archives / f"{index}.zip"
            _place_upload(upload, archive_path)
            try:
                warnings += [
                    f"{raw_name}: {w}"
                    for w in extract_zip(
                        archive_path,
                        tree / f"zip-{index}",
                        max_bytes=settings.max_upload_bytes,
                        max_files=settings.max_upload_files,
                    )
                ]
            except ArchiveError as exc:
                skipped.append(SkippedItemOut(name=raw_name, reason=f"archive {exc}"))
            finally:
                archive_path.unlink(missing_ok=True)
        else:
            _place_upload(upload, tree.joinpath(*parts))

    if project.project_type == "image":
        images = discover_images(tree, max_pixels=settings.max_image_pixels)
        return _import_images(db, project, images, "upload", True, warnings, skipped)
    discovery = discover_bundles(tree)
    return _import_discovered(db, project, discovery, config_version_id, "upload", True, warnings, skipped)


@router.post("/projects/{project_id}/slides/upload", response_model=SlideBatchImportResult)
async def upload_slides(
    request: Request,
    config_version_id: int | None = None,
    project: Project = Depends(get_project_or_404),
    db: Session = Depends(get_db),
):
    """Import slides from any mix of loose files, a whole folder, and .zip
    archives in one request.

    Multipart fields: ``files`` (repeatable) and an optional ``manifest`` --
    a JSON list of relative paths, one per file, in the same order. Browsers
    only send a bare file name for each part, so the manifest is how a picked
    *folder* keeps its structure (needed for .mrxs, whose data folder must sit
    next to the .mrxs file).
    """
    settings = get_settings()
    _check_free_space(settings.wsi_storage_dir, int(request.headers.get("content-length") or 0))
    staging = settings.wsi_storage_dir / "_staging" / uuid.uuid4().hex
    try:
        # Streamed to disk as it arrives (see multipart_stream for why not request.form()).
        try:
            form = await receive_multipart(
                request, staging / "received", max_files=settings.max_upload_files, max_bytes=settings.max_upload_bytes
            )
        except OSError as exc:
            raise _storage_error(settings.wsi_storage_dir, exc) from exc
        uploads = form.files
        if not uploads:
            raise HTTPException(status_code=422, detail="No files were uploaded")

        names = [u.filename or f"file-{i}" for i, u in enumerate(uploads)]
        manifest_raw = form.fields.get("manifest")
        if manifest_raw:
            try:
                manifest = json.loads(manifest_raw)
            except json.JSONDecodeError:
                raise HTTPException(status_code=422, detail="manifest must be a JSON list of paths") from None
            if not (isinstance(manifest, list) and all(isinstance(m, str) for m in manifest)) or len(manifest) != len(uploads):
                raise HTTPException(status_code=422, detail="manifest must list one path per uploaded file")
            names = manifest

        try:
            return await run_in_threadpool(_ingest_uploads, db, project, uploads, names, config_version_id, staging)
        except OSError as exc:  # unpacking a zip can fill the disk too
            raise _storage_error(settings.wsi_storage_dir, exc) from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# Kept free beyond the upload itself, so the database and tissue masks can still be written.
_DISK_RESERVE_BYTES = 512 * 1024 * 1024


def _gb(n: int) -> str:
    return f"{n / 1024**3:.1f} GB"


def _check_free_space(storage: Path, incoming: int) -> None:
    """Refuse an upload the disk can't hold before any of it is read -- otherwise it fails partway,
    and the browser, still sending, sees only a dropped connection. 507 = Insufficient Storage."""
    try:
        free = shutil.disk_usage(storage).free
    except OSError:
        return  # can't tell: let the upload try
    if incoming + _DISK_RESERVE_BYTES > free:
        raise HTTPException(
            status_code=507,
            detail=f"Not enough disk space on the server: {_gb(free)} free, and this upload needs {_gb(incoming + _DISK_RESERVE_BYTES)} "
            "(with a small reserve). Free up space on the server, or move its data folder to a bigger disk, then upload again.",
        )


def _storage_error(storage: Path, exc: OSError) -> HTTPException:
    """A write failed while storing an upload. A full disk is by far the likeliest cause (Docker on
    Windows reports it as an I/O error), so say so when space is low."""
    try:
        free = shutil.disk_usage(storage).free
    except OSError:
        free = None
    if exc.errno in (errno.ENOSPC, errno.EDQUOT) or (free is not None and free < _DISK_RESERVE_BYTES):
        return HTTPException(
            status_code=507,
            detail=f"The server's disk is full ({_gb(free or 0)} free), so the upload could not be saved. "
            "Free up space on the server, or move its data folder to a bigger disk, then upload again.",
        )
    return HTTPException(status_code=500, detail=f"The server could not save the upload: {exc.strerror or exc}")


def _import_images_from_path(db: Session, project: Project, src: Path) -> SlideBatchImportResult:
    """Path import for image projects: a single image, a folder of images, or a .zip of them."""
    settings = get_settings()
    ext = src.suffix.lower()
    max_pixels = settings.max_image_pixels
    if src.is_dir():
        return _import_images(db, project, discover_images(src, max_pixels=max_pixels), "path", False, [], [])
    if ext in IMAGE_EXTENSIONS:
        return _import_images(db, project, discover_images(src.parent, max_pixels=max_pixels, only=src), "path", False, [], [])
    if ext in ARCHIVE_EXTENSIONS:
        staging = settings.wsi_storage_dir / "_staging" / uuid.uuid4().hex
        try:
            try:
                warnings = extract_zip(
                    src, staging / "tree", max_bytes=settings.max_upload_bytes, max_files=settings.max_upload_files
                )
            except ArchiveError as exc:
                raise HTTPException(status_code=422, detail=f"{src.name}: archive {exc}") from exc
            images = discover_images(staging / "tree", max_pixels=max_pixels)
            return _import_images(db, project, images, "path", True, warnings, [])
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    raise HTTPException(
        status_code=415,
        detail=f"Unsupported file type '{ext}'. Expected an image ({', '.join(IMAGE_EXTENSIONS)}), a .zip, or a folder.",
    )


@router.post("/projects/{project_id}/slides/import-path", response_model=SlideBatchImportResult)
def import_slides_by_path(
    payload: SlideImportPathRequest,
    project: Project = Depends(get_project_or_404),
    db: Session = Depends(get_db),
):
    """Register slides that already sit under the server's watch directory:
    a slide file (its data folder / tile files are picked up automatically), a
    folder of slides, or a .zip. The watch directory is only read, never changed."""
    settings = get_settings()
    src = Path(payload.path).resolve()
    watch_root = settings.wsi_watch_dir.resolve()
    try:
        src.relative_to(watch_root)
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail=f"Path must be inside the configured WSI watch directory ({watch_root}).",
        )
    if not src.exists():
        raise HTTPException(status_code=404, detail=f"Not found: {src}")

    ext = src.suffix.lower()
    if project.project_type == "image":
        return _import_images_from_path(db, project, src)

    if src.is_dir():
        discovery = discover_bundles(src)
        return _import_discovered(db, project, discovery, payload.config_version_id, "path", False, [], [])

    if ext in PRIMARY_EXTENSIONS:
        discovery = discover_bundles(src.parent, only=src)
        return _import_discovered(db, project, discovery, payload.config_version_id, "path", False, [], [])

    if ext in ARCHIVE_EXTENSIONS:
        staging = settings.wsi_storage_dir / "_staging" / uuid.uuid4().hex
        try:
            try:
                warnings = extract_zip(
                    src, staging / "tree", max_bytes=settings.max_upload_bytes, max_files=settings.max_upload_files
                )
            except ArchiveError as exc:
                raise HTTPException(status_code=422, detail=f"{src.name}: archive {exc}") from exc
            discovery = discover_bundles(staging / "tree")
            return _import_discovered(db, project, discovery, payload.config_version_id, "path", True, warnings, [])
        finally:
            shutil.rmtree(staging, ignore_errors=True)

    raise HTTPException(
        status_code=415,
        detail=f"Unsupported file type '{ext}'. Expected a slide ({', '.join(PRIMARY_EXTENSIONS)}), a .zip, or a folder.",
    )


@router.get("/slides/{slide_id}", response_model=SlideOut)
def get_slide(slide: Slide = Depends(get_slide_or_404)):
    return slide


@router.delete("/slides/{slide_id}", status_code=204, response_model=None)
def delete_slide(slide: Slide = Depends(get_slide_or_404), db: Session = Depends(get_db)):
    """Delete a slide or image and everything under it: its patches, annotations, tissue masks,
    cached tiles and stored files. Files it was imported from (a server path) are never touched.
    A saved version that has the slide keeps its own copy of all that, and the slide's files stay
    for it (services/versioning.py)."""
    # Close the open file first: Windows will not delete a file that is still open.
    reader_cache.invalidate(slide.id)
    purge_slide_tiles(slide.id)
    settings = get_settings()
    project_id, file_path = slide.project_id, slide.file_path
    doomed_files = [auto_mask_path(settings.wsi_storage_dir, slide)]
    if slide.tissue_mask_path:
        doomed_files.append(settings.wsi_storage_dir / slide.tissue_mask_path)

    # In bulk: a slide can have hundreds of thousands of patches, which the ORM cascade would load
    # one by one. Annotations first, as they point at patches.
    db.query(Comment).filter(Comment.slide_id == slide.id).delete(synchronize_session=False)
    db.query(GeometryAnnotation).filter(GeometryAnnotation.slide_id == slide.id).delete(synchronize_session=False)
    db.query(Patch).filter(Patch.slide_id == slide.id).delete(synchronize_session=False)
    db.delete(slide)
    db.commit()

    # Only once the rows are gone: a failed commit must not leave a slide whose files were deleted.
    versioning.release_slide_files(db, settings.wsi_storage_dir, project_id, [file_path])
    for path in doomed_files:
        path.unlink(missing_ok=True)


def image_headers(slide: Slide, v: str | None) -> dict[str, str]:
    """A slide's pixels never change, so an image asked for with the slide's current version (?v=) may
    be kept by the browser indefinitely -- reopening a slide, or switching views, then costs nothing.
    Without a matching version it must be checked again (the id may since belong to another slide)."""
    if v is not None and v == slide.image_version:
        return {"Cache-Control": "private, max-age=31536000, immutable"}
    return {"Cache-Control": "no-cache"}


@router.get("/slides/{slide_id}/thumbnail")
def get_thumbnail(
    slide: Slide = Depends(get_slide_or_404),
    max_size: int = Query(512, ge=64, le=2048),
    v: str | None = None,
):
    if slide.status == "error":
        raise HTTPException(status_code=422, detail=slide.error_message or "Slide failed to import")
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        data = render_thumbnail_bytes(reader, slide.id, max_size)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(content=data, media_type="image/jpeg", headers=image_headers(slide, v))


@router.get("/slides/{slide_id}/region-preview")
def get_region_preview(
    slide: Slide = Depends(get_slide_or_404),
    x: int = Query(..., description="Level-0 left of the square"),
    y: int = Query(..., description="Level-0 top of the square"),
    side: int = Query(..., gt=0, description="Level-0 side of the square"),
    size: int = Query(96, ge=32, le=256, description="Side of the picture, in pixels"),
    v: str | None = None,
):
    """A small picture of a square of the slide: what an annotation in a list is shown with."""
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        data = render_region_preview_bytes(reader, slide.id, x, y, side, size)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return Response(content=data, media_type="image/jpeg", headers=image_headers(slide, v))


@router.get("/slides/{slide_id}/patch")
def get_dynamic_patch(
    slide: Slide = Depends(get_slide_or_404),
    x: int = Query(..., description="Level-0 origin X"),
    y: int = Query(..., description="Level-0 origin Y"),
    width: int = Query(..., gt=0, le=8192, description="Output width in pixels at `level`"),
    height: int = Query(..., gt=0, le=8192, description="Output height in pixels at `level`"),
    level: int = Query(0, ge=0),
    v: str | None = None,
):
    """Dynamically reads a region from the original WSI via OpenSlide.read_region.
    Nothing returned here is ever persisted as a file -- canonical representation
    is always (coordinates + original WSI)."""
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        meta = reader.get_metadata()
        if level >= meta.level_count:
            raise HTTPException(status_code=400, detail=f"Slide only has {meta.level_count} levels")
        region = reader.read_region(x, y, level, width, height)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=422, detail=f"Failed to read region: {exc}") from exc

    import io

    buf = io.BytesIO()
    if slide.project.project_type == "image":
        # Plain images are annotated pixel-for-pixel; don't re-compress them.
        region.save(buf, format="PNG", compress_level=3)
        return Response(content=buf.getvalue(), media_type="image/png", headers=image_headers(slide, v))
    region.save(buf, format="JPEG", quality=92)
    return Response(content=buf.getvalue(), media_type="image/jpeg", headers=image_headers(slide, v))


@router.get("/slides/{slide_id}/dzi.dzi")
def get_dzi_descriptor(slide: Slide = Depends(get_slide_or_404), v: str | None = None):
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        adapter = DeepZoomAdapter(reader)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(content=adapter.get_dzi_xml(), media_type="application/xml", headers=image_headers(slide, v))


@router.get("/slides/{slide_id}/dzi_files/{level}/{tile}")
def get_dzi_tile(
    tile: str,
    level: int,
    slide: Slide = Depends(get_slide_or_404),
    v: str | None = None,
):
    match = re.match(r"^(\d+)_(\d+)\.(jpeg|jpg|png)$", tile)
    if not match:
        raise HTTPException(status_code=400, detail="Malformed tile address")
    col, row = int(match.group(1)), int(match.group(2))
    try:
        reader = reader_cache.get_reader_for_slide(slide)
        adapter = DeepZoomAdapter(reader)
        data = render_tile_bytes(adapter, slide.id, level, col, row)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(content=data, media_type="image/jpeg", headers=image_headers(slide, v))
