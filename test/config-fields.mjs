/**
 * 配置字段解析（ADR-0013）：startupTimeoutMs 合法/非法用例 + 全局/项目共用
 * 解析入口（loadMcpConfigFile）的 ENOENT 语义。
 *
 * 运行: node test/config-fields.mjs（纯函数，无需构建产物）
 */

import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpConfigFile } from "../lib/config.js";

function expect(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const base = await mkdtemp(join(tmpdir(), "ws-mcp-cfg-"));
try {
  const p = join(base, "mcp.servers.yml");

  // ---- 合法：startupTimeoutMs 进入解析结果 ----
  await writeFile(
    p,
    `servers:\n  a:\n    transport: stdio\n    command: node\n    startupTimeoutMs: 30000\n  b:\n    transport: streamable-http\n    url: https://example.com/mcp\n`
  );
  const cfg = loadMcpConfigFile(p);
  expect(cfg?.servers?.a?.startupTimeoutMs === 30000, `startupTimeoutMs 应解析进 ServerConfig`);
  expect(cfg?.servers?.b?.startupTimeoutMs === undefined, `未声明时保持 undefined`);

  // ---- 非法：零/负数/非有限/超上限 → 抛错 ----
  for (const bad of ["0", "-5", "abc", String(2 ** 31)]) {
    await writeFile(
      p,
      `servers:\n  a:\n    transport: stdio\n    command: node\n    startupTimeoutMs: ${bad}\n`
    );
    let threw = false;
    try {
      loadMcpConfigFile(p);
    } catch {
      threw = true;
    }
    expect(threw, `startupTimeoutMs=${bad} 应校验失败`);
  }

  // ---- ENOENT = null（无配置），目录缺失同理 ----
  expect(loadMcpConfigFile(join(base, "absent.yml")) === null, `文件不存在应返回 null`);
  expect(loadMcpConfigFile(join(base, "no-such-dir", "x.yml")) === null, `目录不存在应返回 null`);

  console.log("PASS: config-fields 全部通过");
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await rm(base, { recursive: true, force: true }).catch(() => {});
}
