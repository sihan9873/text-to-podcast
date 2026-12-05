from __future__ import annotations

import sqlite3
import threading
import time

from fastapi import APIRouter, Depends, Request, Response

from .config import Settings
from .database import Database
from .dependencies import get_current_user, get_database, get_settings
from .errors import ApiError
from .schemas import (
    ChangePasswordRequest,
    LoginRequest,
    LoginResponse,
    MeResponse,
    RegisterRequest,
    UpdateMyProfileRequest,
)
from .security import (
    CredentialValidationError,
    create_session_token,
    csrf_token_for_session,
    hash_session_token,
    validate_password,
    validate_username,
    verify_password,
)


router = APIRouter(prefix="/auth", tags=["authentication"])

_LOGIN_FAILURES: dict[str, list[float]] = {}
_LOGIN_LOCK = threading.Lock()


def _login_key(request: Request, settings: Settings, username: str) -> str:
    host = request.client.host if request.client else "unknown"
    return f"{settings.database_path}|{host}|{username.strip().lower()}"


def _check_login_allowed(request: Request, settings: Settings, username: str) -> None:
    if not settings.login_rate_limit_enabled:
        return
    now = time.monotonic()
    window = max(1, settings.login_rate_limit_window_seconds)
    limit = max(1, settings.login_rate_limit_max_attempts)
    key = _login_key(request, settings, username)
    with _LOGIN_LOCK:
        recent = [ts for ts in _LOGIN_FAILURES.get(key, []) if now - ts < window]
        _LOGIN_FAILURES[key] = recent
        if len(recent) >= limit:
            raise ApiError(429, "TOO_MANY_ATTEMPTS", "登录尝试过于频繁，请稍后再试")


def _record_login_failure(request: Request, settings: Settings, username: str) -> None:
    if not settings.login_rate_limit_enabled:
        return
    now = time.monotonic()
    window = max(1, settings.login_rate_limit_window_seconds)
    key = _login_key(request, settings, username)
    with _LOGIN_LOCK:
        recent = [ts for ts in _LOGIN_FAILURES.get(key, []) if now - ts < window]
        recent.append(now)
        _LOGIN_FAILURES[key] = recent


def _clear_login_failures(request: Request, settings: Settings, username: str) -> None:
    if not settings.login_rate_limit_enabled:
        return
    with _LOGIN_LOCK:
        _LOGIN_FAILURES.pop(_login_key(request, settings, username), None)


def _set_session_cookie(
    response: Response, settings: Settings, raw_token: str
) -> None:
    response.set_cookie(
        key=settings.session_cookie_name,
        value=raw_token,
        max_age=settings.session_ttl_seconds,
        httponly=True,
        secure=settings.secure_cookies,
        samesite="lax",
        path="/api",
    )


@router.post("/register", response_model=LoginResponse, status_code=201)
def register(
    body: RegisterRequest,
    response: Response,
    settings: Settings = Depends(get_settings),
    database: Database = Depends(get_database),
) -> dict[str, object]:
    if not settings.allow_registration:
        raise ApiError(403, "REGISTRATION_DISABLED", "系统当前未开放用户注册")
    try:
        username = validate_username(body.username)
        validate_password(body.password)
    except CredentialValidationError as exc:
        raise ApiError(400, "CREDENTIAL_INVALID", str(exc)) from exc
    display_name = body.displayName.strip()
    if not display_name:
        raise ApiError(400, "DISPLAY_NAME_REQUIRED", "显示名称不能为空")
    try:
        user = database.create_user(
            username=username,
            display_name=display_name,
            password=body.password,
            role="user",
            status="active",
        )
    except sqlite3.IntegrityError as exc:
        raise ApiError(409, "USERNAME_EXISTS", "用户名已经存在") from exc

    raw_token, token_hash = create_session_token()
    expires_at = database.create_session(
        token_hash, str(user["id"]), settings.session_ttl_seconds
    )
    _set_session_cookie(response, settings, raw_token)
    return {
        "user": database.get_user(str(user["id"])),
        "expiresAt": expires_at,
        "csrfToken": csrf_token_for_session(raw_token, settings.csrf_secret),
    }


@router.post("/login", response_model=LoginResponse)
def login(
    body: LoginRequest,
    response: Response,
    request: Request,
    settings: Settings = Depends(get_settings),
    database: Database = Depends(get_database),
) -> dict[str, object]:
    _check_login_allowed(request, settings, body.username)
    try:
        username = validate_username(body.username)
    except CredentialValidationError:
        _record_login_failure(request, settings, body.username)
        raise ApiError(401, "INVALID_CREDENTIALS", "用户名或密码错误") from None

    record = database.get_user_record_by_username(username)
    if record is None or not verify_password(body.password, record["password_hash"]):
        _record_login_failure(request, settings, username)
        raise ApiError(401, "INVALID_CREDENTIALS", "用户名或密码错误")
    if record["status"] != "active":
        raise ApiError(403, "ACCOUNT_DISABLED", "账户已被禁用，请联系管理员")
    _clear_login_failures(request, settings, username)

    raw_token, token_hash = create_session_token()
    expires_at = database.create_session(
        token_hash, record["id"], settings.session_ttl_seconds
    )
    _set_session_cookie(response, settings, raw_token)
    user = database.get_user(record["id"])
    return {
        "user": user,
        "expiresAt": expires_at,
        "csrfToken": csrf_token_for_session(raw_token, settings.csrf_secret),
    }


@router.get("/me", response_model=MeResponse)
def me(
    request: Request,
    user: dict[str, object] = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, object]:
    raw_token = request.cookies.get(settings.session_cookie_name, "")
    return {
        "user": user,
        "csrfToken": csrf_token_for_session(raw_token, settings.csrf_secret) if raw_token else "",
    }


@router.patch("/me", response_model=MeResponse)
def update_me(
    body: UpdateMyProfileRequest,
    request: Request,
    user: dict[str, object] = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
    database: Database = Depends(get_database),
) -> dict[str, object]:
    display_name = body.displayName.strip()
    if not display_name:
        raise ApiError(400, "DISPLAY_NAME_REQUIRED", "显示名称不能为空")
    updated = database.update_display_name(str(user["id"]), display_name)
    raw_token = request.cookies.get(settings.session_cookie_name, "")
    return {
        "user": updated,
        "csrfToken": csrf_token_for_session(raw_token, settings.csrf_secret) if raw_token else "",
    }


@router.post("/change-password", response_model=LoginResponse)
def change_password(
    body: ChangePasswordRequest,
    response: Response,
    user: dict[str, object] = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
    database: Database = Depends(get_database),
) -> dict[str, object]:
    record = database.get_user_record_by_username(str(user["username"]))
    if record is None or not verify_password(
        body.currentPassword, record["password_hash"]
    ):
        raise ApiError(400, "CURRENT_PASSWORD_INVALID", "当前密码不正确")
    try:
        validate_password(body.newPassword)
    except CredentialValidationError as exc:
        raise ApiError(400, "PASSWORD_INVALID", str(exc)) from exc
    if verify_password(body.newPassword, record["password_hash"]):
        raise ApiError(400, "PASSWORD_UNCHANGED", "新密码不能与当前密码相同")

    database.change_password(str(user["id"]), body.newPassword)
    raw_token, token_hash = create_session_token()
    expires_at = database.create_session(
        token_hash, str(user["id"]), settings.session_ttl_seconds
    )
    _set_session_cookie(response, settings, raw_token)
    updated_user = database.get_user(str(user["id"]))
    return {
        "user": updated_user,
        "expiresAt": expires_at,
        "csrfToken": csrf_token_for_session(raw_token, settings.csrf_secret),
    }


@router.post(
    "/logout", status_code=204, response_class=Response, response_model=None
)
def logout(
    request: Request,
    response: Response,
    settings: Settings = Depends(get_settings),
    database: Database = Depends(get_database),
) -> None:
    raw_token = request.cookies.get(settings.session_cookie_name)
    if raw_token:
        database.delete_session(hash_session_token(raw_token))
    response.delete_cookie(settings.session_cookie_name, path="/api")
