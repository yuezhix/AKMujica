"""L1 gamedata pipeline: upstream fetcher, blackboard hidden-key engine, idempotent ETL,
stage-level overwrittenData expander and schema drift guard (ADD v1.1 §3.1, §5.1, §5.2)."""

from pipelines.l1_gamedata.blackboard import (
    analyze_hidden_track,
    detect_hidden_growth,
    extract_hidden_blackboard_keys,
    extract_referenced_keys,
)
from pipelines.l1_gamedata.drift import detect_schema_drift
from pipelines.l1_gamedata.fetcher import (
    FetchResult,
    L1FetchError,
    L1GamedataFetcher,
    resolve_local_layout,
    resolve_sources,
)
from pipelines.l1_gamedata.ingestor import ingest_l1_directory, ingest_localized_aliases, run_l1_sync
from pipelines.l1_gamedata.levels import compute_effective_enemy_stats, ingest_level_files

__all__ = [
    "FetchResult",
    "L1FetchError",
    "L1GamedataFetcher",
    "analyze_hidden_track",
    "compute_effective_enemy_stats",
    "detect_hidden_growth",
    "detect_schema_drift",
    "extract_hidden_blackboard_keys",
    "extract_referenced_keys",
    "ingest_l1_directory",
    "ingest_level_files",
    "ingest_localized_aliases",
    "resolve_local_layout",
    "resolve_sources",
    "run_l1_sync",
]
