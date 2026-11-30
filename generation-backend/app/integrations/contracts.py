from dataclasses import dataclass
from typing import Protocol

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Pronunciation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    index: int = Field(ge=0, lt=1000)
    character: str = Field(min_length=1, max_length=1)
    pinyin: str = Field(pattern=r"^[a-züê]+[1-5]$", max_length=8)


class GeneratedSentence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role_key: str
    text: str = Field(min_length=1, max_length=1000)
    pronunciations: list[Pronunciation] = Field(default_factory=list, max_length=1000)
    spoken_text: str | None = Field(default=None, min_length=1, max_length=1000)

    @model_validator(mode="after")
    def validate_pronunciation(self):
        previous = -1
        for item in self.pronunciations:
            if not previous < item.index < len(self.text) or self.text[item.index] != item.character:
                raise ValueError("pronunciation does not match sentence text or order")
            previous = item.index
        if self.spoken_text is not None and (len(self.spoken_text) != len(self.text) or not self.spoken_text.strip()):
            raise ValueError("generated spoken text must preserve sentence length")
        return self

    def pronunciation_hints(self) -> dict | None:
        if self.pronunciations or self.spoken_text is not None:
            return self.model_dump(include={"pronunciations", "spoken_text"})
        return None


class GeneratedScript(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=100)
    summary: str
    sentences: list[GeneratedSentence] = Field(min_length=1)


@dataclass(frozen=True)
class GeneratedAudio:
    content: bytes
    duration_ms: int
    metadata: dict


class ScriptGenerator(Protocol):
    def generate(self, snapshot: dict) -> GeneratedScript: ...


class AudioGenerator(Protocol):
    def generate(self, snapshot: dict) -> GeneratedAudio: ...
