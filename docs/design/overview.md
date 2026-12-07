# 设计总览：dsh-workspace-mcp

## 目标

- 按 workspace（session cwd）自动加载/卸载 MCP server：项目自己的 `.dsh/mcp.servers.yml` 只在自己的会话生效
- **接管全局 MCP**（≥0.6.0，[ADR-0011](decisions/0011-global-mcp-takeover.md)）：`~/.dsh/mcp.servers.yml`（字段与官方一致）声明的全局 server 由本插件管理——插件加载即连接、永不因无 agent 回收（pinned），patch 里的官方 `dsh-mcp-client` 实例条目退役；streamable-http server 重启后的会话失效同样获得调用内自愈，不再需要手工删贴 patch
- MCP 工具注册到 agent scope，随 agent 生灭自动回收，不同项目互不干扰；全局工具同规则（每个 agent 创建即注册，项目同名条目整 server 遮蔽全局，[ADR-0012](decisions/0012-whole-server-shadowing.md)）
- **MCP resources 支持**（≥0.6.0，[ADR-0013](decisions/0013-resources-and-startup-budget.md)）：订阅 server 的 agent 获得资源提供方注册（list/read 三件套工具的数据源），官方对齐（能力未声明返回空页），并额外获得会话失效自愈
- **首步可见**：agent 创建即连接注册，首个模型请求就含 `mcp__*` 工具（[ADR-0003](decisions/0003-created-timing.md)）
- **断线自愈**：启动失败与中途断线自动重连 + 工具重注册（[ADR-0004](decisions/0004-reconnect-supervisor.md)，移植官方 dsh-mcp-client 的 supervisor）
- **重启自愈（调用内）**：streamable-http server 重启/会话驱逐后的调用失败按「可证明未触达工具执行」分类（404/-32001 会话失效、502/503、ECONNREFUSED 等），命中即丢弃当前代、等新代就绪后在**同一次调用内重试一次**——模型无感知；ECONNRESET/超时/abort/504 及业务错误刻意不重试（[ADR-0009](decisions/0009-invoke-restart-recovery.md)，判定机制基于 [ADR-0005](decisions/0005-session-loss-detection.md)，官方 dsh-mcp-client 无此能力）
- **官方对齐**：stdio scrubbed 父环境继承、重复 raw name 守卫、注册冲突整代回滚、outputSchema→structuredContent 输出契约、taskSupport=required 明确拒绝、`startupTimeoutMs` 启动预算（[ADR-0006](decisions/0006-official-parity.md)、[ADR-0013](decisions/0013-resources-and-startup-budget.md)）；server instructions 注入 system prompt（`### MCP server: <名>` 包装、最后成功连接快照、32KB 字节上限，[ADR-0010](decisions/0010-server-instructions.md)）
- **连接共享**：同一 workspace 的同一 server 条目只保留一份 server 进程，全体 agent 共用——进程份数不随会话/子 agent 数膨胀（[ADR-0008](decisions/0008-shared-connections.md)）

## 非目标

- 不实现 `expandTemplates`（`${credential:…}` 模板解析；现役配置全是裸值，[ADR-0013](decisions/0013-resources-and-startup-budget.md)）
- 不对接官方 `dsh-mcp-manager` 的 settings 配置（其全局作用域实例与本插件 per-agent 注册是两种模型；勿在 manager settings 配与全局文件同名的 server，[ADR-0011](decisions/0011-global-mcp-takeover.md)）
- 不改变工具命名规则（`mcp__<server>__<tool>` 由 dsh-tools 决定）

## 工作原理

```
插件加载（apply）
  ├─ 全局层（[ADR-0011]）：解析 DSH home → 常驻 watcher + 读取 ~/.dsh/mcp.servers.yml
  │    → 配置驱动建连（pinned：跳过 grace 回收，官方常驻语义）
  ├─ agent/created（global）：liveAgents 登记 + 按期望集订阅（fire-and-forget）
  └─ agent/pre-step：幂等 ensure（快速路径 = 簿记命中直接跳过），自检自愈

期望集 = 项目 yml 条目 ∪（全局条目 − 被项目同名遮蔽者）  ← [ADR-0012] 整 server 遮蔽
  ↓ 对每个期望条目：连接注册表 get-or-create（键 = normalize(来源文件) + serverName）
共享连接层（每条目一份，订阅者全体共用；全局条目的来源 = 全局文件）：
  连接 → fetch 工具（tools/list + 冲突守卫）→ 分发到各订阅者（per-agent 注册 + instructions section + resources provider）
  断线（onclose / 重启类调用失败分类）/ 启动失败（含 startupTimeoutMs 超预算）→
    指数退避重连（换代新 client）→ 重新分发
  调用/资源读取失败命中重启分类 → 同一次调用内换代重试一次（模型无感知）
  toolListChanged 通知 → 重拉 → 重分发
  重连预算耗尽（given-up）→ 卸载订阅者工具/资源（条目保留）；新订阅重开预算重建
  dispose/条目删除 → 树杀兜底（ADR-0007）；pinned 连接仅随全局 reload/插件 dispose 回收
path 级（每配置文件一份；全局文件的 path 常驻、不随 agent 生灭）：
  watcher → 文件变化 → reload（dirty 补跑循环 + liveAgents×yml 对账 + 收尾三件事）
  条目删除/变化 → 立即 dispose（树杀联动）→ 全体 live agent 期望集重算（全局回退随之落位）
订阅者离开：agent/disposed 同步段摘 liveAgents + 扇出退订；refs 归零 → grace（idleDropMs）
  到期回收（pinned 除外）；grace 窗口内重订复用
```

- 连接级状态变更全部入连接串行链（任务执行先过活性守卫）；path 级状态触点全在同步段——并发纪律详见 [ADR-0008](decisions/0008-shared-connections.md)
- 重连期间旧工具保持注册（模型可见性不抖动）；调用走 supervisor 的恢复桥——命中重启分类的在换代后自动重试一次，不可恢复类（ECONNRESET/超时等）原样上抛、由模型自行处置
- server instructions：连接成功即从握手结果取快照（空声明 → 空串、超上限 → 该次连接失败走重连）；分发到订阅者时经 agentCtx 注册 per-agent scoped section（text 惰性读快照，重连换代自动跟上），与工具同一份 disposers 清理。agentCtx 无 systemPrompt 服务时跳过注入、不影响工具（防御路径）
- resources provider：订阅分发时经 agentCtx 注册 per-agent scope provider（官方对齐：能力未声明返回空页；只读请求经 invokeWithRecovery 获得会话失效自愈）；服务缺失时防御跳过（[ADR-0013](decisions/0013-resources-and-startup-budget.md)）
- stdio 子进程环境 = scrubbed 父环境（剥凭据形状名与 `DSH_*`）+ yml `env` 覆盖层（[ADR-0006](decisions/0006-official-parity.md)，与全局 MCP 一致）
- server 声明受支持的 outputSchema 时进 `structuredContent` 输出契约（required + additionalProperties:false）；重复 raw name / 注册名字被占 → 整代拒绝/回滚，不留半代状态
- 无配置文件的目录不加载任何项目级 MCP；全局文件不存在 = 无全局 MCP

## 已知限制

- 改本插件代码需 `npx tsc` + 重启 DSH（Node ESM 缓存，通用限制）
- patch 的 `name` 必须指向 `lib/` 构建产物（曾因长期指向已废弃的热加载目录 `dist-dev-*` 出过会话毒化事故，该方案已删除）
- 配置里 `stdio` 的 `env` / `http` 的 `headers` 只作用于**本插件发起的连接**；`streamable-http` server 的**进程环境**（如它需要的 `PYTHONPATH`）由启动方决定，DSH 配置够不着——需在启动方（daemon/GUI/脚本）注入。实例：sr_od 主 server 依赖 `PYTHONPATH=src`，最终落在 daemon/GUI 的 spawn 代码里显式注入，而不是任何 DSH 配置
- 连接共享后，server 单进程是该 workspace 全体 agent 的共享吞吐上限（重 server 被多 agent 并发调用时按到达率排队；与 per-agent 时代的「互不影响」相比是接受的取舍，见 [ADR-0008](decisions/0008-shared-connections.md)）
- reload 防抖窗口（默认 500ms + chokidar 写稳定窗 ~300ms）内新建的 agent 可能先加入旧配置构建的连接，由补跑 reload 收敛到最终一致（与现状「新 agent 立即用自己的新配置」存在可感知差异）
- 全局层只存在于挂了本插件的 profile（接管前 home 层 patch 条目对所有 profile 生效；headless/tui 需要全局 MCP 时自行挂本插件，[ADR-0011](decisions/0011-global-mcp-takeover.md)）
