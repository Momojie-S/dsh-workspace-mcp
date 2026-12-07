/**
 * ADR-0013 startupTimeoutMs smoke：启动预算超时 → 该次尝试失败 + 退避重连。
 *
 * 场景:
 *   1. stdio server 启动但不响应 initialize（挂死）+ 预算 400ms →
 *      首次尝试以「启动超预算」失败、ready 携带错误、退避重连继续
 *   2. 健康 server + 足够预算 → 正常连接（预算不误伤）
 *
 * 运行: node test/startup-timeout.mjs（需先 npm run build）
 */

import {
  counterServer,
  expect,
  makeAgentCtx,
  makeRegistry,
  makeTempWorkspace,
  connKeyOf,
  pollUntil,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[startup-timeout] ${msg}`);

const ws = await makeTempWorkspace("stimeout");
const registry = makeRegistry({ maxAttempts: 2 });

/** 挂死 server：spawn 后永不响应 MCP（initialize 无应答 → connect 悬挂）。 */
const hangEntry = `  hang:
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify("-e")}, ${JSON.stringify("setInterval(()=>{},1000)")}]
    startupTimeoutMs: 400
`;
/** 健康 server + 足够预算：验证预算不误伤正常连接。 */
const healthyEntry = `  healthy:
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(counterServer)}]
    startupTimeoutMs: 8000
`;

try {
  await writeYml(ws.ymlPath, hangEntry + healthyEntry);

  const a = makeAgentCtx();
  registry.registerAgentPresence("agent-a", ws.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", ws.cwd, a.ctx);
  await registry.whenSettled();

  // ---- 1. 挂死 server：预算超时 → 尝试失败、ready 携带错误 ----
  const hangKey = connKeyOf(ws.ymlPath, "hang");
  const hangReady = registry.readyOf(hangKey);
  expect(hangReady !== undefined, `hang 连接应已建立`);
  const outcome = await hangReady;
  expect(outcome?.error !== undefined, `挂死 server 的首次尝试应失败`);
  const hangLogs = registry.logs.join("\n");
  expect(hangLogs.includes("启动超预算"), `日志应含「启动超预算」（预算路径生效）`);
  log("步骤1 OK: 启动预算超时 → 尝试失败（错误已上报、退避重连在后台继续）");

  // ---- 2. 健康 server：预算内完成 → 正常连接 ----
  const healthyKey = connKeyOf(ws.ymlPath, "healthy");
  const healthyOutcome = await registry.readyOf(healthyKey);
  expect(healthyOutcome?.error === undefined, `健康 server 应在预算内连接成功`);
  await registry.whenSettled();
  await pollUntil(
    () => (a.registered.has("mcp__healthy__pid") ? true : undefined),
    { timeoutMs: 4000, what: "健康 server 工具注册" }
  );
  log("步骤2 OK: 预算不误伤正常连接");

  console.log("PASS: startup-timeout 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await ws.cleanup();
}
