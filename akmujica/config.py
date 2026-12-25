"""Project configuration and strictly de-sensitized YAML loaders for AKMujica."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator


PROJECT_ROOT = Path(__file__).resolve().parent.parent
SOURCES_DIR = PROJECT_ROOT / "sources"
SCHEMAS_DIR = PROJECT_ROOT / "schemas"
OVERRIDES_DIR = PROJECT_ROOT / "overrides"
DATA_DIR = PROJECT_ROOT / "data"
DEFAULT_DB_PATH = DATA_DIR / "akmujica.db"

# Forbidden identity keys in L4 de-sensitized configs (ADD v1.1 §3.2, §7.2)
FORBIDDEN_L4_IDENTITY_KEYS = frozenset(
    {"name", "nickname", "nick", "up_name", "author_name", "creator", "creator_name", "handle", "column_name"}
)


class VideoSourceEntry(BaseModel):
    """Strictly de-sensitized L4 video source registration entry."""

    model_config = ConfigDict(extra="forbid")

    uid: str = Field(..., min_length=1, pattern=r"^\d+$")
    group: Literal["edge_interaction", "frame_formula", "mode_pool_rng", "enemy_skill_template"]
    priority: Literal["P0", "P1", "P2"]
    duties: list[str] = Field(..., min_length=1)
    scope_zh: str = Field(..., min_length=1)

    @field_validator("uid", mode="before")
    @classmethod
    def _coerce_uid(cls, value: Any) -> str:
        return str(value).strip()


class VideoSourcesRegistry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    platform: Literal["bilibili"]
    schema_version: str
    sources: list[VideoSourceEntry] = Field(..., min_length=1)

    def get_by_uid(self, uid: str) -> VideoSourceEntry | None:
        uid_str = str(uid).strip()
        for entry in self.sources:
            if entry.uid == uid_str:
                return entry
        return None

    def whitelisted_uids(self) -> set[str]:
        return {entry.uid for entry in self.sources}


class GlossarySeedEntry(BaseModel):
    mechanic_code: str
    name_zh: str
    name_en: str | None = None
    category: str
    state_machine_key: str | None = None
    definition_zh: str
    formula_expr: str | None = None
    source_url: str | None = None
    source_revid: str | None = None


class ExtractionPatternRule(BaseModel):
    pattern: str
    tag: str
    mechanic_code: str
    params: dict[str, Any] = Field(default_factory=dict)


class GlossaryRulesConfig(BaseModel):
    glossary: list[GlossarySeedEntry]
    extraction_rules: dict[str, Any]


def load_yaml(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        data = yaml.safe_load(fh)
    return data if isinstance(data, dict) else {}


def load_upstreams(path: Path | None = None) -> dict[str, Any]:
    return load_yaml(path or (SOURCES_DIR / "upstreams.yaml"))


def resolve_video_sources_path(path: Path | None = None) -> Path:
    """Resolve private `sources/video_sources.yaml`, falling back to the public example template."""
    if path is not None:
        return Path(path)
    private_path = SOURCES_DIR / "video_sources.yaml"
    if private_path.is_file():
        return private_path
    return SOURCES_DIR / "video_sources.example.yaml"


def load_video_sources(path: Path | None = None) -> VideoSourcesRegistry:
    raw = load_yaml(resolve_video_sources_path(path))
    for src in raw.get("sources", []):
        if isinstance(src, dict):
            forbidden = FORBIDDEN_L4_IDENTITY_KEYS.intersection(src.keys())
            if forbidden:
                raise ValueError(f"De-sensitization violation in video_sources.yaml: forbidden keys {sorted(forbidden)}")
    return VideoSourcesRegistry.model_validate(raw)


def load_glossary_rules(path: Path | None = None) -> GlossaryRulesConfig:
    raw = load_yaml(path or (SOURCES_DIR / "glossary_rules.yaml"))
    return GlossaryRulesConfig.model_validate(raw)
