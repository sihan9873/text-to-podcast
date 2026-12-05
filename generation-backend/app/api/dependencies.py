from typing import Annotated
import hmac
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request as UpstreamRequest, urlopen

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from app.core.common import BusinessError
from app.db.models import User

from fastapi import Depends, Header, Request
from sqlalchemy.orm import Session


def get_session(request: Request):
    with request.app.state.database.sessions() as session:
        yield session


def current_user(request: Request):
    settings = request.app.state.settings
    auth_url = settings.auth_url
    if not auth_url:
        if settings.allow_development_user:
            return settings.development_user_id
        raise BusinessError(
            "AUTH_NOT_CONFIGURED",
            "认证服务未配置，请设置 TEXTCAST_AUTH_URL",
            503,
        )

    cookie = request.headers.get("cookie")
    if not cookie:
        raise BusinessError("AUTH_REQUIRED", "请先登录", 401)
    try:
        upstream = UpstreamRequest(auth_url.rstrip("/") + "/api/auth/me", headers={"Cookie": cookie})
        with urlopen(upstream, timeout=5) as response:
            auth_payload = json.load(response)
            identity = auth_payload["user"]["id"]
    except HTTPError as exc:
        if exc.code in (401, 403):
            raise BusinessError("AUTH_REQUIRED", "登录已失效", 401) from exc
        raise BusinessError("AUTH_UNAVAILABLE", "登录服务暂不可用", 503) from exc
    except (URLError, TimeoutError, ValueError, KeyError) as exc:
        raise BusinessError("AUTH_UNAVAILABLE", "登录服务暂不可用", 503) from exc

    if settings.csrf_enabled and request.method not in ("GET", "HEAD", "OPTIONS"):
        expected_csrf = auth_payload.get("csrfToken") or ""
        provided_csrf = request.headers.get("x-csrf-token") or ""
        if not expected_csrf or not provided_csrf or not hmac.compare_digest(str(expected_csrf), provided_csrf):
            raise BusinessError("CSRF_FAILED", "CSRF 校验失败", 403)

    account_key = f"auth:{identity}"
    with request.app.state.database.sessions() as session:
        lookup = select(User).where(User.username == account_key)
        user = session.scalar(lookup)
        if user is None:
            try:
                user = User(username=account_key)
                session.add(user)
                session.flush()
                from app.db.seed import ensure_presenters
                ensure_presenters(session, user.id, request.app.state.settings)
                session.commit()
            except IntegrityError:
                session.rollback()
                user = session.scalar(lookup)
                if user is None:
                    raise
        from app.db.seed import ensure_presenters
        ensure_presenters(session, user.id, request.app.state.settings)
        session.commit()
        return user.id


def idempotency_key(value: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=128)]):
    return value


SessionDep = Annotated[Session, Depends(get_session)]
UserDep = Annotated[int, Depends(current_user)]
IdempotencyDep = Annotated[str, Depends(idempotency_key)]
