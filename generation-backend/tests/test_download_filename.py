"""FR10 regression tests: MP3 download filename follows {safe_title}_{task_id}.mp3."""
from urllib.parse import unquote

from fastapi.testclient import TestClient

from app.bootstrap import initialize
from app.core.config import Settings
from app.integrations import mock
from app.main import create_app
from app.worker import Worker


def _run_audio_for_title(tmp_path, title: str):
    settings = Settings(
        database_url=f"sqlite:///{(tmp_path / 'dl.sqlite3').as_posix()}",
        storage_dir=tmp_path / "assets",
        allow_development_user=True,
    )
    initialize(settings)
    app = create_app(settings)
    worker = Worker(app.state.database, settings, mock.MockScriptGenerator(0), mock.MockAudioGenerator(0))
    with TestClient(app) as client:
        pid = client.post("/api/v1/projects", json={"title": title}).json()["data"]["project_id"]
        assert client.put(f"/api/v1/projects/{pid}/source", json={"text": "测试原文内容。"}).status_code == 200
        role_id = client.get("/api/v1/roles").json()["data"]["items"][0]["profile_id"]
        st_id = client.post(
            f"/api/v1/projects/{pid}/script/generate",
            headers={"Idempotency-Key": "sg-1"},
            json={"roles": [{"profile_id": role_id, "role_key": "host"}]},
        ).json()["data"]["task_id"]
        assert worker.run_once()
        sid = client.get(f"/api/v1/tasks/{st_id}").json()["data"]["result"]["script_id"]
        sc = client.get(f"/api/v1/scripts/{sid}").json()["data"]
        assert client.post(
            f"/api/v1/scripts/{sid}/confirm",
            json={"expected_script_version": sc["version"], "expected_edit_revision": sc["edit_revision"]},
        ).status_code == 200
        at_id = client.post(
            f"/api/v1/projects/{pid}/audio/generate",
            headers={"Idempotency-Key": "ag-1"},
            json={"script_id": sid, "expected_script_version": sc["version"], "expected_edit_revision": sc["edit_revision"]},
        ).json()["data"]["task_id"]
        assert worker.run_once()
        asset_id = client.get(f"/api/v1/tasks/{at_id}").json()["data"]["result"]["asset_id"]
        resp = client.get(f"/api/v1/audio-assets/{asset_id}/download")
        assert resp.status_code == 200
        return at_id, unquote(resp.headers["content-disposition"])


def test_download_filename_uses_project_title_and_task_id(tmp_path):
    task_id, cd = _run_audio_for_title(tmp_path, "科技播客专访测试")
    assert f"科技播客专访测试_{task_id}.mp3" in cd
    assert "测试播客_" not in cd


def test_download_filename_sanitizes_unsafe_chars_and_falls_back(tmp_path):
    task_id, cd = _run_audio_for_title(tmp_path / "t1", "../a/b:c*d?e")
    assert f"a_b_c_d_e_{task_id}.mp3" in cd
    assert "/" not in cd and ".." not in cd

    task_id2, cd2 = _run_audio_for_title(tmp_path / "t2", "...")
    assert f"播客音频_{task_id2}.mp3" in cd2
