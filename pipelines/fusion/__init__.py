"""Multi-source fusion: aliases, L5 manual overrides, lifecycle state machine and dimensional reconciler."""

from pipelines.fusion.aliases import normalize_text_entities, resolve_alias, seed_community_aliases
from pipelines.fusion.lifecycle import propagate_upstream_changes, transition_mechanic_status
from pipelines.fusion.overrides import apply_manual_overrides
from pipelines.fusion.reconciler import reconcile_sources

__all__ = [
    "apply_manual_overrides",
    "normalize_text_entities",
    "propagate_upstream_changes",
    "reconcile_sources",
    "resolve_alias",
    "seed_community_aliases",
    "transition_mechanic_status",
]
