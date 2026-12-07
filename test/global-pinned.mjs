/**
 * ADR-0011 pinned 语义 smoke：全局连接不随订阅者清零回收（官方常驻语义）。
 *
 * 场景:
 *   1. agent 退订后全局连接存活（无 grace 布防）
 *   2. 宽限期超过 idleDropMs 后仍存活（对比项目级：同参数下会回收）
 *   3. 全局连接在零订阅者状态下仍可被新 agent 订阅复用
 *
 * 运行: node test/global-pinned.mjs（需先 npm run build）
 */

import {
  counterEntryYml,
  expect,
  makeAgentCtx,
  makeRegistry,
  makeTempFile,
  makeTempWorkspace,
  connKeyOf,
  pidAlive,
  pidVia,
  sleep,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[global-pinned] ${msg}`);

const ws = await makeTempWorkspace("gpinned");
const gf = await makeTempFile("global");
const registry = makeRegistry({ global: gf.filePath, idleDropMs: 300 });

try {
  await writeYml(gf.filePath, counterEntryYml("pin"));
  await registry.initGlobalLayer(gf.filePath);
  const gkey = connKeyOf(gf.filePath, "pin");
  await registry.readyOf(gkey);
  await registry.whenSettled();

  const a = makeAgentCtx();
  registry.registerAgentPresence("agent-a", ws.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", ws.cwd, a.ctx);
  await registry.whenSettled();
  const pid = await pidVia(a.registered, "pin");

  // ---- 1+2. 退订 → 无 grace、超宽限期后连接与进程都仍存活 ----
  registry.agentDisposed("agent-a");
  await registry.whenSettled();
  expect(registry.connectionInfo(gkey)?.refs === 0, `退订后 refs=0`);
  await sleep(500); // 超过 idleDropMs=300：若错误地布防了 grace，这里会回收
  expect(registry.connectionKeys().includes(gkey), `pinned 连接不应被回收`);
  expect(pidAlive(pid), `pinned 连接的 server 进程应保持存活`);
  log("步骤1/2 OK: 零订阅者 → 连接与进程常驻（无 grace）");

  // ---- 3. 新 agent 订阅 → 复用同一连接（无 respawn） ----
  const b = makeAgentCtx();
  registry.registerAgentPresence("agent-b", ws.cwd, b.ctx);
  await registry.ensureAgentServers("agent-b", ws.cwd, b.ctx);
  await registry.whenSettled();
  const pid2 = await pidVia(b.registered, "pin");
  expect(pid2 === pid, `新订阅应复用常驻连接（pid ${pid2} 应等于 ${pid}）`);
  log(`步骤3 OK: 零订阅者后的新订阅复用连接（pid 不变 #${pid}）`);

  console.log("PASS: global-pinned 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await ws.cleanup();
  await gf.cleanup();
}
