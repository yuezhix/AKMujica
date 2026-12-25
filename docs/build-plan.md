# 明日方舟数据库（含隐藏机制同步）构建方案

## 1. 核心难点：拆解「隐藏机制」的四个来源层

在《明日方舟》中，玩家口中的「隐藏机制」并非存放在单一数据源里，而是分布在四个彼此互补的层级。如果只拉取静态解包 JSON，会缺失大量实战关键信息（帧数、乘区细节、索敌优先级、交互特例）；如果只抓 Wiki 文本，又难以精确查询、统计和自动化对账。

因此，架构设计的第一原则是**四层数据源解耦 + 全字段血缘溯源（Provenance）**，让每一条机制都能追查到「来自哪一层、对应哪个游戏版本/Wiki 修订号、当前可信状态是什么」。

```mermaid
flowchart TD
    subgraph L1["Layer 1: 官服解包静态表"]
        S1["ArknightsAssets/ArknightsGamedata (多服主力)"]
        S2["Kengxxiao/ArknightsGameData (CN 备用)"]
        S3["MooncellWiki/torappu + OpenArknightsFBS (自解包兜底)"]
    end

    subgraph L2["Layer 2: 客户端战斗资产 (按需深度层)"]
        S4["Ark-Unpacker / UnityPy (Prefab 与 Buff 节点)"]
        S5["Spine 动画事件帧 (抬手帧/前摇/后摇)"]
    end

    subgraph L3["Layer 3: 社区实测与百科统计"]
        S6["PRTS Wiki API (MediaWiki + SMW + Wikitext 注释)"]
        S7["Terra Wiki API (arknights.wiki.gg Cargo/Notes)"]
        S8["Penguin Statistics API (企鹅物流掉率)"]
    end

    subgraph L4["Layer 4: 本地人工审计层"]
        S9["Manual Overrides (版本化 YAML 补丁)"]
    end

    subgraph ETL["增量抽取与融合流水线"]
        E1["表结构标准化 + Blackboard 隐藏键挖掘"]
        E2["Wikitext AST 解析 + 机制规则标签化"]
        E3["跨源对账 / 暗改 Diff / 冲突队列"]
    end

    subgraph DB["统一存储与服务层"]
        D1["核心实体表 + 隐藏机制表 + 帧数据表"]
        D2["全文检索 (FTS5/PG) + 社区别名映射"]
        D3["API / CLI / MCP / 静态快照导出"]
    end

    L1 --> E1
    L2 --> E1
    L3 --> E2
    E1 --> E3
    E2 --> E3
    L4 --> E3
    E3 --> D1
    D1 --> D2
    D2 --> D3
```

---

## 2. 公开数据源清单与接入策略

### Layer 1：官方静态数据表（基础事实底座）
- **主力源**：`ArknightsAssets/ArknightsGamedata`（自动化维护，覆盖 CN / EN / JP / KR / TW 多服）。
- **备用源**：`Kengxxiao/ArknightsGameData`（CN 主库持续更新；注意 `ArknightsGameData_YoStar` 已于 2025 年底归档，国际服不要依赖旧库）。
- **自解包兜底**：若第三方仓库滞后或停更，使用 `MooncellWiki/torappu` 配合 `MooncellWiki/OpenArknightsFBS`（FlatBuffers `.fbs` Schema）直接解包官服热更。
- **美术与图标资源**：`yuanyan3060/ArknightsGameResource`（头像、立绘、职业图标、道具图标）。
- **必须重点解析的「准隐藏字段」**：
  - `character_table.json` / `skill_table.json` / `char_patch_table.json`（升变干员）：提取完整 `blackboard` 数组，而非仅渲染文案。
  - `uniequip_table.json` + `battle_equip_table.json`：解析模组 1–3 级对特性（Trait）和天赋（Talent）的覆写与追加 `candidates`。
  - `enemy_database.json` + `enemy_handbook_table.json`：提取真实数值（补齐图鉴 S/A/B/C 评级）、重量 `massLevel`、嘲讽 `tauntLevel`、各类异常抗性布尔表（晕眩/沉默/沉睡/冻结/浮空/战栗等）、`talentBlackboard` 与敌方技能冷却参数。
  - `levels/**/*.json`：展开 `waves` / `routes` / `predefines` / `runes`，**特别注意解析 `enemyData.overwrittenData`**（同一敌人在不同关卡的数值、免疫表、重量常被关卡级覆写）。
  - `range_table.json`、`building_data.json`、`roguelike_topic_table.json`、`sandbox_perm_table.json`。

### Layer 2：客户端战斗 Prefab 与帧数据（进阶精度层）
> 适合需要精确对轴、DPS 模拟、抬手/弹道判定的场景；若偏百科检索与资料查询，可先依赖 Layer 3 的 PRTS 实测数据，后期按需接入。

- **解包工具链**：`isHarryh/Ark-Unpacker` 或 `MooncellWiki/torappu` + `UnityPy`。
- **提取目标**：
  - **30 FPS 逻辑帧数据**：Spine 动画事件中的攻击判定帧（`OnAttack`）、技能触发帧、后摇帧，用于结合公式 `round(baseAttackTime * 30 / clamp(attackSpeed, 10, 600) * 100)` 推算真实攻击帧间隔。
  - **弹道与判定参数**：写在 Unity Prefab 组件中、未进入 Excel 表的溅射半径（Splash Radius）、弹道速度、索敌器类型与优先级。
  - **Buff 节点属性**：直接乘算/最终乘算标记、是否随召唤物/本体退场清除、是否可被沉默或驱散。

### Layer 3：社区实测与机制百科（隐藏机制核心来源）
- **PRTS Wiki（主力中文机制源）**：`https://prts.wiki/api.php`
  - **语义查询**：Semantic MediaWiki 的 `action=ask` 与 `Special:ExportRDF` 查询结构化属性。
  - **源码拉取**：`action=query&prop=revisions&rvprop=content|ids|timestamp` 获取原始 Wikitext 与 Lua 数据模块（`模块:...`）。
  - **核心抽取内容**：
    1. 干员页技能/天赋/模组下的 `※` 注释与勘误（如实际乘区、锁面板与否、实际生效周期、技力锁、脱手判定、已知交互特例）；
    2. `{{技能类型|...}}`（可沉默/不可沉默、需要目标、可主动关闭、一次性等非官方高价值标签）；
    3. `{{异常效果|...}}`（映射至底层状态机如 `STUN`、`LEVITATE`、`CAMOUFLAGE`）；
    4. 敌人页面的「能力详解/机制说明」（转阶段无敌帧、锁血、隐匿反隐、召唤条件）；
    5. 「机制与数据导航」下的全局底层规则页（伤害计算与四舍六入五成双、技力冷却槽 $10^{-5}$ 秒结算、索敌权重与嘲讽叠加、重量与位移力度、元素损伤与爆条机制、护盾与屏障结算顺序）。
- **Arknights Terra Wiki（英文交叉验证源）**：`https://arknights.wiki.gg/api.php`
  - 利用 Extension:Cargo 查询结构化表，并抓取 `Notes` / `Mechanics` / `Trivia` 区块，用于多语术语对齐和国际服差异核对。
- **企鹅物流（掉率统计源）**：`https://penguin-stats.io/PenguinStats/api/v2/...`
  - 同步公开关卡掉率矩阵（Matrix）、物品表与样本量。

### Layer 4：本地人工审计补丁层（Manual Overrides）
- 以 Git 管理的 YAML/JSON 文件按实体组织（如 `overrides/operators/char_1035_wisdel.yaml`）。
- 用于收录「新干员/新 Boss 刚实测出来但 PRTS 尚未整理」的机制，或人工裁决上下游冲突。
- **隔离原则**：自动同步流水线只读不写 Layer 4；每条补丁绑定失效检查条件（如目标官表哈希或 Wiki `revid` 变更时发出人工复核提醒）。

---

## 3. 隐藏机制自动化同步流水线设计

### 3.1 三轨增量触发机制（避免全量盲抓）
1. **轨道 A（游戏表变更驱动）**
   - 定时检查 `ArknightsAssets/ArknightsGamedata` 最新 Commit SHA（或官服 `version` 的 `dataVersion`）。
   - 仅拉取 `git diff` 涉及的 JSON 表并计算实体级 Content Hash，只更新发生变化的干员、技能、敌人、模组与关卡。
2. **轨道 B（Wiki 增量流驱动）**
   - 首次初始化按分类列表低频拉取并本地落盘原始 Wikitext（存档 `pageid` + `revid`）。
   - 后续同步**严禁全站轮询**，改为调用 MediaWiki `list=recentchanges` API（记录上次同步的 `rcstart` 时间戳游标），仅拉取目标命名空间/分类下发生修订的页面，按 `revid` 幂等更新。
   - **抓取礼仪**：全局限速 ≤ 1 req/s，使用单个连接串行或极低并发，携带清晰 `User-Agent`（含项目名与联系方式），严格遵守 `continue` 分页与指数退避重试。
3. **轨道 C（Prefab/帧数据按需触发）**
   - 仅在轨道 A 检测到新增实体 ID 或现有实体的 `prefabKey` / `skillId` 发生变化时，才将其加入帧数据解析队列。

### 3.2 核心抽取算法（把「隐藏信息」变结构化）

#### 方法 1：Blackboard 未引用键自动差集挖掘（高信噪比、零人工成本）
游戏内技能/天赋文案使用 `{key:format}` 占位符引用 `blackboard` 参数。ETL 对每个技能等级、天赋阶段、模组等级执行自动差集：
$$\text{HiddenKeys} = \text{Keys}(\text{blackboard}) \setminus \text{ReferencedKeys}(\text{description})$$
- 所有存在于 `blackboard` 但文案未展示的键（如隐藏内置 CD、真实叠层上限、触发概率、额外目标数、召唤物/Buff 内部参数）自动提取并写入 `entity_mechanics`（标注 `source_layer = "blackboard_diff"`）。
- 同时跨等级对比 `blackboard`，自动标出「随专精/潜能/模组实际变化但文案没写明白」的隐性成长项。

#### 方法 2：Wikitext AST 结构化解析
使用 `mwparserfromhell` 解析 PRTS 原始 Wikitext（避免脆弱的正则整页匹配）：
- **模板参数提取**：精准抓取 `{{技能}}`、`{{天赋}}`、`{{干员模组}}`、`{{技能类型}}`、`{{异常效果}}`、`{{敌人信息}}` 的具名参数。
- **注释行挂载**：将所有 `※` 开头行与 `<ref>` 注释按所在模板/章节上下文精确挂载到 `(entity_type, entity_id, sub_id)`（例如精确到某干员 3 技能专三，而不是笼统堆在干员页尾）。

#### 方法 3：规则引擎优先 + 可选 LLM 受限抽取
- **第一层（确定性规则词典）**：将高频机制术语直接映射为标准化代码与结构化字段（如乘区类型 `direct_mul`/`final_mul`、锁面板 `snapshot`、可否沉默 `silenceable`、脱手生效 `persistent`、索敌偏好 `target_priority`、元素损伤类型、无敌/霸体帧）。
- **第二层（可选 LLM 辅助抽取）**：针对复杂自然语言段落（如 Boss 多阶段交互、特殊机制联动），使用严格 JSON Schema 抽取结构化三元组，强制落库 `status = "ai_extracted"` 并附带原文摘录、页面 URL 与 `revid`，防止幻觉污染主库。

#### 方法 4：跨源对账与暗改告警（Diff & Audit）
每次同步自动产出审计报告，重点捕捉三类异常：
1. **官方暗改**：官表数值、抗性表、`overwrittenData` 或 `blackboard` 变更，但游戏公告未提及或 Wiki 注释尚未更新。
2. **注释失效风险**：当某干员/敌人官表发生实质变更时，将其关联的 PRTS 注释与人工补丁标为 `needs_review`。
3. **跨源数值冲突**：官表解析值与 PRTS/Terra Wiki 文本数值不一致时，写入 `conflict_queue` 等待人工或规则裁决，绝不静默覆盖。

---

## 4. 数据库 Schema 设计

### 存储引擎选型建议
| 场景 | 推荐方案 | 理由 |
| :--- | :--- | :--- |
| 本地工具 / AI Agent 知识库 / 单机离线分发 | **SQLite**（WAL + FTS5 + JSON1，可选 `sqlite-vec`） | 单文件易分发、零运维、查询毫秒级、天然适配版本快照发布 |
| 线上 Web 图鉴 / 多端并发服务 / 复杂分析 | **PostgreSQL**（JSONB + `pgroonga` 中文检索 + `pgvector`） | 并发写入强、JSONB 索引完善、便于构建线上 API 与管理后台 |

### 五大核心表域

1. **版本与血缘域（Provenance）**
   - `sync_snapshots`：`snapshot_id`, `server` (`CN`/`EN`/`JP`/`KR`), `game_data_version`, `upstream_commit`, `wiki_rc_cursor`, `created_at`
   - `raw_wiki_pages`：`wiki_source` (`prts`/`terra`), `page_title`, `page_id`, `rev_id`, `rev_timestamp`, `wikitext`, `content_hash`（保留原文，解析器升级时可直接本地重跑，无需重新抓站）

2. **核心实体域（Normalized Entities）**
   - `operators` / `operator_phases` / `operator_skills` / `operator_talents` / `operator_modules` / `summons`
   - `enemies` / `enemy_levels` / `stages` / `stage_waves` / `stage_enemy_overrides`
   - `items` / `roguelike_relics` / `base_skills`
   - *设计约定*：高频查询字段（职业、分支、星级、费用、阻挡、攻速、各类抗性）做强类型列；原始 `blackboard` 与冷门扩展字段保留 `raw_json`，确保无损。

3. **隐藏机制与帧数据域（核心差异化表）**
   - `mechanic_glossary`：`mechanic_code`（主键，如 `CALC_DIRECT_MUL`、`STATUS_LEVITATE`、`SP_LOCKOUT`）, `name_zh`, `name_en`, `category`, `definition`, `formula`, `source_url`, `source_revid`
   - `entity_mechanics`：
     - 定位：`entity_type` (`operator`/`enemy`/`stage`/`relic`), `entity_id`, `sub_id` (`skill_3`/`talent_1`/`module_x_3`/`phase_2`)
     - 内容：`mechanic_code`, `tags` (JSON 数组), `params` (JSON 数值与条件), `description`（精炼说明）, `raw_excerpt`（原文摘录）
     - 血缘与状态：`source_layer` (`blackboard_diff`/`prefab`/`prts_wiki`/`terra_wiki`/`manual_override`), `source_ref`, `source_revid`, `confidence`, `status` (`verified`/`auto_parsed`/`ai_extracted`/`needs_review`/`deprecated`)
   - `frame_data`：`entity_id`, `action_name` (`Attack`/`Skill_2` 等), `base_interval_sec`, `attack_frame`, `total_frames`, `projectile_speed`, `splash_radius`, `source_layer`, `verified_version`

4. **检索与统计辅助域**
   - `entity_aliases`：`entity_type`, `entity_id`, `alias`, `lang_or_type`（收录中/英/日/韩官译 + 社区常用外号如「水陈」「叔叔」「维什戴尔/EW」「异德」，大幅提升用户与 Agent 检索命中率）
   - `drop_rates`（同步自企鹅物流：`stage_id`, `item_id`, `quantity`, `times`, `sanity_per_drop`, `server`）

5. **覆写与审计域**
   - `manual_overrides`（由 Git 中 YAML 编译导入，优先级最高）
   - `conflict_queue`（记录跨源差异、待复核条目及处理结论）

---

## 5. 分阶段落地路线

### Phase 1：静态表底座 + Blackboard 隐藏参数挖掘（约 1 周）
- 搭建项目脚手架（推荐 Python 3.12 + Pydantic v2 + SQLite/SQLAlchemy 或 DuckDB，亦可按需用 TypeScript/Go）。
- 接入 `ArknightsAssets/ArknightsGamedata`，完成干员、技能、天赋、模组、敌人、关卡（含 `overwrittenData`）的幂等入库。
- 实现 **Blackboard 差集提取器**，自动生成首批隐藏参数条目与版本 Diff 报告。

### Phase 2：PRTS / Terra Wiki 增量同步与注释结构化（约 1–2 周）
- 实现合规的 MediaWiki 客户端（限速、缓存、`recentchanges` 游标增量）。
- 编写 `mwparserfromhell` 解析器，抽取 `※` 注释、`{{技能类型}}`、`{{异常效果}}`、敌人机制与全局规则页。
- 落地 `entity_mechanics` 表、`entity_aliases` 别名表、FTS5 全文索引及 `manual_overrides` 补丁机制。

### Phase 3：检验回归 + 统计与进阶帧数据（按需，1–2 周）
- 编写**机制回归测试集**：选取机制复杂度高的代表干员/敌人（例如玛恩纳、维什戴尔、塑心、逻各斯、鸿雪、多阶段 Boss），验证乘区、元素损伤、嘲讽、召唤物继承和关卡覆写解析是否准确。
- 按需接入 Penguin Stats 掉率 API，以及 `Ark-Unpacker`/`UnityPy` 帧数据提取流水线。

### Phase 4：自动化调度与对外交付
- 使用 GitHub Actions（或本地定时任务）监听上游更新 → 自动执行增量 ETL → 跑完回归测试 → 自动发布带版本号的数据库快照与变更日志。
- 按消费端需求封装出口：本地 MCP Server（供 AI 直接查库）、FastAPI / Hono REST API、或静态 JSON 分片。

---

## 6. 关键工程风险与合规边界

1. **版权与协议合规**：
   - PRTS Wiki 内容遵循 **CC BY-NC-SA 4.0** 协议，库内每条来自 Wiki 的机制必须保留署名与来源链接，且不得用于违反协议的商业用途。
   - 游戏数据与美术素材版权归鹰角网络（Hypergryph）及各地区发行商所有，仅作个人学习、社区工具或非商业资料库用途。
2. **Wiki 站点友好性**：
   - 严禁高并发全站爬取；首次建库尽量分批限速并永久缓存 `raw_wiki_pages`，日常仅走 `recentchanges` 增量接口。
3. **Schema 漂移防护**：
   - 鹰角大版本更新时经常给 FlatBuffers/JSON 加字段或改枚举（如新职业分支、新元素损伤、新异常状态、升变形态）。解析器必须采用**宽松读取 + 未知字段告警（而非静默丢弃或直接崩溃）**策略，保证热更当天流水线不断链。
