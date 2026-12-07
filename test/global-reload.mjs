/**
 * ADR-0011 全局 reload smoke：全局文件 watcher → path 级 reload。
 *
 * 场景:
 *   1. 改全局条目内容（gen 变化）→ 旧连接树杀回收、新连接重建、订阅者随共享重挂
 *   2. 删全局条目 → 连接回收、订阅者工具卸载
 *   3. 加回条目 → 连接重建、存活的 agent 重新拿到工具（期望集重算）
 *
 * 运行: node test/global-reload.mjs（需先 npm run build）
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
  waitForPidDead,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[global-reload] ${msg}`);

const ws = await makeTempWorkspace("greload");
const gf = await makeTempFile("global");
const registry = makeRegistry({ global: gf.filePath, reloadDebounceMs: 60, idleDropMs: 300 });

try {
  await writeYml(gf.filePath, counterEntryYml("gz"));
  await registry.initGlobalLayer(gf.filePath);
  const gkey = connKeyOf(gf.filePath, "gz");
  await registry.readyOf(gkey);
  await registry.whenSettled();

  const a = makeAgentCtx();
  registry.registerAgentPresence("agent-a", ws.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", ws.cwd, a.ctx);
  await registry.whenSettled();
  const oldPid = await (async () => {
    const def = a.registered.get("mcp__gz__pid");
    const r = await def.execute({}, {});
    return Number(r.content[0].text);
  })();

  // ---- 1. 改条目内容 → 树杀旧连接、重建、订阅者重挂 ----
  await writeYml(gf.filePath, counterEntryYml("gz", "v2"));
  await waitForPidDead(oldPid);
  await pollUntil(
    () => (a.registered.has("mcp__gz__pid") ? true : undefined),
    { timeoutMs: 8000, what: "全局条目变更后新连接工具重新注册" }
  );
  await registry.whenSettled();
  const info = registry.connectionInfo(gkey);
  expect(info && !info.disposed && info.refs === 1, `新连接应健在且持有订阅者`);
  const def2 = a.registered.get("mcp__gz__pid");
  const r2 = await def2.execute({}, {});
  expect(Number(r2.content[0].text) !== oldPid, `应是新进程（树杀联动生效）`);
  log("步骤1 OK: 全局条目变更 → 旧进程消亡、新连接重挂订阅者");

  // ---- 2. 删条目 → 连接回收、订阅者工具卸载 ----
  await writeFile(gf.filePath, "servers: {}\n");
  await pollUntil(
    () => (registry.connectionKeys().includes(gkey) ? undefined : true),
    { timeoutMs: 6000, what: "全局条目删除后连接回收" }
  );
  await registry.whenSettled();
  expect(!a.registered.has("mcp__gz__pid"), `条目删除后订阅者工具应卸载`);
  log("步骤2 OK: 全局条目删除 → 连接回收 + 订阅者工具卸载");

  // ---- 3. 加回条目 → 重建 + 存活 agent 重新拿到工具 ----
  await writeYml(gf.filePath, counterEntryYml("gz", "v3"));
  await pollUntil(
    () => (a.registered.has("mcp__gz__pid") ? true : undefined),
    { timeoutMs: 6000, what: "全局条目恢复后存活 agent 重新拿到工具" }
  );
  await registry.whenSettled();
  log("步骤3 OK: 全局条目恢复 → 连接重建、期望集重算落位");

  console.log("PASS: global-reload 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await ws.cleanup();
  await gf.cleanup();
}
