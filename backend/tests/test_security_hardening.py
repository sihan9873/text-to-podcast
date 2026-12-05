from __future__ import annotations

from pathlib import Path
import pytest
from httpx import ASGITransport, AsyncClient

from app.config import Settings
from app.main import create_app


@pytest.fixture()
def anyio_backend() -> str:
    return "asyncio"


@pytest.mark.anyio
async def test_csrf_token_required_on_authenticated_writes(tmp_path: Path):
    settings = Settings(
        database_path=tmp_path / "csrf.db",
        bootstrap_admin_username="admin",
        bootstrap_admin_password="AdminPass123!",
        csrf_enabled=True,
        login_rate_limit_enabled=True,
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
            r_login = await client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "AdminPass123!"},
            )
            assert r_login.status_code == 200
            csrf_token = r_login.json()["csrfToken"]
            assert csrf_token

            r_me = await client.get("/api/auth/me")
            assert r_me.status_code == 200
            assert r_me.json()["csrfToken"] == csrf_token

            # Missing or invalid CSRF token must be rejected with 403
            r_no_tok = await client.patch("/api/auth/me", json={"displayName": "NoToken"})
            assert r_no_tok.status_code == 403
            assert r_no_tok.json()["code"] == "CSRF_FAILED"

            r_bad_tok = await client.patch(
                "/api/auth/me",
                json={"displayName": "BadToken"},
                headers={"X-CSRF-Token": "wrong-token"},
            )
            assert r_bad_tok.status_code == 403

            # Valid CSRF token succeeds
            r_ok = await client.patch(
                "/api/auth/me",
                json={"displayName": "ValidToken"},
                headers={"X-CSRF-Token": csrf_token},
            )
            assert r_ok.status_code == 200
            assert r_ok.json()["user"]["displayName"] == "ValidToken"

            # Logout also requires CSRF token
            r_logout_no = await client.post("/api/auth/logout")
            assert r_logout_no.status_code == 403
            r_logout_ok = await client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf_token})
            assert r_logout_ok.status_code == 204


@pytest.mark.anyio
async def test_login_rate_limit_returns_429_with_retry_after(tmp_path: Path):
    settings = Settings(
        database_path=tmp_path / "ratelimit.db",
        bootstrap_admin_username="admin",
        bootstrap_admin_password="AdminPass123!",
        login_rate_limit_enabled=True,
        login_rate_limit_max_attempts=5,
        login_rate_limit_window_seconds=60,
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
            for _ in range(5):
                r = await client.post(
                    "/api/auth/login",
                    json={"username": "admin", "password": "WrongPassword!"},
                )
                assert r.status_code == 401
            r_blocked = await client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "WrongPassword!"},
            )
            assert r_blocked.status_code == 429
            assert r_blocked.json()["code"] == "TOO_MANY_ATTEMPTS"
            assert int(r_blocked.headers["Retry-After"]) == 60
