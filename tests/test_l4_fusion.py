"""Offline tests for L4 video inbox, L5 overrides & fusion engine (ADD v1.1 §3.2, §4.2, §5.2, §5.3, §7.2)."""

from __future__ import annotations

import json
import shutil
import sqlite3
from pathlib import Path

import pytest
import yaml

from akmujica.config import FORBIDDEN_L4_IDENTITY_KEYS, OVERRIDES_DIR
from akmujica.db import connect_db, create_snapshot, init_db, log_entity_diff
from akmujica.hashing import canonical_json, make_mech_id, utc_now_iso
from pipelines.fusion.aliases import normalize_text_entities, resolve_alias, seed_community_aliases, seed_official_aliases
from pipelines.fusion.lifecycle import (
    check_transition,
    deprecate_mechanic,
    propagate_upstream_changes,
    transition_mechanic_status,
)
from pipelines.fusion.overrides import apply_manual_overrides, discover_override_files, load_override_file
from pipelines.fusion.reconciler import effective_param, parse_immunities, reconcile_sources
from pipelines.l4_video_inbox.asr_hotwords import build_asr_hotwords, export_asr_hotwords, format_whisper_prompt
from pipelines.l4_video_inbox.draft_generator import approve_video_draft, generate_video_draft, load_video_draft, pending_drafts
from pipelines.l4_video_inbox.inbox import (
    detect_fix_keywords,
    find_forbidden_identity_keys,
    ingest_video,
    scrub_text,
    strip_identity_fields,
    validate_subtitle_cid,
    validate_uid,
)

from akmujica.config import load_video_sources as _load_vs

_VS_REG = _load_vs()
WL_UID = next(s.uid for s in _VS_REG.sources if s.group == "edge_interaction")
WL_UID_MODE = next(s.uid for s in _VS_REG.sources if s.group == "mode_pool_rng")
FAKE_NICK = "fake_nick_zz"  # synthetic placeholder ONLY used to prove stripping works
FAKE_SERIES = "fake_series_qq"
BVID = "BV1xx411c7mD"
CID = 987654321
AID = 170001

GOLDEN_OPERATORS = (
    "char_4064_mlynar", "char_1035_wisdel", "char_245_cello", "char_4133_logos",
    "char_003_kalts", "char_291_aglina", "char_4055_bgsnow", "char_4048_doroth",
)


# ----------------------------------------------------------------------------------------------
# Fixtures & helpers
# ----------------------------------------------------------------------------------------------

@pytest.fixture()
def conn(tmp_path: Path) -> sqlite3.Connection:
    db_path = tmp_path / "test.db"
    init_db(db_path)
    c = connect_db(db_path)
    yield c
    c.close()


def add_operator(conn, char_id, name_zh, content_hash="hash_v1", name_en=None, snapshot="snap-base"):
    create_snapshot(conn, snapshot_id=snapshot)
    conn.execute(
        """
        INSERT INTO operators (char_id, name_zh, name_en, profession, sub_profession_id, rarity, position,
                               raw_json, content_hash, updated_snapshot_id)
        VALUES (?, ?, ?, 'WARRIOR', 'unyield', 5, 'MELEE', '{}', ?, ?)
        """,
        (char_id, name_zh, name_en, content_hash, snapshot),
    )


def add_enemy(conn, enemy_id, name_zh, immunities=None, content_hash="ehash"):
    conn.execute(
        "INSERT INTO enemies (enemy_id, name_zh, immunities_json, raw_json, content_hash) VALUES (?, ?, ?, '{}', ?)",
        (enemy_id, name_zh, json.dumps(immunities or {}), content_hash),
    )


def add_mech(conn, entity_id, *, entity_type="operator", layer="L3_prts", code=None, kind="formal_mechanic",
             params=None, vstatus="auto_parsed", pstatus="active", sub_id="general", source_url=None,
             source_uid=None, fp="x"):
    mech_id = make_mech_id(entity_type, entity_id, sub_id, layer, f"{code}|{fp}")
    conn.execute(
        """
        INSERT INTO entity_mechanics (mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind,
            tags_json, structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid, source_url,
            verification_status, patch_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '[]', ?, 'summary', 'excerpt', ?, ?, ?, ?, ?, ?)
        """,
        (mech_id, entity_type, entity_id, sub_id, code, kind, canonical_json(params) if params is not None else None,
         layer, source_uid, source_url, vstatus, pstatus, utc_now_iso()),
    )
    return mech_id


def mech_state(conn, mech_id):
    row = conn.execute("SELECT verification_status, patch_status FROM entity_mechanics WHERE mech_id = ?", (mech_id,)).fetchone()
    return row["verification_status"], row["patch_status"]


def video_payload(uid=WL_UID, bvid=BVID, cid=CID, **extra):
    payload = {
        "code": 0,
        "data": {
            "bvid": bvid,
            "aid": AID,
            "cid": cid,
            "title": f"【{FAKE_SERIES}】维什戴尔 迷彩交互实测",
            "desc": f"感谢 @{FAKE_NICK} 的协助",
            "pubdate": 1735000000,
            "duration": 300,
            "owner": {"mid": int(uid), "name": FAKE_NICK, "face": "https://example.invalid/avatar.jpg"},
            "staff": [{"mid": int(uid), "title": "UP主", "name": FAKE_NICK}],
            "pages": [{"cid": cid, "page": 1, "part": f"{FAKE_NICK} 的第一P", "duration": 300}],
            "stat": {"view": 1},
            "author": FAKE_NICK,
        },
    }
    payload["data"].update(extra)
    return payload


AI_SUB_URL = f"//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/{AID}{CID}ab12cd34ef?auth_key=1-abc"


def all_raw_payloads(conn) -> str:
    return "\n".join(r["raw_payload"] for r in conn.execute("SELECT raw_payload FROM raw_documents"))


# ----------------------------------------------------------------------------------------------
# L4 inbox: whitelist, de-sensitization, cid validation, fix keywords
# ----------------------------------------------------------------------------------------------

def test_validate_uid_whitelist():
    entry = validate_uid(WL_UID)
    assert entry is not None and entry.group == "edge_interaction"
    assert validate_uid(int(WL_UID_MODE)).group == "mode_pool_rng"
    with pytest.raises(ValueError):
        validate_uid("123456")
    assert validate_uid("123456", allow_unlisted=True) is None
    for bad in ("abc", "", None, True):
        with pytest.raises(ValueError):
            validate_uid(bad)


def test_strip_identity_fields_recursive():
    payload = video_payload()
    stripped = strip_identity_fields(payload)
    assert find_forbidden_identity_keys(stripped) == []
    assert "name" not in stripped["data"]["owner"] and stripped["data"]["owner"]["mid"] == int(WL_UID)
    assert "author" not in stripped["data"] and "staff" not in stripped["data"]
    assert find_forbidden_identity_keys({"a": [{"Nickname": "x"}], "b": {"up_name": "y"}}) == ["a[0].Nickname", "b.up_name"]


def test_scrub_text_removes_identity_traces():
    out = scrub_text(f"【{FAKE_SERIES}】大家好，我是{FAKE_NICK}，今天 @{FAKE_NICK} 测迷彩", redact_terms=["secret_term"])
    assert FAKE_NICK not in out and FAKE_SERIES not in out
    assert "迷彩" in out
    assert scrub_text("我是说这个机制很怪") == "我是说这个机制很怪"  # no greeting -> no over-redaction
    assert "secret_term" not in scrub_text("abc secret_term def", redact_terms=["secret_term"])


def test_validate_subtitle_cid():
    assert validate_subtitle_cid(CID, AI_SUB_URL) is True
    assert validate_subtitle_cid(str(CID), f"https://api.bilibili.com/x/sub?cid={CID}") is True
    assert validate_subtitle_cid(CID, "https://api.bilibili.com/x/sub?cid=111222333") is False
    assert validate_subtitle_cid(CID, f"//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/{AID}{CID}x?oid=5") is False
    # CC subtitle link without cid -> needs metadata evidence
    cc_url = "//i0.hdslb.com/bfs/subtitle/abcdef0123456789.json"
    assert validate_subtitle_cid(CID, cc_url) is False
    assert validate_subtitle_cid(CID, cc_url, {"cid": CID, "lan": "zh-CN"}) is True
    assert validate_subtitle_cid(CID, cc_url, {"data": {"cid": 1234}}) is False
    # URL contains cid but metadata says another video -> reject
    assert validate_subtitle_cid(CID, AI_SUB_URL, {"cid": 1234}) is False
    assert validate_subtitle_cid("abc", AI_SUB_URL) is False
    assert validate_subtitle_cid(0, AI_SUB_URL) is False
    assert validate_subtitle_cid(CID, "", None) is False


def test_detect_fix_keywords():
    assert detect_fix_keywords("这个逃课已修复，另一个热更修复了") == ["已修复", "热更修复"]
    assert detect_fix_keywords("视频内容已失效") == ["已失效"]
    assert detect_fix_keywords("正常评论") == []
    assert detect_fix_keywords(None) == []


def test_ingest_video_archives_desensitized_documents(conn):
    seed_community_aliases(conn)
    transcript = {"body": [
        {"from": 1.0, "to": 4.0, "content": f"大家好，我是{FAKE_NICK}，今天看维什戴尔"},
        {"from": 5.0, "to": 9.0, "content": "迷彩单位依然会吃到溅射"},
    ]}
    result = ingest_video(conn, video_payload(), transcript=transcript, subtitle_url=AI_SUB_URL,
                          pinned_comment={"content": {"message": "补充说明"}, "member": {"uname": FAKE_NICK}})
    assert result["whitelisted"] and result["group"] == "edge_interaction"
    assert result["uid"] == WL_UID and result["cid"] == str(CID) and result["subtitle_verified"]
    docs = {r["source_type"]: r for r in conn.execute("SELECT * FROM raw_documents")}
    assert set(docs) == {"bili_meta", "bili_transcript"}
    assert docs["bili_meta"]["source_key"] == BVID
    assert docs["bili_transcript"]["source_key"] == f"{BVID}:{CID}"
    blob = all_raw_payloads(conn)
    assert FAKE_NICK not in blob and FAKE_SERIES not in blob and "avatar" not in blob
    meta = json.loads(docs["bili_meta"]["raw_payload"])
    assert find_forbidden_identity_keys(meta) == []
    assert meta["uid"] == WL_UID and meta["group"] == "edge_interaction" and "owner" not in meta
    seg = json.loads(docs["bili_transcript"]["raw_payload"])["segments"]
    assert seg[1]["start"] == 5.0 and "溅射" in seg[1]["text"]
    # Idempotent re-ingest (same rev) does not duplicate raw documents
    ingest_video(conn, video_payload(), snapshot_id=result["snapshot_id"], transcript=transcript, subtitle_url=AI_SUB_URL,
                 pinned_comment={"content": {"message": "补充说明"}})
    assert conn.execute("SELECT COUNT(*) FROM raw_documents").fetchone()[0] == 2


def test_ingest_video_rejections(conn):
    with pytest.raises(ValueError, match="whitelist"):
        ingest_video(conn, video_payload(uid="123456"))
    with pytest.raises(ValueError, match="cid"):
        ingest_video(conn, video_payload(), transcript="迷彩", subtitle_url="https://x.invalid/sub?cid=1")
    with pytest.raises(ValueError, match="bvid"):
        ingest_video(conn, video_payload(bvid="av12345"))
    bad_owner = video_payload()
    bad_owner["data"]["uid"] = WL_UID
    bad_owner["data"]["owner"]["mid"] = 1
    with pytest.raises(ValueError, match="owner.mid"):
        ingest_video(conn, bad_owner)
    # Unlisted uid accepted only with explicit opt-in (archive only, never approvable)
    res = ingest_video(conn, video_payload(uid="123456"), allow_unlisted=True)
    assert res["whitelisted"] is False and res["group"] is None
    # Local ASR transcript skips subtitle-link verification but still requires a cid
    res = ingest_video(conn, video_payload(bvid="BV1ab411c7mD"), transcript="凋亡损伤爆条", transcript_source="asr")
    assert res["transcript_doc_id"] and res["subtitle_verified"] is False


def test_pinned_comment_flags_mechanics(conn):
    seed_community_aliases(conn)
    l4 = add_mech(conn, "char_1035_wisdel", layer="L4_video", code="STATUS_CAMOUFLAGE", kind="edge_interaction",
                  vstatus="verified", source_url=f"https://www.bilibili.com/video/{BVID}?t=5", source_uid=WL_UID)
    edge = add_mech(conn, "char_4064_mlynar", layer="L3_prts", code="TARGET_TAUNT", kind="exploit_bug", vstatus="auto_parsed")
    untouched = add_mech(conn, "char_4064_mlynar", layer="L3_prts", code="OVERLOAD_CHARGE", kind="formal_mechanic", vstatus="verified")
    draft_like = add_mech(conn, "char_4064_mlynar", layer="L4_video", code="SP_LOCKOUT", kind="edge_interaction",
                          vstatus="ai_extracted", source_uid=WL_UID, fp="d")
    res = ingest_video(conn, video_payload(), pinned_comment="置顶：叔叔那个逃课已修复")
    assert res["fix_keywords"] == ["已修复"]
    assert set(res["flagged_mech_ids"]) == {l4, edge, draft_like}
    assert mech_state(conn, l4) == ("needs_recheck", "suspected_fixed")
    assert mech_state(conn, edge) == ("needs_recheck", "suspected_fixed")
    assert mech_state(conn, draft_like) == ("ai_extracted", "suspected_fixed")
    assert mech_state(conn, untouched) == ("verified", "active")
    meta = json.loads(conn.execute("SELECT raw_payload FROM raw_documents WHERE source_type='bili_meta'").fetchone()[0])
    assert "已修复" in meta["pinned_comment"]


# ----------------------------------------------------------------------------------------------
# ASR hotwords
# ----------------------------------------------------------------------------------------------

def test_asr_hotwords_build_and_export(conn, tmp_path):
    seed_community_aliases(conn)
    add_operator(conn, "char_4064_mlynar", "玛恩纳", name_en="Mlynar")
    add_enemy(conn, "enemy_9001_test", "测试大君")
    conn.execute("INSERT INTO roguelike_relics (relic_id, name_zh, raw_json, content_hash) VALUES ('rogue_x_relic', '测试藏品', '{}', 'h')")
    words = build_asr_hotwords(conn)
    for expected in ("水陈", "叔叔", "EW", "42", "Mon3tr", "打字机", "玛恩纳", "测试大君", "测试藏品", "直接乘算", "增伤", "凋亡损伤", "爆条", "卫戍"):
        assert expected in words, expected
    assert len(words) == len({w.casefold() for w in words})
    assert all(2 <= len(w) <= 32 for w in words)
    assert words == build_asr_hotwords(conn)  # deterministic
    out = tmp_path / "hot" / "hotwords.txt"
    n = export_asr_hotwords(conn, out)
    lines = out.read_text(encoding="utf-8").splitlines()
    assert n == len(words) == len(lines)
    export_asr_hotwords(conn, out, weight=20)
    assert out.read_text(encoding="utf-8").splitlines()[0].endswith(" 20")
    prompt = format_whisper_prompt(words, max_chars=30)
    assert 0 < len(prompt) <= 30


# ----------------------------------------------------------------------------------------------
# Aliases
# ----------------------------------------------------------------------------------------------

def test_seed_community_aliases_idempotent_and_real_ids(conn):
    add_operator(conn, "char_real_chen2", "假日威龙陈")
    first = seed_community_aliases(conn)
    assert first > 30
    assert seed_community_aliases(conn) == 0
    rows = conn.execute("SELECT entity_id FROM entity_aliases WHERE alias = '水陈'").fetchall()
    assert [r["entity_id"] for r in rows] == ["char_real_chen2"]
    canonical = {r["alias"]: r["entity_id"] for r in conn.execute("SELECT alias, entity_id FROM entity_aliases")}
    assert canonical["叔叔"] == "char_4064_mlynar"
    assert canonical["EW"] == "char_1035_wisdel" and canonical["维什戴尔"] == "char_1035_wisdel"
    assert canonical["异德"] == "char_1028_texas2" and canonical["42"] == "char_350_surtr"
    assert canonical["Mon3tr"] == "char_003_kalts" and canonical["打字机"] == "char_4055_bgsnow"
    assert canonical["芋圆洁"] == canonical["洁哥"] == canonical["安洁"] == "char_291_aglina"
    assert canonical["塑心"] == "char_245_cello" and canonical["逻各斯"] == "char_4133_logos"
    assert canonical["多萝西"] == "char_4048_doroth" and canonical["玛恩纳"] == "char_4064_mlynar"
    assert canonical["界园"] == "roguelike_jieyuan" and canonical["卫戍"] == "garrison"
    types = {r["alias_type"] for r in conn.execute("SELECT alias_type FROM entity_aliases")}
    assert types <= {"official_zh", "official_en", "official_jp", "official_kr", "slang", "typo"}


def test_seed_official_aliases(conn):
    add_operator(conn, "char_x_test", "测试干员", name_en="Tester")
    add_enemy(conn, "enemy_x", "测试敌人")
    assert seed_official_aliases(conn) == 3
    assert seed_official_aliases(conn) == 0


def test_resolve_alias(conn):
    seed_community_aliases(conn)
    add_operator(conn, "char_9_x", "测试干员", name_en="Tester")
    hit = resolve_alias(conn, "芋圆洁")
    assert [(h["entity_type"], h["entity_id"]) for h in hit] == [("operator", "char_291_aglina")]
    assert resolve_alias(conn, "ew")[0]["entity_id"] == "char_1035_wisdel"
    assert resolve_alias(conn, " tester ")[0]["entity_id"] == "char_9_x"
    assert resolve_alias(conn, "char_9_x")[0]["matched_by"] == "id"
    assert resolve_alias(conn, "elem_necrosis")[0] == {
        "entity_type": "glossary", "entity_id": "ELEM_NECROSIS", "alias": "elem_necrosis", "alias_type": "id", "matched_by": "id"}
    assert resolve_alias(conn, "凋亡损伤与爆条")[0]["entity_id"] == "ELEM_NECROSIS"
    assert resolve_alias(conn, "") == [] and resolve_alias(conn, "不存在的词") == []


def test_normalize_text_entities(conn):
    seed_community_aliases(conn)
    text = "水陈和EW打42，界园肉鸽里卫戍也行；NEW 和 142 不算，mon3tr 算"
    found = [(m["entity_id"], m["surface"]) for m in normalize_text_entities(conn, text)]
    assert found == [
        ("char_1013_chen2", "水陈"), ("char_1035_wisdel", "EW"), ("char_350_surtr", "42"),
        ("roguelike_jieyuan", "界园肉鸽"), ("garrison", "卫戍"), ("char_003_kalts", "mon3tr"),
    ]
    spans = normalize_text_entities(conn, "看安洁莉娜")
    assert spans[0]["alias"] == "安洁莉娜" and (spans[0]["start"], spans[0]["end"]) == (1, 5)
    assert normalize_text_entities(conn, "") == []
    assert any(m["entity_type"] == "glossary" for m in normalize_text_entities(conn, "晕眩", include_glossary=True))


# ----------------------------------------------------------------------------------------------
# Draft generation & approval
# ----------------------------------------------------------------------------------------------

def _ingest_for_draft(conn, uid=WL_UID, bvid=BVID):
    seed_community_aliases(conn)
    transcript = [
        {"start": 3, "end": 8, "text": f"大家好，我是{FAKE_NICK}，今天测维什戴尔的迷彩交互"},
        {"start": 12, "end": 20, "text": "这里可以逃课卡位，弹药打完前可以主动关闭技能"},
        {"start": 25, "end": 30, "text": "塑心的凋亡损伤爆条阈值领袖是两千"},
        {"start": 31, "end": 35, "text": "今天就到这里"},
    ]
    return ingest_video(conn, video_payload(uid=uid, bvid=bvid), transcript=transcript, subtitle_url=AI_SUB_URL,
                        pinned_comment="部分内容已失效")


def test_generate_video_draft_is_desensitized_and_never_verified(conn, tmp_path):
    record = _ingest_for_draft(conn)
    path = generate_video_draft(conn, record, out_dir=tmp_path / "video_inbox")
    assert path.name == f"{BVID}_draft.yaml"
    text = path.read_text(encoding="utf-8")
    assert FAKE_NICK not in text and FAKE_SERIES not in text and "迷彩交互实测" not in text  # no title stored
    draft = load_video_draft(path)
    assert draft["verification_status"] == "draft" and draft["review"]["status"] == "pending"
    assert draft["source_uid"] == WL_UID and draft["source_url"].endswith(BVID)
    assert draft["fix_flags"] == ["已失效"]
    assert find_forbidden_identity_keys(draft) == []
    by_key = {(c["entity_id"], c["mechanic_code"]): c for c in draft["candidates"]}
    assert ("char_1035_wisdel", "STATUS_CAMOUFLAGE") in by_key
    ammo = by_key[("char_1035_wisdel", "AMMO_MECHANIC")]  # entity carried from previous segment
    assert ammo["mechanic_kind"] == "exploit_bug" and ammo["source_timestamp_sec"] == 12
    assert ammo["structured_params"]["uses_ammo"] is True and ammo["decision"] == "pending"
    necro = by_key[("char_245_cello", "ELEM_NECROSIS")]
    assert necro["structured_params"]["element_type"] == "necrosis" and "塑心" in necro["matched_aliases"]
    assert all(c["summary_zh"].startswith("【待审】") for c in draft["candidates"])
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics").fetchone()[0] == 0  # never auto-written
    assert pending_drafts(tmp_path / "video_inbox") == [path]


def test_draft_candidate_without_entity(conn, tmp_path):
    record = ingest_video(conn, video_payload(), transcript=[{"start": 0, "text": "这个机制属于直接乘算"}], subtitle_url=AI_SUB_URL)
    draft = load_video_draft(generate_video_draft(conn, record, out_dir=tmp_path))
    assert draft["candidates"][0]["needs_entity"] is True and draft["candidates"][0]["entity_id"] is None


def test_approve_video_draft_promotes_only_reviewed_candidates(conn, tmp_path):
    record = _ingest_for_draft(conn)
    path = generate_video_draft(conn, record, out_dir=tmp_path)

    with pytest.raises(ValueError, match="decision"):
        approve_video_draft(conn, path, "reviewer_a")
    draft = load_video_draft(path)
    target = next(c for c in draft["candidates"] if c["mechanic_code"] == "STATUS_CAMOUFLAGE")
    target["decision"] = "approve"
    path.write_text(yaml.safe_dump(draft, allow_unicode=True, sort_keys=False), encoding="utf-8")
    with pytest.raises(ValueError, match="summary_zh"):
        approve_video_draft(conn, path, "reviewer_a")
    target["summary_zh"] = "维什戴尔范围伤害可命中未被阻挡的迷彩单位（溅射）。"
    target["sub_id"] = "skill_3"
    path.write_text(yaml.safe_dump(draft, allow_unicode=True, sort_keys=False), encoding="utf-8")
    with pytest.raises(ValueError, match="reviewer"):
        approve_video_draft(conn, path, "  ")

    promoted = approve_video_draft(conn, path, "reviewer_a")
    assert len(promoted) == 1
    row = conn.execute("SELECT * FROM entity_mechanics WHERE mech_id = ?", (promoted[0],)).fetchone()
    assert row["source_layer"] == "L4_video" and row["verification_status"] == "verified"
    assert row["source_uid"] == WL_UID and row["entity_id"] == "char_1035_wisdel" and row["sub_id"] == "skill_3"
    assert row["source_timestamp_sec"] == 3 and BVID in row["source_url"] and row["source_revid"] is None
    pub_cols = [r[1] for r in conn.execute("PRAGMA table_info(v_entity_mechanics_public)")]
    assert "source_uid" not in pub_cols
    pub = conn.execute("SELECT public_source_url FROM v_entity_mechanics_public WHERE mech_id = ?", (promoted[0],)).fetchone()
    assert pub["public_source_url"] is None
    after = load_video_draft(path)
    assert after["review"]["status"] == "approved" and after["review"]["promoted_mech_ids"] == promoted
    assert after["verification_status"] == "draft"
    assert pending_drafts(tmp_path) == []
    # Re-approval is idempotent (upsert, no duplicates)
    assert approve_video_draft(conn, path, "reviewer_a") == promoted
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics").fetchone()[0] == 1


def test_approve_video_draft_guards(conn, tmp_path):
    record = _ingest_for_draft(conn)
    path = generate_video_draft(conn, record, out_dir=tmp_path)
    draft = load_video_draft(path)
    for c in draft["candidates"]:
        c["decision"] = "approve"
        c["summary_zh"] = "人工摘要"

    def write_and_expect(mutate, match):
        d = json.loads(json.dumps(draft))
        mutate(d)
        path.write_text(yaml.safe_dump(d, allow_unicode=True), encoding="utf-8")
        with pytest.raises(ValueError, match=match):
            approve_video_draft(conn, path, "reviewer_a")

    write_and_expect(lambda d: d.update(verification_status="verified"), "verification_status")
    write_and_expect(lambda d: d.update(source_uid="123456"), "whitelist")
    write_and_expect(lambda d: d.update(nickname=FAKE_NICK), "forbidden")
    write_and_expect(lambda d: d["candidates"][0].update(entity_id=None), "entity")
    write_and_expect(lambda d: d["candidates"][0].update(mechanic_code="NOT_A_CODE"), "mechanic_code")
    write_and_expect(lambda d: d["candidates"][0].update(mechanic_kind="bogus"), "mechanic_kind")
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics").fetchone()[0] == 0


# ----------------------------------------------------------------------------------------------
# L5 overrides
# ----------------------------------------------------------------------------------------------

def test_repo_seed_overrides_apply_cleanly(conn):
    for char_id, name in (("char_4064_mlynar", "玛恩纳"), ("char_245_cello", "塑心")):
        add_operator(conn, char_id, name)
    files = discover_override_files()
    rels = {p.relative_to(OVERRIDES_DIR).as_posix() for p in files}
    for char_id in GOLDEN_OPERATORS:
        assert f"operators/{char_id}.yaml" in rels
    assert "modes/mode_mechanics.yaml" in rels
    assert not any("video_inbox" in r for r in rels)

    result = apply_manual_overrides(conn)
    assert result["errors"] == [] and result["stale"] == []
    assert result["overrides_upserted"] == len(result["mechanics_upserted"]) >= 17
    for char_id in GOLDEN_OPERATORS:
        rows = conn.execute(
            "SELECT * FROM entity_mechanics WHERE entity_type='operator' AND entity_id=? AND source_layer='L5_manual'", (char_id,)
        ).fetchall()
        assert rows and all(r["verification_status"] == "verified" and r["patch_status"] == "active" for r in rows), char_id
        assert all(r["source_uid"] is None for r in rows)
    codes = lambda cid: {r["mechanic_code"] for r in conn.execute("SELECT mechanic_code FROM entity_mechanics WHERE entity_id=?", (cid,))}
    assert {"OVERLOAD_CHARGE", "TARGET_TAUNT"} <= codes("char_4064_mlynar")
    assert {"SUMMON_INHERIT", "STATUS_CAMOUFLAGE", "AMMO_MECHANIC"} <= codes("char_1035_wisdel")
    assert "SHIFT_WEIGHT_FORCE" in codes("char_291_aglina") and "SUMMON_INHERIT" in codes("char_4055_bgsnow")
    tags_m = " ".join(r["tags_json"] for r in conn.execute("SELECT tags_json FROM entity_mechanics WHERE entity_id='char_4064_mlynar'"))
    assert "反伤" in tags_m and "蓄力" in tags_m and "嘲讽权重" in tags_m
    for cid in ("char_245_cello", "char_4133_logos"):
        p = effective_param(conn, "operator", cid, "ELEM_NECROSIS", "burst_threshold_boss")
        assert p["value"] == 2000 and p["source_layer"] == "L5_manual"
        assert effective_param(conn, "operator", cid, "ELEM_NECROSIS", "burst_threshold_normal")["value"] == 1000
    modes = {(r["entity_id"], r["mechanic_code"]) for r in conn.execute("SELECT entity_id, mechanic_code FROM entity_mechanics WHERE entity_type='mode'")}
    assert ("roguelike_jieyuan", "ROGUE_EVENT_POOL") in modes and ("garrison", "GARRISON_RNG_SEED") in modes
    # Effective profile view surfaces L5 overrides & mechanics for existing operators
    prof = conn.execute("SELECT overrides_json, active_mechanics_json FROM v_operator_effective_profile WHERE char_id='char_4064_mlynar'").fetchone()
    assert len(json.loads(prof["overrides_json"])) == 3 and len(json.loads(prof["active_mechanics_json"])) == 3
    # Idempotent
    n_mech = conn.execute("SELECT COUNT(*) FROM entity_mechanics").fetchone()[0]
    again = apply_manual_overrides(conn)
    assert again["errors"] == [] and conn.execute("SELECT COUNT(*) FROM entity_mechanics").fetchone()[0] == n_mech
    assert conn.execute("SELECT COUNT(*) FROM manual_overrides").fetchone()[0] == result["overrides_upserted"]


def _config_forbidden_keys(obj, found=None):
    found = [] if found is None else found
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in FORBIDDEN_L4_IDENTITY_KEYS:
                found.append(k)
            _config_forbidden_keys(v, found)
    elif isinstance(obj, list):
        for v in obj:
            _config_forbidden_keys(v, found)
    return found


def test_seed_override_yaml_is_desensitized():
    # L5 YAML legitimately carries the schema field `author` (repo maintainer role, manual_overrides.author);
    # creator-identity keys from the shared config contract must never appear.
    for path in discover_override_files():
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        assert _config_forbidden_keys(raw) == [], path.name
        assert raw.get("author") in (None, "maintainer")
        assert "source_uid" not in path.read_text(encoding="utf-8")
        assert load_override_file(path)


def _write(path: Path, data: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return path


def _ov(override_id, mode="merge", **fields):
    item = {"override_id": override_id, "override_mode": mode, "reason": "test ruling"}
    item.update(fields)
    return item


def test_overrides_exclude_video_inbox(conn, tmp_path):
    root = tmp_path / "overrides"
    _write(root / "operators" / "op.yaml", {"entity_type": "operator", "target_key": "char_t", "overrides": [
        _ov("ok_1", "replace", mechanic_code="TARGET_TAUNT", summary_zh="人工裁决")]})
    _write(root / "video_inbox" / f"{BVID}_draft.yaml", {"entity_type": "operator", "target_key": "char_t", "overrides": [
        _ov("draft_leak", "replace", mechanic_code="TARGET_TAUNT", summary_zh="未审草案")]})
    _write(root / "operators" / "video_inbox" / "nested.yaml", {"entity_type": "operator", "target_key": "char_t", "overrides": [
        _ov("nested_leak", "replace", summary_zh="未审草案")]})
    res = apply_manual_overrides(conn, root)
    ids = {r["override_id"] for r in conn.execute("SELECT override_id FROM manual_overrides")}
    assert ids == {"ok_1"} and res["errors"] == []
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics WHERE summary_zh='未审草案'").fetchone()[0] == 0


def test_override_merge_replace_deprecate(conn, tmp_path):
    l3 = add_mech(conn, "char_t", code="TARGET_TAUNT", params={"a": 1, "b": 2}, vstatus="auto_parsed")
    l3_other = add_mech(conn, "char_t", code="SP_LOCKOUT", params={"sp_lockout": True}, vstatus="verified")
    l4_draftish = add_mech(conn, "char_t", layer="L4_video", code="SP_LOCKOUT", vstatus="ai_extracted", source_uid=WL_UID, fp="z")
    root = tmp_path / "overrides"
    _write(root / "operators" / "char_t.yaml", {"entity_type": "operator", "target_key": "char_t", "author": "maintainer", "overrides": [
        _ov("m1", "merge", mechanic_code="TARGET_TAUNT", structured_params={"b": 3}, tags=["嘲讽权重"]),
        _ov("r1", "replace", sub_id="skill_2", mechanic_code="TARGET_TAUNT", structured_params={"c": 9}, summary_zh="替换"),
        _ov("d1", "deprecate", mechanic_code="SP_LOCKOUT"),
    ]})
    res = apply_manual_overrides(conn, root)
    assert res["errors"] == []
    merged = conn.execute("SELECT * FROM entity_mechanics WHERE source_revid='override:m1'").fetchone()
    assert json.loads(merged["structured_params_json"]) == {"a": 1, "b": 3}
    assert merged["summary_zh"] == "summary" and merged["source_layer"] == "L5_manual" and merged["verification_status"] == "verified"
    replaced = conn.execute("SELECT * FROM entity_mechanics WHERE source_revid='override:r1'").fetchone()
    assert json.loads(replaced["structured_params_json"]) == {"c": 9} and replaced["sub_id"] == "skill_2"
    # lower layers never overwritten
    assert json.loads(conn.execute("SELECT structured_params_json FROM entity_mechanics WHERE mech_id=?", (l3,)).fetchone()[0]) == {"a": 1, "b": 2}
    assert mech_state(conn, l3) == ("auto_parsed", "active")
    assert mech_state(conn, l3_other) == ("needs_recheck", "deprecated")
    assert mech_state(conn, l4_draftish) == ("ai_extracted", "deprecated")
    assert set(res["mechanics_deprecated"]) == {l3_other, l4_draftish}
    payload = json.loads(conn.execute("SELECT patch_payload_json FROM manual_overrides WHERE override_id='m1'").fetchone()[0])
    assert payload["structured_params"] == {"b": 3}
    # prune removes rows whose YAML disappeared and archives their L5 mechanics
    _write(root / "operators" / "char_t.yaml", {"entity_type": "operator", "target_key": "char_t", "overrides": [
        _ov("m1", "merge", mechanic_code="TARGET_TAUNT", structured_params={"b": 3})]})
    res2 = apply_manual_overrides(conn, root, prune=True)
    assert set(res2["pruned"]) == {"r1", "d1"}
    assert mech_state(conn, replaced["mech_id"]) == ("needs_recheck", "deprecated")


def test_override_stale_watch_hash(conn, tmp_path):
    add_operator(conn, "char_s", "测试干员", content_hash="hash_new")
    lower = add_mech(conn, "char_s", code="TARGET_TAUNT", params={"x": 1}, vstatus="verified")
    root = tmp_path / "overrides"
    doc = {"entity_type": "operator", "target_key": "char_s", "watch_entity_hash": "hash_old", "overrides": [
        _ov("s1", "merge", mechanic_code="TARGET_TAUNT", structured_params={"x": 2})]}
    _write(root / "operators" / "char_s.yaml", doc)
    res = apply_manual_overrides(conn, root)
    assert res["stale"] == ["s1"]
    l5 = conn.execute("SELECT mech_id, verification_status FROM entity_mechanics WHERE source_revid='override:s1'").fetchone()
    assert l5["verification_status"] == "needs_recheck"
    assert mech_state(conn, lower) == ("needs_recheck", "active")
    conflicts = conn.execute("SELECT * FROM conflict_queue WHERE conflict_type='override_stale'").fetchall()
    assert len(conflicts) == 1 and conflicts[0]["entity_id"] == "char_s" and conflicts[0]["left_source"] == "L5_manual"
    detail = json.loads(conflicts[0]["diff_detail_json"])
    assert detail["watch_entity_hash"] == "hash_old" and detail["current_entity_hash"] == "hash_new"
    apply_manual_overrides(conn, root)
    assert conn.execute("SELECT COUNT(*) FROM conflict_queue WHERE conflict_type='override_stale'").fetchone()[0] == 1
    # maintainer re-reviews and bumps the watch hash -> verified again
    doc["watch_entity_hash"] = "hash_new"
    _write(root / "operators" / "char_s.yaml", doc)
    assert apply_manual_overrides(conn, root)["stale"] == []
    assert mech_state(conn, l5["mech_id"]) == ("verified", "active")


def test_override_errors_are_reported(conn, tmp_path):
    root = tmp_path / "overrides"
    _write(root / "operators" / "bad_code.yaml", {"entity_type": "operator", "target_key": "char_b", "overrides": [
        _ov("b1", "replace", mechanic_code="NOT_A_CODE", summary_zh="x")]})
    _write(root / "operators" / "no_reason.yaml", {"entity_type": "operator", "target_key": "char_b", "overrides": [
        {"override_id": "b2", "override_mode": "replace", "summary_zh": "x"}]})
    _write(root / "operators" / "bad_mode.yaml", {"entity_type": "operator", "target_key": "char_b", "overrides": [
        _ov("b3", "obliterate", summary_zh="x")]})
    _write(root / "operators" / "dupe.yaml", {"entity_type": "operator", "target_key": "char_b", "overrides": [
        _ov("b4", "replace", summary_zh="x"), _ov("b4", "replace", summary_zh="y")]})
    _write(root / "operators" / "no_selector.yaml", {"entity_type": "operator", "target_key": "char_b", "overrides": [
        _ov("b5", "deprecate")]})
    res = apply_manual_overrides(conn, root)
    joined = json.dumps(res["errors"], ensure_ascii=False)
    for needle in ("NOT_A_CODE", "reason", "duplicate override_id", "selector"):
        assert needle in joined, needle
    assert len(res["errors"]) == 5
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics WHERE mechanic_code='NOT_A_CODE'").fetchone()[0] == 0


# ----------------------------------------------------------------------------------------------
# Lifecycle state machine
# ----------------------------------------------------------------------------------------------

@pytest.mark.parametrize(
    "cur_v,cur_p,new_v,new_p,expected",
    [
        ("draft", "active", "verified", None, ("verified", "active")),
        ("ai_extracted", "active", "verified", None, ("verified", "active")),
        ("auto_parsed", "active", "verified", None, ("verified", "active")),
        ("auto_parsed", "active", "needs_recheck", None, ("needs_recheck", "active")),
        ("verified", "active", "needs_recheck", "suspected_fixed", ("needs_recheck", "suspected_fixed")),
        ("needs_recheck", "suspected_fixed", "verified", "active", ("verified", "active")),
        ("needs_recheck", "active", None, "patched_fixed", ("needs_recheck", "patched_fixed")),
        ("verified", "active", "needs_recheck", "deprecated", ("needs_recheck", "deprecated")),
        ("draft", "active", None, "suspected_fixed", ("draft", "suspected_fixed")),
    ],
)
def test_check_transition_legal(cur_v, cur_p, new_v, new_p, expected):
    assert check_transition(cur_v, cur_p, new_v, new_p) == expected


@pytest.mark.parametrize(
    "cur_v,cur_p,new_v,new_p",
    [
        ("draft", "active", "needs_recheck", None),
        ("draft", "active", "auto_parsed", None),
        ("verified", "active", "draft", None),
        ("verified", "active", "ai_extracted", None),
        ("ai_extracted", "active", "needs_recheck", None),
        ("needs_recheck", "active", "auto_parsed", None),
        ("verified", "active", None, "patched_fixed"),
        ("verified", "active", None, "deprecated"),
        ("needs_recheck", "suspected_fixed", None, "active"),
        ("verified", "patched_fixed", "needs_recheck", None),
        ("needs_recheck", "deprecated", None, "active"),
        ("needs_recheck", "suspected_fixed", "verified", None),
        ("verified", "active", "bogus", None),
        ("verified", "active", None, "bogus"),
    ],
)
def test_check_transition_illegal(cur_v, cur_p, new_v, new_p):
    with pytest.raises(ValueError):
        check_transition(cur_v, cur_p, new_v, new_p)


def test_transition_mechanic_status_db(conn):
    mid = add_mech(conn, "char_l", vstatus="draft")
    with pytest.raises(ValueError):
        transition_mechanic_status(conn, mid, "needs_recheck")
    assert mech_state(conn, mid) == ("draft", "active")
    res = transition_mechanic_status(conn, mid, "verified")
    assert res["changed"] and res["previous"]["verification_status"] == "draft"
    transition_mechanic_status(conn, mid, "needs_recheck", "suspected_fixed")
    transition_mechanic_status(conn, mid, None, "patched_fixed")
    assert mech_state(conn, mid) == ("needs_recheck", "patched_fixed")
    with pytest.raises(ValueError):
        transition_mechanic_status(conn, mid, "verified")
    with pytest.raises(ValueError):
        transition_mechanic_status(conn, mid)
    with pytest.raises(KeyError):
        transition_mechanic_status(conn, "mech_missing", "verified")
    assert transition_mechanic_status(conn, mid, "needs_recheck")["changed"] is False  # no-op allowed
    draft = add_mech(conn, "char_l", vstatus="draft", fp="d2")
    with pytest.raises(ValueError):
        deprecate_mechanic(conn, draft, authority="L3_prts")
    assert deprecate_mechanic(conn, draft) is True and mech_state(conn, draft) == ("draft", "deprecated")


def test_propagate_upstream_changes(conn):
    add_operator(conn, "char_p", "传播测试")
    conn.execute(
        "INSERT INTO operator_skills (skill_id, char_id, skill_index, name_zh, sp_type, skill_type, levels_json, content_hash) "
        "VALUES ('skchr_p_3', 'char_p', 2, '技能', 'INCREASE_WITH_TIME', 'MANUAL', '[]', 'h')"
    )
    v = add_mech(conn, "char_p", vstatus="verified", fp="v")
    a = add_mech(conn, "char_p", vstatus="auto_parsed", fp="a")
    d = add_mech(conn, "char_p", vstatus="draft", fp="d")
    ai = add_mech(conn, "char_p", vstatus="ai_extracted", fp="ai")
    dep = add_mech(conn, "char_p", vstatus="needs_recheck", pstatus="deprecated", fp="dep")
    other = add_mech(conn, "char_other", vstatus="verified", fp="o")
    sk = add_mech(conn, "char_p2", vstatus="verified", sub_id="skchr_p2_1", fp="sk")
    snap = create_snapshot(conn, snapshot_id="snap-1")
    log_entity_diff(conn, snap, "operator", "char_p", "modified", {"atk": [500, 520]})
    log_entity_diff(conn, snap, "operator", "char_other", "added", {})
    assert propagate_upstream_changes(conn, snap) == 2
    assert mech_state(conn, v)[0] == mech_state(conn, a)[0] == "needs_recheck"
    assert mech_state(conn, d)[0] == "draft" and mech_state(conn, ai)[0] == "ai_extracted"
    assert mech_state(conn, dep) == ("needs_recheck", "deprecated") and mech_state(conn, other)[0] == "verified"
    assert propagate_upstream_changes(conn, snap) == 0  # idempotent
    # skill-level diffs resolve to the owning operator & sub_id; plural entity types normalized
    add_operator(conn, "char_p2", "技能测试")
    conn.execute(
        "INSERT INTO operator_skills (skill_id, char_id, skill_index, name_zh, sp_type, skill_type, levels_json, content_hash) "
        "VALUES ('skchr_p2_1', 'char_p2', 0, '技能', 'INCREASE_WITH_TIME', 'MANUAL', '[]', 'h')"
    )
    general_p2 = add_mech(conn, "char_p2", vstatus="verified", fp="g")
    snap2 = create_snapshot(conn, snapshot_id="snap-2")
    log_entity_diff(conn, snap2, "skill", "skchr_p2_1", "modified", {"blackboard": "changed"})
    assert propagate_upstream_changes(conn, snap2) == 1
    assert mech_state(conn, sk)[0] == "needs_recheck" and mech_state(conn, general_p2)[0] == "verified"
    snap3 = create_snapshot(conn, snapshot_id="snap-3")
    log_entity_diff(conn, snap3, "operators", "char_p2", "removed", {})
    assert propagate_upstream_changes(conn, snap3) == 1


# ----------------------------------------------------------------------------------------------
# Reconciler
# ----------------------------------------------------------------------------------------------

def _conflicts(conn, ctype=None):
    sql = "SELECT * FROM conflict_queue"
    rows = conn.execute(sql + (" WHERE conflict_type = ?" if ctype else ""), ((ctype,) if ctype else ())).fetchall()
    return [dict(r, detail=json.loads(r["diff_detail_json"])) for r in rows]


def test_reconcile_value_mismatch_and_authority(conn):
    snap = create_snapshot(conn, snapshot_id="snap-r")
    l3 = add_mech(conn, "char_r", layer="L3_prts", code="ELEM_NECROSIS", params={"burst_threshold_boss": 2000, "note": "a"})
    l4 = add_mech(conn, "char_r", layer="L4_video", code="ELEM_NECROSIS", params={"burst_threshold_boss": 1500}, vstatus="verified", source_uid=WL_UID)
    l1 = add_mech(conn, "char_r", layer="L1_blackboard", code="ELEM_NECROSIS", params={"atk": 100.0})
    l3b = add_mech(conn, "char_r", layer="L3_prts", code="ELEM_NECROSIS", params={"atk": 120}, fp="b")
    l5 = add_mech(conn, "char_r", layer="L5_manual", code="ELEM_NECROSIS", params={"note": "b"}, vstatus="verified")
    draft = add_mech(conn, "char_r", layer="L4_video", code="ELEM_NECROSIS", params={"burst_threshold_boss": 1}, vstatus="draft", fp="dr")
    before = [tuple(r) for r in conn.execute("SELECT * FROM entity_mechanics ORDER BY mech_id")]
    res = reconcile_sources(conn, snap)
    after = [tuple(r) for r in conn.execute("SELECT * FROM entity_mechanics ORDER BY mech_id")]
    assert before == after  # never overwrites any layer
    rows = _conflicts(conn, "value_mismatch")
    assert res["by_type"]["value_mismatch"] == 2 == len(rows)
    by_key = {r["detail"]["key"]: r for r in rows}
    interaction = by_key["burst_threshold_boss"]
    assert (interaction["left_source"], interaction["right_source"]) == ("L3_prts", "L4_video")
    assert interaction["detail"]["right_mech_id"] == l4 and draft not in json.dumps(rows)
    base = by_key["atk"]
    assert (base["left_source"], base["right_source"]) == ("L1_blackboard", "L3_prts") and base["detail"]["dimension"] == "base_stat"
    assert "note" not in by_key  # L5 interaction ruling already adjudicates
    winners = {(d["key"], d["winner_layer"]) for d in res["resolved_dimensions"]}
    assert ("note", "L5_manual") in winners and ("atk", "L1_blackboard") in winners and ("burst_threshold_boss", "L3_prts") in winners
    assert reconcile_sources(conn, snap)["conflicts_inserted"] == 0  # dedup of open conflicts
    assert {l1, l3, l3b, l5}  # referenced


def test_reconcile_undocumented_and_bug_maybe_fixed(conn):
    add_operator(conn, "char_u", "暗改测试")
    snap = create_snapshot(conn, snapshot_id="snap-u")
    add_mech(conn, "char_u", layer="L1_blackboard", code="TARGET_TAUNT", params={"taunt_level": 1})
    add_mech(conn, "char_u", layer="L3_prts", code="TARGET_TAUNT", params={"taunt_level": 2}, fp="t")
    bug = add_mech(conn, "char_u", layer="L4_video", code="SP_LOCKOUT", kind="exploit_bug", vstatus="verified", source_uid=WL_UID)
    log_entity_diff(conn, snap, "operator", "char_u", "modified", {"taunt_level": [2, 1]}, is_undocumented_change=True)
    res = reconcile_sources(conn, snap)
    assert res["by_type"]["undocumented_buff_nerf"] == 2  # param-level + entity-level summary
    bugs = _conflicts(conn, "bug_maybe_fixed")
    assert len(bugs) == 1 and bugs[0]["detail"]["right_mech_id"] == bug and bugs[0]["right_source"] == "L4_video"
    summary = [c for c in _conflicts(conn, "undocumented_buff_nerf") if c["sub_id"] is None][0]
    assert summary["right_source"] == "L3_prts+L4_video" and bug in summary["detail"]["linked_mech_ids"]


def test_reconcile_exploit_param_conflict_is_bug_maybe_fixed(conn):
    snap = create_snapshot(conn, snapshot_id="snap-b")
    add_mech(conn, "char_b", layer="L3_prts", code="SP_LOCKOUT", params={"sp_lockout": True})
    add_mech(conn, "char_b", layer="L4_video", code="SP_LOCKOUT", kind="exploit_bug", params={"sp_lockout": False}, vstatus="verified", source_uid=WL_UID)
    log_entity_diff(conn, snap, "operator", "char_b", "modified", {"x": 1})
    res = reconcile_sources(conn, snap)
    assert res["by_type"]["bug_maybe_fixed"] == 1 and res["by_type"]["value_mismatch"] == 0


def test_reconcile_immunity_and_frame_data(conn):
    snap = create_snapshot(conn, snapshot_id="snap-i")
    add_enemy(conn, "enemy_boss_x", "测试领袖", immunities={"stunImmune": {"m_defined": True, "m_value": True}, "silenceImmune": False})
    claim = add_mech(conn, "enemy_boss_x", entity_type="enemy", layer="L3_prts", code="STATUS_STUN",
                     params={"stun_immune": False, "immunities": {"silence": False}})
    l4_claim = add_mech(conn, "enemy_boss_x", entity_type="enemy", layer="L4_video", code="STATUS_SILENCE",
                        params={"immunities": ["silence"]}, vstatus="verified", source_uid=WL_UID)
    for layer, frames, src in (("L2_prefab", 12, "prefab"), ("L3_prts", 13, "prts"), ("L4_video", 12, "video")):
        conn.execute(
            "INSERT INTO frame_data (frame_id, entity_type, entity_id, action_name, attack_frame, base_attack_time, source_layer) "
            "VALUES (?, 'operator', 'char_f', 'Attack', ?, 1.6, ?)",
            (f"frm_{src}", frames, layer),
        )
    reconcile_sources(conn, snap)
    rows = _conflicts(conn, "value_mismatch")
    imm = [r for r in rows if r["detail"]["dimension"] == "immunity"]
    assert {(r["detail"]["key"], r["detail"]["right_mech_id"]) for r in imm} == {("stun", claim), ("silence", l4_claim)}
    assert all(r["left_source"] == "L1_blackboard" for r in imm)
    frm = [r for r in rows if r["detail"]["dimension"] == "frame"]
    assert len(frm) == 1 and frm[0]["left_source"] == "L2_prefab" and frm[0]["right_source"] == "L3_prts"
    assert frm[0]["detail"]["key"] == "attack_frame" and frm[0]["sub_id"] == "Attack"


def test_parse_immunities_shapes():
    assert parse_immunities('{"stunImmune": true, "sleepImmune": {"m_defined": false, "m_value": true}}') == {"stun": True}
    assert parse_immunities(["frozen", "levitateImmune"]) == {"frozen": True, "levitate": True}
    assert parse_immunities({"immunities": {"stun": 1}, "freeze_immune": "false"}) == {"stun": True, "frozen": False}
    assert parse_immunities(None) == {} and parse_immunities("not json") == {}


# ----------------------------------------------------------------------------------------------
# End-to-end pipeline + privacy
# ----------------------------------------------------------------------------------------------

def test_end_to_end_inbox_to_fusion(conn, tmp_path):
    for cid, name in (("char_1035_wisdel", "维什戴尔"), ("char_4064_mlynar", "玛恩纳")):
        add_operator(conn, cid, name)
    apply_manual_overrides(conn)
    record = _ingest_for_draft(conn)
    path = generate_video_draft(conn, record, out_dir=tmp_path)
    draft = load_video_draft(path)
    cand = next(c for c in draft["candidates"] if c["mechanic_code"] == "STATUS_CAMOUFLAGE")
    cand.update(decision="approve", summary_zh="迷彩目标被溅射命中（复核通过）",
                structured_params={"camouflage_hit_by_splash": False})
    path.write_text(yaml.safe_dump(draft, allow_unicode=True, sort_keys=False), encoding="utf-8")
    approve_video_draft(conn, path, "reviewer_a")
    snap = create_snapshot(conn, snapshot_id="snap-e2e")
    log_entity_diff(conn, snap, "operator", "char_1035_wisdel", "modified", {"skills": "changed"})
    moved = propagate_upstream_changes(conn, snap)
    assert moved == 4  # 3 L5 rulings + 1 approved L4 mechanic
    res = reconcile_sources(conn, snap)
    # L5 ruling vs L4 claim on an interaction key is already adjudicated -> no conflict
    assert res["by_type"]["value_mismatch"] == 0
    assert effective_param(conn, "operator", "char_1035_wisdel", "STATUS_CAMOUFLAGE", "camouflage_hit_by_splash")["source_layer"] == "L5_manual"
    l4_rows = conn.execute("SELECT source_uid FROM entity_mechanics WHERE source_layer='L4_video'").fetchall()
    whitelisted = {WL_UID, WL_UID_MODE}
    assert l4_rows and all(r["source_uid"] in whitelisted for r in l4_rows)
    dump = "\n".join(str(tuple(r)) for t in ("entity_mechanics", "raw_documents", "manual_overrides", "conflict_queue")
                     for r in conn.execute(f"SELECT * FROM {t}"))
    assert FAKE_NICK not in dump and FAKE_SERIES not in dump
