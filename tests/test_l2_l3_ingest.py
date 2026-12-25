"""Offline tests for L2 assets (frames / Spine / prefab) and L3 wiki + Penguin ingestion.

Zero live network: every HTTP interaction goes through ``httpx.MockTransport``; clocks/sleepers are fake.
"""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from akmujica.config import load_upstreams
from akmujica.db import connect_db, create_snapshot, init_db, record_raw_document
from akmujica.hashing import canonical_json, make_frame_id
from akmujica.models import FrameDataRecord
from pipelines.l2_assets.frames import (
    banker_round,
    compute_aspd_breakpoints,
    compute_attack_interval_frames,
    compute_attacks_per_second,
    upsert_frame_data,
)
from pipelines.l2_assets.prefab_parser import (
    classify_formula_item,
    extract_prefab_combat_params,
    extract_spine_events,
    ingest_l2_asset_bundle,
)
from pipelines.l3_wiki.client import (
    PRTS_SOURCE_TYPE,
    TERRA_SOURCE_TYPE,
    MediaWikiClient,
    MediaWikiError,
    RateLimiter,
    archive_revisions,
    sync_recent_changes,
)
from pipelines.l3_wiki.penguin_client import PenguinStatsClient, compute_sanity_cost, sync_drop_rates
from pipelines.l3_wiki.prts_parser import (
    apply_extraction_rules,
    context_from_heading,
    load_prts_rules,
    parse_prts_wikitext,
    reparse_raw_prts_documents,
    write_prts_result,
)
from pipelines.l3_wiki.terra_parser import (
    extract_terra_aliases,
    parse_terra_wikitext,
    reparse_raw_terra_documents,
    write_terra_result,
)

SNAPSHOT = "cn-test-snapshot"
UA = load_upstreams()["project"]["user_agent"]


# ---------------------------------------------------------------------------
# Fixtures & helpers
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _block_live_network(monkeypatch):
    """Guarantee zero live HTTP: the real httpx transport raises if anything bypasses MockTransport."""

    def _deny(self, request):  # pragma: no cover - only hit on a test bug
        raise AssertionError(f"live network call attempted: {request.url}")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", _deny)


@pytest.fixture()
def conn(tmp_path: Path):
    db_path = tmp_path / "akmujica_test.db"
    init_db(db_path)
    c = connect_db(db_path)
    create_snapshot(c, server="CN", game_data_version="24-12-01-test", snapshot_id=SNAPSHOT)
    c.commit()
    yield c
    c.close()


@pytest.fixture()
def bare_conn(tmp_path: Path):
    """DB without glossary seed (FK resilience)."""
    db_path = tmp_path / "akmujica_bare.db"
    init_db(db_path, seed_glossary=False)
    c = connect_db(db_path)
    create_snapshot(c, server="CN", snapshot_id=SNAPSHOT)
    yield c
    c.close()


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(round(seconds, 6))
        self.now += seconds


def make_client(handler, clock: FakeClock | None = None, **kwargs) -> MediaWikiClient:
    clock = clock or FakeClock()
    kwargs.setdefault("page_url_template", "https://prts.wiki/w/{title}")
    kwargs.setdefault("license", "CC BY-NC-SA 4.0")
    return MediaWikiClient(
        "https://prts.wiki/api.php",
        transport=httpx.MockTransport(handler),
        clock=clock.clock,
        sleeper=clock.sleep,
        user_agent=UA,
        **kwargs,
    )


def qs(request: httpx.Request) -> dict[str, str]:
    return {k: v[0] for k, v in parse_qs(urlparse(str(request.url)).query).items()}


def insert_operator(conn, char_id: str, name_zh: str, name_en: str | None = None, bat: float | None = None) -> None:
    conn.execute(
        """INSERT INTO operators (char_id, name_zh, name_en, profession, sub_profession_id, rarity, position,
                                  raw_json, content_hash, updated_snapshot_id)
           VALUES (?, ?, ?, 'WARRIOR', 'tank', 5, 'MELEE', '{}', 'h', ?)""",
        (char_id, name_zh, name_en, SNAPSHOT),
    )
    if bat is not None:
        keyframes = [{"level": 1, "data": {"atk": 500, "baseAttackTime": bat}}]
        conn.execute(
            "INSERT INTO operator_phases (char_id, phase_index, attributes_keyframes_json) VALUES (?, 2, ?)",
            (char_id, json.dumps(keyframes)),
        )


def mech_rows(conn, layer: str, entity_id: str | None = None):
    sql = "SELECT * FROM entity_mechanics WHERE source_layer = ?"
    args: list = [layer]
    if entity_id:
        sql += " AND entity_id = ?"
        args.append(entity_id)
    return conn.execute(sql + " ORDER BY mech_id", args).fetchall()


# ---------------------------------------------------------------------------
# L2 frames
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "value,expected",
    [
        (0.5, 0), (1.5, 2), (2.5, 2), (3.5, 4), (4.5, 4), (5.5, 6), (-2.5, -2), (-3.5, -4),
        (2.4999, 2), (2.5000001, 3), (Decimal("31.5"), 32), (Decimal("34.5"), 34), (7, 7),
    ],
)
def test_banker_round_matches_dotnet(value, expected):
    assert banker_round(value) == expected


def test_banker_round_rejects_non_finite():
    with pytest.raises(ValueError):
        banker_round(float("nan"))
    with pytest.raises(ValueError):
        banker_round(float("inf"))


@pytest.mark.parametrize(
    "bat,aspd,min_aspd,expected",
    [
        (1.0, 100, 20, 30),
        (1.05, 100, 20, 32),   # 31.5 -> 32 (even)
        (1.15, 100, 20, 34),   # 34.5 -> 34 (even)
        (1.25, 100, 20, 38),   # 37.5 -> 38
        (0.85, 100, 20, 26),   # 25.5 -> 26
        (1.6, 130, 20, 37),    # 36.92 -> 37
        (1.0, 80, 20, 38),     # 37.5 -> 38
        (1.0, 1000, 20, 5),    # clamped to 600
        (1.0, 5, 20, 150),     # modern clamp 20
        (1.0, 5, 10, 300),     # legacy clamp 10
        (1.0, 15, 10, 200),    # legacy keeps 15
        (1.0, 15, 20, 150),    # modern clamps 15 -> 20
    ],
)
def test_attack_interval_frames(bat, aspd, min_aspd, expected):
    assert compute_attack_interval_frames(bat, aspd, min_aspd=min_aspd) == expected


def test_attack_interval_validation():
    with pytest.raises(ValueError):
        compute_attack_interval_frames(0, 100)
    with pytest.raises(ValueError):
        compute_attack_interval_frames(1.0, 100, min_aspd=700, max_aspd=600)
    with pytest.raises(ValueError):
        compute_attack_interval_frames(1.0, 100, fps=0)


def test_attacks_per_second():
    assert compute_attacks_per_second(1.0) == pytest.approx(1.0)
    assert compute_attacks_per_second(1.05) == pytest.approx(30 / 32)
    assert compute_attacks_per_second(1.0, 600) == pytest.approx(6.0)


def test_aspd_breakpoints_cover_range_contiguously():
    bands = compute_aspd_breakpoints(1.0)
    assert bands[0]["attack_speed_min"] == 20 and bands[0]["frames"] == 150
    assert bands[-1]["attack_speed_max"] == 600 and bands[-1]["frames"] == 5
    for prev, cur in zip(bands, bands[1:]):
        assert cur["attack_speed_min"] == prev["attack_speed_max"] + 1
        assert cur["frames"] < prev["frames"]
    for band in bands:
        for aspd in (band["attack_speed_min"], band["attack_speed_max"]):
            assert compute_attack_interval_frames(1.0, aspd) == band["frames"]
        assert band["attacks_per_second"] == pytest.approx(30 / band["frames"])
    band30 = next(b for b in bands if b["frames"] == 30)
    assert (band30["attack_speed_min"], band30["attack_speed_max"]) == (99, 101)
    legacy = compute_aspd_breakpoints(1.0, min_aspd=10)
    assert legacy[0] == {**legacy[0], "attack_speed_min": 10, "frames": 300}


def test_upsert_frame_data_idempotent(conn):
    rec = FrameDataRecord(
        frame_id=make_frame_id("operator", "char_x", "Attack", "L2_prefab"),
        entity_type="operator", entity_id="char_x", action_name="Attack", base_attack_time=1.2,
        attack_frame=10, backswing_frames=16, total_frames=26, projectile_speed=12.0,
        source_layer="L2_prefab", source_ref="a.json#Attack", verified_version="v1",
    )
    fid = upsert_frame_data(conn, rec)
    fid2 = upsert_frame_data(conn, rec.model_copy(update={"projectile_speed": None, "attack_frame": 11}))
    assert fid == fid2
    rows = conn.execute("SELECT * FROM frame_data").fetchall()
    assert len(rows) == 1
    assert rows[0]["attack_frame"] == 11 and rows[0]["projectile_speed"] == 12.0


# ---------------------------------------------------------------------------
# L2 Spine / prefab
# ---------------------------------------------------------------------------

SPINE = {
    "skeleton": {"spine": "3.8.99", "fps": 60},
    "events": {"OnAttack": {}},
    "animations": {
        "Attack": {
            "bones": {"root": {"rotate": [{"time": 0}, {"time": 0.4}, {"time": 0.8667}]}},
            "events": [{"time": 0.3333, "name": "OnAttack"}],
        },
        "Idle": {"bones": {"root": {"translate": [{"time": 0}, {"time": 1.0}]}}},
        "Skill_Loop": {
            "slots": {"weapon": {"attachment": [{"time": 0.1, "name": "w"}]}},
            "deform": {"default": {"weapon": {"w": [{"vertices": [0, 1]}, {"time": 1.0}]}}},
            "events": [{"time": 0.5, "name": "OnAttack"}, {"time": 0.2, "name": "onattack"}, {"time": 0.3, "name": "Sound"}],
        },
    },
}


def test_extract_spine_events():
    ev = extract_spine_events(SPINE)
    attack = ev["animations"]["Attack"]
    assert attack["attack_frame"] == 10 and attack["total_frames"] == 26 and attack["backswing_frames"] == 16
    loop = ev["animations"]["Skill_Loop"]
    assert loop["trigger_frames"] == [6, 15] and loop["total_frames"] == 30 and loop["backswing_frames"] == 15
    idle = ev["animations"]["Idle"]
    assert idle["attack_frame"] is None and idle["total_frames"] == 30
    assert ev["primary_action"] == "Attack"
    assert (ev["attack_frame"], ev["backswing_frames"], ev["total_frames"]) == (10, 16, 26)
    assert extract_spine_events({})["primary_action"] is None


PREFAB = {
    "m_Name": "char_test",
    "m_Components": [
        {"m_Script": "CharacterBattle", "_targetSelectType": "TAUNT_FIRST", "attackRange": 3},
        {"m_Script": "BulletEmitter", "bullet": {"m_speed": 12.5}},
        {"m_Script": "Explosion", "explosion": {"radius": 1.1}},
        {
            "m_Script": "BuffAttacher",
            "_buffs": [
                {"buffKey": "atk_up_s2", "skillIndex": 1, "modifiers": [{"formulaItem": "MULTIPLIER", "value": 0.5}],
                 "silenceable": 0, "keepAfterRetreat": True},
                {"buffKey": "dmg_scale", "formulaItem": "FINAL_SCALER", "value": 1.3, "isSilenceable": True},
                {"buffKey": "plain_add", "formulaItem": "ADDITION"},
            ],
        },
    ],
}


def test_extract_prefab_combat_params():
    p = extract_prefab_combat_params(PREFAB)
    assert p["projectile_speed"] == 12.5
    assert p["splash_radius"] == 1.1
    assert p["targeting_priority"] == "TAUNT_FIRST"
    nodes = {n["buff_key"]: n for n in p["buff_nodes"]}
    assert set(nodes) == {"atk_up_s2", "dmg_scale", "plain_add"}
    assert nodes["atk_up_s2"]["direct_mul"] and not nodes["atk_up_s2"]["final_mul"]
    assert nodes["atk_up_s2"]["silenceable"] is False and nodes["atk_up_s2"]["persistent"] is True
    assert nodes["dmg_scale"]["final_mul"] and nodes["dmg_scale"]["silenceable"] is True
    assert nodes["plain_add"]["calc_types"] == ["additive"]
    assert classify_formula_item("FINAL_ADDITION") == "final_add"
    assert extract_prefab_combat_params({"bulletSpeed": "7"})["projectile_speed"] == 7.0


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def test_ingest_l2_asset_bundle(conn, tmp_path):
    insert_operator(conn, "char_test", "测试干员", bat=1.2)
    assets = tmp_path / "assets"
    _write_json(assets / "operator" / "char_test" / "char_test.skel.json", SPINE)
    _write_json(assets / "operator" / "char_test" / "char_test.prefab.json", PREFAB)
    _write_json(assets / "enemy_1007_slime" / "enemy.skel.json", {"animations": {"Attack": {"events": [{"time": 0.5, "name": "OnAttack"}], "bones": {"b": {"rotate": [{"time": 1.2}]}}}}})
    _write_json(assets / "enemy_1007_slime" / "meta.json", {"base_attack_time": 1.7})
    _write_json(assets / "operator" / "char_other" / "x.prefab.json", PREFAB)

    stats = ingest_l2_asset_bundle(conn, assets, SNAPSHOT, target_entity_ids={"char_test", "enemy_1007_slime"})
    assert sorted(stats["entities"]) == ["char_test", "enemy_1007_slime"]
    assert stats["errors"] == []

    rows = {(r["entity_id"], r["action_name"]): r for r in conn.execute("SELECT * FROM frame_data")}
    assert ("char_other", "Attack") not in rows
    atk = rows[("char_test", "Attack")]
    assert (atk["attack_frame"], atk["backswing_frames"], atk["total_frames"]) == (10, 16, 26)
    assert atk["base_attack_time"] == 1.2 and atk["projectile_speed"] == 12.5 and atk["splash_radius"] == 1.1
    assert atk["source_layer"] == "L2_prefab" and atk["verified_version"] == "24-12-01-test"
    assert ("char_test", "Skill_Loop") in rows and ("char_test", "Idle") not in rows
    slime = rows[("enemy_1007_slime", "Attack")]
    assert slime["entity_type"] == "enemy" and slime["attack_frame"] == 15 and slime["base_attack_time"] == 1.7

    mechs = mech_rows(conn, "L2_prefab", "char_test")
    by_code = {}
    for r in mechs:
        by_code.setdefault(r["mechanic_code"], []).append(r)
    assert {"CALC_DIRECT_MUL", "CALC_FINAL_MUL", "TARGET_TAUNT"} <= set(by_code)
    s2 = by_code["CALC_DIRECT_MUL"][0]
    assert s2["sub_id"] == "skill_2"
    assert set(json.loads(s2["tags_json"])) == {"直接乘算", "不可沉默", "脱手"}
    assert all(r["verification_status"] == "auto_parsed" for r in mechs)
    raw_count = conn.execute("SELECT COUNT(*) FROM raw_documents WHERE source_type='l2_asset'").fetchone()[0]
    assert raw_count == 3

    before = (conn.execute("SELECT COUNT(*) FROM frame_data").fetchone()[0], len(mech_rows(conn, "L2_prefab")))
    again = ingest_l2_asset_bundle(conn, assets, SNAPSHOT, target_entity_ids={"char_test", "enemy_1007_slime"})
    after = (conn.execute("SELECT COUNT(*) FROM frame_data").fetchone()[0], len(mech_rows(conn, "L2_prefab")))
    assert before == after and again["frame_records"] == stats["frame_records"]


# ---------------------------------------------------------------------------
# L3 MediaWiki client
# ---------------------------------------------------------------------------


def test_rate_limit_user_agent_and_format():
    seen: list[httpx.Request] = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={"query": {}})

    clock = FakeClock()
    client = make_client(handler, clock)
    for _ in range(3):
        client.request({"action": "query", "meta": "siteinfo"})
    assert len(seen) == 3
    assert clock.sleeps == [1.0, 1.0]
    assert all(r.headers["User-Agent"] == UA for r in seen)
    q = qs(seen[0])
    assert q["format"] == "json" and q["formatversion"] == "2" and q["maxlag"] == "5"
    assert client.max_concurrency == 1


def test_rate_limiter_no_sleep_when_enough_time_passed():
    clock = FakeClock()
    rl = RateLimiter(1.0, clock=clock.clock, sleeper=clock.sleep)
    rl.wait()
    clock.now += 5
    rl.wait()
    clock.now += 0.25
    rl.wait()
    assert clock.sleeps == [0.75]


def test_rate_limit_above_one_rps_is_rejected():
    with pytest.raises(ValueError):
        MediaWikiClient("https://prts.wiki/api.php", rate_limit_rps=2.0, transport=httpx.MockTransport(lambda r: httpx.Response(200)))


def test_backoff_on_429_and_5xx_with_retry_after():
    responses = [
        httpx.Response(429, headers={"Retry-After": "7"}),
        httpx.Response(503),
        httpx.Response(200, json={"ok": True}),
    ]

    def handler(request):
        return responses.pop(0)

    clock = FakeClock()
    client = make_client(handler, clock)
    assert client.request({"action": "query"}) == {"ok": True}
    # backoff sleeps: max(1.5, Retry-After 7) then 3.0; rate limiter needs no extra sleep after long backoffs
    assert clock.sleeps == [7.0, 3.0]
    assert client.retry_count == 2 and client.request_count == 3


def test_maxlag_api_error_is_retried_and_other_errors_raise():
    responses = [
        httpx.Response(200, json={"error": {"code": "maxlag", "info": "lagged"}}),
        httpx.Response(200, json={"query": {"x": 1}}),
    ]
    client = make_client(lambda r: responses.pop(0))
    assert client.request({"action": "query"}) == {"query": {"x": 1}}

    bad = make_client(lambda r: httpx.Response(200, json={"error": {"code": "badvalue", "info": "nope"}}))
    with pytest.raises(MediaWikiError, match="badvalue"):
        bad.request({"action": "query"})

    calls = []

    def not_found(request):
        calls.append(1)
        return httpx.Response(404, text="missing")

    with pytest.raises(MediaWikiError, match="HTTP 404"):
        make_client(not_found).request({"action": "query"})
    assert len(calls) == 1


def test_retries_exhausted_raise():
    clock = FakeClock()
    client = make_client(lambda r: httpx.Response(500), clock, retry_attempts=3, backoff_base_sec=1.5)
    with pytest.raises(MediaWikiError, match="giving up after 3"):
        client.request({"action": "query"})
    assert clock.sleeps == [1.5, 3.0]


def test_transport_error_is_retried():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        if state["n"] == 1:
            raise httpx.ConnectError("boom", request=request)
        return httpx.Response(200, json={"ok": 1})

    assert make_client(handler).request({"action": "query"}) == {"ok": 1}


def test_for_site_reads_upstreams_config():
    client = MediaWikiClient.for_site("terra", transport=httpx.MockTransport(lambda r: httpx.Response(200, json={})))
    assert client.api_url == "https://arknights.wiki.gg/api.php"
    assert client.source_type == TERRA_SOURCE_TYPE and client.user_agent == UA
    assert client.rate_limiter.min_interval == 1.0
    assert client.page_url("Exusiai the New Covenant") == "https://arknights.wiki.gg/wiki/Exusiai_the_New_Covenant"
    prts = MediaWikiClient.for_site("prts", transport=httpx.MockTransport(lambda r: httpx.Response(200, json={})))
    assert prts.source_type == PRTS_SOURCE_TYPE and prts.license == "CC BY-NC-SA 4.0"


def _rc(rcid: int, ts: str, title: str) -> dict:
    return {"type": "edit", "ns": 0, "title": title, "rcid": rcid, "revid": rcid * 10, "timestamp": ts}


def test_fetch_recent_changes_pagination_and_cursor():
    seen = []

    def handler(request):
        q = qs(request)
        seen.append(q)
        assert q["list"] == "recentchanges" and q["rcdir"] == "newer" and q["rcnamespace"] == "0|828"
        if "rccontinue" not in q:
            return httpx.Response(200, json={
                "continue": {"rccontinue": "20241201000002|3", "continue": "-||"},
                "query": {"recentchanges": [_rc(1, "2024-12-01T00:00:00Z", "旧页面"), _rc(2, "2024-12-01T00:00:01Z", "玛恩纳")]},
            })
        return httpx.Response(200, json={"query": {"recentchanges": [_rc(3, "2024-12-01T00:00:02Z", "维什戴尔")]}})

    client = make_client(handler)
    changes, cursor = client.fetch_recent_changes("2024-12-01T00:00:00Z|1", namespaces=[0, 828], limit=2)
    assert [c["rcid"] for c in changes] == [2, 3]
    assert cursor == "2024-12-01T00:00:02Z|3"
    assert seen[0]["rcstart"] == "2024-12-01T00:00:00Z" and seen[1]["rccontinue"] == "20241201000002|3"
    assert seen[1]["continue"] == "-||"

    empty = make_client(lambda r: httpx.Response(200, json={"query": {"recentchanges": []}}))
    assert empty.fetch_recent_changes("2024-12-02T00:00:00Z|9") == ([], "2024-12-02T00:00:00Z|9")


def _revisions_payload(pages):
    return {"query": {"pages": pages}}


def test_fetch_page_revisions_and_archive(conn):
    def handler(request):
        q = qs(request)
        assert q["prop"] == "revisions" and q["rvslots"] == "main"
        return httpx.Response(200, json=_revisions_payload([
            {"pageid": 1, "ns": 0, "title": "玛恩纳", "revisions": [
                {"revid": 101, "parentid": 100, "timestamp": "2024-12-01T00:00:00Z", "sha1": "abc",
                 "slots": {"main": {"contentmodel": "wikitext", "content": "※测试"}}}]},
            {"ns": 0, "title": "不存在", "missing": True},
        ]))

    client = make_client(handler)
    revs = client.fetch_page_revisions(["玛恩纳", "不存在", "玛恩纳"])
    assert len(revs) == 1
    assert revs[0]["content"] == "※测试" and revs[0]["source_url"] == "https://prts.wiki/w/玛恩纳"
    ids = archive_revisions(conn, SNAPSHOT, PRTS_SOURCE_TYPE, revs)
    ids2 = archive_revisions(conn, SNAPSHOT, PRTS_SOURCE_TYPE, revs)
    assert ids == ids2 and len(ids) == 1
    row = conn.execute("SELECT * FROM raw_documents WHERE source_type = ?", (PRTS_SOURCE_TYPE,)).fetchone()
    assert row["source_key"] == "玛恩纳" and row["rev_id"] == "101"
    payload = json.loads(row["raw_payload"])
    assert payload["content"] == "※测试" and payload["license"] == "CC BY-NC-SA 4.0"
    assert conn.execute("SELECT COUNT(*) FROM raw_documents").fetchone()[0] == 1


def test_fetch_page_revisions_formatversion1_and_continue():
    calls = []

    def handler(request):
        q = qs(request)
        calls.append(q)
        if "rvcontinue" not in q:
            return httpx.Response(200, json={"continue": {"rvcontinue": "2|5", "continue": "||"}, "query": {"pages": {
                "1": {"pageid": 1, "ns": 0, "title": "A", "revisions": [{"revid": 5, "*": "aaa"}]}}}})
        return httpx.Response(200, json={"query": {"pages": {
            "2": {"pageid": 2, "ns": 0, "title": "B", "revisions": [{"revid": 6, "content": "bbb"}]}}}})

    revs = make_client(handler).fetch_page_revisions(["A", "B"])
    assert [(r["title"], r["content"]) for r in revs] == [("A", "aaa"), ("B", "bbb")]
    assert calls[0]["titles"] == "A|B" and len(calls) == 2


def test_ask_smw_offset_pagination():
    def handler(request):
        q = qs(request)
        assert q["action"] == "ask"
        if "offset=2" in q["query"]:
            return httpx.Response(200, json={"query": {"results": {"C": {"printouts": {"职业": ["术师"]}}}}})
        return httpx.Response(200, json={
            "query-continue-offset": 2,
            "query": {"results": {"A": {"printouts": {"职业": ["近卫"]}}, "B": {"printouts": {"职业": ["重装"]}}}},
        })

    res = make_client(handler).ask_smw("[[分类:干员]]|?职业|limit=2")
    assert [r["title"] for r in res] == ["A", "B", "C"]
    assert res[2]["printouts"]["职业"] == ["术师"]


def test_query_cargo_offset_pagination():
    offsets = []

    def handler(request):
        q = qs(request)
        assert q["action"] == "cargoquery" and q["tables"] == "operators" and q["fields"] == "name,rarity"
        offsets.append(int(q["offset"]))
        rows = [{"title": {"name": f"Op{i}", "rarity": "6"}} for i in range(int(q["offset"]), min(int(q["offset"]) + 2, 5))]
        return httpx.Response(200, json={"cargoquery": rows})

    client = make_client(handler, page_url_template="https://arknights.wiki.gg/wiki/{title}")
    rows = client.query_cargo(["operators"], ["name", "rarity"], where="rarity=6", limit=2)
    assert [r["name"] for r in rows] == [f"Op{i}" for i in range(5)]
    assert offsets == [0, 2, 4]
    assert len(client.query_cargo("operators", "name,rarity", limit=2, max_rows=3)) == 3


def test_sync_recent_changes_end_to_end(conn):
    def handler(request):
        q = qs(request)
        if q.get("list") == "recentchanges":
            return httpx.Response(200, json={"query": {"recentchanges": [_rc(7, "2024-12-03T00:00:00Z", "玛恩纳")]}})
        return httpx.Response(200, json=_revisions_payload([
            {"pageid": 1, "ns": 0, "title": "玛恩纳", "revisions": [{"revid": 701, "slots": {"main": {"content": "x"}}}]}]))

    out = sync_recent_changes(conn, make_client(handler), SNAPSHOT, None)
    assert out["archived"] == 1 and out["next_cursor"] == "2024-12-03T00:00:00Z|7" and out["titles"] == ["玛恩纳"]


# ---------------------------------------------------------------------------
# PRTS parser
# ---------------------------------------------------------------------------

PRTS_PAGE = """{{干员信息|名称=测试干员}}
==技能==
{{技能
|技能名=冲锋号令
|描述=攻击力提升<ref>此效果为{{术语|直接乘算}}</ref>
|备注=※技能期间无法被沉默
※该技能的攻击力提升为最终乘算
}}
{{技能类型|不可沉默|可主动关闭}}
※技能开启后锁面板
{{技能
|技能名=剑雨
|描述=使敌人{{异常效果|晕眩}}，并附带{{异常效果|浮空}}
}}
* ※ 撤退后仍会持续造成伤害<ref name="a"/>
{{技能
|序号=3
|技能名=终章
|描述=[[弹药|弹药]]类技能
}}
※该技能存在bug，可卡住敌人
==天赋==
{{天赋|天赋名=坚守|描述=xx}}
※第一天赋效果容易成为敌人的攻击目标
===第二天赋===
※天赋效果与{{术语|召唤物}}共享
==模组==
{{干员模组|类型=GUA-X|描述=xx<br>※模组效果可沉默}}
===模组Y===
※Y模组提供重量提升
==注释与链接==
<references>
<ref name="a">脚注A：该伤害不受沉默影响</ref>
</references>
"""


def test_context_from_heading():
    assert context_from_heading("技能2") == "skill_2"
    assert context_from_heading("第三技能") == "skill_3"
    assert context_from_heading("第二天赋") == "talent_2"
    assert context_from_heading("模组Y") == "module_y"
    assert context_from_heading("GUA-X") == "module_x"
    assert context_from_heading("第二阶段") == "phase_2"
    assert context_from_heading("注释与链接") is None


def test_parse_prts_mounts_notes_to_exact_context():
    r = parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 555)
    mounted = {(n.sub_id, n.kind, n.text) for n in r.notes}
    expected = {
        ("skill_1", "footnote", "此效果为直接乘算"),
        ("skill_1", "note", "技能期间无法被沉默"),
        ("skill_1", "note", "该技能的攻击力提升为最终乘算"),
        ("skill_1", "note", "技能开启后锁面板"),
        ("skill_2", "note", "撤退后仍会持续造成伤害"),
        ("skill_2", "footnote", "脚注A：该伤害不受沉默影响"),
        ("skill_3", "note", "该技能存在bug，可卡住敌人"),
        ("talent_1", "note", "第一天赋效果容易成为敌人的攻击目标"),
        ("talent_2", "note", "天赋效果与召唤物共享"),
        ("module_x", "note", "模组效果可沉默"),
        ("module_y", "note", "Y模组提供重量提升"),
    }
    assert mounted == expected
    assert [s["sub_id"] for s in r.skills] == ["skill_1", "skill_2", "skill_3"]
    assert r.skills[0]["params"]["技能名"] == "冲锋号令"
    assert r.skills[1]["params"]["描述"] == "使敌人晕眩，并附带浮空"
    assert r.modules[0]["sub_id"] == "module_x" and r.talents[0]["sub_id"] == "talent_1"
    assert {(t["sub_id"], t["tag"]) for t in r.skill_type_tags} == {("skill_1", "不可沉默"), ("skill_1", "可主动关闭")}
    assert {(s["sub_id"], s["status"]) for s in r.statuses} == {("skill_2", "晕眩"), ("skill_2", "浮空")}
    assert r.source_url == "https://prts.wiki/w/测试干员" and r.rev_id == "555"


def test_parse_prts_mechanic_codes_tags_params():
    r = parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 555)
    by_summary = {m.summary_zh: m for m in r.mechanics}
    silence = by_summary["技能期间无法被沉默"]
    assert silence.mechanic_code == "STATUS_SILENCE" and silence.tags == ["不可沉默"]
    assert silence.structured_params["silenceable"] is False
    assert by_summary["该技能的攻击力提升为最终乘算"].mechanic_code == "CALC_FINAL_MUL"
    assert by_summary["此效果为直接乘算"].structured_params["note_type"] == "footnote"
    assert by_summary["技能开启后锁面板"].structured_params["snapshot"] is True
    assert by_summary["撤退后仍会持续造成伤害"].mechanic_code == "PERSISTENT_SKILL"
    assert by_summary["该技能存在bug，可卡住敌人"].mechanic_kind == "exploit_bug"
    assert by_summary["第一天赋效果容易成为敌人的攻击目标"].mechanic_code == "TARGET_TAUNT"
    assert by_summary["Y模组提供重量提升"].mechanic_code == "SHIFT_WEIGHT_FORCE"
    stun = by_summary["涉及异常效果：晕眩"]
    assert stun.mechanic_code == "STATUS_STUN" and stun.structured_params["state_machine_key"] == "STUN"
    manual = by_summary["技能类型标签：可主动关闭"]
    assert manual.mechanic_code == "AMMO_MECHANIC" and manual.structured_params["manual_stop"] is True
    for m in r.mechanics:
        assert m.source_layer == "L3_prts" and m.verification_status == "auto_parsed"
        assert m.source_url and m.source_revid == "555"
        assert m.structured_params["license"] == "CC BY-NC-SA 4.0"


def test_extraction_rule_containment():
    rules = load_prts_rules().patterns
    res = apply_extraction_rules("该天赋不可沉默", rules)
    assert res["tags"] == ["不可沉默"] and res["params"]["silenceable"] is False
    res2 = apply_extraction_rules("该天赋可以被沉默，且为直接乘算", rules)
    assert res2["params"]["silenceable"] is True and res2["mechanic_code"] == "CALC_DIRECT_MUL"
    assert set(res2["matched_codes"]) == {"CALC_DIRECT_MUL", "STATUS_SILENCE"}
    assert apply_extraction_rules("普通描述", rules)["mechanic_code"] is None


def test_write_prts_idempotent_and_compliant(conn):
    r = parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 555)
    out = write_prts_result(conn, r)
    assert out["written"] == len(r.mechanics) and out["deprecated"] == 0
    snapshot1 = [tuple(row) for row in mech_rows(conn, "L3_prts")]
    out2 = write_prts_result(conn, parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 555))
    snapshot2 = [tuple(row) for row in mech_rows(conn, "L3_prts")]
    assert snapshot1 == snapshot2 and out2["deprecated"] == 0
    rows = mech_rows(conn, "L3_prts")
    assert len(rows) == len(r.mechanics)
    assert all(row["source_url"] == "https://prts.wiki/w/测试干员" and row["source_revid"] == "555" for row in rows)
    assert all(row["verification_status"] == "auto_parsed" and row["patch_status"] == "active" for row in rows)
    pub = conn.execute("SELECT COUNT(*) FROM v_entity_mechanics_public WHERE public_source_url IS NOT NULL AND source_layer='L3_prts'").fetchone()[0]
    assert pub == len(rows)


def test_prts_stale_deprecation_and_verified_preserved(conn):
    write_prts_result(conn, parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 555))
    verified_id = next(r["mech_id"] for r in mech_rows(conn, "L3_prts") if r["summary_zh"] == "技能开启后锁面板")
    conn.execute("UPDATE entity_mechanics SET verification_status='verified' WHERE mech_id=?", (verified_id,))

    new_page = PRTS_PAGE.replace("※该技能的攻击力提升为最终乘算\n", "").replace("※技能开启后锁面板\n", "")
    out = write_prts_result(conn, parse_prts_wikitext(new_page, "operator", "char_test", "测试干员", 556))
    assert out["deprecated"] == 1
    status = {r["summary_zh"]: (r["patch_status"], r["verification_status"], r["source_revid"]) for r in mech_rows(conn, "L3_prts")}
    assert status["该技能的攻击力提升为最终乘算"] == ("deprecated", "auto_parsed", "555")
    assert status["技能开启后锁面板"] == ("active", "verified", "555")  # human-reviewed row is never auto-deprecated
    assert status["技能期间无法被沉默"] == ("active", "auto_parsed", "556")

    write_prts_result(conn, parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 557))
    status = {r["summary_zh"]: (r["patch_status"], r["verification_status"]) for r in mech_rows(conn, "L3_prts")}
    assert status["该技能的攻击力提升为最终乘算"] == ("active", "auto_parsed")
    assert status["技能开启后锁面板"] == ("active", "verified")


ENEMY_PAGE = """{{敌人信息|名称=测试Boss|级别=领袖}}
※该敌人免疫{{异常效果|沉睡}}
==第一阶段==
※第一阶段受到的伤害降低
==第二阶段==
※转阶段无敌，持续5秒<ref>来自实测</ref>
"""


def test_parse_enemy_phase_contexts():
    r = parse_prts_wikitext(ENEMY_PAGE, "enemy", "enemy_test_boss", "测试Boss", 9)
    mounted = {(n.sub_id, n.text) for n in r.notes}
    assert ("general", "该敌人免疫沉睡") in mounted
    assert ("phase_1", "第一阶段受到的伤害降低") in mounted
    assert ("phase_2", "转阶段无敌，持续5秒") in mounted and ("phase_2", "来自实测") in mounted
    assert r.enemy_info[0]["params"]["级别"] == "领袖"
    assert {(s["sub_id"], s["status"]) for s in r.statuses} == {("general", "沉睡")}
    inv = next(m for m in r.mechanics if m.summary_zh == "转阶段无敌，持续5秒")
    assert inv.mechanic_code == "SHIELD_BARRIER_ORDER" and inv.entity_type == "enemy"


def test_unknown_mechanic_code_respects_fk(bare_conn):
    r = parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 1)
    write_prts_result(bare_conn, r)
    rows = mech_rows(bare_conn, "L3_prts")
    assert rows and all(row["mechanic_code"] is None for row in rows)
    silence = next(row for row in rows if row["summary_zh"] == "技能期间无法被沉默")
    assert json.loads(silence["structured_params_json"])["unresolved_mechanic_code"] == "STATUS_SILENCE"


def test_reparse_raw_prts_documents_offline(conn):
    insert_operator(conn, "char_test", "测试干员")
    old = canonical_json({"title": "测试干员", "revid": 10, "content": "==技能==\n{{技能|技能名=a}}\n※旧注释"})
    new = canonical_json({"title": "测试干员", "revid": 11, "content": PRTS_PAGE, "source_url": "https://prts.wiki/w/测试干员"})
    record_raw_document(conn, SNAPSHOT, PRTS_SOURCE_TYPE, "测试干员", "10", old)
    record_raw_document(conn, SNAPSHOT, PRTS_SOURCE_TYPE, "测试干员", "11", new)
    record_raw_document(conn, SNAPSHOT, PRTS_SOURCE_TYPE, "无关页面", "3", canonical_json({"title": "无关页面", "revid": 3, "content": "※x"}))

    stats = reparse_raw_prts_documents(conn)
    assert stats["documents"] == 2 and stats["parsed"] == 1 and stats["skipped"] == ["无关页面"]
    rows = mech_rows(conn, "L3_prts", "char_test")
    assert rows and all(r["source_revid"] == "11" for r in rows)
    assert not any(r["summary_zh"] == "旧注释" for r in rows)
    expected = len(parse_prts_wikitext(PRTS_PAGE, "operator", "char_test", "测试干员", 11).mechanics)
    assert len(rows) == expected

    stats2 = reparse_raw_prts_documents(conn, entity_lookup={"无关页面": ("global", "page_misc")})
    assert stats2["parsed"] == 1 and stats2["skipped"] == ["测试干员"]
    assert mech_rows(conn, "L3_prts", "page_misc")
    stats3 = reparse_raw_prts_documents(conn, entity_lookup=lambda t: ("operator", "char_test") if t == "测试干员" else None)
    assert stats3["parsed"] == 1 and len(mech_rows(conn, "L3_prts", "char_test")) == expected


# ---------------------------------------------------------------------------
# Terra parser
# ---------------------------------------------------------------------------

TERRA_PAGE = """{{Operator infobox|name=Test Operator|cn_name=测试干员|jp_name=テスト|aliases=Testy, T.O.}}
'''Test Operator''' is a Defender.
==Skills==
* This line must be ignored because it is not in a mechanics section.
==Notes==
* Her talent cannot be silenced.
* S3: The skill uses ammo and can be manually ended.
===Skill 2===
* The attack buff is a direct multiplier and is snapshotted on cast.
==Mechanics==
* Each attack takes 26 frames, with a 10 frame wind-up.
==Trivia==
* She was the first operator with a typewriter summon.
==References==
* Not mined.
"""


def test_parse_terra_sections_and_contexts():
    r = parse_terra_wikitext(TERRA_PAGE, "operator", "char_test", "Test Operator", 42)
    items = {(i["section"], i["sub_id"], i["text"]) for i in r.items}
    assert items == {
        ("notes", "general", "Her talent cannot be silenced."),
        ("notes", "skill_3", "S3: The skill uses ammo and can be manually ended."),
        ("notes", "skill_2", "The attack buff is a direct multiplier and is snapshotted on cast."),
        ("mechanics", "general", "Each attack takes 26 frames, with a 10 frame wind-up."),
        ("trivia", "general", "She was the first operator with a typewriter summon."),
    }
    by_text = {m.summary_zh: m for m in r.mechanics}
    silence = by_text["Her talent cannot be silenced."]
    assert silence.mechanic_code == "STATUS_SILENCE" and silence.structured_params["silenceable"] is False
    assert silence.tags == ["不可沉默"]
    assert by_text["S3: The skill uses ammo and can be manually ended."].mechanic_code == "AMMO_MECHANIC"
    dm = by_text["The attack buff is a direct multiplier and is snapshotted on cast."]
    assert dm.mechanic_code == "CALC_DIRECT_MUL" and "锁面板" in dm.tags
    frames = by_text["Each attack takes 26 frames, with a 10 frame wind-up."]
    assert frames.mechanic_code == "FRAME_30FPS_ASPD" and frames.mechanic_kind == "formal_mechanic"
    trivia = by_text["She was the first operator with a typewriter summon."]
    assert trivia.confidence == 0.5 and trivia.mechanic_code == "SUMMON_INHERIT"
    assert all(m.source_layer == "L3_terra" and m.source_url == "https://arknights.wiki.gg/wiki/Test_Operator" for m in r.mechanics)
    assert all(m.structured_params["license"] == "CC BY-SA 4.0" for m in r.mechanics)


def test_terra_aliases():
    aliases = extract_terra_aliases(TERRA_PAGE, "Test Operator")
    assert ("Test Operator", "official_en") in aliases
    assert ("测试干员", "official_zh") in aliases and ("テスト", "official_jp") in aliases
    assert ("Testy", "slang") in aliases and ("T.O.", "slang") in aliases
    assert len({a for a, _ in aliases}) == len(aliases)


def test_write_terra_and_reparse(conn):
    r = parse_terra_wikitext(TERRA_PAGE, "operator", "char_test", "Test Operator", 42)
    out = write_terra_result(conn, r)
    assert out["written"] == 5 and out["aliases_added"] == 5
    again = write_terra_result(conn, parse_terra_wikitext(TERRA_PAGE, "operator", "char_test", "Test Operator", 42))
    assert again["aliases_added"] == 0
    assert len(mech_rows(conn, "L3_terra")) == 5
    alias_rows = conn.execute("SELECT alias, alias_type FROM entity_aliases WHERE entity_id='char_test'").fetchall()
    assert ("Test Operator", "official_en") in [tuple(a) for a in alias_rows]

    insert_operator(conn, "char_other", "其他", name_en="Other Op")
    record_raw_document(conn, SNAPSHOT, TERRA_SOURCE_TYPE, "Other Op", "5",
                        canonical_json({"title": "Other Op", "revid": 5, "content": "==Notes==\n* Other note about taunt."}))
    record_raw_document(conn, SNAPSHOT, TERRA_SOURCE_TYPE, "Test Operator", "42",
                        canonical_json({"title": "Test Operator", "revid": 42, "content": TERRA_PAGE}))
    stats = reparse_raw_terra_documents(conn)
    assert stats["parsed"] == 2 and stats["skipped"] == []  # Test Operator resolved via official_en alias
    other = mech_rows(conn, "L3_terra", "char_other")
    assert len(other) == 1 and other[0]["mechanic_code"] == "TARGET_TAUNT"


# ---------------------------------------------------------------------------
# Penguin Stats
# ---------------------------------------------------------------------------


def _insert_stage(conn, stage_id: str, ap_cost: int) -> None:
    conn.execute(
        "INSERT INTO stages (stage_id, code, ap_cost, raw_json, content_hash) VALUES (?, ?, ?, '{}', 'h')",
        (stage_id, stage_id, ap_cost),
    )


MATRIX = [
    {"stageId": "main_01-07", "itemId": "30012", "quantity": 500, "times": 1000, "start": 1, "end": None},
    {"stageId": "act18d0_05_perm", "itemId": "30013", "quantity": 300, "times": 600, "start": 5, "end": None},
    {"stageId": "unknown_stage", "itemId": "30011", "quantity": 10, "times": 20, "start": 1, "end": None},
    {"stageId": "main_01-07", "itemId": "30011", "quantity": 1, "times": 100, "start": 1, "end": 2},
    {"stageId": "main_01-07", "itemId": "30011", "quantity": 50, "times": 100, "start": 3, "end": None},
]


def test_compute_sanity_cost():
    assert compute_sanity_cost(6, 500, 1000) == 12.0
    assert compute_sanity_cost(None, 1, 1) is None and compute_sanity_cost(6, 0, 10) is None


def test_sync_drop_rates_with_stage_costs(conn):
    _insert_stage(conn, "main_01-07", 6)
    _insert_stage(conn, "act18d0_05", 15)
    stats = sync_drop_rates(conn, server="CN", matrix_entries=MATRIX)
    assert stats == {"server": "CN", "entries": 5, "upserted": 4, "with_sanity_cost": 3}
    rows = {(r["stage_id"], r["item_id"]): r for r in conn.execute("SELECT * FROM drop_rates")}
    assert rows[("main_01-07", "30012")]["sanity_cost"] == 12.0
    assert rows[("act18d0_05_perm", "30013")]["sanity_cost"] == 30.0
    assert rows[("unknown_stage", "30011")]["sanity_cost"] is None
    assert rows[("main_01-07", "30011")]["quantity"] == 50  # current window wins over closed one
    before = [tuple(r) for r in conn.execute("SELECT * FROM drop_rates ORDER BY id")]
    sync_drop_rates(conn, server="CN", matrix_entries=MATRIX)
    assert before == [tuple(r) for r in conn.execute("SELECT * FROM drop_rates ORDER BY id")]


def test_penguin_client_fetch_matrix_rate_limited(conn):
    seen = []

    def handler(request):
        seen.append(request)
        assert request.url.path == "/PenguinStats/api/v2/result/matrix"
        return httpx.Response(200, json={"matrix": MATRIX[:1]})

    clock = FakeClock()
    client = PenguinStatsClient(transport=httpx.MockTransport(handler), clock=clock.clock, sleeper=clock.sleep)
    assert client.fetch_matrix("US") == MATRIX[:1]
    assert qs(seen[0])["server"] == "US"
    stats = sync_drop_rates(conn, server="CN", client=client, stage_costs={"main_01-07": 6})
    assert stats["upserted"] == 1 and stats["with_sanity_cost"] == 1
    assert clock.sleeps == [1.0]
    assert all(r.headers["User-Agent"] == UA for r in seen)
    with pytest.raises(ValueError):
        PenguinStatsClient(rate_limit_rps=5, transport=httpx.MockTransport(handler))
