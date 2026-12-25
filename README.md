# AKMujica — 《明日方舟》多源融合数据库与隐藏机制同步系统

依据 [架构设计文档 (ADD v1.1)](docs/architecture-design.md) 与 [构建方案](docs/build-plan.md) 实现的五层多源融合《明日方舟》数据库、隐藏机制同步流水线与只读服务层。

## 架构概览

- **L1 官表层** (`pipelines/l1_gamedata/`)：接入 `ArknightsAssets/ArknightsGamedata`（CN 备用 `Kengxxiao/ArknightsGameData`），支持选择性缓存拉取、干员/升变/技能/天赋/模组/召唤物/敌人/关卡/道具/基建/肉鸽藏品幂等入库、Blackboard 未引用隐藏参数与隐性成长差集挖掘、关卡 `overwrittenData` 展开、实体级 Diff 日志与非破坏性 Schema 漂移守卫。
- **L2 战斗资产层** (`pipelines/l2_assets/`)：30 FPS 逻辑帧攻速与 C#/.NET 银行家舍入（四舍六入五成双，支持 `[20, 600]` 与历史 `[10, 600]` 截断）以及按需 Spine/Prefab 帧与弹道参数提取。
- **L3 百科与统计层** (`pipelines/l3_wiki/`)：合规限速（≤ 1 req/s、单并发、带 UA、`recentchanges` 游标续传）的 PRTS / Terra MediaWiki 客户端、`mwparserfromhell` AST 精确挂载 `※` 与 `<ref>` 注释并支持从 `raw_documents` 离线重算、以及企鹅物流掉率矩阵同步。
- **L4 视频情报收集箱** (`pipelines/l4_video_inbox/`)：严格去敏与定向白名单模板（公开仓库仅含占位示例 [sources/video_sources.example.yaml](sources/video_sources.example.yaml)，本地使用时复制为 gitignored 的 `sources/video_sources.yaml`），禁止全站爬取与反爬绕过、禁止落库任何创作者昵称、强制 `cid` 字幕校验、支持热词导出与人工审阅 YAML 草案流转。
- **L5 人工覆写与融合层** (`pipelines/fusion/` & `overrides/`)：社区别名归一化、Git 版本化 L5 YAML 补丁与 `watch_entity_hash` 过期检测、机制防过期状态机与跨源按维冲突裁决队列。
- **对外只读服务层** (`serving/`)：只读查询 SDK（`AKMujicaClient`）、Alias-First FTS5 检索引擎、Typer CLI、FastAPI REST API 与零外依赖 stdio JSON-RPC 2.0 MCP Server；全公开出口严格隔离后台 `source_uid` 与 L4 私有链接。
- **数据质量门禁与黄金回归** (`pipelines/qa/` & `tests/golden/`)：四道自动化门禁（参照完整性、Schema 漂移、隐私与协议合规、暗改冲突审计）、去敏每日审计报告以及涵盖 8 位高复杂干员、关卡覆写、30 FPS 舍入与 SQLite/PostgreSQL 双引擎一致性的黄金测试集。

## 目录结构

```text
AKMujica/
├── akmujica/               # 共享配置、哈希、Pydantic 契约与 SQLite DB 层
├── docs/                   # 架构设计文档 (ADD v1.1) 与构建方案
├── sources/                # 上游配置、去敏 L4 UID 清单与确定性机制词典规则
├── overrides/              # L5 人工审计 YAML 补丁（operators / modes / video_inbox）
├── schemas/                # SQLite 与 PostgreSQL 双引擎 DDL 与公开视图
├── pipelines/              # l1_gamedata / l2_assets / l3_wiki / l4_video_inbox / fusion / qa / sync.py
├── serving/                # 只读 SDK、CLI、FastAPI REST 与 stdio MCP Server
└── tests/                  # 各模块单测与 golden 黄金回归测试集
```

## 快速开始

### 1. 运行端到端同步并生成本地 SQLite 库

```powershell
.venv\Scripts\python.exe -m pipelines.sync --max-levels 12
```

产物默认输出至 `data/akmujica.db`、`data/audit_report.md` 与 `data/audit_report.json`。

### 2. CLI 查询

```powershell
# 查看库状态与快照统计
.venv\Scripts\python.exe -m serving.cli stats

# 别名优先检索（支持外号如 叔叔 / EW / 芋圆洁 及机制术语）
.venv\Scripts\python.exe -m serving.cli search "EW"
.venv\Scripts\python.exe -m serving.cli search "凋亡损伤"

# 查看干员全貌（面板、隐藏 Blackboard 键、活跃机制与 L5 覆写）
.venv\Scripts\python.exe -m serving.cli operator "叔叔"

# 查看关卡真实敌人与 overwrittenData 覆写
.venv\Scripts\python.exe -m serving.cli stage "12-20"

# 查看道具企鹅物流掉率
.venv\Scripts\python.exe -m serving.cli drops "固源岩"
```

### 3. 启动 REST API / 本地 MCP Server

```powershell
# FastAPI 只读接口 (http://127.0.0.1:8000/docs)
.venv\Scripts\python.exe -m serving.cli serve-api --host 127.0.0.1 --port 8000

# 本地 stdio MCP Server
.venv\Scripts\python.exe -m serving.cli serve-mcp
```

### 4. 运行全量测试与质量门禁

```powershell
.venv\Scripts\pytest.exe tests/
```

### 5. 构建并运行 Mujica CC Studio 离线桌面工作台

```powershell
# 1) 从本地完整库导出智能瘦身且过二进制隐私门禁的离线客户端库（自动编译 473 名干员中文仿真原语与 2254 敌人中文标签）
.venv\Scripts\python.exe -m pipelines.export_client_db

# 1b) 也可单独增量重编全图鉴 16 类中文仿真效果原语与敌人机制标签（支持接入 AI 草案门禁）
.venv\Scripts\python.exe -m pipelines.compile_operator_primitives --db studio/resources/akmujica_client.db

# 2) 使用真实 Electron 35 Node 运行全量 JS 单元、473 全干员干跑与 MCP 端到端测试
node studio/scripts/run-electron-tests.cjs

# 3) 开发模式启动工作台 / 打包 Windows x64 绿色便携版（输出至 studio/release/win-unpacked/）
pnpm --dir studio start
pnpm --dir studio pack
```

### 6. 增量 `.akpack` 热更包制作与导入

当国服实装新干员、新敌人、新危机合约地图/词条或补充了核验原语时，无需重装工作台，可通过增量 `.akpack` 热更包（支持拖拽至桌面端或点击左侧「热更包」导入）秒级覆盖：

```powershell
# 对比旧版与新版客户端库自动打包差异干员、敌人、原语、词条与离线 WebP 图标（内置 19 条隐私门禁）
.venv\Scripts\python.exe -m pipelines.export_akpack_delta `
  --old-db old_client.db `
  --new-db studio/resources/akmujica_client.db `
  --assets-dir studio/resources `
  --output studio/userdata/akpacks/delta_update.akpack

# 或按显式 ID 打包指定新干员 / 新敌人 / 新合约地图
.venv\Scripts\python.exe -m pipelines.export_akpack_delta `
  --new-db studio/resources/akmujica_client.db `
  --char-ids char_479_sleach,char_1042_phatm2 `
  --enemy-ids enemy_10058_cjfrog `
  --output studio/userdata/akpacks/explicit_hotfix.akpack
```

工作台优先加载便携目录 `studio/userdata/` 下的 `akmujica_client.db`、`custom_operators.json`、`custom_primitives.json`、`custom_enemies.json`、`custom_stages.json`、`custom_crisis_runes.json` 与 `assets/{avatars,skills,enemies}/*.webp`，开箱即生效。

### 7. 接入 Studio 本地外部 MCP Server（外部 AI 协助无作业开荒与首杀寻优）

`studio/scripts/mcp-server.cjs` 提供零额外依赖的本地 stdio JSON-RPC 2.0 MCP 服务，可将全图鉴 473 人中文原语检索（常规主流 + 冷门奇兵 + 协同搭配）、30 FPS 沙盒补丁验真、首杀成轴率/帧容错/50 号公会并发开凹面积评分，以及待审验真方案队列暴露给外部 AI 客户端（Claude Desktop / Cursor / Antigravity 等）：

```powershell
# 本地命令行快速启动（通过 Electron 35 内置 Node 保证 node:sqlite 零依赖可用）
$env:ELECTRON_RUN_AS_NODE = "1"
.\studio\node_modules\electron\dist\electron.exe .\studio\scripts\mcp-server.cjs --userdata .\studio\userdata
```

在外部 AI 客户端的 `mcp_config.json` 中挂载示例：

```json
{
  "mcpServers": {
    "mujica-cc-studio": {
      "command": "C:\\Users\\<you>\\AKMujica\\studio\\node_modules\\electron\\dist\\electron.exe",
      "args": [
        "C:\\Users\\<you>\\AKMujica\\studio\\scripts\\mcp-server.cjs",
        "--userdata",
        "C:\\Users\\<you>\\AKMujica\\studio\\userdata"
      ],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1"
      }
    }
  }
}
```

暴露的 9 个核心 MCP 工具：
- `studio_get_battlefield_snapshot` / `studio_inspect_wave_or_route`：战场快照与波次路径逐帧 ETA 侦察
- `studio_query_counter_operators` / `studio_get_operator_primitives`：全图鉴 473 人 + 热更干员多维对策检索（主流/冷门奇兵/协同线索/50 号池拥有情况）与中文原语查询
- `studio_get_current_playbook` / `studio_simulate_playbook_patch`：读取当前轴并提交 `patchOps` 在 30 FPS 沙盒极速验真
- `studio_evaluate_stability` / `studio_rank_proposals` / `studio_submit_verified_proposal`：帧容错扰动扫描（标出 1 帧死窗与 `<5f` 过密停帧）、随机风险惩罚、50 号公会并发开凹面积排序，以及仅放行验真方案写入 `userdata/proposals.json` 供组员审阅采纳。

## 开源协议与版权合规说明

- **代码开源协议**：本仓库源代码遵循 **[MIT License](LICENSE)** 开源。
- **不包含游戏素材与数据库**：公开源码库不包含任何游戏解包美术资源（`.webp`）、离线 SQLite 数据库（`.db`）或私有 UID 清单，用户可通过内置管线脚本在本地拉取与构建。
- **PRTS Wiki 内容**：遵循 **CC BY-NC-SA 4.0** 协议，库内 `L3_prts` 条目保留来源链接与修订号，请勿用于违反协议的商业用途。
- **《明日方舟》游戏版权**：归鹰角网络（Hypergryph）及各地区发行商所有，本项目仅供个人学习、研究与非商业社区工具使用。
- **L4 隐私与去敏**：L4 视频情报源严格遵循前后台隔离与去敏原则，前台视图、公开 API、CLI、MCP、公开源码仓库与公开审计报告严禁暴露真实 `source_uid` 或创作者身份标识。
