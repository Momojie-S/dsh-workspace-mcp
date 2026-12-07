# ADR-0013：补齐 MCP resources 支持与 startupTimeoutMs 启动预算

## 状态

accepted（2026-12-27，用户拍板：resources 纳入本次改造）

## 背景

官方 dsh-mcp-client 每个实例除了注册工具与 instructions，还向 `mcpResources` 服务（`@deepseek-ai/dsh-mcp-resources`）注册资源提供方；该服务据此注册共享的三个资源工具（list_mcp_resources / list_mcp_resource_templates / read_mcp_resources）并在 system prompt 注入「MCP resource servers」一节。本插件此前只做工具 + instructions（ADR-0010），**不做 resources**——项目级 server 因此从不可见资源；接管全局 server（ADR-0011）后这不只是缺口而是回归：momoyu_soul 的 4 个只读资源正走这条路，不补齐就不能接它。

另外官方 client 有 `startupTimeoutMs` 字段（单次连接尝试 + 首次工具同步的预算）；本插件没有，连接尝试无上限（依赖 SDK 内部超时）。全局 momoyu_soul 现役 patch 条目和 mcprestart 测试条目都在用该字段。

## 备选

**A. resources 分两期（先接管工具，resources 后补）**——否决：两期之间 momoyu_soul 资源断档，且「接管」的验收门不完整。

**B. resources 只给全局 server 提供、项目级不做**——否决：同一连接层两套能力口径，实现与文档都别扭；provider 路由与工具一样走 per-agent 订阅，成本相同，索性统一。

**C. provider 直接转发、不做重启自愈**——官方行为即如此（server 断开时抛 "server is disconnected"）。本插件的 invokeWithRecovery（ADR-0009）是现成基础设施，resources/list、templates/list、resources/read 都是只读操作，会话失效重试可证明安全——复用后比官方更强且代码更少。

## 决策

1. **Supervision 新增 `requestResource(request, exec)`**：经 invokeWithRecovery 路由到当前代，与官方行为对齐的点——能力未声明（`getServerCapabilities().resources` 缺失）时 list/templates 返回空页不发起请求（官方注释：SDK 对未声明能力会写 console.debug，ACP profile 保留 stdout）；options.signal 合并调用方 signal，timeout 用 `toolCallTimeoutMs`。差异点：命中重启分类（会话失效/不可达）时换代重试一次（只读安全）。
2. **provider 注册在订阅分发路径**：`applyToSubscriber` 里经 `agentCtx.mcpResources.register(serverName, provider)` 注册（cordis traceable proxy 落进该 agent 的 scope layer，与 instructions section 同机制）；disposer 与工具/section 同一份 `sub.disposers` 清理。服务缺失（headless 形态/测试桩）时防御跳过并记日志，不影响工具。
3. **`startupTimeoutMs` 字段补齐**：`ServerConfig` 增加可选字段（正数，≤ 2^31-1）；connectGeneration 的「connect + instructions 校验 + 首次 fetch」整体套预算，超时按该次连接尝试失败处理（走既有树杀 + quiesce + 退避重连路径）。未配置 = 无预算（现状行为）。
4. **不做 `expandTemplates`**（`${credential:…}` 模板解析）：现役条目全是裸值；引入凭据解析是独立的安全敏感面，留待真实需要时另立 ADR。

## 后果

- 资源可见性 = 该 agent 订阅到的 server 集合（含遮蔽语义）——比官方「全局配置一律可见」更精确（项目遮蔽后资源同样消失）
- given-up 时 provider 随订阅者注册一起卸载（stripSubscriberTools），重建后随 onFetched 重新注册——资源可用性与工具可用性同生命周期
- momoyu_soul 资源读取获得会话失效自愈：brain-serve 重启清会话后，resources/read 不再永久报错
- 全局 AGENTS 记录的「官方 client 三件套 + MCP resource servers prompt 节」在接管后由本插件以 per-agent 层等效提供
