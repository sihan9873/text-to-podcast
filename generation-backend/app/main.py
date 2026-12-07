"""FastAPI API进程；后台任务单独运行 python -m app.worker。"""
from contextlib import asynccontextmanager
import logging
import os

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api import configuration, generation, projects, resources, voices, role_management, workflow
from app.core.common import BusinessError, iso, new_token, utcnow
from app.core.config import Settings
from app.db.database import Database
from app.db.models import User
from app.storage import LocalStorage

logger = logging.getLogger(__name__)


def create_app(settings=None):
    settings = settings or Settings.from_env()
    database = Database(settings.database_url)

    @asynccontextmanager
    async def lifespan(application):
        yield
        database.engine.dispose()

    app = FastAPI(title="TextCast 生成服务", version="0.4.0", lifespan=lifespan,
        description="项目、脚本、声音库与数据库任务服务。支持 Mock 和本地 HTTP 模型，实际能力以部署配置及产物元数据为准。")
    app.state.settings, app.state.database = settings, database
    app.state.storage = LocalStorage(settings.storage_dir)
    app.add_middleware(CORSMiddleware, allow_origins=[settings.cors_origin], allow_credentials=True, allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=["Content-Type", "Idempotency-Key", "X-CSRF-Token"], expose_headers=["X-Request-Id", "Location", "Retry-After", "Content-Disposition"])

    @app.middleware("http")
    async def request_id(request, call_next):
        request.state.request_id = new_token()
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            origin = request.headers.get("origin")
            if ((not origin and request.headers.get("sec-fetch-site") == "cross-site") or origin and
                origin != settings.cors_origin and origin != f"{request.url.scheme}://{request.headers.get('host')}"):
                return error(request, "CSRF_FAILED", "请求来源校验失败", 403)
        response = await call_next(request)
        response.headers["X-Request-Id"] = request.state.request_id
        response.headers["Cache-Control"] = "no-store"
        return response

    def error(request, code, message, status):
        return JSONResponse(status_code=status, content={"code": code, "message": message, "data": None,
            "request_id": getattr(request.state, "request_id", new_token()), "timestamp": iso(utcnow())})

    @app.exception_handler(BusinessError)
    async def business_error(request, exc):
        return error(request, exc.code, exc.message, exc.status)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        return error(request, "INVALID_INPUT", "请求参数格式、范围或必填字段不正确", 422)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request, exc):
        code = "RESOURCE_NOT_FOUND" if exc.status_code == 404 else "HTTP_ERROR"
        return error(request, code, "请求的接口或资源不可用", exc.status_code)

    @app.exception_handler(IntegrityError)
    async def integrity_error(request, exc):
        return error(request, "STATE_CONFLICT", "数据状态冲突，请刷新后重试", 409)

    @app.exception_handler(SQLAlchemyError)
    async def database_error(request, exc):
        logger.error("Database error request=%s type=%s", request.state.request_id, type(exc).__name__)
        return error(request, "SERVICE_UNAVAILABLE", "数据库不可用，请检查连接并执行初始化", 503)

    @app.exception_handler(Exception)
    async def unexpected(request, exc):
        logger.error("Unhandled error request=%s type=%s", request.state.request_id, type(exc).__name__)
        return error(request, "INTERNAL_ERROR", "内部处理失败，请提供请求ID排查", 500)

    @app.get("/api/health/live", tags=["系统"], summary="存活检查")
    @app.get("/api/v1/health/live", tags=["系统"], summary="存活检查")
    def live():
        return {"status": "ok", "checkedAt": iso(utcnow())}

    @app.get("/api/v1/health/ready", tags=["系统"], summary="数据库和初始化数据检查")
    def ready():
        with database.sessions() as session:
            session.execute(text("SELECT 1"))
            if not settings.auth_url:
                if not settings.allow_development_user:
                    raise BusinessError(
                        "AUTH_NOT_CONFIGURED",
                        "认证服务未配置，请设置 TEXTCAST_AUTH_URL",
                        503,
                    )
                user = session.scalar(select(User).where(User.id == settings.development_user_id))
                if user is None:
                    raise BusinessError("NOT_INITIALIZED", "请先执行 python -m app.bootstrap", 503)
        return {"status": "ready", "provider": settings.audio_provider, "llm_provider": settings.llm_provider,
                "tts_engine_id": settings.tts_engine_id,
                "authentication": "account_service" if settings.auth_url else "fixed_development_user"}

    app.include_router(projects.router)
    app.include_router(generation.router)
    app.include_router(resources.router)
    app.include_router(voices.router)
    app.include_router(role_management.router)
    app.include_router(workflow.router)
    app.include_router(configuration.router)
    return app


app = create_app()
