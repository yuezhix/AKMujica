"""L2 asset layer: 30 FPS frame math, Spine event extraction and prefab combat parameters (ADD v1.1 §3.1, §5.1 Track B).

Submodules:
- ``pipelines.l2_assets.frames``: banker's rounding, attack-interval frame math, frame_data / entity_mechanics upserts.
- ``pipelines.l2_assets.prefab_parser``: Spine JSON events, prefab combat params, on-demand bundle ingestion.
"""

__all__ = ["frames", "prefab_parser"]
