"""Golden regression suite for ADD v1.1 §7.1 #3 (机制回归黄金测试集).

Covers every §7.1 item:
- 7 representative complex operators (8 char_ids) on a deterministic golden DB + optional live DB check;
- >= 3 high-difficulty stages with overwrittenData immunity/stat overrides & a multi-phase Boss;
- 30 FPS attack-interval math, modern [20, 600] / legacy [10, 600] clamps, C#/.NET banker's rounding;
- dual-engine (SQLite <-> PostgreSQL) schema parity.
"""

from __future__ import annotations

import json
import re
import sqlite3
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path
from typing import Any

import pytest

from akmujica.config import DEFAULT_DB_PATH, SCHEMAS_DIR
from tests.golden import (
    GOLDEN_OPERATORS,
    GOLDEN_STAGES,
    NECROSIS_THRESHOLDS,
    build_golden_db,
)

# ============================================================================
# Golden expectations
# ============================================================================

GOLDEN_EXPECTATIONS: dict[str, dict[str, Any]] = {
    "char_4064_mlynar": {"name_zh": "玛恩纳", "codes": {"OVERLOAD_CHARGE", "TARGET_TAUNT"}, "tags": {"蓄力", "嘲讽", "反伤"}},
    "char_1035_wisdel": {"name_zh": "维什戴尔", "codes": {"SUMMON_INHERIT", "AMMO_MECHANIC"},
                         "any_codes": {"STATUS_CAMOUFLAGE", "STATUS_INVISIBLE"}, "tags": {"召唤物", "弹药"}},
    "char_245_cello": {"name_zh": "塑心", "codes": {"ELEM_NECROSIS"}, "tags": {"凋亡损伤"}},
    "char_4133_logos": {"name_zh": "逻各斯", "codes": {"ELEM_NECROSIS"}, "tags": {"凋亡损伤"}},
    "char_003_kalts": {"name_zh": "凯尔希", "codes": {"SUMMON_INHERIT"}, "tags": {"Mon3tr", "优先治疗"}},
    "char_291_aglina": {"name_zh": "安洁莉娜", "codes": {"SHIFT_WEIGHT_FORCE"}, "tags": {"失重", "重量位移"}},
    "char_4055_bgsnow": {"name_zh": "鸿雪", "codes": {"SUMMON_INHERIT", "FRAME_30FPS_ASPD"}, "tags": {"打字机"}},
    "char_4048_doroth": {"name_zh": "多萝西", "codes": {"PERSISTENT_SKILL"}, "tags": {"陷阱", "连锁"}},
}


@pytest.fixture(scope="module")
def golden_db(tmp_path_factory) -> sqlite3.Connection:
    conn = build_golden_db(tmp_path_factory.mktemp("golden") / "golden.db")
    yield conn
    conn.close()


def _profile(conn: sqlite3.Connection, char_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM v_operator_effective_profile WHERE char_id = ?", (char_id,)).fetchone()
    assert row is not None, f"{char_id} missing from v_operator_effective_profile"
    prof = dict(row)
    for col in ("skills_summary_json", "modules_summary_json", "frame_data_json", "active_mechanics_json", "overrides_json"):
        prof[col] = json.loads(prof[col])
    return prof


def _mechanics(prof: dict[str, Any], code: str | None = None, tag: str | None = None) -> list[dict[str, Any]]:
    out = prof["active_mechanics_json"]
    if code is not None:
        out = [m for m in out if m["mechanic_code"] == code]
    if tag is not None:
        out = [m for m in out if tag in (m["tags"] or [])]
    return out


# ============================================================================
# Frame-math reference implementation (exact Decimal arithmetic)
# ============================================================================

MODERN_ASPD_BOUNDS = (20.0, 600.0)
LEGACY_ASPD_BOUNDS = (10.0, 600.0)


def ref_banker_round(value: float | Decimal) -> int:
    return int(Decimal(str(value)).quantize(Decimal("1"), rounding=ROUND_HALF_EVEN))


def ref_exact_frames(base_attack_time: float, attack_speed: float = 100.0, fps: int = 30,
                     min_aspd: float = 20.0, max_aspd: float = 600.0) -> Decimal:
    aspd = min(max(Decimal(str(attack_speed)), Decimal(str(min_aspd))), Decimal(str(max_aspd)))
    return Decimal(str(base_attack_time)) * fps / (aspd / 100)


def ref_frames(base_attack_time: float, attack_speed: float = 100.0, fps: int = 30,
               min_aspd: float = 20.0, max_aspd: float = 600.0) -> int:
    return ref_banker_round(ref_exact_frames(base_attack_time, attack_speed, fps, min_aspd, max_aspd))


# (base_attack_time, attack_speed, bounds, expected_frames, note)
FRAME_CASES = [
    (1.0, 100, MODERN_ASPD_BOUNDS, 30, "baseline 1.0s = 30 logic frames"),
    (1.25, 100, MODERN_ASPD_BOUNDS, 38, "37.5 -> 38 (half to even, up)"),
    (0.75, 100, MODERN_ASPD_BOUNDS, 22, "22.5 -> 22 (half to even, down)"),
    (1.75, 100, MODERN_ASPD_BOUNDS, 52, "52.5 -> 52 (half to even, down)"),
    (0.25, 100, MODERN_ASPD_BOUNDS, 8, "7.5 -> 8 (half to even, up)"),
    (1.25, 200, MODERN_ASPD_BOUNDS, 19, "18.75 -> 19"),
    (1.6, 115, MODERN_ASPD_BOUNDS, 42, "41.739 -> 42"),
    (2.85, 100, MODERN_ASPD_BOUNDS, 86, "85.5 -> 86"),
    (1.25, 600, MODERN_ASPD_BOUNDS, 6, "upper clamp 600: 6.25 -> 6"),
    (1.25, 1000, MODERN_ASPD_BOUNDS, 6, "aspd 1000 clamped to 600"),
    (1.0, 10, MODERN_ASPD_BOUNDS, 150, "modern lower clamp 20"),
    (1.0, -50, MODERN_ASPD_BOUNDS, 150, "negative aspd clamped to 20"),
    (1.0, 10, LEGACY_ASPD_BOUNDS, 300, "legacy lower clamp 10 keeps 10"),
    (1.0, 5, LEGACY_ASPD_BOUNDS, 300, "legacy lower clamp 10"),
    (1.0, 1000, LEGACY_ASPD_BOUNDS, 5, "legacy upper clamp 600"),
]

BANKER_CASES = [(2.5, 2), (3.5, 4), (4.5, 4), (5.5, 6), (0.5, 0), (1.5, 2), (-2.5, -2), (-3.5, -4),
                (2.4999, 2), (2.5001, 3), (7.0, 7)]


class TestFrameMathAndRounding:
    @pytest.mark.parametrize("value,expected", BANKER_CASES)
    def test_reference_banker_round(self, value, expected):
        assert ref_banker_round(value) == expected

    def test_banker_round_differs_from_python_half_up_school_rounding(self):
        half_up = [int(Decimal(str(v)).quantize(Decimal("1"), rounding="ROUND_HALF_UP")) for v in (2.5, 4.5)]
        assert half_up == [3, 5]
        assert [ref_banker_round(v) for v in (2.5, 4.5)] == [2, 4]

    @pytest.mark.parametrize("bat,aspd,bounds,expected,note", FRAME_CASES)
    def test_reference_attack_interval_frames(self, bat, aspd, bounds, expected, note):
        assert ref_frames(bat, aspd, 30, *bounds) == expected, note

    def test_glossary_formula_matches_frame_contract(self, golden_db):
        row = golden_db.execute(
            "SELECT formula_expr FROM mechanic_glossary WHERE mechanic_code = 'FRAME_30FPS_ASPD'").fetchone()
        assert row is not None
        formula = row[0].replace(" ", "")
        assert "*30" in formula and "clamp(aspd,20,600)" in formula and "round_half_even" in formula
        banker = golden_db.execute(
            "SELECT definition_zh FROM mechanic_glossary WHERE mechanic_code = 'CALC_ROUND_HALF_EVEN'").fetchone()[0]
        assert "0.5" in banker and "偶数" in banker

    def test_modern_vs_legacy_clamp_only_diverge_below_20(self):
        for aspd in (20, 50, 100, 250, 600, 900):
            assert ref_frames(1.0, aspd, 30, *MODERN_ASPD_BOUNDS) == ref_frames(1.0, aspd, 30, *LEGACY_ASPD_BOUNDS)
        assert ref_frames(1.0, 15, 30, *MODERN_ASPD_BOUNDS) != ref_frames(1.0, 15, 30, *LEGACY_ASPD_BOUNDS)


@pytest.fixture(scope="module")
def frames_mod():
    return pytest.importorskip("pipelines.l2_assets.frames")


class TestL2FramesModuleConformance:
    """Validates pipelines.l2_assets.frames (owned by the L2 worker) against the golden reference, if present."""

    @pytest.mark.parametrize("value,expected", BANKER_CASES)
    def test_banker_round(self, frames_mod, value, expected):
        fn = getattr(frames_mod, "banker_round", None)
        if fn is None:
            pytest.skip("banker_round not implemented yet")
        assert fn(value) == expected
        assert fn(Decimal(str(value))) == expected

    @pytest.mark.parametrize("bat,aspd,bounds,expected,note", FRAME_CASES)
    def test_compute_attack_interval_frames_golden(self, frames_mod, bat, aspd, bounds, expected, note):
        fn = getattr(frames_mod, "compute_attack_interval_frames", None)
        if fn is None:
            pytest.skip("compute_attack_interval_frames not implemented yet")
        got = fn(bat, attack_speed=float(aspd), fps=30, min_aspd=bounds[0], max_aspd=bounds[1])
        assert got == expected, note

    def test_compute_attack_interval_frames_grid(self, frames_mod):
        fn = getattr(frames_mod, "compute_attack_interval_frames", None)
        if fn is None:
            pytest.skip("compute_attack_interval_frames not implemented yet")
        checked = 0
        for bat in (0.3, 0.7, 0.85, 1.0, 1.05, 1.2, 1.25, 1.3, 1.5, 1.6, 1.8, 2.0, 2.3, 2.7, 2.85, 3.5):
            for aspd in (5, 10, 15, 20, 45, 80, 100, 110, 125, 133, 160, 200, 260, 333, 450, 600, 777):
                for bounds in (MODERN_ASPD_BOUNDS, LEGACY_ASPD_BOUNDS):
                    exact = ref_exact_frames(bat, aspd, 30, *bounds)
                    frac = exact - int(exact)
                    if abs(frac - Decimal("0.5")) < Decimal("1e-6"):
                        continue  # float-vs-decimal tie ambiguity; covered by exact golden cases
                    got = fn(bat, attack_speed=float(aspd), fps=30, min_aspd=bounds[0], max_aspd=bounds[1])
                    assert got == ref_banker_round(exact), (bat, aspd, bounds)
                    checked += 1
        assert checked > 400


# ============================================================================
# Golden operators
# ============================================================================


class TestGoldenOperators:
    def test_all_seven_representative_operators_present(self, golden_db):
        ids = {r[0] for r in golden_db.execute("SELECT char_id FROM operators")}
        assert set(GOLDEN_EXPECTATIONS) <= ids
        assert len(GOLDEN_EXPECTATIONS) == 8  # 7 §7.1 slots, 塑心 & 逻各斯 share one

    @pytest.mark.parametrize("char_id", sorted(GOLDEN_EXPECTATIONS))
    def test_operator_profile_mechanics(self, golden_db, char_id):
        exp = GOLDEN_EXPECTATIONS[char_id]
        prof = _profile(golden_db, char_id)
        assert prof["name_zh"] == exp["name_zh"]
        assert len(prof["skills_summary_json"]) == 3
        assert len(prof["modules_summary_json"]) == 1
        codes = {m["mechanic_code"] for m in prof["active_mechanics_json"]}
        tags = {t for m in prof["active_mechanics_json"] for t in (m["tags"] or [])}
        assert exp["codes"] <= codes, codes
        if "any_codes" in exp:
            assert exp["any_codes"] & codes
        assert exp["tags"] <= tags, tags
        glossary = {r[0] for r in golden_db.execute("SELECT mechanic_code FROM mechanic_glossary")}
        assert {c for c in codes if c} <= glossary
        for m in prof["active_mechanics_json"]:
            assert "source_uid" not in m
            if m["source_layer"] == "L4_video":
                assert m["public_source_url"] is None

    def test_mlynar_charge_taunt_reflect(self, golden_db):
        prof = _profile(golden_db, "char_4064_mlynar")
        (charge,) = _mechanics(prof, "OVERLOAD_CHARGE")
        assert charge["structured_params"]["charge"] is True
        (taunt,) = _mechanics(prof, "TARGET_TAUNT")
        assert taunt["structured_params"]["taunt_level_delta"] == 1
        (reflect,) = _mechanics(prof, tag="反伤")
        assert reflect["structured_params"]["reflect"] is True
        assert reflect["source_layer"] == "L4_video" and reflect["verification_status"] == "verified"
        # Patched exploits are archived and must NOT surface in the active profile.
        assert not _mechanics(prof, tag="逃课")
        archived = golden_db.execute(
            "SELECT patch_status FROM entity_mechanics WHERE entity_id = 'char_4064_mlynar' AND sub_id = 'skill_3'"
        ).fetchone()
        assert archived[0] == "patched_fixed"

    def test_wisdel_summon_camouflage_ammo(self, golden_db):
        prof = _profile(golden_db, "char_1035_wisdel")
        (summon,) = _mechanics(prof, "SUMMON_INHERIT")
        sid = summon["structured_params"]["summon_id"]
        owner = golden_db.execute("SELECT owner_char_id FROM summons WHERE summon_id = ?", (sid,)).fetchone()
        assert owner is not None and owner[0] == "char_1035_wisdel"
        stealth = _mechanics(prof, "STATUS_CAMOUFLAGE") + _mechanics(prof, "STATUS_INVISIBLE")
        assert stealth
        key = golden_db.execute("SELECT state_machine_key FROM mechanic_glossary WHERE mechanic_code = ?",
                                (stealth[0]["mechanic_code"],)).fetchone()[0]
        assert key in {"CAMOUFLAGE", "INVISIBLE"}
        (ammo,) = _mechanics(prof, "AMMO_MECHANIC")
        assert ammo["structured_params"]["uses_ammo"] is True

    @pytest.mark.parametrize("char_id", ["char_245_cello", "char_4133_logos"])
    def test_necrosis_burst_thresholds(self, golden_db, char_id):
        prof = _profile(golden_db, char_id)
        (necro,) = _mechanics(prof, "ELEM_NECROSIS")
        thresholds = necro["structured_params"]["burst_threshold"]
        assert necro["structured_params"]["element_type"] == "necrosis"
        assert thresholds == NECROSIS_THRESHOLDS
        formula = golden_db.execute(
            "SELECT formula_expr FROM mechanic_glossary WHERE mechanic_code = 'ELEM_NECROSIS'").fetchone()[0]
        expr = formula.split("=", 1)[1].strip()
        for level, expected in (("NORMAL", 1000), ("ELITE", 1000), ("BOSS", 2000)):
            assert eval(expr, {"__builtins__": {}}, {"enemy_level": level}) == expected  # trusted repo glossary
            assert thresholds[level] == expected
        for enemy_id, level in golden_db.execute("SELECT enemy_id, enemy_level FROM enemies"):
            assert thresholds[level] == (2000 if level == "BOSS" else 1000), enemy_id

    def test_logos_hidden_blackboard_growth(self, golden_db):
        prof = _profile(golden_db, "char_4133_logos")
        (hidden,) = _mechanics(prof, "BLACKBOARD_HIDDEN")
        assert hidden["source_layer"] == "L1_blackboard"
        values = hidden["structured_params"]["values"]
        assert values == sorted(values) and values[0] < values[-1]

    def test_kaltsit_mon3tr_inheritance_and_priority_heal(self, golden_db):
        prof = _profile(golden_db, "char_003_kalts")
        (inherit,) = _mechanics(prof, "SUMMON_INHERIT")
        mon3tr = inherit["structured_params"]["summon_id"]
        row = golden_db.execute("SELECT owner_char_id, name_zh, raw_json FROM summons WHERE summon_id = ?",
                                (mon3tr,)).fetchone()
        assert row["owner_char_id"] == "char_003_kalts" and row["name_zh"] == "Mon3tr"
        assert json.loads(row["raw_json"])["inherit"]["atk"] is True
        (heal,) = _mechanics(prof, tag="优先治疗")
        assert heal["structured_params"]["heal_priority"] == "summon_first"
        assert heal["structured_params"]["summon_id"] == mon3tr
        assert heal["source_layer"] == "L5_manual"
        assert prof["overrides_json"][0]["patch_payload"]["heal_priority"] == "summon_first"
        bat = golden_db.execute("SELECT base_attack_time FROM frame_data WHERE entity_id = ?", (mon3tr,)).fetchone()[0]
        assert ref_frames(bat) == 38

    def test_angelina_global_weight_reduction(self, golden_db):
        prof = _profile(golden_db, "char_291_aglina")
        (weight,) = _mechanics(prof, "SHIFT_WEIGHT_FORCE")
        params = weight["structured_params"]
        assert params["scope"] == "global" and params["weight_delta"] < 0
        mass = {r[0]: r[1] for r in golden_db.execute("SELECT enemy_id, mass_level FROM enemies")}
        for enemy_id, base in mass.items():
            effective = max(0, base + params["weight_delta"])
            assert effective == base - 1  # every enemy on the map is lightened (global)
        # Shift interaction: a force-3 push now beats a mass-3 heavy defender.
        force_level = 3
        heavy = mass["enemy_golden_heavy_defender"]
        assert force_level - heavy == 0
        assert force_level - max(0, heavy + params["weight_delta"]) == 1

    def test_pozyomka_typewriter_inherits_attack_speed(self, golden_db):
        prof = _profile(golden_db, "char_4055_bgsnow")
        (inherit,) = _mechanics(prof, "SUMMON_INHERIT")
        tw = inherit["structured_params"]["summon_id"]
        assert inherit["structured_params"]["inherits_aspd"] is True and inherit["structured_params"]["inherits_atk"] is True
        assert golden_db.execute("SELECT owner_char_id FROM summons WHERE summon_id = ?", (tw,)).fetchone()[0] == "char_4055_bgsnow"
        owner_frames = {f["action_name"]: f for f in prof["frame_data_json"]}
        assert owner_frames["Attack"]["base_attack_time"] == 1.6
        tw_bat = golden_db.execute("SELECT base_attack_time FROM frame_data WHERE entity_id = ?", (tw,)).fetchone()[0]
        for owner_aspd in (100, 150, 250):
            inherited = owner_aspd  # inherits_aspd -> typewriter runs at owner's aspd
            assert ref_frames(tw_bat, inherited) == ref_frames(1.0, owner_aspd)
        assert ref_frames(tw_bat, 150) == 20 and ref_frames(1.6, 150) == 32
        assert _mechanics(prof, "FRAME_30FPS_ASPD")[0]["public_source_url"] is None

    def test_dorothy_trap_placement_and_chain_trigger(self, golden_db):
        prof = _profile(golden_db, "char_4048_doroth")
        (trap,) = _mechanics(prof, "PERSISTENT_SKILL")
        assert trap["structured_params"]["trap"] is True and trap["structured_params"]["persistent"] is True
        (chain,) = _mechanics(prof, tag="连锁")
        assert chain["structured_params"]["chain_trigger"] is True
        assert chain["structured_params"]["trap_summon_id"] == trap["structured_params"]["trap_summon_id"]
        owner = golden_db.execute("SELECT owner_char_id FROM summons WHERE summon_id = ?",
                                  (trap["structured_params"]["trap_summon_id"],)).fetchone()[0]
        assert owner == "char_4048_doroth"


# ============================================================================
# Golden stages & enemies (overwrittenData)
# ============================================================================


def _effective_immunities(row: sqlite3.Row) -> dict[str, bool]:
    base = json.loads(row["base_immunities_json"] or "{}")
    over = json.loads(row["overwritten_immunities_json"] or "{}") if row["overwritten_immunities_json"] else {}
    return {**base, **over}


def _effective_stats(row: sqlite3.Row) -> dict[str, Any]:
    levels = json.loads(row["base_levels_stats_json"] or "[]")
    base = levels[min(row["level_index"], len(levels) - 1)] if levels else {}
    over = json.loads(row["overwritten_attrs_json"]) if row["overwritten_attrs_json"] else {}
    return {**base, **over}


class TestGoldenStages:
    def test_at_least_three_high_difficulty_stages_with_overrides(self, golden_db):
        stages = {r[0] for r in golden_db.execute("SELECT DISTINCT stage_id FROM v_stage_effective_enemies")}
        assert len(stages) >= 3
        assert {s["stage_id"] for s in GOLDEN_STAGES} <= stages

    def test_stage_immunity_override_beats_global_non_immunity(self, golden_db):
        flipped = 0
        for row in golden_db.execute("SELECT * FROM v_stage_effective_enemies"):
            base = json.loads(row["base_immunities_json"])
            eff = _effective_immunities(row)
            for key, val in json.loads(row["overwritten_immunities_json"]).items():
                assert eff[key] == val
                if val is True and base.get(key) is False:
                    flipped += 1
        assert flipped >= 6

    def test_classic_frozen_pitfall_h12_4(self, golden_db):
        global_imm = json.loads(golden_db.execute(
            "SELECT immunities_json FROM enemies WHERE enemy_id = 'enemy_golden_heavy_defender'").fetchone()[0])
        assert global_imm["frozen"] is False  # handbook: not immune
        row = golden_db.execute(
            "SELECT * FROM v_stage_effective_enemies WHERE stage_id = 'golden_main_h12-4'"
            " AND enemy_id = 'enemy_golden_heavy_defender'").fetchone()
        assert _effective_immunities(row)["frozen"] is True  # in-stage: immune
        stats = _effective_stats(row)
        assert stats["maxHp"] == 30000 and stats["def"] == 1800 and stats["atk"] == 900

    def test_same_enemy_differs_per_stage(self, golden_db):
        rows = golden_db.execute(
            "SELECT * FROM v_stage_effective_enemies WHERE enemy_id = 'enemy_golden_heavy_defender' ORDER BY stage_id"
        ).fetchall()
        assert len(rows) == 2
        effs = {r["stage_id"]: (_effective_immunities(r), _effective_stats(r)) for r in rows}
        assert effs["golden_crisis_risk18"][0]["levitate"] is True and effs["golden_crisis_risk18"][0]["frozen"] is False
        assert effs["golden_main_h12-4"][0]["frozen"] is True and effs["golden_main_h12-4"][0]["levitate"] is False
        assert effs["golden_crisis_risk18"][1]["maxHp"] == 40000

    def test_stage_blackboard_override(self, golden_db):
        row = golden_db.execute(
            "SELECT * FROM v_stage_effective_enemies WHERE enemy_id = 'enemy_golden_caster_leader'").fetchone()
        assert json.loads(row["overwritten_blackboard_json"])["atk_scale"] == 1.5
        eff = _effective_immunities(row)
        assert eff["silence"] is True and eff["sleep"] is True
        assert _effective_stats(row)["magicResistance"] == 70

    def test_multiphase_boss(self, golden_db):
        rows = golden_db.execute(
            "SELECT * FROM v_stage_effective_enemies WHERE enemy_id = 'enemy_golden_multiphase_boss' ORDER BY level_index"
        ).fetchall()
        assert [r["level_index"] for r in rows] == [0, 1, 2]
        assert all(r["enemy_level"] == "BOSS" for r in rows)
        base_levels = json.loads(rows[0]["base_levels_stats_json"])
        assert len(base_levels) == 3
        hp = [_effective_stats(r)["maxHp"] for r in rows]
        assert hp == sorted(hp) and len(set(hp)) == 3
        for r, base in zip(rows, base_levels):
            assert _effective_stats(r)["maxHp"] > base["maxHp"]
            eff = _effective_immunities(r)
            assert eff["stun"] is True  # inherited baseline immunity survives
            assert eff["frozen"] is True and eff["levitate"] is True  # stage override
            assert json.loads(r["overwritten_blackboard_json"])["phase_invincible_sec"] >= 3
        assert _effective_immunities(rows[2])["sleep"] is True and "sleep" not in json.loads(rows[0]["overwritten_immunities_json"])
        mech = golden_db.execute(
            "SELECT tags_json FROM v_entity_mechanics_public WHERE entity_type = 'enemy'"
            " AND entity_id = 'enemy_golden_multiphase_boss' AND mechanic_code = 'SHIELD_BARRIER_ORDER'").fetchone()
        assert "转阶段无敌" in json.loads(mech[0])


# ============================================================================
# Dual-engine schema parity
# ============================================================================

_TABLE_RE = re.compile(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\((.*?)\n\);", re.S | re.I)
_VIEW_RE = re.compile(r"CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)", re.I)
_COL_RE = re.compile(r"^    ([a-z_][a-z0-9_]*)\s+", re.M)


def _schema(engine: str) -> tuple[dict[str, set[str]], set[str], str]:
    sql = (SCHEMAS_DIR / engine / "001_init.sql").read_text(encoding="utf-8")
    tables = {m.group(1): set(_COL_RE.findall(m.group(2))) for m in _TABLE_RE.finditer(sql)}
    views = set(_VIEW_RE.findall(sql))
    return tables, views, sql


class TestDualEngineSchemaParity:
    def test_every_sqlite_table_exists_in_postgres(self):
        sqlite_tables, _, sqlite_sql = _schema("sqlite")
        pg_tables, _, _ = _schema("postgres")
        assert "fts_search_index" in sqlite_sql and "fts_search_index" not in sqlite_tables  # fts5 virtual excluded
        assert len(sqlite_tables) >= 20
        missing = sorted(set(sqlite_tables) - set(pg_tables))
        assert missing == [], f"tables missing from postgres schema: {missing}"

    def test_table_columns_match_across_engines(self):
        sqlite_tables, _, _ = _schema("sqlite")
        pg_tables, _, _ = _schema("postgres")
        diffs = {}
        for name, cols in sqlite_tables.items():
            if name in pg_tables and cols != pg_tables[name]:
                diffs[name] = {"sqlite_only": sorted(cols - pg_tables[name]), "pg_only": sorted(pg_tables[name] - cols)}
        assert diffs == {}, diffs

    def test_sqlite_schema_matches_live_initialized_db(self, golden_db):
        sqlite_tables, sqlite_views, _ = _schema("sqlite")
        live = {r[0] for r in golden_db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert set(sqlite_tables) <= live
        live_views = {r[0] for r in golden_db.execute("SELECT name FROM sqlite_master WHERE type = 'view'")}
        assert sqlite_views == live_views

    def test_shared_public_views_exist_in_postgres(self):
        _, pg_views, _ = _schema("postgres")
        assert {"v_entity_mechanics_public", "v_stage_effective_enemies"} <= pg_views

    def test_every_sqlite_view_exists_in_postgres(self):
        _, sqlite_views, _ = _schema("sqlite")
        _, pg_views, pg_sql = _schema("postgres")
        assert sqlite_views <= pg_views, sorted(sqlite_views - pg_views)
        assert len(sqlite_views) >= 3

    def test_postgres_public_views_never_project_source_uid(self):
        _, _, pg_sql = _schema("postgres")
        for m in re.finditer(r"CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(\w+)\s+AS(.*?);", pg_sql, re.S | re.I):
            name, body = m.group(1), m.group(2)
            if name.startswith("v_"):
                assert "source_uid" not in body, f"{name} projects source_uid"


# ============================================================================
# Optional live DB regression (data/akmujica.db)
# ============================================================================


def _live_conn() -> sqlite3.Connection:
    path = Path(DEFAULT_DB_PATH)
    if not path.exists():
        pytest.skip(f"live DB not built ({path.name} absent)")
    conn = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("SELECT 1 FROM operators LIMIT 1")
    except sqlite3.Error:
        conn.close()
        pytest.skip("live DB has no operators table")
    return conn


@pytest.mark.parametrize("char_id", sorted(GOLDEN_EXPECTATIONS))
def test_live_db_golden_operator(char_id):
    conn = _live_conn()
    try:
        row = conn.execute("SELECT * FROM v_operator_effective_profile WHERE char_id = ?", (char_id,)).fetchone()
        if row is None:
            pytest.skip(f"{char_id} not yet ingested into live DB")
        assert row["name_zh"] == GOLDEN_EXPECTATIONS[char_id]["name_zh"]
        skills = json.loads(row["skills_summary_json"])
        assert isinstance(skills, list) and len(skills) >= 1
        assert all(s["skill_id"] for s in skills)
        mechs = json.loads(row["active_mechanics_json"])
        glossary = {r[0] for r in conn.execute("SELECT mechanic_code FROM mechanic_glossary")}
        for m in mechs:
            assert "source_uid" not in m
            if m.get("mechanic_code"):
                assert m["mechanic_code"] in glossary
            if m.get("source_layer") == "L4_video":
                assert m.get("public_source_url") is None
    finally:
        conn.close()


def test_live_db_public_views_privacy():
    conn = _live_conn()
    try:
        for view in ("v_entity_mechanics_public", "v_operator_effective_profile", "v_stage_effective_enemies"):
            cols = [r[1] for r in conn.execute(f"PRAGMA table_info({view})")]
            assert cols and "source_uid" not in cols
        leaked = conn.execute(
            "SELECT COUNT(*) FROM v_entity_mechanics_public WHERE source_layer = 'L4_video' AND public_source_url IS NOT NULL"
        ).fetchone()[0]
        assert leaked == 0
    finally:
        conn.close()


def test_golden_operator_fixture_covers_expectations():
    assert {o["char_id"] for o in GOLDEN_OPERATORS} == set(GOLDEN_EXPECTATIONS)
    assert {o["char_id"]: o["name_zh"] for o in GOLDEN_OPERATORS} == {k: v["name_zh"] for k, v in GOLDEN_EXPECTATIONS.items()}
