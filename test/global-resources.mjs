/**
 * ADR-0013 resources smoke：资源提供方 per-agent 注册、路由、生命周期。
 *
 * 场景:
 *   1. 订阅时经 agentCtx.mcpResources.register 注册 provider（serverName 正确）
 *   2. provider.request({resources/list}) → counter-server 未声明 resources 能力
 *      → 返回空页（不发请求，官方对齐）
 *   3. 退订 → provider 的 disposer 被调用
 *   4. 无 mcpResources 服务的 agentCtx → 防御跳过、工具照常注册
 *
 * 运行: node test/global-resources.mjs（需先 npm run build）
 */

import {
  counterEntryYml,
  expect,
  makeAgentCtx,
  makeRegistry,
  makeTempFile,
  makeTempWorkspace,
  pollUntil,
  writeYml,
} from "./shared-helpers.mjs";

const log = (msg) => console.error(`[global-resources] ${msg}`);

/** mcpResources 服务桩：记录 register 调用与 disposer 执行。 */
function makeMcpResourcesStub() {
  const registrations = [];
  const disposed = [];
  return {
    registrations,
    disposed,
    register(serverName, provider) {
      registrations.push({ serverName, provider });
      return () => {
        disposed.push(serverName);
      };
    },
  };
}

const ws = await makeTempWorkspace("gres");
const gf = await makeTempFile("global");
const registry = makeRegistry({ global: gf.filePath, idleDropMs: 300 });

try {
  await writeYml(gf.filePath, counterEntryYml("rsrc"));
  await registry.initGlobalLayer(gf.filePath);
  await registry.whenSettled();

  // ---- 1+2. 订阅 → provider 注册；空页路由 ----
  const a = makeAgentCtx();
  const stub = makeMcpResourcesStub();
  a.ctx.mcpResources = stub;
  registry.registerAgentPresence("agent-a", ws.cwd, a.ctx);
  await registry.ensureAgentServers("agent-a", ws.cwd, a.ctx);
  await registry.whenSettled();
  await pollUntil(
    () => (a.registered.has("mcp__rsrc__pid") ? true : undefined),
    { timeoutMs: 4000, what: "全局工具注册" }
  );
  expect(stub.registrations.length === 1, `应恰好注册一个 provider`);
  expect(stub.registrations[0].serverName === "rsrc", `provider 的 serverName 应为 rsrc`);
  const listResult = await stub.registrations[0].provider.request({ method: "resources/list" });
  expect(
    Array.isArray(listResult?.resources) && listResult.resources.length === 0,
    `能力未声明时 resources/list 应返回空页（官方对齐）`
  );
  const tplResult = await stub.registrations[0].provider.request({
    method: "resources/templates/list",
  });
  expect(
    Array.isArray(tplResult?.resourceTemplates) && tplResult.resourceTemplates.length === 0,
    `能力未声明时 templates/list 应返回空页`
  );
  log("步骤1/2 OK: provider 注册 + 未声明能力返回空页");

  // ---- 3. 退订 → disposer 执行 ----
  registry.agentDisposed("agent-a");
  await registry.whenSettled();
  await pollUntil(
    () => (stub.disposed.includes("rsrc") ? true : undefined),
    { timeoutMs: 4000, what: "退订后 provider disposer 执行" }
  );
  log("步骤3 OK: 退订 → provider 注销");

  // ---- 4. 无 mcpResources 服务 → 防御跳过、工具照常 ----
  const b = makeAgentCtx(); // 不挂 mcpResources
  registry.registerAgentPresence("agent-b", ws.cwd, b.ctx);
  await registry.ensureAgentServers("agent-b", ws.cwd, b.ctx);
  await registry.whenSettled();
  await pollUntil(
    () => (b.registered.has("mcp__rsrc__pid") ? true : undefined),
    { timeoutMs: 4000, what: "无 mcpResources 服务的 agent 工具照常注册" }
  );
  expect(stub.registrations.length === 1, `不应产生新的 provider 注册`);
  log("步骤4 OK: 服务缺失防御跳过，不影响工具");

  console.log("PASS: global-resources 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await registry.disposeAll();
  await ws.cleanup();
  await gf.cleanup();
}
