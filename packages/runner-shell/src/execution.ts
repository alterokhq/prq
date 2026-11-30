import { mkdir, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";

export const executionLock = join(homedir(), ".prq", "command.lock");

// Never steal a stale lock: the owner's descendants may still be running.
export async function acquireExecutionLock(path = executionLock) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  } finally {
    await file.close();
  }
  return async () => {
    await unlink(path);
  };
}

export async function executeCommand(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal },
) {
  // POSIX process groups are required for descendant cleanup. Fail closed elsewhere.
  if (process.platform === "win32") throw new Error("Command process groups require POSIX.");
  options.signal.throwIfAborted();
  const child = execa(command, {
    cwd: options.cwd,
    env: options.env,
    extendEnv: false,
    shell: true,
    detached: true,
    reject: false,
    maxBuffer: 1024 * 1024,
  });
  let timedOut = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  };
  const stop = () => {
    kill("SIGTERM");
    escalation ??= setTimeout(() => kill("SIGKILL"), 1000);
  };
  options.signal.addEventListener("abort", stop, { once: true });
  child.once("exit", stop);
  const deadline = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  try {
    const result = await child;
    return { ...result, timedOut, isTerminated: result.isTerminated || options.signal.aborted };
  } finally {
    child.removeListener("exit", stop);
    clearTimeout(deadline);
    if (escalation) clearTimeout(escalation);
    options.signal.removeEventListener("abort", stop);
    // Also reap background descendants after an otherwise successful shell exit.
    kill("SIGTERM");
    if (child.pid) {
      try {
        process.kill(-child.pid, 0);
        await delay(1100);
        kill("SIGKILL");
      } catch (error) {
        // Cleanup failures invalidate execution rather than reporting success.
        // biome-ignore lint/correctness/noUnsafeFinally: cleanup failure must override command success.
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  }
}
