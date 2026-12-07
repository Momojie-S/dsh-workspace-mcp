/**
 * ADR-0012 整 server 遮蔽 smoke：项目同名条目让全局条目对该 agent 整体让位。
 *
 * 场景（两个独立 workspace，参照 agent 所在 workspace 无项目级 yml）:
 *   1. ws2 项目 foo（与全局同名不同配置）→ agent-a 只订阅项目连接；
 *      参照 agent（无项目级配置）始终在全局连接
 *   2. ws2 删除项目条目（reload）→ agent-a 回退订阅全局连接
 *   3. ws2 恢复项目条目 → agent-a 切回项目连接（来源切换：旧全局注册先退订）
 *
 * 运行: node test/global-shadow.mjs（需先 npm run build）
 */

import { writeFile } from "node:fs/promises";
import {
  counterEntryYml,
  expect,
  makeAgentCtx,
  makeRegistry,
  makeTempFile,
  makeTempWorkspace,
  connKeyOf,
  pollUntil,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[global-shadow] ${msg}`);

const wsRef = await makeTempWorkspace("gshadow-ref"); // 无项目级 yml
const wsA = await makeTempWorkspace("gshadow-a"); // 有项目级 yml
const gf = await makeTempFile("global");
const registry = makeRegistry({ global: gf.filePath, reloadDebounceMs: 60, idleDropMs: 300 });

try {
  await writeYml(gf.filePath, counterEntryYml("shared"));
  await registry.initGlobalLayer(gf.filePath);
  const gkey = connKeyOf(gf.filePath, "shared");
  await registry.readyOf(gkey);
  await registry.whenSettled();

  // 参照 agent（workspace 无项目级 yml）：始终走全局连接
  const ref = makeAgentCtx();
  registry.registerAgentPresence("agent-ref", wsRef.cwd, ref.ctx);
  await registry.ensureAgentServers("agent-ref", wsRef.cwd, ref.ctx);
  await registry.whenSettled();
  expect(registry.connectionInfo(gkey)?.refs === 1, `参照 agent 应在全局连接（refs=1）`);
  expect(ref.registered.has("mcp__shared__pid"), `参照 agent 应拿到全局版工具`);

  // ---- 1. ws2 项目同名 foo → agent-a 只订阅项目连接 ----
  await writeYml(wsA.ymlPath, counterEntryYml("shared", "proj"));
  const a = makeAgentCtx();
  registry.registerAgentPresence("agent-a", wsA.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", wsA.cwd, a.ctx);
  await registry.whenSettled();
  const pkey = connKeyOf(wsA.ymlPath, "shared");
  await registry.readyOf(pkey);
  await registry.whenSettled();
  expect(a.registered.has("mcp__shared__pid"), `项目版工具应注册到 agent-a`);
  expect(registry.connectionInfo(pkey)?.refs === 1, `agent-a 应在项目连接（refs=1）`);
  expect(registry.connectionInfo(gkey)?.refs === 1, `全局连接应仍只有参照 agent（refs=1，整 server 遮蔽）`);
  log("步骤1 OK: 项目同名条目 → 全局对该 agent 整体让位");

  // ---- 2. ws2 删除项目条目 → agent-a 回退全局连接 ----
  await writeFile(wsA.ymlPath, "servers: {}\n");
  await pollUntil(
    () => (registry.connectionInfo(gkey)?.refs === 2 ? true : undefined),
    { timeoutMs: 5000, what: "项目删除后 agent-a 回退订阅全局连接" }
  );
  await registry.whenSettled();
  expect(a.registered.has("mcp__shared__pid"), `回退后工具仍注册（换源重注册）`);
  log("步骤2 OK: 项目条目删除 → 该 agent 回退到全局连接");

  // ---- 3. ws2 恢复项目条目 → agent-a 切回项目连接（同步切换：旧全局注册先退订） ----
  await writeYml(wsA.ymlPath, counterEntryYml("shared", "proj2"));
  await pollUntil(
    () => (registry.connectionInfo(gkey)?.refs === 1 ? true : undefined),
    { timeoutMs: 5000, what: "项目恢复后 agent-a 切回项目连接" }
  );
  await pollUntil(
    () => (a.registered.has("mcp__shared__pid") ? true : undefined),
    { timeoutMs: 5000, what: "新项目连接的工具注册（连接 + fetch 完成后）" }
  );
  await registry.whenSettled();
  expect(registry.connectionInfo(pkey)?.refs === 1, `agent-a 应回到项目连接`);
  log("步骤3 OK: 项目条目恢复 → 切回项目连接（遮蔽重新生效）");

  console.log("PASS: global-shadow 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await wsRef.cleanup();
  await wsA.cleanup();
  await gf.cleanup();
}
