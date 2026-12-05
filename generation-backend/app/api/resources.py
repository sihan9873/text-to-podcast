import re
from typing import Annotated

from fastapi import Path

from fastapi import APIRouter, Query, Request
from fastapi.responses import FileResponse
from sqlalchemy import func, select

from app.api.dependencies import SessionDep, UserDep
from app.core.common import BusinessError, envelope, iso
from app.db.models import Asset, Project, RoleProfile, Task

PathId = Annotated[int, Path(gt=0)]

router = APIRouter(prefix="/api/v1")

_UNSAFE_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def _safe_title(raw: str | None) -> str:
    cleaned = _UNSAFE_FILENAME_RE.sub("_", (raw or "").strip())
    cleaned = re.sub(r"\s+", "_", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned).strip("._ ")
    if not cleaned:
        return "播客音频"
    return cleaned[:60].rstrip("._ ") or "播客音频"


def _download_filename(session, asset: Asset) -> str:
    task = session.scalar(
        select(Task).where(Task.result_asset_id == asset.id).order_by(Task.id.desc()).limit(1)
    )
    if asset.kind == "voice_preview":
        suffix = task.id if task is not None else asset.id
        return f"声音试听_{suffix}.mp3"
    project = session.get(Project, task.project_id) if (task is not None and task.project_id is not None) else None
    title = _safe_title(project.title if project is not None else None)
    suffix = task.id if task is not None else asset.id
    return f"{title}_{suffix}.mp3"


@router.get("/roles", tags=["配置模块"], summary="查询可用角色", response_model=dict)
def roles(request: Request, session: SessionDep, user: UserDep,
          page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100), status: str | None = None):
    conditions = [RoleProfile.user_id == user]
    if status:
        if status not in ("enabled", "disabled"):
            raise BusinessError("INVALID_INPUT", "角色状态无效", 422)
        conditions.append(RoleProfile.status == status)
    values = session.scalars(select(RoleProfile).where(*conditions).order_by(RoleProfile.created_at, RoleProfile.id)
                             .offset((page - 1) * page_size).limit(page_size)).all()
    total = session.scalar(select(func.count()).select_from(RoleProfile).where(*conditions))
    items = [{"profile_id": r.id, "name": r.name, "description": r.description, **r.voice_config,
              "status": r.status, "created_at": iso(r.created_at), "updated_at": iso(r.updated_at)} for r in values]
    return envelope(request, {"items": items, "page": page, "page_size": page_size, "total": total})


def file_response(asset_id, request, session, user, download):
    asset = session.get(Asset, asset_id)
    if asset is None or asset.user_id != user or asset.status != "ready" or asset.kind not in ("full_audio", "voice_preview"):
        raise BusinessError("RESOURCE_NOT_FOUND", "音频不存在", 404)
    path = request.app.state.storage.readable(asset.object_key)
    if path.stat().st_size != asset.size_bytes:
        raise BusinessError("AUDIO_FILE_MISSING", "音频文件不完整", 404)
    return FileResponse(path, media_type="audio/mpeg", filename=_download_filename(session, asset),
                        content_disposition_type="attachment" if download else "inline")


@router.get("/audio-assets/{asset_id}/download", tags=["语音模块"], summary="下载完整播客MP3", response_class=FileResponse)
def download(asset_id: PathId, request: Request, session: SessionDep, user: UserDep):
    return file_response(asset_id, request, session, user, True)


@router.get("/audio-assets/{asset_id}/play", tags=["语音模块"], summary="播放完整播客MP3", response_class=FileResponse)
def play(asset_id: PathId, request: Request, session: SessionDep, user: UserDep):
    return file_response(asset_id, request, session, user, False)
