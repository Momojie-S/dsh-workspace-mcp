/**
 * @momojie-s/dsh-workspace-mcp
 *
 * MCP 统一接入插件：项目级（按 workspace/session.header.cwd 自动加载/卸载）
 * + 全局级（接管官方 dsh-mcp-client patch 实例，ADR-0011）。
 *
 * 机制（方案C：per-agent 连接共享，ADR-0008）:
 *   - 监听 agent/created（全局），同步段登记 agent 存活（liveAgents + watcher
 *     空↔非空跃迁），随后异步确保按期望集订阅齐全。
 *   - 期望集 = 项目 <cwd>/.dsh/mcp.servers.yml 条目 ∪（全局 ~/.dsh/mcp.servers.yml
 *     条目 − 被项目同名遮蔽者）（ADR-0012：项目存在即整 server 遮蔽）。
 *   - agent/pre-step 自检自愈：每步幂等重跑 ensure（快速路径 = 簿记命中直接
 *     跳过），覆盖 HMR 重载后无 created 事件的存量 agent 与各类失明收敛。
 *   - 同一来源文件的同一 server 条目全体订阅 agent 共享一条受监督连接
 *     （registry.ts，含串行链/活性守卫/grace/dirty reload/对账义务）；
 *     工具注册依旧 per-agent——可见性、随 agent 卸载、workspace 隔离不变。
 *   - 全局连接配置驱动 + pinned：插件加载即建、refs 归零不回收（官方常驻
 *     语义），随全局文件 watcher 的 path 级 reload 热更新。
 *   - server instructions（握手返回）注入订阅者 agent 的 system prompt：
 *     per-agent scoped section（`mcp:<server>`，MCP_SERVERS 排序位，字面文本），
 *     经 agentCtx 访问使 section 落进该 agent 的 scope layer；快照语义与官方
 *     dsh-mcp-client 对齐（最后成功连接为准、32KB 上限、超限连接失败），见 ADR-0010。
 *   - MCP resources（ADR-0013）：订阅分发时经 agentCtx.mcpResources 注册
 *     per-agent 资源提供方（路由到当前代 + 重启自愈），与工具同生命周期。
 *   - 重连预算耗尽（given-up）后，任一新 agent 订阅即重开预算重建，旧订阅者
 *     随共享恢复工具；两极配置文件变化均经 watcher 触发 path 级 reload（dirty
 *     补跑循环 + liveAgents 期望集对账 + 收尾三件事）。
 *   - agent/disposed 同步段摘 liveAgents 并扇出退订；fiber dispose 时清全部
 *     连接、watcher 与簿记，无泄漏。
 */

import { resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";
import type { ReconnectPolicy } from "./config.js";
import { RECONNECT_DEFAULTS } from "./mcp.js";
import { WorkspaceMcpRegistry } from "./registry.js";

const name = "workspace-mcp";
const inject = ["tools"];

interface PluginConfig {
  configFile: string;
  /** 全局层开关（ADR-0011）；关闭后本插件只管项目级。 */
  globalEnabled: boolean;
  /** 全局配置文件名（相对 DSH home 解析；绝对路径则整体覆盖）。 */
  globalConfigFile: string;
  verbose: boolean;
  /** 文件变化后重新加载的防抖延迟（毫秒），避免编辑器多次保存触发抖动。 */
  reloadDebounceMs: number;
  /** 连接 refs 归零后的保留宽限（毫秒）；0 = 立即回收。默认 30s（桥接 agent churn）。 */
  idleDropMs: number;
  /** 插件级重连默认（各 server 可在 yml 里逐项覆盖）。 */
  reconnect: Partial<ReconnectPolicy>;
}

const Reconnect = z.object({
  enabled: z.boolean().default(RECONNECT_DEFAULTS.enabled),
  initialDelayMs: z.number().min(1).default(RECONNECT_DEFAULTS.initialDelayMs),
  maxDelayMs: z.number().min(1).default(RECONNECT_DEFAULTS.maxDelayMs),
  maxAttempts: z.number().step(1).min(1).default(RECONNECT_DEFAULTS.maxAttempts),
});

const Config = z.object({
  configFile: z.string().default(".dsh/mcp.servers.yml"),
  globalEnabled: z.boolean().default(true),
  globalConfigFile: z.string().default("mcp.servers.yml"),
  verbose: z.boolean().default(true),
  reloadDebounceMs: z.number().default(500),
  idleDropMs: z.number().min(0).default(30_000),
  reconnect: Reconnect,
});

function apply(ctx: Context, config: PluginConfig) {
  const log = (msg: string) => {
    if (config.verbose) console.error(`[ws-mcp] ${msg}`);
  };
  const registry = new WorkspaceMcpRegistry({
    configFile: config.configFile,
    log,
    reloadDebounceMs: config.reloadDebounceMs,
    idleDropMs: config.idleDropMs,
    reconnect: config.reconnect,
  });
  const bus = ctx as any;

  // 全局层（ADR-0011）：resolveDshHome 尊重 DSH_HOME 覆盖；globalConfigFile
  // 为绝对路径时 resolve 直接采用。建连异步收敛（监督连接不阻塞 apply）。
  if (config.globalEnabled) {
    const globalFilePath = resolve(resolveDshHome(), config.globalConfigFile);
    log(`全局层启用，配置文件=${globalFilePath}`);
    registry
      .initGlobalLayer(globalFilePath)
      .catch((e: any) => log(`全局层初始化失败（等文件事件或 pre-step 收敛）: ${e?.message ?? e}`));
  } else {
    log("全局层已关闭（globalEnabled=false），仅项目级生效");
  }

  const extract = (agent: any): { agentId?: string; cwd?: string; agentCtx?: any } => {
    const agentId = agent?.id;
    const cwd = agent?.session?.header?.cwd;
    const agentCtx = agent?.ctx;
    if (!agentId || !cwd || !agentCtx) return {};
    return { agentId, cwd, agentCtx };
  };

  // agent/created：同步段登记（liveAgents + watcher 跃迁），随后 fire-and-forget
  // 确保订阅。web 会话创建与用户首条消息之间有秒级间隔，注册先于首个模型请求
  // 的 assembly.tools 组装 → 首个请求即含 mcp__* 工具。
  bus.on(
    "agent/created",
    ({ agent }: any) => {
      const { agentId, cwd, agentCtx } = extract(agent);
      if (!agentId) return;
      registry.registerAgentPresence(agentId, cwd!, agentCtx);
      registry
        .ensureAgentServers(agentId, cwd!, agentCtx)
        .catch((e: any) => log(`初始化失败: ${e?.message ?? e}`));
    },
    { global: true }
  );

  // agent/pre-step 自检自愈：幂等 ensure（快速路径 = 簿记命中直接跳过）。
  // 覆盖 HMR 重载后已存在的 agent（没有 created 事件）与各类失明收敛。
  bus.on(
    "agent/pre-step",
    async ({ agent }: any, next: () => any) => {
      const { agentId, cwd, agentCtx } = extract(agent);
      if (agentId) {
        try {
          await registry.ensureAgentServers(agentId, cwd!, agentCtx);
        } catch (e: any) {
          log(`pre-step 自检失败: ${e?.message ?? e}`);
        }
      }
      return await next();
    },
    { global: true }
  );

  // agent/disposed：同步段摘 liveAgents + 扇出退订（registry 内部入队，事件侧不等待）
  bus.on(
    "agent/disposed",
    ({ agent }: any) => {
      if (!agent?.id) return;
      registry.agentDisposed(agent.id);
      log(`agent/disposed: 已清理 ${agent.id}`);
    },
    { global: true }
  );

  // Fiber dispose（HMR 重载 / 插件停止 / 卸载）时清理所有资源：连接（树杀兜底
  // 生效）、watcher、path 状态、订阅簿记。否则 HMR 会泄漏子进程与注册。
  ctx.effect(() => {
    return () => {
      void registry.disposeAll();
    };
  });
}

export { Config, apply, inject, name };
