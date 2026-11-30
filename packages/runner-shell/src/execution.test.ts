import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import { afterEach, expect, it } from "vitest";
import { acquireExecutionLock, executeCommand } from "./execution.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "prq-execution-test-"));
  roots.push(root);
  return root;
}

it("excludes another OS process, preserves abandoned locks, and releases normally", async () => {
  const path = join(await directory(), "command.lock");
  const release = await acquireExecutionLock(path);
  const owner = await readFile(path, "utf8");
  const contender = await execa(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { acquireExecutionLock } from ${JSON.stringify(new URL("./execution.ts", import.meta.url).href)};
    await acquireExecutionLock(process.argv[1]);
  `,
      path,
    ],
    { reject: false },
  );
  expect(contender.exitCode).not.toBe(0);
  expect(contender.stderr).toContain("EEXIST");
  expect(await readFile(path, "utf8")).toBe(owner);
  await release();
  await (await acquireExecutionLock(path))();
});

it.each(["timeout", "cancel", "normal"])("cleans up background descendants on %s", async (mode) => {
  const cwd = await directory();
  const controller = new AbortController();
  // The descendant ignores TERM and attempts a delayed write. It must not survive.
  const code = `process.on('SIGTERM',()=>{});setTimeout(()=>require('fs').writeFileSync('survived','bad'),2500);`;
  const command = `node -e '${code.replaceAll("'", '"')}' & ${mode === "normal" ? "exit 0" : "wait"}`;
  const execution = executeCommand(command, {
    cwd,
    env: { PATH: process.env.PATH },
    timeoutMs: mode === "timeout" ? 200 : 5000,
    signal: controller.signal,
  });
  const cancellation = mode === "cancel" ? setTimeout(() => controller.abort(), 200) : undefined;
  const result = await execution;
  if (cancellation) clearTimeout(cancellation);
  expect(result.timedOut).toBe(mode === "timeout");
  if (mode === "cancel") expect(result.isTerminated).toBe(true);
  await delay(1600);
  await expect(readFile(join(cwd, "survived"))).rejects.toThrow();
});
