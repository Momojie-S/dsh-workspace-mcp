# ADR-0011：workspace-mcp 接管全局 MCP

## 状态

accepted（2026-12-27，用户拍板：全局配置采用独立文件方案）

## 背景

本插件此前只管项目级 MCP（`<cwd>/.dsh/mcp.servers.yml` → per-agent 工具注册）；全局 MCP 一直是官方 `@deepseek-ai/dsh-mcp-client` 的 patch 实例条目（每个 server 一条 insert）。官方实例有两个长期痛点：

1. streamable-http server 重启后的会话失效，官方 client 不当断线、不自动重连，只能手工「删 patch 条目 → 存盘 → 贴回」换新实例（全局 AGENTS §4.1 的手工恢复手法）；本插件的调用内重启自愈（ADR-0009）没有覆盖全局 server
2. 全局与项目级是两套注册源、两种运维话术，同名遮蔽语义是两个注册源并存的副产物（见 ADR-0012）

目标：本插件同时接管全局 MCP，把 ADR-0004 重连监督 + ADR-0009 调用内自愈 + ADR-0008 连接共享的能力延伸到全局 server，patch 里的 dsh-mcp-client 实例条目全部退役。

用户已拍板的三项决策：①全局配置放独立文件（本 ADR）；②同名整 server 遮蔽（ADR-0012）；③resources 功能补齐纳入本次（ADR-0013）。

## 备选

**A. 全局配置写进插件 patch config（`globalServers` 字段）**——机制上与官方「patch 驱动」同构。否决：patch config 变化触发的是整个插件 entry 的 reload，registry 全量 dispose 重建，改一个全局 server 的 url 会殃及所有项目的项目级连接闪断；爆炸半径与「改一处配置」不成比例。

**B. 读官方 `dsh-mcp-manager` 的 settings 配置并接管连接**——否决：manager 挂载的实例是全局作用域且会自己 reconcile 出官方 client 实例，接管必须排他；要在 manager 配置里歪用 `enabled: false` 语义才能避免双挂，拧巴且依赖 manager 的易变接面。

**C. fork 官方 client 补自愈**——否决：偏离「workspace-mcp 插件改造」主题，两套连接栈并存依旧双运维话术。

**D. 全局配置独立文件 `~/.dsh/mcp.servers.yml`（采纳）**——与项目级完全同构（同一解析器、同一 watcher、同一 reload 语义），改全局只做 path 级 reload、项目级连接零感知；「读取配置方式和官方一致」落实为**字段 schema 一致**（`ServerConfig` 本就与官方 `StdioConfig | StreamableHttpConfig` 对齐，迁移 = 把 patch 条目的 config 字段原样抄进文件）。

## 决策

1. **配置源**：`~/.dsh/mcp.servers.yml`（路径经官方 `resolveDshHome()` 解析，尊重 `DSH_HOME` 覆盖），schema 与项目级完全一致（含 per-server `reconnect` 覆盖）。文件不存在 = 无全局 MCP（允许）。
2. **连接生命周期：配置驱动 + 钉住（pinned）**。项目级连接是「订阅驱动」（有 agent 订阅才建、refs 归零宽限期后回收）；全局连接对齐官方常驻语义——插件加载即连接、永不因无 agent 回收（跳过 grace）。监督、重连、given-up、调用内自愈、树杀全部复用现有机制；given-up 后「新订阅重开预算」天然适配（新 agent 订阅即重建）。
3. **注册层不变**：全局工具照旧 per-agent 注册——每个 agent 创建时，期望集 = 项目 yml 条目 ∪（全局条目 − 被项目同名遮蔽者）；`agent/created` 即注册、`agent/disposed` 即退订，可见性与回收行为与项目级一致。
4. **热更新**：全局文件走与项目级相同的 chokidar watcher + path 级 reload（条目变化/删除 → 立即 dispose 树杀联动 → 重建 → 重算全体 live agent 的期望集）。
5. **与官方 mcp-manager 的关系**：不碰（其 settings servers 为空、无 UI 页面、空转无害）。红线：不要在 manager settings 里配与全局文件同名的 server（会出现同一 server 两条连接；按作用域优先级 per-agent 胜出，不炸但浪费）。
6. **profile 覆盖面变化（如实告知）**：home 层 patch 的全局 server 此前对所有 profile 生效；接管后只存在于挂了本插件的 profile（目前仅 web）。headless/tui 需要时自行挂本插件（纯 host 半部，`file:///` 临时挂合法）。

## 后果

- 全局 server 获得调用内重启自愈——momoyu_soul 类「重启后手工删贴 patch」的运维手法退役，改为与项目级一致（原样重存全局文件即可重建）
- 全局配置改动从「patch 编辑」变为「改 yml 存盘」，与项目级同一套心智
- 迁移窗口期两源并存是安全的：官方实例（全局注册）与本插件（per-agent 注册）同名时 per-agent 按作用域胜出；先建全局文件、后删 patch 条目可实现工具零断档
- 全局 stdio server（如 chrome_devtools）随 dsh 启动即 spawn，与官方行为一致
- 插件新增可选项：`globalEnabled`（默认 true）、`globalConfigFile`（默认 `mcp.servers.yml`，绝对路径可覆盖）
