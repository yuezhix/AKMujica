# 《明日方舟》多源融合数据库架构设计文档（ADD v1.1）

> [!NOTE]
> 本文档仅定义数据库及数据同步系统的整体技术架构、数据模型、流水线规范、治理与合规设计，用于评审与定稿，不涉及具体代码施工。

---

## 1. 建设目标与架构原则

### 1.1 系统定位
构建面向《明日方舟》的高精度、多源融合、可持续演进的知识与数值数据库。除常规干员/敌人/关卡/物品数据外，重点解决**「隐藏机制分散、非结构化、易随热更失效」**三大核心痛点，覆盖以下全部维度：
1. **显性数据**：干员面板、技能、天赋、模组、升变、敌人数值、关卡波次、道具、肉鸽藏品与基建技能。
2. **表内准隐藏数据**：未渲染进技能文案的 `blackboard` 参数、关卡级单怪覆写（`overwrittenData`）、环境词条（`runes`）、敌方真实四维与异常抗性表。
3. **底层资产机制**：30 FPS 逻辑帧攻速与抬手帧、弹道初速、溅射半径、Buff 乘区与索敌器属性。
4. **社区实测机制**：PRTS / Terra Wiki 注释勘误、底层计算公式、状态机定义，以及 L4 视频情报源实测的冷门干员交互、边缘判定与模式特有机制（肉鸽事件池/随机种子、卫戍协议机制等）。

### 1.2 五大核心架构原则
1. **五层解耦、按维裁决**：不同数据源仅对各自权威的维度负责，严禁低可信度来源覆盖高可信度事实，也不因单一来源缺字段而丢失信息。
2. **原始优先、离线可重算（Raw-First）**：上游 JSON、Wikitext、视频元数据与字幕均按版本/修订号不可变存档；解析规则升级后可直接本地离线重跑，避免重复请求外部站点。
3. **后台可溯源、前台强去敏（Provenance & De-sensitization）**：每一条机制在后台必须可追溯至来源层级、出处标识（文件路径/页面 URL/来源 UID 与视频时间戳）、上游版本号与审核状态；外部视频来源严禁命名、严禁存储或展示创作者昵称，后台仅以 `uid + 职责` 登记管理。
4. **热更防腐蚀（Anti-Rot）**：任何官表变动或维护修复公告都会自动联动下游机制进入「待复核」状态，杜绝已修复旧 Bug 污染查询结果。
5. **向前兼容与漂移容错**：所有实体表均采用「高频强类型列 + `raw_json` 完整兜底 + 未知字段告警」，确保大版本更新新增职业分支、异常状态或元素损伤时流水线不断链。

---

## 2. 系统总体架构

```mermaid
flowchart TD
    subgraph SOURCES["五层外部与内部数据源"]
        L1["L1 官方静态解包表 (ArknightsAssets / Kengxxiao / torappu)"]
        L2["L2 客户端战斗资产 (Ark-Unpacker / UnityPy / Spine 帧)"]
        L3["L3 社区百科与统计 (PRTS API / Terra Wiki / Penguin Stats)"]
        L4["L4 视频情报收集箱 (去敏 UID+职责白名单 / 授权字幕 / 关键帧)"]
        L5["L5 本地人工审计覆写 (Git 版本化 YAML 补丁)"]
    end

    subgraph INGEST["接入层与原始数据湖 (Raw Lake)"]
        T1["四轨增量调度器 (Commit / Diff / recentchanges / Inbox)"]
        G1["限速与合规网关 (QPS 控制 / UA / 禁止绕过风控)"]
        R1["原始快照仓 (raw_documents 不可变存档)"]
    end

    subgraph PROCESS["加工与融合引擎 (ETL & Fusion)"]
        P1["实体标准化 + Blackboard 差集挖掘 + overwrittenData 展开"]
        P2["Wikitext AST 解析 (mwparserfromhell) + 规则词典映射"]
        P3["视频情报半自动解析 (热词 ASR / 关键帧 / 草案审核)"]
        P4["别名归一化引擎 (entity_aliases)"]
        P5["跨源对账 / 暗改检测 / 冲突裁决队列"]
    end

    subgraph STORAGE["统一存储层 (SQLite / PostgreSQL 双引擎兼容)"]
        DB1["核心实体域 + 版本血缘域"]
        DB2["隐藏机制域 (glossary / entity_mechanics / frame_data)"]
        DB3["全文检索索引 (FTS5 / pgroonga) + 可选向量索引"]
        DB4["审计与覆写域 (overrides / conflict_queue / diff_log)"]
    end

    subgraph SERVING["对外服务与分发层"]
        S1["统一只读视图与查询 SDK"]
        S2["AI / MCP Server 接口"]
        S3["REST API / 版本化快照发布"]
    end

    L1 --> T1
    L2 --> T1
    L3 --> T1
    L4 --> T1
    T1 --> G1 --> R1

    R1 --> P1
    R1 --> P2
    R1 --> P3
    P1 --> P4
    P2 --> P4
    P3 --> P4
    P4 --> P5
    L5 --> P5

    P5 --> DB1
    P5 --> DB2
    P5 --> DB4
    DB1 --> DB3
    DB2 --> DB3

    DB1 --> S1
    DB2 --> S1
    DB3 --> S1
    S1 --> S2
    S1 --> S3
```

---

## 3. 五层数据源拓扑与权威度矩阵

### 3.1 分层权威度定义

| 层级 | 数据源 | 接入方式 | 负责权威维度 | 写入策略 | 故障兜底 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1 官表层** | `ArknightsAssets/ArknightsGamedata`（多服主力）、`Kengxxiao/ArknightsGameData`（CN 备用）、`yuanyan3060/ArknightsGameResource`（图标） | Git 增量拉取 / Commit SHA 对比 | 基础数值、技能/天赋/模组原始 `blackboard`、敌人真实四维与抗性、关卡波次与 `overwrittenData` | 自动幂等覆写实体表；提取未引用 Blackboard 键 | `MooncellWiki/torappu` + `OpenArknightsFBS` 本地自解包 |
| **L2 资产层** | 客户端 `battle/prefabs`、Spine `.skel` 动画事件 | `Ark-Unpacker` / `UnityPy` 按需增量提取 | 30 FPS 攻击前摇/后摇帧、弹道初速、溅射半径、Buff 节点属性 | 仅在 `prefabKey` / `skillId` 变更时更新 `frame_data` | 降级引用 L3 PRTS 社区实测帧数据并标注来源 |
| **L3 百科层** | PRTS Wiki (`prts.wiki/api.php`)、Terra Wiki (`arknights.wiki.gg/api.php`)、Penguin Stats (`penguin-stats.io`) | MediaWiki `recentchanges` 游标增量 + SMW/Cargo + REST API（限速 ≤ 1 req/s） | `※` 注释勘误、非官方技能标签（可否沉默/主动关闭）、异常状态机定义、全局计算公式、多语校对、掉落率 | 解析写入 `entity_mechanics`（`auto_parsed`）；不覆盖 L1 基础数值 | 本地 `raw_documents` 缓存兜底，支持离线重解析 |
| **L4 视频情报层** | 去敏视频情报源（后台仅标 UID 与职责，详见 3.2） | 收藏夹/BV 号人工投递收集箱 + 用户授权字幕或热词 ASR + 关键帧提取 | 冷门干员交互、边缘判定/良性 Bug 逃课、肉鸽事件池与随机种子、新模式（如卫戍协议）底层算法 | **仅生成待审 YAML 草案**，审核后以 `L4_video` 独立入库；严禁落库昵称 | 人工按需摘录进 L5 补丁层 |
| **L5 人工覆写层** | 仓库内版本化 YAML（`overrides/**/*.yaml`） | Git PR / 人工审计提交 | 跨源冲突最终裁决、首发未上百科的新机制、过期 Bug 人工核销 | 最高优先级覆盖输出视图；关联上游变动时自动告警复核 | Git 历史版本直接回滚 |

> [!IMPORTANT]
> 冲突处理铁律：**按维度独立裁决，绝不整条盲覆盖**。例如干员面板攻击力永远以 L1 为准；攻击前摇帧以 L2 为准；乘区性质和交互特例以 L5 > L3 > L4 为准；一旦 L1 数值与 L3/L4 描述出现矛盾，系统保留双方原文并推入 `conflict_queue`。

### 3.2 L4 视频情报源去敏注册表（后台配置，分组 Schema 示例）

L4 严格执行**去敏与定向白名单**原则：严禁全站爬虫，不命名、不登记任何创作者昵称或特色栏目名，后台配置文件（本地 gitignored 的 `sources/video_sources.yaml`，公开仓库仅提供占位模板 `sources/video_sources.example.yaml`）仅维护 `uid`、`职责分组`、`职责说明` 与 `优先级` 四项元数据。

| 职责分组 | 占位 UID 示例 | 后台职责与覆盖机制范围 | 优先级 |
| :--- | :--- | :--- | :--- |
| **A. 干员隐藏特性 / 冷门交互 / 异常判定** | `10000001`..`10000004` | 干员冷门交互、边缘判定、隐藏特性与特殊模式复合交互 | P0–P1 |
| **B. 底层代码 / 帧数攻速 / 索敌与公式** | `10000005`..`10000008` | 逐帧攻速与攻击间隔实测、伤害乘区公式与元素损伤阈值验证 | P0–P2 |
| **C. 肉鸽与卫戍协议底层池 / 随机算法** | `10000009`..`10000012` | 高难合约节点拆解、集成战略藏品与事件池机制分析 | P0–P2 |
| **D. 敌方机制与技能模板专项** | `10000013`..`10000015` | Boss 与敌方机制反制逻辑、蓄力/过载技能模板分析 | P1–P2 |

后台注册配置 Schema 约定（禁止出现 `name` / `nickname` 等个人标识字段）：
```yaml
# sources/video_sources.example.yaml (示例结构；本地复制为 video_sources.yaml 使用)
platform: bilibili
schema_version: "1.1"
sources:
  - uid: "10000001"
    group: edge_interaction
    priority: P0
    duties: ["operator_hidden_mechanic", "edge_bug_exploit", "core_logic_breakdown"]
    scope_zh: "干员冷门交互与底层逻辑拆解（示例占位）"
```

---

## 4. 数据模型与物理表结构设计

### 4.1 实体关系图（ER Diagram）

```mermaid
erDiagram
    SYNC_SNAPSHOTS ||--o{ RAW_DOCUMENTS : captures
    SYNC_SNAPSHOTS ||--o{ ENTITY_DIFF_LOG : audits

    OPERATORS ||--o{ OPERATOR_PHASES : has_phases
    OPERATORS ||--o{ OPERATOR_SKILLS : has_skills
    OPERATORS ||--o{ OPERATOR_TALENTS : has_talents
    OPERATORS ||--o{ OPERATOR_MODULES : has_modules
    OPERATORS ||--o{ FRAME_DATA : has_frames

    STAGES ||--o{ STAGE_ENEMY_OVERRIDES : overrides
    ENEMIES ||--o{ STAGE_ENEMY_OVERRIDES : appears_in
    STAGES ||--o{ DROP_RATES : yields

    MECHANIC_GLOSSARY ||--o{ ENTITY_MECHANICS : classifies
    ENTITY_MECHANICS ||--o{ CONFLICT_QUEUE : triggers
    MANUAL_OVERRIDES ||--o{ ENTITY_MECHANICS : supersedes

    OPERATORS {
        text char_id PK
        text name_zh
        text name_en
        text profession
        text sub_profession_id
        int rarity
        text position
        text raw_json
        text content_hash
    }

    OPERATOR_SKILLS {
        text skill_id PK
        text char_id FK
        int skill_index
        text name_zh
        text sp_type
        text skill_type
        json levels_blackboard_json
        json hidden_blackboard_keys_json
    }

    ENEMIES {
        text enemy_id PK
        text name_zh
        text enemy_level
        int mass_level
        json immunities_json
        json levels_stats_json
        text content_hash
    }

    STAGE_ENEMY_OVERRIDES {
        int id PK
        text stage_id FK
        text enemy_id FK
        int level_index
        json overwritten_attrs_json
        json overwritten_immunities_json
        json overwritten_blackboard_json
    }

    MECHANIC_GLOSSARY {
        text mechanic_code PK
        text name_zh
        text name_en
        text category
        text state_machine_key
        text definition
        text formula
        text source_url
        text source_revid
    }

    ENTITY_MECHANICS {
        text mech_id PK
        text entity_type
        text entity_id
        text sub_id
        text mechanic_code FK
        text mechanic_kind
        json structured_params_json
        text summary_zh
        text raw_excerpt
        text source_layer
        text source_uid
        text source_url
        int source_timestamp_sec
        text source_revid
        text discovered_version
        text verification_status
        text patch_status
    }

    FRAME_DATA {
        text frame_id PK
        text entity_type
        text entity_id
        text action_name
        real base_attack_time
        int attack_frame
        int total_frames
        real projectile_speed
        real splash_radius
        text source_layer
        text verified_version
    }

    ENTITY_ALIASES {
        int id PK
        text entity_type
        text entity_id
        text alias
        text alias_type
    }

    SYNC_SNAPSHOTS {
        text snapshot_id PK
        text server
        text game_data_version
        text upstream_commit
        text wiki_rc_cursor
        text created_at
    }

    RAW_DOCUMENTS {
        text doc_id PK
        text snapshot_id FK
        text source_type
        text source_key
        text rev_id
        text content_hash
        text raw_payload
    }

    MANUAL_OVERRIDES {
        text override_id PK
        text target_table
        text target_key
        json patch_payload_json
        text watch_content_hash
        text author
        text updated_at
    }

    CONFLICT_QUEUE {
        int conflict_id PK
        text entity_type
        text entity_id
        text conflict_type
        text left_source
        text right_source
        json diff_detail_json
        text resolution_status
    }

    ENTITY_DIFF_LOG {
        int diff_id PK
        text snapshot_id FK
        text entity_type
        text entity_id
        text change_type
        json field_diffs_json
        int is_undocumented_change
    }

    DROP_RATES {
        int id PK
        text server
        text stage_id FK
        text item_id
        int quantity
        int times
        real sanity_cost
    }
```

### 4.2 核心物理表 DDL 设计（双引擎兼容规范）

> [!TIP]
> 以下 DDL 采用 SQLite 3.45+ 语法编写；迁移至 PostgreSQL 时仅需将 `TEXT` 型 JSON 字段替换为 `JSONB`（加 GIN 索引）、自增主键替换为 `BIGSERIAL`，逻辑约束与索引结构 100% 保持一致。

#### 域 1：版本快照与不可变原始仓
```sql
CREATE TABLE sync_snapshots (
    snapshot_id         TEXT PRIMARY KEY,          -- 例: cn-20261224-001
    server              TEXT NOT NULL,             -- CN / EN / JP / KR / TW
    game_data_version   TEXT,                      -- 官服 dataVersion
    upstream_commit     TEXT,                      -- 上游 Git Commit SHA
    prts_rc_cursor      TEXT,                      -- PRTS recentchanges ISO 时间游标
    terra_rc_cursor     TEXT,                      -- Terra Wiki recentchanges 游标
    status              TEXT NOT NULL,             -- running / passed / failed / published
    created_at          TEXT NOT NULL
);

CREATE TABLE raw_documents (
    doc_id              TEXT PRIMARY KEY,          -- sha256(source_type + source_key + rev_id)
    snapshot_id         TEXT NOT NULL REFERENCES sync_snapshots(snapshot_id),
    source_type         TEXT NOT NULL,             -- gamedata_json / prts_wikitext / terra_wikitext / bili_meta / bili_transcript
    source_key          TEXT NOT NULL,             -- 文件路径 / 页面名 / BV号
    rev_id              TEXT NOT NULL,             -- Git SHA / MediaWiki revid / 采集日期
    content_hash        TEXT NOT NULL,
    raw_payload         TEXT NOT NULL,             -- 原始完整报文，支持离线重解析
    fetched_at          TEXT NOT NULL,
    UNIQUE(source_type, source_key, rev_id)
);
```

#### 域 2：核心实体域（含关卡级覆写与升变处理）
```sql
CREATE TABLE operators (
    char_id             TEXT PRIMARY KEY,          -- 如 char_1035_wisdel / char_1001_amiya2
    base_char_id        TEXT,                      -- 异格/升变关联主干员 ID
    server              TEXT NOT NULL DEFAULT 'CN',
    name_zh             TEXT NOT NULL,
    name_en             TEXT,
    appellation         TEXT,                      -- 英文代号
    profession          TEXT NOT NULL,             -- SNIPER / GUARD / CASTER ...
    sub_profession_id   TEXT NOT NULL,             -- 职业分支如 flinger / lord
    rarity              INTEGER NOT NULL,          -- 1..6
    position            TEXT NOT NULL,             -- MELEE / RANGED
    is_not_obtainable   INTEGER NOT NULL DEFAULT 0,-- 区分肉鸽临时/剧情限定干员
    tag_list_json       TEXT NOT NULL,
    potential_ranks_json TEXT NOT NULL,
    raw_json            TEXT NOT NULL,
    content_hash        TEXT NOT NULL,
    updated_snapshot_id TEXT NOT NULL
);

CREATE TABLE operator_skills (
    skill_id                    TEXT PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id),
    skill_index                 INTEGER NOT NULL,  -- 1 / 2 / 3
    name_zh                     TEXT NOT NULL,
    sp_type                     TEXT NOT NULL,     -- INCREASE_WITH_TIME / INCREASE_WHEN_ATTACK / ...
    skill_type                  TEXT NOT NULL,     -- PASSIVE / MANUAL / AUTO
    range_id                    TEXT,
    levels_json                 TEXT NOT NULL,     -- 1~10级完整参数、文案与原始 blackboard
    hidden_blackboard_keys_json TEXT NOT NULL,     -- 差集挖掘出的未引用隐藏参数清单
    content_hash                TEXT NOT NULL
);

CREATE TABLE operator_modules (
    equip_id            TEXT PRIMARY KEY,          -- 模组 ID（关联 uniequip + battle_equip）
    char_id             TEXT NOT NULL REFERENCES operators(char_id),
    type_name           TEXT NOT NULL,             -- 如 CHA-X / SUM-Y / Δ
    name_zh             TEXT NOT NULL,
    phases_json         TEXT NOT NULL,             -- 1~3级对特性/天赋的完整覆写与追加 candidates
    hidden_blackboard_keys_json TEXT NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE enemies (
    enemy_id            TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    enemy_level         TEXT NOT NULL,             -- NORMAL / ELITE / BOSS
    race_json           TEXT,
    mass_level          INTEGER,                   -- 基础重量
    taunt_level         INTEGER DEFAULT 0,
    immunities_json     TEXT NOT NULL,             -- stun/silence/sleep/frozen/levitate/disarmedCombat...
    levels_stats_json   TEXT NOT NULL,             -- level 0/1/2... 真实属性、技能冷却与 talentBlackboard
    raw_json            TEXT NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE stage_enemy_overrides (
    id                          INTEGER PRIMARY KEY AUTOINCREMENT,
    stage_id                    TEXT NOT NULL,
    enemy_id                    TEXT NOT NULL REFERENCES enemies(enemy_id),
    level_index                 INTEGER NOT NULL DEFAULT 0,
    overwritten_attrs_json      TEXT,              -- 关卡覆写的血/攻/防/抗/移速/重量
    overwritten_immunities_json TEXT,              -- 关卡覆写的异常免疫表
    overwritten_blackboard_json TEXT,              -- 关卡覆写的 talentBlackboard 与技能参数
    effective_hash              TEXT NOT NULL,
    UNIQUE(stage_id, enemy_id, level_index)
);
```

#### 域 3：隐藏机制与帧数据域（核心差异化表）
```sql
CREATE TABLE mechanic_glossary (
    mechanic_code       TEXT PRIMARY KEY,          -- 标准编码: CALC_DIRECT_MUL / STATUS_STUN / SP_LOCKOUT / TARGET_TAUNT
    name_zh             TEXT NOT NULL,
    name_en             TEXT,
    category            TEXT NOT NULL,             -- damage_calc / targeting / status / frame_speed / sp / summon / mode_algo
    state_machine_key   TEXT,                      -- 底层状态机名，如 STUN / CAMOUFLAGE / LEVITATE
    definition_zh       TEXT NOT NULL,
    formula_expr        TEXT,                      -- 数学或逻辑公式文本
    source_url          TEXT,
    source_revid        TEXT,
    updated_at          TEXT NOT NULL
);

CREATE TABLE entity_mechanics (
    mech_id                 TEXT PRIMARY KEY,
    entity_type             TEXT NOT NULL,         -- operator / enemy / stage / relic / mode / global
    entity_id               TEXT NOT NULL,         -- 对应实体 ID，或 mode 名称如 roguelike_jieyuan / garrison
    sub_id                  TEXT NOT NULL DEFAULT 'general', -- skill_3 / talent_2 / module_x_3 / phase_2 / general
    mechanic_code           TEXT REFERENCES mechanic_glossary(mechanic_code),
    mechanic_kind           TEXT NOT NULL,         -- formal_mechanic / blackboard_hidden / edge_interaction / exploit_bug / mode_specific
    tags_json               TEXT NOT NULL,         -- 如 ["不可沉默", "直接乘算", "脱手", "锁面板"]
    structured_params_json  TEXT,                  -- 结构化数值与触发条件，如 {"calc_type": "direct_mul", "snapshot": true}
    summary_zh              TEXT NOT NULL,         -- 精炼可读结论
    raw_excerpt             TEXT NOT NULL,         -- 原文摘录（PRTS 注释 / Blackboard 原键 / 视频口播摘录）
    source_layer            TEXT NOT NULL,         -- L1_blackboard / L2_prefab / L3_prts / L3_terra / L4_video / L5_manual
    source_uid              TEXT,                  -- 仅后台存档的去敏来源 UID（不存昵称，前台视图默认屏蔽）
    source_url              TEXT,                  -- 后台溯源链接（PRTS 链接 / 视频 BV 链接）
    source_timestamp_sec    INTEGER,               -- 视频精确跳转秒数 (?t=...)
    source_revid            TEXT,                  -- Wiki revid 或上游 Commit
    discovered_version      TEXT,                  -- 发现时的游戏版本号或日期
    confidence              REAL NOT NULL DEFAULT 0.8,
    verification_status     TEXT NOT NULL,         -- draft / ai_extracted / auto_parsed / verified / needs_recheck
    patch_status            TEXT NOT NULL DEFAULT 'active', -- active / suspected_fixed / patched_fixed / deprecated
    updated_at              TEXT NOT NULL
);

CREATE INDEX idx_entity_mechanics_lookup
    ON entity_mechanics(entity_type, entity_id, sub_id, patch_status);
CREATE INDEX idx_entity_mechanics_code
    ON entity_mechanics(mechanic_code, mechanic_kind);
CREATE INDEX idx_entity_mechanics_review
    ON entity_mechanics(verification_status, patch_status);

CREATE TABLE frame_data (
    frame_id            TEXT PRIMARY KEY,
    entity_type         TEXT NOT NULL,             -- operator / enemy / summon
    entity_id           TEXT NOT NULL,
    action_name         TEXT NOT NULL,             -- Attack / Skill_2 / Attack_Loop ...
    base_attack_time    REAL,                      -- 面板基础攻击间隔（秒）
    attack_frame        INTEGER,                   -- 30 FPS 下伤害/弹道判定帧（抬手帧）
    backswing_frames    INTEGER,                   -- 后摇帧数
    total_frames        INTEGER,                   -- 完整动作总帧数
    projectile_speed    REAL,                      -- 弹道飞行速度（格/秒）
    splash_radius       REAL,                      -- 溅射半径（格）
    source_layer        TEXT NOT NULL,             -- L2_prefab / L3_prts / L4_video / L5_manual
    source_ref          TEXT,
    verified_version    TEXT,
    UNIQUE(entity_type, entity_id, action_name, source_layer)
);
```

#### 域 4 & 5：别名检索、审计与冲突域
```sql
CREATE TABLE entity_aliases (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    alias               TEXT NOT NULL,             -- 官译多语 + 社区黑话（火陈 / 叔叔 / EW / 界园 / 芋圆洁）
    alias_type          TEXT NOT NULL,             -- official_zh / official_en / official_jp / slang / typo
    UNIQUE(entity_type, entity_id, alias)
);

CREATE INDEX idx_aliases_lookup ON entity_aliases(alias);

CREATE TABLE manual_overrides (
    override_id         TEXT PRIMARY KEY,          -- 对应 overrides/ 下 YAML 文件条目 ID
    target_table        TEXT NOT NULL,
    target_key          TEXT NOT NULL,
    override_mode       TEXT NOT NULL,             -- merge / replace / deprecate
    patch_payload_json  TEXT NOT NULL,
    watch_entity_hash   TEXT,                      -- 监控的 L1/L3 哈希，一旦变化触发复核
    reason              TEXT NOT NULL,
    author              TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE conflict_queue (
    conflict_id         INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    sub_id              TEXT,
    conflict_type       TEXT NOT NULL,             -- value_mismatch / undocumented_buff_nerf / bug_maybe_fixed / override_stale
    left_source         TEXT NOT NULL,
    right_source        TEXT NOT NULL,
    diff_detail_json    TEXT NOT NULL,
    resolution_status   TEXT NOT NULL DEFAULT 'open', -- open / resolved / ignored
    resolved_by         TEXT,
    created_at          TEXT NOT NULL
);

CREATE TABLE entity_diff_log (
    diff_id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id             TEXT NOT NULL REFERENCES sync_snapshots(snapshot_id),
    entity_type             TEXT NOT NULL,
    entity_id               TEXT NOT NULL,
    change_type             TEXT NOT NULL,         -- added / modified / removed
    field_diffs_json        TEXT NOT NULL,
    is_undocumented_change  INTEGER NOT NULL DEFAULT 0,
    created_at              TEXT NOT NULL
);
```

---

## 5. 核心流水线与同步治理设计

### 5.1 四轨增量触发机制
1. **Track A（L1 官表增量）**：定时检查 `ArknightsAssets/ArknightsGamedata` 最新 Commit SHA（或官服 `dataVersion`）；基于 `git diff` 与实体级 `content_hash` 仅重算变更实体，并自动将字段级变化写入 `entity_diff_log`。
2. **Track B（L2 资产按需队列）**：监听 Track A 输出的新增实体或 `prefabKey` / `skillId` 变更事件，仅对受影响干员/敌人触发 `Ark-Unpacker` + `UnityPy` 帧数据解析，避免每次全量解包几十 GB 资源。
3. **Track C（L3 百科游标增量）**：首次初始化分批限速（≤ 1 req/s）拉取目标分类落盘 `raw_documents`；日常仅调用 MediaWiki `list=recentchanges` 按 `prts_rc_cursor` / `terra_rc_cursor` 增量拉取发生修订的页面；企鹅物流按日或活动节点拉取一次掉率矩阵。
4. **Track D（L4 视频情报半自动收集箱）**：不跑全站爬虫，仅接收白名单 UID 公开更新提醒或用户投递到指定收藏夹/清单的 BV 号，走离线半自动抽取流水线并生成去敏人工审阅草案。

### 5.2 四大隐藏机制抽取子管线

#### 子管线 1：Blackboard 未引用键差集挖掘
对每个技能等级、天赋阶段、模组等级执行确定性集合运算：
$$\text{HiddenKeys} = \text{Keys}(\text{blackboard}) \setminus \text{ReferencedKeys}(\text{description})$$
- 自动提取未写入前端文案的隐藏参数（真实内置 CD、叠层上限、额外目标数、召唤物绑定键、元素损伤基数）。
- 跨等级（Lv1→专三、模组 Lv1→Lv3）对比每个键的变化曲线，标记「文案未变但实际参数成长」的隐性收益项。

#### 子管线 2：关卡级敌人覆写展开
解析 `levels/**/*.json` 时，将 `enemyData.overwrittenData` 与全局 `enemies` 基准记录做深合并，生成 `stage_enemy_overrides` 与有效属性视图，避免「查全局图鉴显示不免疫冻结，实战进关却免疫冻结」的经典数据坑。

#### 子管线 3：Wikitext AST 结构化解析
使用 `mwparserfromhell` 对 `raw_documents` 中的 PRTS 源码做 AST 级遍历：
- 抽取 `{{技能}}` / `{{天赋}}` / `{{干员模组}}` / `{{敌人信息}}` 具名参数；
- 抽取 `{{技能类型|...}}`（可沉默/不可沉默/需要目标/可主动关闭）和 `{{异常效果|...}}`（绑定 `state_machine_key`）；
- 按模板节点和章节位置，将每条 `※` 注释与 `<ref>` 脚注精确挂载至 `(entity_type, entity_id, sub_id)`；
- 先跑确定性规则词典提取高频结构化标签（直接乘算、最终乘算、锁面板、脱手、嘲讽、无敌帧），对复杂 Boss 段落再按需运行受限 JSON Schema 抽取（强制标 `ai_extracted`）。

#### 子管线 4：L4 视频情报半自动抽取管线
1. **文本先行**：读取视频标题、简介、分 P 名、关联专栏及 **发布者置顶评论**（第一时间捕捉勘误与「已修复」声明）；抓取阶段自动剥离创作者昵称，仅保留 `uid` 与 `bvid`。
2. **字幕与热词 ASR**：通过用户本地授权登录态读取 CC 字幕或 `ai-zh` 字幕（**强制校验字幕直链含对应 `cid` 防止接口串视频**）；无字幕时提取音轨送本地 ASR（FunASR / Whisper），并**动态注入 `entity_aliases` 生成的方舟专有名词热词表**，解决干员名与黑话听错问题。
3. **关键帧视觉补全**：仅针对画面演示或屏幕花字密集的机制片段，按场景切换抽关键帧做 OCR 或多模态解析，补齐站位、朝向、触发帧等口播未念出的条件。
4. **别名归一化与去敏草案入库**：调用 `entity_aliases` 将口语黑话映射至标准 `char_id` / `enemy_id` / `relic_id`，生成仅含 `source_uid + source_url + source_timestamp_sec` 的去敏 YAML 草案（不写入昵称），经人工确认后合入 `entity_mechanics`（绝不无人审核直接写入 `verified`）。

### 5.3 隐藏机制生命周期与防过期状态机

```mermaid
stateDiagram-v2
    [*] --> draft : "L4 视频收集箱产出草案 / 人工初录"
    [*] --> auto_parsed : "L1 Blackboard 差集 / L3 Wikitext AST 自动解析"
    [*] --> ai_extracted : "L3/L4 复杂文本受限 Schema 抽取"

    draft --> verified : "人工核验通过"
    ai_extracted --> verified : "人工核验并附原文摘录"
    auto_parsed --> verified : "跨源一致或人工确认"

    verified --> needs_recheck : "关联 L1 官表变更 / 公告含修复 / 发布者置顶勘误"
    auto_parsed --> needs_recheck : "关联 L1 官表变更或跨源冲突"

    needs_recheck --> verified : "复核确认机制依然生效"
    needs_recheck --> patched_fixed : "确认已在某版本被官方修复"
    needs_recheck --> deprecated : "机制描述过时或被新条目替代"

    patched_fixed --> [*] : "归档保留历史溯源 (默认查询隐藏)"
    deprecated --> [*] : "归档保留历史溯源"
```

---

## 6. 存储选型与对外服务层设计

### 6.1 双引擎适配策略
- **SQLite（推荐作为默认构建产物与分发格式）**：开启 WAL + FTS5 + JSON1（可选 `sqlite-vec`），构建输出为单个不可变 `.db` 文件，天然适配本地 CLI、AI Agent / MCP Server、离线客户端及 GitHub Releases 快照分发。
- **PostgreSQL（推荐作为在线多端服务存储）**：通过同一套迁移脚本（如 Alembic）建表，启用 `JSONB` + GIN 索引 + `pgroonga` 中文分词 + `pgvector`，支撑在线图鉴网站、多人并发审核后台与高并发 API。

### 6.2 标准只读查询视图与服务契约
消费端不直接拼接五层底层表，而是通过三类标准视图/接口读取已融合的结果：
1. **`v_operator_effective_profile`（干员有效全貌视图）**：自动聚合 L1 基础面板 + 模组覆写 + Blackboard 隐藏参数 + L2 帧数据 + 处于 `patch_status = 'active'` 的 L3/L4 隐藏机制 + L5 人工裁决覆写；前台视图自动剥离 `source_uid` 等后台溯源标识，仅暴露机制事实、来源层级、版本号与可信状态。
2. **`v_stage_effective_enemies`（关卡真实敌人视图）**：将 `enemies` 与 `stage_enemy_overrides` 实时合并，直接给出该关内每个敌人的真实四维、免疫状态与覆写后的技能冷却。
3. **统一检索出口（Alias-First Search）**：查询输入（如「芋圆洁」「水陈」「界园逃课」「直接乘算」）先过 `entity_aliases` 与 `mechanic_glossary` 归一化，再走 FTS5 联合检索实体与机制说明，返回带证据链的结构化结果；未来可直接外包一层 **MCP Server** 供 AI 实时查库，或封装为只读 **REST / GraphQL API**。

---

## 7. 质量门禁、发布与合规体系

### 7.1 数据质量门禁（CI 必过检查）
每次增量同步生成候选快照后，必须通过四类自动化校验才允许标记为 `published`：
1. **参照完整性检查**：所有技能、天赋、模组、关卡覆写、机制挂载记录的外键/目标实体 ID 必须在主表中真实存在，零孤儿记录。
2. **Schema 漂移守卫**：对比新旧官表键集合与枚举值，发现鹰角新增字段、新职业分支或新异常状态时输出《Schema Drift 报告》并允许非破坏性入库（写入 `raw_json`），严禁静默丢数据或直接崩溃。
3. **机制回归黄金测试集（Golden Test Suite）**：维护一组高复杂度代表实体与机制断言，每次构建自动回归校验：
   - 干员类：玛恩纳（蓄力/嘲讽/反伤）、维什戴尔（召唤物/隐匿/弹药）、塑心 & 逻各斯（元素损伤与爆条）、凯尔希（Mon3tr 召唤物属性与治疗规则）、安洁莉娜（失重范围与重量变化）、鸿雪（打字机继承与攻速）、多萝西（陷阱与连锁判定）。
   - 关卡与敌人类：至少覆盖 3 个含 `overwrittenData` 覆写抗性的经典高难关与多阶段 Boss。
   - 帧数与公式类：验证 30 FPS 攻速取整与边界截断 `[20, 600]`（含历史版本参数校验）及四舍六入五成双规则无回归偏移。
4. **暗改与冲突日报**：自动输出 `entity_diff_log` 与新增 `conflict_queue` 摘要，方便维护者一眼看出本次热更有哪些未公告数值调整。

### 7.2 版权、隐私与站点合规红线
1. **协议合规与来源去敏**：PRTS Wiki 内容遵循 **CC BY-NC-SA 4.0**，需保留协议规定的来源标注且严禁违规商业化；L4 视频情报源实行**前后台分离与去敏存储**，后台仅以 `uid`、`职责标签` 及 `bvid + 时间戳` 维护内部复核溯源，不存储、不命名、不对外展示任何创作者昵称或无关个人标识。
2. **游戏资产边界**：《明日方舟》游戏数据与美术资源版权归鹰角网络及各地区发行商所有，本库仅限学习研究、个人工具与非商业社区用途；仓库不保存、不分发任何客户端解密密钥或商业闭源二进制。
3. **平台友好与零对抗原则**：
   - Wiki 接口严格限速 ≤ 1 req/s、带明示身份的 `User-Agent`，日常仅走 `recentchanges` 增量；
   - B 站严禁高频爬取，严禁尝试绕过登录态、风控（`-352`）或任何验证码机制，L4 采集严格限定在用户本地授权的收藏夹/白名单低频半自动投递范围内。

---

## 8. 未来施工目录蓝图（仅供参考，暂不创建）

正式开工时，推荐在工作区按如下模块化结构组织代码，保证采集层、解析层、人工补丁层与消费层物理隔离：

```text
AKMujica/
├── docs/
│   └── architecture-design.md        # 本架构设计文档
├── sources/
│   ├── upstreams.yaml                # L1/L3 上游仓库与 API 端点配置
│   ├── video_sources.yaml            # L4 去敏视频情报源清单（仅记录 uid、职责与优先级，不存昵称）
│   └── glossary_rules.yaml           # 确定性机制词典与标签映射规则
├── overrides/                        # L5 人工审计补丁（最高优先级，Git 管控）
│   ├── operators/
│   ├── enemies/
│   ├── modes/
│   └── video_inbox/                  # L4 收集箱产出的待审 YAML 草案
├── schemas/
│   ├── sqlite/                       # SQLite DDL 与 FTS5 视图迁移脚本
│   └── postgres/                     # PostgreSQL DDL 迁移脚本（按需）
├── pipelines/
│   ├── l1_gamedata/                  # 官表拉取、Blackboard 差集与 overwrittenData 展开
│   ├── l2_assets/                    # Prefab / Spine 帧数据按需解析
│   ├── l3_wiki/                      # MediaWiki recentchanges 客户端与 AST 解析器
│   ├── l4_video_inbox/               # B 站收藏夹/字幕/热词 ASR/草案生成
│   └── fusion/                       # 别名归一化、跨源对账、状态机流转与冲突队列
├── serving/                          # 只读查询 SDK / MCP Server / REST API
└── tests/
    └── golden/                       # 机制回归黄金测试集与 Schema 漂移测试
```
