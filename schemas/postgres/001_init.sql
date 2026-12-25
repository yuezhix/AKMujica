-- AKMujica PostgreSQL 15+ Schema (ADD v1.1 Dual-Engine Compatible)
-- Uses JSONB + GIN indexes and BIGSERIAL keys while preserving identical table/view contracts.

CREATE TABLE IF NOT EXISTS sync_snapshots (
    snapshot_id         TEXT PRIMARY KEY,
    server              TEXT NOT NULL,
    game_data_version   TEXT,
    upstream_commit     TEXT,
    prts_rc_cursor      TEXT,
    terra_rc_cursor     TEXT,
    status              TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'passed', 'failed', 'published')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS raw_documents (
    doc_id              TEXT PRIMARY KEY,
    snapshot_id         TEXT NOT NULL REFERENCES sync_snapshots(snapshot_id),
    source_type         TEXT NOT NULL,
    source_key          TEXT NOT NULL,
    rev_id              TEXT NOT NULL,
    content_hash        TEXT NOT NULL,
    raw_payload         TEXT NOT NULL,
    fetched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(source_type, source_key, rev_id)
);

CREATE TABLE IF NOT EXISTS operators (
    char_id              TEXT PRIMARY KEY,
    base_char_id         TEXT,
    server               TEXT NOT NULL DEFAULT 'CN',
    name_zh              TEXT NOT NULL,
    name_en              TEXT,
    appellation          TEXT,
    profession           TEXT NOT NULL,
    sub_profession_id    TEXT NOT NULL,
    rarity               INTEGER NOT NULL,
    position             TEXT NOT NULL,
    is_not_obtainable    BOOLEAN NOT NULL DEFAULT FALSE,
    tag_list_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
    potential_ranks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_json             JSONB NOT NULL,
    content_hash         TEXT NOT NULL,
    updated_snapshot_id  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_operators_prof ON operators(profession, sub_profession_id, rarity);
CREATE INDEX IF NOT EXISTS idx_pg_operators_raw_gin ON operators USING GIN (raw_json);

CREATE TABLE IF NOT EXISTS operator_phases (
    id                        BIGSERIAL PRIMARY KEY,
    char_id                   TEXT NOT NULL REFERENCES operators(char_id) ON DELETE CASCADE,
    phase_index               INTEGER NOT NULL,
    range_id                  TEXT,
    max_level                 INTEGER NOT NULL DEFAULT 1,
    attributes_keyframes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    evolve_cost_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
    UNIQUE(char_id, phase_index)
);

CREATE TABLE IF NOT EXISTS operator_skills (
    skill_id                    TEXT PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id) ON DELETE CASCADE,
    skill_index                 INTEGER NOT NULL,
    name_zh                     TEXT NOT NULL,
    sp_type                     TEXT NOT NULL,
    skill_type                  TEXT NOT NULL,
    range_id                    TEXT,
    levels_json                 JSONB NOT NULL,
    hidden_blackboard_keys_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    content_hash                TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operator_talents (
    id                          BIGSERIAL PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id) ON DELETE CASCADE,
    talent_index                INTEGER NOT NULL,
    name_zh                     TEXT NOT NULL DEFAULT '',
    candidates_json             JSONB NOT NULL DEFAULT '[]'::jsonb,
    hidden_blackboard_keys_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    content_hash                TEXT NOT NULL,
    UNIQUE(char_id, talent_index)
);

CREATE TABLE IF NOT EXISTS operator_modules (
    equip_id                    TEXT PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id) ON DELETE CASCADE,
    type_name                   TEXT NOT NULL,
    name_zh                     TEXT NOT NULL,
    phases_json                 JSONB NOT NULL DEFAULT '[]'::jsonb,
    hidden_blackboard_keys_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    content_hash                TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS summons (
    summon_id           TEXT PRIMARY KEY,
    owner_char_id       TEXT REFERENCES operators(char_id) ON DELETE SET NULL,
    name_zh             TEXT NOT NULL,
    profession          TEXT NOT NULL DEFAULT 'TOKEN',
    sub_profession_id   TEXT NOT NULL DEFAULT '',
    position            TEXT,
    phases_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
    skills_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
    talents_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS enemies (
    enemy_id            TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    enemy_level         TEXT NOT NULL DEFAULT 'NORMAL',
    race_json           JSONB,
    mass_level          INTEGER,
    taunt_level         INTEGER DEFAULT 0,
    immunities_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
    levels_stats_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stages (
    stage_id            TEXT PRIMARY KEY,
    code                TEXT NOT NULL DEFAULT '',
    name_zh             TEXT NOT NULL DEFAULT '',
    zone_id             TEXT,
    stage_type          TEXT,
    danger_level        TEXT,
    ap_cost             INTEGER DEFAULT 0,
    level_id            TEXT,
    runes_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
    waves_summary_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    move_multiplier     DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    map_data_json       JSONB,
    routes_json         JSONB,
    waves_json          JSONB,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

-- v1.3 backwards-compatible column upgrades for pre-existing databases.
ALTER TABLE summons ADD COLUMN IF NOT EXISTS position TEXT;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS move_multiplier DOUBLE PRECISION NOT NULL DEFAULT 0.5;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS map_data_json JSONB;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS routes_json JSONB;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS waves_json JSONB;

CREATE TABLE IF NOT EXISTS ranges (
    range_id            TEXT PRIMARY KEY,
    direction           INTEGER,
    grids_json          JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crisis_v2_seasons (
    season_id           TEXT PRIMARY KEY,
    name_zh             TEXT,
    stage_id            TEXT,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crisis_v2_runes (
    rune_id             TEXT PRIMARY KEY,
    season_id           TEXT,
    stage_id            TEXT,
    rune_key            TEXT NOT NULL,
    score               INTEGER DEFAULT 0,
    mutex_group_key     TEXT,
    packed_rune_json    JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_crisis_v2_runes_season ON crisis_v2_runes(season_id, stage_id);

CREATE TABLE IF NOT EXISTS stage_enemy_overrides (
    id                          BIGSERIAL PRIMARY KEY,
    stage_id                    TEXT NOT NULL REFERENCES stages(stage_id) ON DELETE CASCADE,
    enemy_id                    TEXT NOT NULL REFERENCES enemies(enemy_id) ON DELETE CASCADE,
    level_index                 INTEGER NOT NULL DEFAULT 0,
    overwritten_attrs_json      JSONB,
    overwritten_immunities_json JSONB,
    overwritten_blackboard_json JSONB,
    effective_hash              TEXT NOT NULL,
    UNIQUE(stage_id, enemy_id, level_index)
);

CREATE TABLE IF NOT EXISTS items (
    item_id             TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    rarity              INTEGER NOT NULL DEFAULT 0,
    classify_type       TEXT NOT NULL DEFAULT '',
    item_type           TEXT NOT NULL DEFAULT '',
    description         TEXT,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roguelike_relics (
    relic_id            TEXT PRIMARY KEY,
    topic_id            TEXT NOT NULL DEFAULT '',
    name_zh             TEXT NOT NULL,
    usage               TEXT,
    description         TEXT,
    blackboard_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS base_skills (
    buff_id             TEXT PRIMARY KEY,
    char_id             TEXT REFERENCES operators(char_id) ON DELETE SET NULL,
    buff_name           TEXT NOT NULL,
    room_type           TEXT NOT NULL DEFAULT '',
    description         TEXT,
    cond_phase          INTEGER NOT NULL DEFAULT 0,
    cond_level          INTEGER NOT NULL DEFAULT 1,
    raw_json            JSONB NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mechanic_glossary (
    mechanic_code       TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    name_en             TEXT,
    category            TEXT NOT NULL,
    state_machine_key   TEXT,
    definition_zh       TEXT NOT NULL,
    formula_expr        TEXT,
    source_url          TEXT,
    source_revid        TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS entity_mechanics (
    mech_id                 TEXT PRIMARY KEY,
    entity_type             TEXT NOT NULL
                            CHECK (entity_type IN ('operator', 'enemy', 'stage', 'relic', 'summon', 'mode', 'global')),
    entity_id               TEXT NOT NULL,
    sub_id                  TEXT NOT NULL DEFAULT 'general',
    mechanic_code           TEXT REFERENCES mechanic_glossary(mechanic_code),
    mechanic_kind           TEXT NOT NULL
                            CHECK (mechanic_kind IN (
                                'formal_mechanic', 'blackboard_hidden', 'edge_interaction',
                                'exploit_bug', 'mode_specific'
                            )),
    tags_json               JSONB NOT NULL DEFAULT '[]'::jsonb,
    structured_params_json  JSONB,
    summary_zh              TEXT NOT NULL,
    raw_excerpt             TEXT NOT NULL,
    source_layer            TEXT NOT NULL
                            CHECK (source_layer IN (
                                'L1_blackboard', 'L2_prefab', 'L3_prts',
                                'L3_terra', 'L4_video', 'L5_manual'
                            )),
    source_uid              TEXT,
    source_url              TEXT,
    source_timestamp_sec    INTEGER,
    source_revid            TEXT,
    discovered_version      TEXT,
    confidence              DOUBLE PRECISION NOT NULL DEFAULT 0.8,
    verification_status     TEXT NOT NULL
                            CHECK (verification_status IN (
                                'draft', 'ai_extracted', 'auto_parsed', 'verified', 'needs_recheck'
                            )),
    patch_status            TEXT NOT NULL DEFAULT 'active'
                            CHECK (patch_status IN (
                                'active', 'suspected_fixed', 'patched_fixed', 'deprecated'
                            )),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_em_lookup ON entity_mechanics(entity_type, entity_id, sub_id, patch_status);
CREATE INDEX IF NOT EXISTS idx_pg_em_tags_gin ON entity_mechanics USING GIN (tags_json);
CREATE INDEX IF NOT EXISTS idx_pg_em_params_gin ON entity_mechanics USING GIN (structured_params_json);

CREATE TABLE IF NOT EXISTS frame_data (
    frame_id            TEXT PRIMARY KEY,
    entity_type         TEXT NOT NULL CHECK (entity_type IN ('operator', 'enemy', 'summon')),
    entity_id           TEXT NOT NULL,
    action_name         TEXT NOT NULL,
    base_attack_time    DOUBLE PRECISION,
    attack_frame        INTEGER,
    backswing_frames    INTEGER,
    total_frames        INTEGER,
    projectile_speed    DOUBLE PRECISION,
    splash_radius       DOUBLE PRECISION,
    source_layer        TEXT NOT NULL
                        CHECK (source_layer IN ('L2_prefab', 'L3_prts', 'L4_video', 'L5_manual')),
    source_ref          TEXT,
    verified_version    TEXT,
    UNIQUE(entity_type, entity_id, action_name, source_layer)
);

CREATE TABLE IF NOT EXISTS entity_aliases (
    id                  BIGSERIAL PRIMARY KEY,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    alias               TEXT NOT NULL,
    alias_type          TEXT NOT NULL
                        CHECK (alias_type IN ('official_zh', 'official_en', 'official_jp', 'official_kr', 'slang', 'typo')),
    UNIQUE(entity_type, entity_id, alias)
);

CREATE INDEX IF NOT EXISTS idx_pg_aliases_lookup ON entity_aliases(alias);

CREATE TABLE IF NOT EXISTS drop_rates (
    id                  BIGSERIAL PRIMARY KEY,
    server              TEXT NOT NULL,
    stage_id            TEXT NOT NULL,
    item_id             TEXT NOT NULL,
    quantity            INTEGER NOT NULL DEFAULT 0,
    times               INTEGER NOT NULL DEFAULT 0,
    sanity_cost         DOUBLE PRECISION,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(server, stage_id, item_id)
);

CREATE TABLE IF NOT EXISTS manual_overrides (
    override_id         TEXT PRIMARY KEY,
    target_table        TEXT NOT NULL,
    target_key          TEXT NOT NULL,
    override_mode       TEXT NOT NULL CHECK (override_mode IN ('merge', 'replace', 'deprecate')),
    patch_payload_json  JSONB NOT NULL,
    watch_entity_hash   TEXT,
    reason              TEXT NOT NULL,
    author              TEXT NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conflict_queue (
    conflict_id         BIGSERIAL PRIMARY KEY,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    sub_id              TEXT,
    conflict_type       TEXT NOT NULL
                        CHECK (conflict_type IN (
                            'value_mismatch', 'undocumented_buff_nerf',
                            'bug_maybe_fixed', 'override_stale'
                        )),
    left_source         TEXT NOT NULL,
    right_source        TEXT NOT NULL,
    diff_detail_json    JSONB NOT NULL,
    resolution_status   TEXT NOT NULL DEFAULT 'open'
                        CHECK (resolution_status IN ('open', 'resolved', 'ignored')),
    resolved_by         TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS entity_diff_log (
    diff_id                 BIGSERIAL PRIMARY KEY,
    snapshot_id             TEXT NOT NULL REFERENCES sync_snapshots(snapshot_id),
    entity_type             TEXT NOT NULL,
    entity_id               TEXT NOT NULL,
    change_type             TEXT NOT NULL CHECK (change_type IN ('added', 'modified', 'removed')),
    field_diffs_json        JSONB NOT NULL,
    is_undocumented_change  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schema_drift_log (
    drift_id            BIGSERIAL PRIMARY KEY,
    snapshot_id         TEXT NOT NULL REFERENCES sync_snapshots(snapshot_id),
    table_name          TEXT NOT NULL,
    drift_kind          TEXT NOT NULL,
    field_path          TEXT NOT NULL,
    sample_value        TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE VIEW v_entity_mechanics_public AS
SELECT
    mech_id,
    entity_type,
    entity_id,
    sub_id,
    mechanic_code,
    mechanic_kind,
    tags_json,
    structured_params_json,
    summary_zh,
    raw_excerpt,
    source_layer,
    CASE WHEN source_layer = 'L4_video' THEN NULL ELSE source_url END AS public_source_url,
    source_timestamp_sec,
    source_revid,
    discovered_version,
    confidence,
    verification_status,
    patch_status,
    updated_at
FROM entity_mechanics
WHERE patch_status = 'active';

CREATE OR REPLACE VIEW v_operator_effective_profile AS
SELECT
    o.char_id,
    o.base_char_id,
    o.server,
    o.name_zh,
    o.name_en,
    o.appellation,
    o.profession,
    o.sub_profession_id,
    o.rarity,
    o.position,
    o.is_not_obtainable,
    o.tag_list_json,
    o.potential_ranks_json,
    o.content_hash,
    o.updated_snapshot_id,
    COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'skill_id', s.skill_id,
            'skill_index', s.skill_index,
            'name_zh', s.name_zh,
            'sp_type', s.sp_type,
            'skill_type', s.skill_type,
            'range_id', s.range_id,
            'hidden_blackboard_keys', s.hidden_blackboard_keys_json
        ))
        FROM operator_skills s
        WHERE s.char_id = o.char_id
    ), '[]'::jsonb) AS skills_summary_json,
    COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'equip_id', m.equip_id,
            'type_name', m.type_name,
            'name_zh', m.name_zh,
            'hidden_blackboard_keys', m.hidden_blackboard_keys_json
        ))
        FROM operator_modules m
        WHERE m.char_id = o.char_id
    ), '[]'::jsonb) AS modules_summary_json,
    COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'action_name', f.action_name,
            'base_attack_time', f.base_attack_time,
            'attack_frame', f.attack_frame,
            'backswing_frames', f.backswing_frames,
            'total_frames', f.total_frames,
            'projectile_speed', f.projectile_speed,
            'splash_radius', f.splash_radius,
            'source_layer', f.source_layer,
            'verified_version', f.verified_version
        ))
        FROM frame_data f
        WHERE f.entity_type = 'operator' AND f.entity_id = o.char_id
    ), '[]'::jsonb) AS frame_data_json,
    COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'mech_id', em.mech_id,
            'sub_id', em.sub_id,
            'mechanic_code', em.mechanic_code,
            'mechanic_kind', em.mechanic_kind,
            'tags', em.tags_json,
            'structured_params', em.structured_params_json,
            'summary_zh', em.summary_zh,
            'source_layer', em.source_layer,
            'public_source_url', em.public_source_url,
            'discovered_version', em.discovered_version,
            'confidence', em.confidence,
            'verification_status', em.verification_status
        ))
        FROM v_entity_mechanics_public em
        WHERE em.entity_type = 'operator' AND em.entity_id = o.char_id
    ), '[]'::jsonb) AS active_mechanics_json,
    COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'override_id', mo.override_id,
            'override_mode', mo.override_mode,
            'patch_payload', mo.patch_payload_json,
            'reason', mo.reason,
            'updated_at', mo.updated_at
        ))
        FROM manual_overrides mo
        WHERE mo.target_table = 'operators' AND mo.target_key = o.char_id
    ), '[]'::jsonb) AS overrides_json
FROM operators o;

CREATE OR REPLACE VIEW v_stage_effective_enemies AS
SELECT
    seo.id AS override_row_id,
    seo.stage_id,
    st.code AS stage_code,
    st.name_zh AS stage_name_zh,
    seo.enemy_id,
    e.name_zh AS enemy_name_zh,
    e.enemy_level,
    seo.level_index,
    e.mass_level AS base_mass_level,
    e.taunt_level AS base_taunt_level,
    e.immunities_json AS base_immunities_json,
    e.levels_stats_json AS base_levels_stats_json,
    seo.overwritten_attrs_json,
    seo.overwritten_immunities_json,
    seo.overwritten_blackboard_json,
    seo.effective_hash
FROM stage_enemy_overrides seo
JOIN enemies e ON e.enemy_id = seo.enemy_id
JOIN stages st ON st.stage_id = seo.stage_id;
