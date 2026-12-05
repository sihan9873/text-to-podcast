"""Security hardening tests: auth fail-closed without TEXTCAST_AUTH_URL and X-CSRF-Token validation."""
from io import BytesIO
import json

from fastapi.testclient import TestClient

from app.api import dependencies
from app.bootstrap import initialize
from app.core.config import Settings
from app.main import create_app


class _FakeResponse:
    def __init__(self, payload: dict):
        self._stream = BytesIO(json.dumps(payload).encode("utf-8"))

    def read(self, *args, **kwargs):
        return self._stream.read(*args, **kwargs)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_unset_auth_url_fails_closed_by_default(tmp_path):
    settings = Settings(
        database_url=f"sqlite:///{(tmp_path / 'sec.sqlite3').as_posix()}",
        storage_dir=tmp_path / "assets",
    )
    initialize(settings)
    app = create_app(settings)
    with TestClient(app) as client:
        assert client.get("/api/v1/health/ready").status_code == 503
        r_get = client.get("/api/v1/projects")
        assert r_get.status_code == 503
        assert r_get.json()["code"] == "AUTH_NOT_CONFIGURED"
        r_post = client.post("/api/v1/projects", json={"title": "unauth"})
        assert r_post.status_code == 503


def test_generation_backend_enforces_csrf_token_from_auth_service(tmp_path, monkeypatch):
    settings = Settings(
        database_url=f"sqlite:///{(tmp_path / 'csrf.sqlite3').as_posix()}",
        storage_dir=tmp_path / "assets",
        auth_url="http://127.0.0.1:8000",
        csrf_enabled=True,
    )
    initialize(settings)
    app = create_app(settings)

    monkeypatch.setattr(
        dependencies,
        "urlopen",
        lambda req, timeout=5: _FakeResponse({"user": {"id": "u-1"}, "csrfToken": "valid-csrf-123"}),
    )

    with TestClient(app) as client:
        cookies = {"textcast_session": "raw-cookie"}
        # GET works without CSRF token
        assert client.get("/api/v1/projects", cookies=cookies).status_code == 200
        # POST without CSRF token -> 403
        r_missing = client.post("/api/v1/projects", json={"title": "no-csrf"}, cookies=cookies)
        assert r_missing.status_code == 403
        assert r_missing.json()["code"] == "CSRF_FAILED"
        # POST with wrong CSRF token -> 403
        r_wrong = client.post(
            "/api/v1/projects",
            json={"title": "bad-csrf"},
            cookies=cookies,
            headers={"X-CSRF-Token": "wrong"},
        )
        assert r_wrong.status_code == 403
        # POST with valid CSRF token -> 201
        r_ok = client.post(
            "/api/v1/projects",
            json={"title": "good-csrf"},
            cookies=cookies,
            headers={"X-CSRF-Token": "valid-csrf-123"},
        )
        assert r_ok.status_code == 201
