"""Add sentence pronunciation overrides and asynchronous sentence previews."""
from alembic import op
import sqlalchemy as sa

revision = "20261124_sentence_pronunciation"
down_revision = "20261114_voice_cloning"
branch_labels = None
depends_on = None


def change_task_constraint(task_types):
    with op.batch_alter_table("tasks", table_kwargs={"sqlite_autoincrement": True}) as batch:
        batch.drop_constraint("ck_task_subject", type_="check")
        batch.create_check_constraint(
            "ck_task_subject",
            "(task_type = 'voice_preview' AND project_id IS NULL AND voice_version_id IS NOT NULL) "
            f"OR (task_type IN ({task_types}) AND project_id IS NOT NULL AND voice_version_id IS NULL)",
        )


def upgrade():
    op.add_column("script_sentences", sa.Column("spoken_text", sa.Text(), nullable=True))
    change_task_constraint("'script','audio','sentence_preview'")


def downgrade():
    count = op.get_bind().execute(sa.text(
        "SELECT (SELECT COUNT(*) FROM tasks WHERE task_type = 'sentence_preview') "
        "+ (SELECT COUNT(*) FROM script_sentences WHERE spoken_text IS NOT NULL)"
    )).scalar()
    if count:
        raise RuntimeError("存在纠音或逐句试听数据，拒绝有损降级")
    change_task_constraint("'script','audio'")
    op.drop_column("script_sentences", "spoken_text")
