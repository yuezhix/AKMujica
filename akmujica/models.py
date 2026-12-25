"""Shared Pydantic v2 domain models & public/internal contracts for AKMujica."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


EntityType = Literal["operator", "enemy", "stage", "relic", "summon", "mode", "global"]
MechanicKind = Literal[
    "formal_mechanic",
    "blackboard_hidden",
    "edge_interaction",
    "exploit_bug",
    "mode_specific",
]
SourceLayer = Literal[
    "L1_blackboard",
    "L2_prefab",
    "L3_prts",
    "L3_terra",
    "L4_video",
    "L5_manual",
]
VerificationStatus = Literal["draft", "ai_extracted", "auto_parsed", "verified", "needs_recheck"]
PatchStatus = Literal["active", "suspected_fixed", "patched_fixed", "deprecated"]
OverrideMode = Literal["merge", "replace", "deprecate"]
ConflictType = Literal["value_mismatch", "undocumented_buff_nerf", "bug_maybe_fixed", "override_stale"]


class EntityMechanicRecord(BaseModel):
    """Internal full record stored in entity_mechanics (includes backend-only source_uid)."""

    mech_id: str
    entity_type: EntityType
    entity_id: str
    sub_id: str = "general"
    mechanic_code: str | None = None
    mechanic_kind: MechanicKind
    tags: list[str] = Field(default_factory=list)
    structured_params: dict[str, Any] | None = None
    summary_zh: str
    raw_excerpt: str
    source_layer: SourceLayer
    source_uid: str | None = None
    source_url: str | None = None
    source_timestamp_sec: int | None = None
    source_revid: str | None = None
    discovered_version: str | None = None
    confidence: float = 0.8
    verification_status: VerificationStatus = "auto_parsed"
    patch_status: PatchStatus = "active"
    updated_at: str | None = None


class PublicMechanicView(BaseModel):
    """Public/frontend projection strictly omitting backend source_uid and L4 private URLs."""

    model_config = ConfigDict(extra="forbid")

    mech_id: str
    entity_type: str
    entity_id: str
    sub_id: str
    mechanic_code: str | None = None
    mechanic_kind: str
    tags: list[str] = Field(default_factory=list)
    structured_params: dict[str, Any] | None = None
    summary_zh: str
    raw_excerpt: str
    source_layer: str
    public_source_url: str | None = None
    source_timestamp_sec: int | None = None
    source_revid: str | None = None
    discovered_version: str | None = None
    confidence: float = 0.8
    verification_status: str
    patch_status: str
    updated_at: str | None = None


class FrameDataRecord(BaseModel):
    frame_id: str
    entity_type: Literal["operator", "enemy", "summon"]
    entity_id: str
    action_name: str
    base_attack_time: float | None = None
    attack_frame: int | None = None
    backswing_frames: int | None = None
    total_frames: int | None = None
    projectile_speed: float | None = None
    splash_radius: float | None = None
    source_layer: Literal["L2_prefab", "L3_prts", "L4_video", "L5_manual"]
    source_ref: str | None = None
    verified_version: str | None = None


class ManualOverrideSpec(BaseModel):
    override_id: str
    target_table: str
    target_key: str
    override_mode: OverrideMode = "merge"
    patch_payload: dict[str, Any]
    watch_entity_hash: str | None = None
    reason: str
    author: str = "maintainer"
    updated_at: str | None = None


class SearchHit(BaseModel):
    entity_type: str
    entity_id: str
    sub_id: str
    title: str
    matched_alias: str | None = None
    snippet: str
    tags: list[str] = Field(default_factory=list)
    score: float = 0.0
