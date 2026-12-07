/**
 * ADR-0011 基础 smoke：全局层配置驱动建连 + per-agent 订阅 + 无项目级回退。
 *
 * 场景:
 *   1. initGlobalLayer（文件已存在）→ 全局连接立即建立（pinned，不等任何 agent）
 *   2. 无项目级 yml 的 agent 创建 → 自动订阅全局条目，工具注册可见
 *   3. 项目级 yml 存在但无同名条目 → 项目 + 全局条目并存订阅
 *
 * 运行: node test/global-basic.mjs（需先 npm run build）
 */

import {
  counterEntryYml,
  counterServer,
  expect,
  makeAgentCtx,
  makeRegistry,
  makeTempFile,
  makeTempWorkspace,
  connKeyOf,
  pollUntil,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[global-basic] ${msg}`);

const ws = await makeTempWorkspace("gbasic");
const gf = await makeTempFile("global");
const registry = makeRegistry({ global: gf.filePath, idleDropMs: 300 });

try {
  await writeYml(gf.filePath, counterEntryYml("galpha"));

  // ---- 1. initGlobalLayer → 配置驱动建连（先于任何 agent）----
  await registry.initGlobalLayer(gf.filePath);
  const gkey = connKeyOf(gf.filePath, "galpha");
  expect(registry.connectionKeys().includes(gkey), `全局连接应已建立（键 ${gkey}）`);
  expect(registry.connectionInfo(gkey)?.refs === 0, `建连时不应有订阅者（refs=0）`);
  await registry.readyOf(gkey);
  await registry.whenSettled();
  log("步骤1 OK: 全局连接配置驱动建立（pinned、零订阅者）");

  // ---- 2. 无项目级 yml 的 agent → 自动订阅全局条目 ----
  const a = makeAgentCtx();
  registry.registerAgentPresence("agent-a", ws.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", ws.cwd, a.ctx);
  await registry.whenSettled();
  expect(registry.connectionInfo(gkey)?.refs === 1, `agent-a 应订阅全局 galpha（refs=1）`);
  expect(a.registered.has("mcp__galpha__pid"), `全局工具 mcp__galpha__pid 应注册到 agent-a`);
  log("步骤2 OK: 无项目级配置的 agent 自动订阅全局条目");

  // ---- 3. 项目级有条目（不同名）→ 项目 + 全局并存 ----
  await writeYml(ws.ymlPath, counterEntryYml("pbeta"));
  const b = makeAgentCtx();
  registry.registerAgentPresence("agent-b", ws.cwd, b.ctx);
  await registry.ensureAgentServers("agent-b", ws.cwd, b.ctx);
  await registry.whenSettled();
  const pkey = connKeyOf(ws.ymlPath, "pbeta");
  await registry.readyOf(pkey);
  await registry.whenSettled();
  expect(b.registered.has("mcp__pbeta__pid"), `项目工具应注册`);
  expect(b.registered.has("mcp__galpha__pid"), `全局工具应并存注册`);
  expect(registry.connectionInfo(gkey)?.refs === 2, `两个 agent 都订阅全局 galpha（refs=2）`);
  log("步骤3 OK: 项目与全局不同名条目并存订阅");

  console.log("PASS: global-basic 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await ws.cleanup();
  await gf.cleanup();
}
