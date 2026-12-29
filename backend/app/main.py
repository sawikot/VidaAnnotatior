import logging
import shutil
import threading

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse

from app.api import annotations, auth, comments, configs, dataset_import, export, images, patches, processing, projects, recipes, slides, splits, suggestions, system, training, versions
from app.api.access import authorize
from app.core.config import get_settings
from app.database.session import SessionLocal, init_db
from app.database.session import _thin_stored_outlines as thin_stored_outlines
from app.models.project import Project
from app.services import project_storage
from app.services.slide_annotation_reach import repair_all_slides

settings = get_settings()

app = FastAPI(title=settings.app_name)


class AnnotationGZip:
    """Gzips annotation and comment lists, which are large JSON (long outlines compress 5-10x). Only those routes:
    tiles and downloads are already compressed, and gzipping them again would only cost CPU."""

    def __init__(self, app) -> None:  # Starlette passes it as app=
        self.inner = app
        self.gzip = GZipMiddleware(app, minimum_size=2048, compresslevel=5)

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and scope["path"].endswith(("annotations", "comments")):
            await self.gzip(scope, receive, send)
        else:
            await self.inner(scope, receive, send)


app.add_middleware(AnnotationGZip)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],  # so a download started from the page keeps the server's file name
)


@app.on_event("startup")
def on_startup() -> None:
    init_db()
    training.trainer_secret()  # made before the trainer first looks for it
    # Half-finished uploads (e.g. the server was stopped mid-upload) leave their
    # temporary files here; nothing can be using them at startup.
    shutil.rmtree(settings.wsi_storage_dir / "_staging", ignore_errors=True)
    # Files of deleted projects that were locked at the time they were deleted.
    with SessionLocal() as db:
        project_ids = [pid for (pid,) in db.query(Project.id)]
    project_storage.remove_orphaned_project_dirs(settings.wsi_storage_dir, project_ids)
    # Slow on a large database, so after startup and in the background: the server answers meanwhile.
    if settings.thin_outlines_on_start:
        threading.Thread(target=_thin_outlines_in_background, name="thin-stored-outlines", daemon=True).start()
    threading.Thread(target=_unmark_bare_patches_in_background, name="unmark-bare-patches", daemon=True).start()


def _unmark_bare_patches_in_background() -> None:
    """Patches left "annotated" by a whole-slide annotation that was later deleted or moved away."""
    try:
        with SessionLocal() as db:
            changed = repair_all_slides(db)
        if changed:
            logging.getLogger(__name__).info("Set %d patches with no annotation left back to unannotated", changed)
    except Exception:  # noqa: BLE001  -- a failure must not take the server down; it is tried again next start
        logging.getLogger(__name__).exception("Checking annotated patches failed; it will be tried again at the next start")


def _thin_outlines_in_background() -> None:
    try:
        thin_stored_outlines()
    except Exception:  # noqa: BLE001  -- a failure must not take the server down; it is tried again next start
        logging.getLogger(__name__).exception("Thinning stored outlines failed; it will be tried again at the next start")


@app.get(f"{settings.api_prefix}/health")
def health() -> dict:
    return {"status": "ok", "app": settings.app_name, "version": settings.app_version}


# Signing in, users and members check access themselves; every other route needs a signed-in user
# with access to what it touches (api/access.py).
app.include_router(auth.router, prefix=settings.api_prefix)
app.include_router(system.router, prefix=settings.api_prefix)  # administrators only
app.include_router(recipes.router, prefix=settings.api_prefix)  # everyone reads; administrators change
for trainer_routes in (training.trainer_router, suggestions.trainer_router, recipes.trainer_router):  # the trainer program, by its secret
    app.include_router(trainer_routes, prefix=settings.api_prefix)
for module in (projects, configs, slides, processing, patches, annotations, comments, export, images, splits, training, suggestions, versions, dataset_import):
    app.include_router(module.router, prefix=settings.api_prefix, dependencies=[Depends(authorize)])


# The built frontend, when there is one (npm run build): the whole app from this one address.
_dist = settings.frontend_dist.resolve()
if (_dist / "index.html").exists():

    @app.get("/{path:path}", include_in_schema=False)
    def frontend(path: str) -> FileResponse:
        if path.startswith(settings.api_prefix.strip("/") + "/"):
            raise HTTPException(status_code=404, detail="Not found")
        target = (_dist / path).resolve()
        if path and target.is_file() and target.is_relative_to(_dist):
            return FileResponse(target)
        return FileResponse(_dist / "index.html")  # the app's own pages (/projects/3/...) all load it
