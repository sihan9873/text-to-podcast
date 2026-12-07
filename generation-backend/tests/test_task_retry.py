"""FR08 regression tests: POST /api/v1/tasks/{task_id}/retry."""
from fastapi.testclient import TestClient

from app.bootstrap import initialize
from app.core.common import BusinessError
from app.core.config import Settings
from app.db.database import transaction
from app.db.models import User
from app.integrations import mock
from app.main import create_app
from app.worker import Worker


class _FlakyScriptGenerator:
    def __init__(self):
        self.calls = 0

    def generate(self, snapshot):
        self.calls += 1
        if self.calls == 1:
            raise BusinessError("LLM_UNAVAILABLE", "模拟首轮 LLM 故障")
        return mock.MockScriptGenerator(0).generate(snapshot)


class _FlakyAudioGenerator:
    def __init__(self):
        self.calls = 0

    def generate(self, snapshot):
        self.calls += 1
        if self.calls == 1:
            raise BusinessError("TTS_UNAVAILABLE", "模拟首轮 TTS 故障")
        return mock.MockAudioGenerator(0).generate(snapshot)


def test_retry_failed_script_and_audio_stages_with_idempotency_and_idor(tmp_path):
    settings = Settings(
        database_url=f"sqlite:///{(tmp_path / 'retry.sqlite3').as_posix()}",
        storage_dir=tmp_path / "assets",
        allow_development_user=True,
    )
    initialize(settings)
    app = create_app(settings)
    script_gen = _FlakyScriptGenerator()
    audio_gen = _FlakyAudioGenerator()
    worker = Worker(app.state.database, settings, script_gen, audio_gen)

    with TestClient(app) as client:
        pid = client.post("/api/v1/projects", json={"title": "重试测试项目"}).json()["data"]["project_id"]
        assert client.put(f"/api/v1/projects/{pid}/source", json={"text": "测试阶段重试功能。"}).status_code == 200
        role_id = client.get("/api/v1/roles").json()["data"]["items"][0]["profile_id"]

        # 1. Script task fails first -> can_retry=True
        r_sg = client.post(
            f"/api/v1/projects/{pid}/script/generate",
            headers={"Idempotency-Key": "sg-fail-1"},
            json={"roles": [{"profile_id": role_id, "role_key": "host"}]},
        )
        assert r_sg.status_code == 202
        failed_sg_id = r_sg.json()["data"]["task_id"]
        assert worker.run_once()
        st_failed = client.get(f"/api/v1/tasks/{failed_sg_id}").json()["data"]
        assert st_failed["status"] == "failed"
        assert st_failed["can_retry"] is True

        # Cross-user IDOR retry must return 404
        with app.state.database.sessions() as session, transaction(session):
            other = User(username="other_retry_user")
            session.add(other)
            session.flush()
            other_id = other.id
        other_app = create_app(Settings(
            database_url=settings.database_url,
            storage_dir=settings.storage_dir,
            development_user_id=other_id,
            allow_development_user=True,
        ))
        with TestClient(other_app) as other_client:
            r_idor = other_client.post(f"/api/v1/tasks/{failed_sg_id}/retry", headers={"Idempotency-Key": "idor-1"})
            assert r_idor.status_code == 404

        # Retry failed script -> 202, replay with same key -> same task_id
        r_retry_sg = client.post(f"/api/v1/tasks/{failed_sg_id}/retry", headers={"Idempotency-Key": "retry-sg-1"})
        assert r_retry_sg.status_code == 202
        retried_sg_id = r_retry_sg.json()["data"]["task_id"]
        assert retried_sg_id != failed_sg_id
        r_replay = client.post(f"/api/v1/tasks/{failed_sg_id}/retry", headers={"Idempotency-Key": "retry-sg-1"})
        assert r_replay.status_code == 202 and r_replay.json()["data"]["task_id"] == retried_sg_id

        assert worker.run_once()
        st_ok = client.get(f"/api/v1/tasks/{retried_sg_id}").json()["data"]
        assert st_ok["status"] == "succeeded"
        assert st_ok["retry_of_task_id"] == failed_sg_id
        assert st_ok["can_retry"] is False

        # Retrying a succeeded task must fail with 409
        r_not_failed = client.post(f"/api/v1/tasks/{retried_sg_id}/retry", headers={"Idempotency-Key": "retry-ok-1"})
        assert r_not_failed.status_code == 409

        # Confirm script -> Audio task fails first -> Retry audio only (does not re-run LLM)
        sid = st_ok["result"]["script_id"]
        sc = client.get(f"/api/v1/scripts/{sid}").json()["data"]
        assert client.post(
            f"/api/v1/scripts/{sid}/confirm",
            json={"expected_script_version": sc["version"], "expected_edit_revision": sc["edit_revision"]},
        ).status_code == 200

        r_ag = client.post(
            f"/api/v1/projects/{pid}/audio/generate",
            headers={"Idempotency-Key": "ag-fail-1"},
            json={"script_id": sid, "expected_script_version": sc["version"], "expected_edit_revision": sc["edit_revision"]},
        )
        assert r_ag.status_code == 202
        failed_ag_id = r_ag.json()["data"]["task_id"]
        assert worker.run_once()
        assert client.get(f"/api/v1/tasks/{failed_ag_id}").json()["data"]["status"] == "failed"

        llm_calls_before_audio_retry = script_gen.calls
        r_retry_ag = client.post(f"/api/v1/tasks/{failed_ag_id}/retry", headers={"Idempotency-Key": "retry-ag-1"})
        assert r_retry_ag.status_code == 202
        retried_ag_id = r_retry_ag.json()["data"]["task_id"]
        assert worker.run_once()
        at_ok = client.get(f"/api/v1/tasks/{retried_ag_id}").json()["data"]
        assert at_ok["status"] == "succeeded"
        assert at_ok["retry_of_task_id"] == failed_ag_id
        assert script_gen.calls == llm_calls_before_audio_retry

        # Unconfirming script blocks retrying old failed audio task
        assert client.post(
            f"/api/v1/scripts/{sid}/unconfirm",
            json={"expected_script_version": sc["version"], "expected_edit_revision": sc["edit_revision"]},
        ).status_code == 200
        r_unconf_retry = client.post(f"/api/v1/tasks/{failed_ag_id}/retry", headers={"Idempotency-Key": "retry-ag-unconf"})
        assert r_unconf_retry.status_code == 409
