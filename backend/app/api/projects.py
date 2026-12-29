from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.api.access import current_user
from app.api.deps import get_project_or_404, project_view
from app.api.training import run_dir, training_dir
from app.models.user import ProjectMember, User
from app.core.config import get_settings
from app.database.session import get_db
from app.models.annotation import GeometryAnnotation
from app.models.comment import Comment
from app.models.config_version import AnnotationClass, ProjectConfigVersion
from app.models.patch import Patch
from app.models.project import Project
from app.models.slide import Slide
from app.models.training import TrainedModel, TrainingRun
from app.models.version import ProjectVersion
from app.schemas.project import ProjectCreate, ProjectDetailOut, ProjectOut, ProjectStats, ProjectUpdate
from app.services import dataset_split, project_storage, reader_cache
from app.services.deepzoom_service import purge_slide_tiles
from app.services.config_versioning import compute_config_hash
from app.services.slugify import slugify, unique_project_slug

router = APIRouter(prefix="/projects", tags=["projects"])


@router.get("", response_model=list[ProjectOut])
def list_projects(db: Session = Depends(get_db), user: User = Depends(current_user)) -> list[Project]:
    query = db.query(Project)
    if not user.is_admin:  # everyone else sees the projects they are a member of
        query = query.join(ProjectMember, ProjectMember.project_id == Project.id).filter(ProjectMember.user_id == user.id)
    return query.order_by(Project.updated_at.desc()).all()


@router.post("", response_model=ProjectDetailOut, status_code=201)
def create_project(payload: ProjectCreate, db: Session = Depends(get_db), user: User = Depends(current_user)) -> Project:
    try:
        split = payload.split
        split_config = dataset_split.make_config(split.mode, split.train, split.val, split.test, unit=split.unit, image_project=payload.project_type == "image") if split else None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    base_slug = slugify(payload.slug or payload.name)
    slug = unique_project_slug(db, base_slug)

    project = Project(
        slug=slug,
        name=payload.name,
        organ=payload.organ,
        description=payload.description,
        team=payload.team,
        status="active",
        project_type=payload.project_type,
        split_config=split_config,
    )
    db.add(project)
    db.flush()
    db.add(ProjectMember(project_id=project.id, user_id=user.id))  # the creator works in it
    # SQLite can hand a deleted project's id to a new one; never let the new
    # project inherit files a failed delete left behind under that id.
    project_storage.remove_tree(project_storage.project_dir(get_settings().wsi_storage_dir, project.id))

    cfg_data = payload.config.model_dump(exclude={"annotation_classes"})
    config = ProjectConfigVersion(project_id=project.id, status="draft", **cfg_data)
    config.config_hash = compute_config_hash(config)
    db.add(config)
    db.flush()

    from app.models.config_version import AnnotationClass

    for i, cls in enumerate(payload.config.annotation_classes):
        db.add(
            AnnotationClass(
                config_version_id=config.id,
                name=cls.name,
                color_hex=cls.color_hex,
                hotkey=cls.hotkey,
                code=cls.code,
                order_index=cls.order_index or i,
            )
        )

    project.active_config_version_id = config.id
    db.commit()
    db.refresh(project)
    return _to_detail(db, project)


@router.get("/{project_id}", response_model=ProjectDetailOut)
def get_project(view: tuple[Session, Project] = Depends(project_view)) -> Project:
    db, project = view  # the work, or a saved version (?version=)
    return _to_detail(db, project)


@router.put("/{project_id}", response_model=ProjectDetailOut)
def update_project(
    payload: ProjectUpdate,
    project: Project = Depends(get_project_or_404),
    db: Session = Depends(get_db),
) -> Project:
    changes = payload.model_dump(exclude_unset=True)
    new_active = changes.get("active_config_version_id")
    if new_active is not None:
        config = db.get(ProjectConfigVersion, new_active)
        if config is None or config.project_id != project.id:
            raise HTTPException(status_code=422, detail="That configuration does not belong to this project")
    for field, value in changes.items():
        setattr(project, field, value)
    db.commit()
    db.refresh(project)
    return _to_detail(db, project)


@router.delete("/{project_id}", status_code=204, response_model=None)
def delete_project(project: Project = Depends(get_project_or_404), db: Session = Depends(get_db)) -> None:
    slide_ids = [row[0] for row in db.query(Slide.id).filter(Slide.project_id == project.id)]
    config_ids = [row[0] for row in db.query(ProjectConfigVersion.id).filter(ProjectConfigVersion.project_id == project.id)]

    for slide_id in slide_ids:
        reader_cache.invalidate(slide_id)
        purge_slide_tiles(slide_id)

    # Delete in explicit dependency order. Project.config_versions and
    # Project.slides both cascade via SQLAlchemy relationships, but
    # Patch.config_version_id, GeometryAnnotation.config_version_id, and
    # Slide.active_config_version_id are plain FK columns (no relationship
    # mapped the other way), so the ORM's automatic cascade doesn't know to
    # clear them before deleting project_config_versions -- SQLite's
    # foreign_keys=ON then rejects the delete. Do it by hand instead of
    # relying on cascade ordering.
    if slide_ids:
        db.query(Comment).filter(Comment.slide_id.in_(slide_ids)).delete(synchronize_session=False)
        db.query(GeometryAnnotation).filter(GeometryAnnotation.slide_id.in_(slide_ids)).delete(synchronize_session=False)
        db.query(Patch).filter(Patch.slide_id.in_(slide_ids)).delete(synchronize_session=False)
        db.query(Slide).filter(Slide.id.in_(slide_ids)).update(
            {Slide.active_config_version_id: None}, synchronize_session=False
        )
        db.query(Slide).filter(Slide.id.in_(slide_ids)).delete(synchronize_session=False)
    if config_ids:
        db.query(AnnotationClass).filter(AnnotationClass.config_version_id.in_(config_ids)).delete(
            synchronize_session=False
        )
        db.query(ProjectConfigVersion).filter(ProjectConfigVersion.id.in_(config_ids)).update(
            {ProjectConfigVersion.parent_version_id: None}, synchronize_session=False
        )
    project.active_config_version_id = None
    db.flush()
    if config_ids:
        db.query(ProjectConfigVersion).filter(ProjectConfigVersion.id.in_(config_ids)).delete(synchronize_session=False)

    run_dirs = [run_dir(row[0]) for row in db.query(TrainingRun.id).filter(TrainingRun.project_id == project.id)]
    # ...and the files of models added from elsewhere (those of a run live in the run's folder).
    run_dirs += [training_dir() / Path(row[0]).parent for row in db.query(TrainedModel.code_path).filter(TrainedModel.project_id == project.id, TrainedModel.source == "import")]
    db.query(TrainingRun).filter(TrainingRun.project_id == project.id).delete(synchronize_session=False)

    db.query(ProjectVersion).filter(ProjectVersion.project_id == project.id).delete(synchronize_session=False)

    project_dir = project_storage.project_dir(get_settings().wsi_storage_dir, project.id)
    db.delete(project)
    db.commit()
    for folder in run_dirs:  # logs and trained models of the project's training runs
        project_storage.remove_tree(folder)

    # Only once the rows are gone: a failed commit must not leave a project
    # whose files were already deleted. This removes every slide/image file and
    # tissue mask the project stored (they all live in its directory).
    project_storage.remove_tree(project_dir)


def _to_detail(db: Session, project: Project) -> ProjectDetailOut:
    slide_count = db.query(func.count(Slide.id)).filter(Slide.project_id == project.id).scalar() or 0
    processed = (
        db.query(func.count(Slide.id))
        .filter(Slide.project_id == project.id, Slide.status.in_(["patches_generated", "annotating", "reviewed"]))
        .scalar()
        or 0
    )
    # Count each slide's patches under its *active* config version only, so a
    # forked version doesn't double-count the slide's older patches.
    def patch_count(*criteria) -> int:
        return (
            db.query(func.count(Patch.id))
            .join(Slide, Patch.slide_id == Slide.id)
            .filter(
                Slide.project_id == project.id,
                Patch.config_version_id == Slide.active_config_version_id,
                or_(Slide.active_grid_key.is_(None), Patch.grid_key == Slide.active_grid_key),
                *criteria,
            )
            .scalar()
            or 0
        )

    total_patches = patch_count()
    annotated = patch_count(Patch.status.in_(["annotated", "reviewed"]))
    reviewed = patch_count(Patch.status == "reviewed")
    flagged = patch_count(Patch.flagged.is_(True))
    tissue_area = (
        db.query(func.coalesce(func.sum(Slide.tissue_area_mm2), 0.0)).filter(Slide.project_id == project.id).scalar()
        or 0.0
    )

    per_slide = (
        db.query(GeometryAnnotation.slide_id, func.count(GeometryAnnotation.id))
        .join(Slide, GeometryAnnotation.slide_id == Slide.id)
        .filter(Slide.project_id == project.id)
        .group_by(GeometryAnnotation.slide_id)
        .all()
    )

    active_config = db.get(ProjectConfigVersion, project.active_config_version_id) if project.active_config_version_id else None

    stats = ProjectStats(
        slide_count=slide_count,
        processed_slide_count=processed,
        total_patches=total_patches,
        annotated_patches=annotated,
        reviewed_patches=reviewed,
        flagged_patches=flagged,
        tissue_area_mm2=round(tissue_area, 2),
        total_annotations=sum(n for _, n in per_slide),
        annotated_slide_count=sum(1 for _, n in per_slide if n),
    )
    base = ProjectOut.model_validate(project, from_attributes=True).model_dump()
    return ProjectDetailOut(**base, stats=stats, active_config=active_config)
