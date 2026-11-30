"""Persist generated polyphone annotations alongside sentence text."""
from alembic import op
import sqlalchemy as sa

revision = "20261130_polyphone_annotations"
down_revision = "20261124_sentence_pronunciation"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("script_sentences", sa.Column("pronunciation_hints", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("script_sentences", "pronunciation_hints")
