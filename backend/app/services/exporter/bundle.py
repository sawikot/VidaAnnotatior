"""The "annotations + patch images" download: one ZIP, built into a temporary file.

One or several formats at once (say COCO + the patch CSV), with or without the patch images.

Layout::

    annotations/<file>           the annotation file(s), for every chosen format
    images/<name>.<jpg|png>      one image per patch in scope (cut from the original slide)
                                 -- patch classification: images/<class>/<name>, beside labels.csv
    masks/<name>.png             optional label masks, same size as the images
    mask_classes.json            optional: pixel value -> class name for the masks
    comments.csv                 optional: what people wrote, for all the slides together
    manifest.json                what was written, and anything that had to be skipped

With a train / val / test split, each set is a dataset of its own with that layout, in its own
folder (``train/annotations/...``, ``train/images/...``, ``val/...``), and ``splits.csv`` lists
which slide went where. Slides in no set go under ``unassigned/``. Split by patch, every slide is
in every set with the patches dealt to it, and ``splits.csv`` lists which patch went where.

The COCO ``file_name`` of every image is exactly its name under ``images/``, so the ZIP is a
ready-to-train COCO dataset. Images are generated on the fly; nothing is kept on the server.
"""
from __future__ import annotations

import csv
import io
import json
import re
import tempfile
import zipfile
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from typing import IO

from sqlalchemy.orm import Session

from app.models.slide import Slide
from app.services import reader_cache

from .base import Exporter, load_export_data
from .options import ExportOptions
from .patch_images import encode, render_mask, render_patch, unique_names

_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")


class ExportTooLarge(Exception):
    """More images were requested than one download may hold."""


@dataclass
class Summary:
    slides: int = 0
    patches: int = 0  # in scope (excluded ones count only under scope "all")
    annotations: int = 0
    images: int = 0  # patches that would get an image (excluded ones never do)
    image_pixels: int = 0


def _as_list(exporters: "Exporter | list[Exporter] | None") -> list[Exporter]:
    if exporters is None:
        return []
    return list(exporters) if isinstance(exporters, (list, tuple)) else [exporters]


def _image_plan(data, exporters: list[Exporter], options: ExportOptions) -> dict[int, str]:
    """Patch id -> folder under images/ ("" for images/ itself) for every patch of one slide that gets an image.

    A format that sorts images into folders (patch classification) names the folder of the patches it
    wants; any other format wants every patch in scope, straight in images/. With both, every patch gets
    an image and a classified one sits in its class folder -- each annotation file names its images by
    exactly the path written into the ZIP."""
    drawable = [p for p in data.patches if not p.excluded]
    exporters = [e for e in exporters if not e.about_slides]  # these have no say in the images
    folders: dict[int, str] = {}
    wants_all = not exporters
    for exporter in exporters:
        part = exporter.image_folders(data, options)
        if part is None:
            wants_all = True
        else:
            folders.update(part)
    return {p.id: folders.get(p.id, "") for p in drawable if wants_all or p.id in folders}


def summarize(db: Session, slides: list[Slide], options: ExportOptions, exporters: "Exporter | list[Exporter] | None" = None) -> Summary:
    chosen = _as_list(exporters)
    total = Summary()
    for slide in slides:
        data = load_export_data(db, slide, options)
        plan = _image_plan(data, chosen, options)
        drawable = [p for p in data.patches if p.id in plan]
        total.slides += 1
        total.patches += len(data.patches)
        total.annotations += len(data.annotations) + len(data.slide_annotations)
        total.images += len(drawable)
        total.image_pixels += sum(p.width * p.height for p in drawable)
    return total


def _safe(name: str, fallback: str) -> str:
    return _UNSAFE.sub("_", name).strip("._") or fallback


@dataclass
class Bundle:
    file: IO[bytes]
    size: int
    manifest: dict = field(default_factory=dict)


def build_bundle(
    db: Session,
    slides: list[Slide],
    exporter: "Exporter | list[Exporter]",
    options: ExportOptions,
    *,
    combine: bool,
    label: str,
    max_images: int,
    skipped_slides: list[dict] | None = None,
    split_of: dict[int, str] | None = None,
    patch_split: dict | None = None,
    all_slides: list[Slide] | None = None,
) -> Bundle:
    """Write the ZIP for ``slides`` into a temporary file (deleted when closed).

    ``exporter`` may be several formats; each writes its own annotation file(s). Patch images are
    written only with ``options.content == "images"``. ``split_of`` (slide id -> train | val | test |
    unassigned) writes each set into a folder of its own; so does ``patch_split`` (a random split by
    patch, see services/dataset_split.py), with every slide's patches dealt out between the sets. Formats about the slides themselves (the
    comments) are written once, for ``all_slides``: ``slides`` and those left out for having no patches."""
    chosen = _as_list(exporter)
    several = len(chosen) > 1
    exporters = [e for e in chosen if not e.about_slides]
    # (folder prefix, its slides, the options its patches are chosen by): one group holding
    # everything, or one per set of the split.
    groups: list[tuple[str, list[Slide], ExportOptions]] = [("", slides, options)]
    if patch_split is not None:
        groups = [(f"{name}/", slides, replace(options, patch_set=name, patch_split=patch_split)) for name in ("train", "val", "test")]
    elif split_of is not None:
        sets = ("train", "val", "test", "unassigned")
        groups = [(f"{name}/", [s for s in slides if split_of.get(s.id, "unassigned") == name], options) for name in sets]
    datas = {(prefix, slide.id): load_export_data(db, slide, opts) for prefix, group, opts in groups for slide in group}
    if patch_split is not None:  # a slide is in a set only with patches of its own there
        groups = [(prefix, [s for s in group if datas[(prefix, s.id)].patches], opts) for prefix, group, opts in groups]
    if split_of is not None or patch_split is not None:
        groups = [g for g in groups if g[1]]

    names: dict[int, str] = {}
    pairs: list = []
    if options.with_images:
        plans = {(prefix, slide.id): _image_plan(datas[(prefix, slide.id)], exporters, opts) for prefix, group, opts in groups for slide in group}
        pairs = [(slide, p) for prefix, group, _ in groups for slide in group for p in datas[(prefix, slide.id)].patches if p.id in plans[(prefix, slide.id)]]
        if len(pairs) > max_images:
            raise ExportTooLarge(
                f"{len(pairs):,} images were requested but one download holds at most {max_images:,}. "
                "Narrow the patch selection (for example annotated or reviewed only) or export fewer slides at a time."
            )
        folder_of = {pid: folder for plan in plans.values() for pid, folder in plan.items()}
        names = {
            pid: (f"{folder_of[pid]}/{name}" if folder_of.get(pid) else name)  # e.g. patch classification: images/<class>/<name>
            for pid, name in unique_names(pairs, options.image_ext).items()
        }
    options = replace(options, image_names=names)
    groups = [(prefix, group, replace(opts, image_names=names)) for prefix, group, opts in groups]

    skipped: list[dict] = list(skipped_slides or [])  # slides the caller already left out (e.g. no patch grid)
    image_errors: list[dict] = []
    tmp = tempfile.TemporaryFile()
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            # -------- annotation file(s), per format
            files: list[dict] = []
            for exp, (prefix, group, group_options) in ((e, g) for e in exporters for g in groups):
                results = []
                for slide in group:
                    try:
                        results.append((slide, exp.export(db, slide, group_options)))
                    except Exception as exc:  # noqa: BLE001 - one bad slide must not lose the rest
                        skipped.append(
                            {"slide_id": slide.id, "slide": slide.filename, "format": exp.format_id, "reason": f"annotation export failed: {exc}"}
                        )

                if combine and exp.mergeable and results:
                    body = exp.render(exp.merge([r for _, r in results])).encode("utf-8")
                    name = prefix + (exp.bundle_name or f"annotations/{_safe(label, 'project')}_{exp.format_id}.{exp.file_extension}")
                    archive.writestr(name, body)
                    files.append({"file": name, "format": exp.format_id, "slides": len(results), "bytes": len(body)})
                else:
                    used: set[str] = set()
                    for slide, result in results:
                        stem = _safe(slide.filename.rsplit(".", 1)[0], "slide")
                        name = f"{prefix}annotations/{stem}_{exp.format_id}.{exp.file_extension}"
                        if exp.bundle_name and len(results) == 1:
                            name = prefix + exp.bundle_name
                        elif name in used:
                            name = f"{prefix}annotations/{stem}_{slide.id}_{exp.format_id}.{exp.file_extension}"
                        used.add(name)
                        body = exp.render(result).encode("utf-8")
                        archive.writestr(name, body)
                        files.append({"slide_id": slide.id, "slide": slide.filename, "format": exp.format_id, "file": name, "bytes": len(body)})

            for exp in (e for e in chosen if e.about_slides):
                covered = all_slides if all_slides is not None else slides
                body = exp.render(exp.merge([exp.export(db, slide, options) for slide in covered])).encode("utf-8")
                archive.writestr(exp.bundle_name, body)
                files.append({"file": exp.bundle_name, "format": exp.format_id, "slides": len(covered), "bytes": len(body)})

            # -------- images (and masks)
            class_index: dict[int, int] = {}
            if options.with_images and options.masks:
                known = {}
                for data in datas.values():
                    known.update(data.classes)
                ranked = sorted(known.values(), key=lambda c: (c.order_index, c.id))
                class_index = {cls.id: i for i, cls in enumerate(ranked, start=1)}
                classes_doc = {"0": "background", **{str(i): cls.name for i, cls in enumerate(ranked, start=1)}}
                archive.writestr("mask_classes.json", json.dumps(classes_doc, indent=2))

            written = 0
            for prefix, slide in ((prefix, s) for prefix, group, _ in groups for s in group) if options.with_images else []:
                data = datas[(prefix, slide.id)]
                drawable = [p for p in data.patches if p.id in names]
                if not drawable:
                    continue
                try:
                    reader = reader_cache.get_reader_for_slide(slide)
                except Exception as exc:  # noqa: BLE001 - e.g. the slide file is gone from disk
                    image_errors.append({"slide_id": slide.id, "slide": slide.filename, "reason": str(exc), "patches": len(drawable)})
                    continue

                by_patch: dict[int, list] = {}
                if options.masks:
                    for ann in data.annotations:
                        by_patch.setdefault(ann.patch_id, []).append(ann)

                for patch in drawable:
                    name = names[patch.id]
                    try:
                        image = render_patch(reader, patch)
                        payload = encode(image, options.image_format)
                        mask = render_mask(patch, by_patch.get(patch.id, []), class_index, data.projections.get(patch.id, [])) if options.masks else None
                    except Exception as exc:  # noqa: BLE001
                        image_errors.append({"slide_id": slide.id, "patch_id": patch.id, "reason": str(exc)})
                        continue
                    # Already-compressed formats: storing them is faster and no larger.
                    archive.writestr(f"{prefix}images/{name}", payload, compress_type=zipfile.ZIP_STORED)
                    if mask is not None:
                        mask_name = name.rsplit(".", 1)[0] + ".png"
                        archive.writestr(f"{prefix}masks/{mask_name}", mask, compress_type=zipfile.ZIP_STORED)
                    written += 1

            manifest = {
                "label": label,
                "format": ",".join(e.format_id for e in chosen) if several else chosen[0].format_id,
                "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "options": {
                    "patches": options.patch_scope,
                    "images": options.with_images,
                    "image_format": options.image_format if options.with_images else None,
                    "masks": options.masks,
                    "grid": options.grid.key if options.grid else "as annotated",
                    "combined": bool(combine and any(e.mergeable for e in exporters)),
                },
                "slides": [{"slide_id": s.id, "slide": s.filename} for s in slides],
                **({"splits": {prefix.rstrip("/"): [s.filename for s in group] for prefix, group, _ in groups}} if split_of is not None else {}),
                **(
                    {"split_by": "patch", "splits": {prefix.rstrip("/"): sum(len(datas[(prefix, s.id)].patches) for s in group) for prefix, group, _ in groups}}
                    if patch_split is not None else {}
                ),
                "annotation_files": files,
                "image_count": written,
                "skipped_slides": skipped,
                "image_errors": image_errors,
            }
            if split_of is not None:
                table = io.StringIO()
                writer = csv.writer(table, lineterminator="\n")
                writer.writerow(["slide_id", "slide", "split"])
                writer.writerows([s.id, s.filename, prefix.rstrip("/")] for prefix, group, _ in groups for s in group)
                archive.writestr("splits.csv", table.getvalue())
            elif patch_split is not None:
                table = io.StringIO()
                writer = csv.writer(table, lineterminator="\n")
                writer.writerow(["slide_id", "slide", "patch_index", "x", "y", "image", "split"])
                writer.writerows(
                    [s.id, s.filename, p.patch_index, p.x, p.y, names.get(p.id, ""), prefix.rstrip("/")]
                    for prefix, group, _ in groups for s in group for p in datas[(prefix, s.id)].patches
                )
                archive.writestr("splits.csv", table.getvalue())
            archive.writestr("manifest.json", json.dumps(manifest, indent=2))
    except BaseException:
        tmp.close()
        raise

    tmp.seek(0, 2)
    size = tmp.tell()
    tmp.seek(0)
    return Bundle(file=tmp, size=size, manifest=manifest)
