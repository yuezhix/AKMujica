# Mujica CC Studio — 开源协议与数据合规声明

本项目源代码以 **MIT License** 开源，仅供《明日方舟》玩家社区学习、研究与非商业战术演练使用，严禁用于任何商业售卖、付费门槛分发或违规商用用途。

## 1. 游戏数据与社区百科版权

- **《明日方舟》游戏数据与数值版权**：归鹰角网络（Hypergryph）及各地区发行商所有。上游公开静态解包数据来自 `ArknightsAssets/ArknightsGamedata`（备用 `Kengxxiao/ArknightsGameData`）。
- **PRTS Wiki（`L3_prts` 机制条目）**：遵循 **CC BY-NC-SA 4.0（知识共享署名-非商业性使用-相同方式共享 4.0 国际许可协议）**。客户端内嵌去敏库保留各条目的原页面署名链接与修订号，展示时同步附带来源说明。
- **L4 情报源去敏合规**：内嵌客户端数据库 `akmujica_client.db` 已执行物理去敏清洗与二进制字节级正则门禁扫描，不包含任何 `source_uid`、视频创作者昵称或 B 站私有链接。

## 2. 内置 Sidecar 第三方开源组件（独立进程隔离，位于 `resources/sidecars/`）

### ArknightsCostBarRuler v2.3.2 (`resources/sidecars/cost_ruler/`)
- 上游项目：`ZeroAd-06/ArknightsCostBarRuler` / `duke4994/ArknightsCostBarRuler_-`
- 主协议：**MIT License**（完整文本见 `resources/sidecars/cost_ruler/LICENSE`）
- 随包附带子组件协议（完整文本均保留于 `resources/sidecars/cost_ruler/LICENSES/`）：
  - **LGPL-3.0**：MuMu 12 / 雷电 9 高速截屏控制参考实现（`LICENSE-controllers-mumu-ldplayer.md`），本软件严格采用独立子进程（Sidecar）通过 `ws://127.0.0.1:2606` 通信隔离调用，未做静态链接；
  - **Apache-2.0**：Minicap（`LICENSE-minicap.txt`）与 Google Material Design Icons（`LICENSE-material-design-icons.txt`）；
  - **SIL Open Font License 1.1**：Bender 字体（`Bender-OFL.txt`）。
- 隐私默认项：本工作台托管启动费用尺时默认向其独立配置目录写入 `telemetry_enabled: false`。

### Arknights TimelineTool v0.0.1 (`resources/sidecars/timeline_tool/`)
- 主协议：**MIT License**（说明文档见 `resources/sidecars/timeline_tool/README.md`）
- 鸣谢：`duke4994/ArknightsCostBarRuler_-`、`ZeroAd-06/ArknightsCostBarRuler`、`MaaFramework`、`Minicap`、`Google Material Symbols`。
- 用途：作为 PC 客户端高权限自动停帧与 Excel 互转的可选独立外部工具，主工作台始终以普通权限（`asInvoker`）运行。

## 3. 应用运行框架

- **Electron 35**（MIT License）与内置 **Node.js `node:sqlite`**（MIT License）
- 衍生自内部历史工具 `方舟时序台 v0.4.0` 的时间轴建模思路。
