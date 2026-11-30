import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { DraftClaim, RunContext, Runner, RunResult } from "@prq/core";
import { execa } from "execa";
import { copyDependencies } from "./dependencies.js";
import { acquireExecutionLock, executeCommand, executionLock } from "./execution.js";
import { collectTestReport, prepareTestReport } from "./test-report.js";

const tester = "shell / isolated HEAD worktree";

function commandEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot", "COMSPEC", "SHELL"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.CI = "1";
  env.NO_COLOR = "1";
  env.VITEST_MAX_WORKERS = "1";
  env.CARGO_BUILD_JOBS = "1";
  env.OMP_NUM_THREADS = "1";
  return env;
}

function unavailable(message: string, started: number): RunResult {
  return {
    observed: message,
    evidence: [{ type: "note", text: message }],
    tester,
    duration_ms: Date.now() - started,
  };
}

async function runClaim(
  claim: DraftClaim,
  ctx: RunContext,
  signal: AbortSignal,
): Promise<RunResult> {
  const started = Date.now();
  const command = claim.check?.command;
  if (!command?.trim()) return unavailable("No command was supplied for this claim.", started);
  let temporary: string | undefined;
  let checkout: string | undefined;
  let created = false;
  let result: RunResult = unavailable("The command did not execute.", started);
  try {
    signal.throwIfAborted();
    const root = await realpath(ctx.worktree);
    const project = relative(root, await realpath(ctx.projectDir ?? root));
    if (project === ".." || project.startsWith(`..${sep}`) || isAbsolute(project))
      return unavailable("The project directory is outside the repository.", started);
    const head = await execa("git", ["rev-parse", ctx.head ?? "HEAD"], { cwd: root });
    temporary = await mkdtemp(join(tmpdir(), "prq-command-"));
    checkout = join(temporary, "checkout");
    await execa("git", ["worktree", "add", "--detach", checkout, head.stdout.trim()], {
      cwd: ctx.worktree,
      timeout: ctx.timeoutMs,
    });
    created = true;
    const workingDirectory = join(checkout, project);
    if (!(await stat(workingDirectory)).isDirectory())
      throw new Error("Project absent from committed source");
    await copyDependencies(root, checkout, project);
    const reportPath = ctx.testReports?.get(command);
    let report: Awaited<ReturnType<typeof prepareTestReport>> | undefined;
    if (reportPath) {
      try {
        report = await prepareTestReport(workingDirectory, reportPath);
      } catch {
        return unavailable(
          "Could not prepare a fresh JSON report path. Use an untracked file inside the project, outside Git metadata and dependencies.",
          started,
        );
      }
    }
    ctx.onProgress?.(claim.id, `running ${command}`);
    const execution = await executeCommand(command, {
      cwd: workingDirectory,
      timeoutMs: ctx.timeoutMs,
      signal,
      env: {
        ...commandEnvironment(),
        ...(report ? { PRQ_TEST_REPORT: report.target, PRQ_RUN_TOKEN: report.token } : {}),
      },
    });
    const stdout = execution.stdout.slice(-8000);
    const stderr = execution.stderr.slice(-8000);
    const missingTool = execution.exitCode === 127 || execution.exitCode === 126;
    const missingDependency =
      /(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)|command not found|node_modules missing)/i.test(
        `${stdout}\n${stderr}`,
      );
    if (
      execution.timedOut ||
      execution.isTerminated ||
      execution.exitCode === undefined ||
      missingTool ||
      missingDependency
    ) {
      result = unavailable(
        execution.timedOut
          ? "The command timed out before producing a complete result."
          : "The command could not complete because its execution environment was unavailable.",
        started,
      );
    } else {
      result = {
        passed: execution.exitCode === 0,
        observed: `${command} exited ${execution.exitCode}`,
        evidence: [],
        tester,
        duration_ms: Date.now() - started,
      };
    }
    result.evidence.push({
      type: "command",
      command,
      ...(execution.exitCode === undefined ? {} : { exit_code: execution.exitCode }),
      stdout,
      stderr,
    });
    if (report) {
      try {
        const collected = await collectTestReport({
          project: workingDirectory,
          target: report.target,
          token: report.token,
          runDir: ctx.runDir,
          claimId: claim.id,
        });
        const commandEvidence = result.evidence.find((e) => e.type === "command");
        if (commandEvidence) {
          commandEvidence.test_summary = collected.summary;
          commandEvidence.path = collected.path;
        }
        for (const note of collected.notes) result.evidence.push({ type: "note", text: note });
      } catch {
        result.passed = undefined;
        result.observed =
          "The configured test report is missing, malformed, oversized or not from this execution. Check the PRQ reporter setup.";
        result.evidence.push({ type: "note", text: result.observed });
      }
    }
    result.evidence.push({
      type: "note",
      text: `Executed committed HEAD ${head.stdout.trim()}, project ${project || "."}, in a fresh detached worktree. Installed dependencies were copied into this checkout; this is not an operating-system sandbox.`,
    });
  } catch {
    result = unavailable(
      signal.aborted
        ? "Command execution was cancelled."
        : "The isolated command runner could not prepare the committed project or its workspace dependencies. Check the project path, installed dependencies and links; dependencies outside the repository are unsupported.",
      started,
    );
  } finally {
    if (created && checkout) {
      try {
        await execa("git", ["worktree", "remove", "--force", checkout], { cwd: ctx.worktree });
      } catch {
        result.evidence.push({
          type: "note",
          text: `The disposable worktree needs cleanup: ${checkout}`,
        });
      }
    }
    if (temporary && (!checkout || !existsSync(checkout)))
      await rm(temporary, { recursive: true, force: true });
  }
  return result;
}

export const shellRunner: Runner = {
  kind: "command",
  async run(claims, ctx) {
    const results = new Map<string, RunResult>();
    if (!claims.length) return results;
    let release: () => Promise<void>;
    try {
      release = await acquireExecutionLock();
    } catch {
      for (const claim of claims)
        results.set(
          claim.id,
          unavailable(
            `Command execution is locked or unavailable at ${executionLock}. Retry after the other PRQ finishes. For an abandoned lock, stop its owner's descendants before removing it manually.`,
            Date.now(),
          ),
        );
      return results;
    }
    const controller = new AbortController();
    const interrupt = () => {
      controller.abort();
      process.exitCode = 130;
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    const commands = new Map<string, RunResult>();
    try {
      for (const claim of claims) {
        if (controller.signal.aborted) {
          results.set(claim.id, unavailable("Command execution was cancelled.", Date.now()));
          continue;
        }
        const command = claim.check?.command;
        const previous = command ? commands.get(command) : undefined;
        if (previous) {
          const shared = structuredClone(previous);
          shared.evidence.push({
            type: "note",
            text: "Reused the identical command's execution in this run. This claim still requires independent judgment of its relevance.",
          });
          results.set(claim.id, shared);
        } else {
          const result = await runClaim(claim, ctx, controller.signal);
          results.set(claim.id, result);
          if (command) commands.set(command, structuredClone(result));
        }
      }
    } finally {
      try {
        await release();
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
      }
    }
    return results;
  },
};
