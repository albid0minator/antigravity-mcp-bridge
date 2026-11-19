import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeConfig } from "../src/config.js";
import { mapOpenCodeToolName, OPENCODE_MAX_BRIEF_CHARS, resolveOpenCodeExecutable } from "../src/opencode-worker.js";
import { WorkerManager } from "../src/worker-manager.js";

const fakeOpenCode = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fixtures", "fake-opencode.mjs");
const fakeAgy = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fixtures", "fake-agy.mjs");

const tempDirs: string[] = [];
const managers: WorkerManager[] = [];

function config(runsDir: string): BridgeConfig {
  return {
    executable: process.execPath,
    allowedRoots: [process.cwd(), runsDir],
    sandbox: false,
    dangerouslySkipPermissions: false,
    defaultTimeoutMs: 5_000,
    maxStderrBytes: 4_096,
    opencodeBin: process.execPath,
    opencodePrefixArgs: [fakeOpenCode]
  };
}

function makeManager(existingRunsDir?: string) {
  const runsDir = existingRunsDir ?? mkdtempSync(path.join(tmpdir(), "oc-runs-"));
  if (!existingRunsDir) tempDirs.push(runsDir);
  const mgr = new WorkerManager(config(runsDir), [fakeAgy], { runsDir });
  managers.push(mgr);
  return { mgr, runsDir };
}

afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("opencode provider", () => {
  it("runs a turn, reports files and commands, and continues the same session on the next turn", async () => {
    const { mgr } = makeManager();
    const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "opencode" });
    expect(worker.provider).toBe("opencode");

    const first = await mgr.dispatchTask(worker.workerId, "build SHELL thing");
    const firstResult = await mgr.waitTaskUntilTerminal(first.jobId);
    expect(firstResult.status).toBe("succeeded");
    expect(firstResult.result).toContain("resumed=false");
    // The worker must run in its workspace even when the bridge was started elsewhere (opencode reads PWD).
    expect(firstResult.result).toContain(`pwd=${process.cwd()}`);
    expect(firstResult.tool_activity).toMatchObject({ files_changed: ["C:\\work\\probe.txt"], commands_run: 1, tool_errors: 0 });

    const second = await mgr.dispatchTask(worker.workerId, "follow up");
    const secondResult = await mgr.waitTaskUntilTerminal(second.jobId);
    expect(secondResult.result).toContain("resumed=true");

    const overview = await mgr.getOverview();
    const entry = overview.workers[0] as { provider?: string; jobs: Array<{ conversation_id?: string; files_changed?: string[] }> };
    expect(entry.provider).toBe("opencode");
    expect(entry.jobs[0]?.conversation_id).toMatch(/^ses_/);
    expect(entry.jobs[0]?.conversation_id).toBe(entry.jobs[1]?.conversation_id);
  });

  it("fails the job with opencode's error message and on a silent non-zero exit", async () => {
    const { mgr } = makeManager();
    const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "opencode" });
    const bad = await mgr.dispatchTask(worker.workerId, "FAIL now");
    const badResult = await mgr.waitTaskUntilTerminal(bad.jobId);
    expect(badResult.status).toBe("failed");
    expect(badResult.error).toMatch(/Model unavailable: fake/);
    const exit = await mgr.dispatchTask(worker.workerId, "BADEXIT now");
    const exitResult = await mgr.waitTaskUntilTerminal(exit.jobId);
    expect(exitResult.status).toBe("failed");
    expect(exitResult.error).toMatch(/exited before a result \(code=3/);
  });

  it("pauses a running opencode job and resumes its session on a new worker after a restart", async () => {
    const { mgr, runsDir } = makeManager();
    const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "opencode" });
    const job = await mgr.dispatchTask(worker.workerId, "DELAY:30000:pause-me", undefined, undefined, { totalDurationSeconds: 120 });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const view = mgr.inspectTask(job.jobId) as { status: string; conversation_id?: string };
      if (view.status === "running" && view.conversation_id) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const paused = await mgr.pauseTask(job.jobId);
    expect(paused).toMatchObject({ status: "canceled", paused: true });
    expect(paused.conversationId).toMatch(/^ses_/);

    const { mgr: restarted } = makeManager(runsDir);
    const resumed = await restarted.createWorker({ role: "implementer", workspace: process.cwd(), provider: "opencode", resumeJobId: job.jobId });
    const next = await restarted.dispatchTask(resumed.workerId, "continue now");
    const result = await restarted.waitTaskUntilTerminal(next.jobId);
    expect(result.status).toBe("succeeded");
    expect(result.result).toContain("resumed=true");
    expect(result.result).toContain(paused.conversationId as string);

    // An opencode session must not be handed to an agy worker.
    await expect(restarted.createWorker({ role: "implementer", workspace: process.cwd(), provider: "agy", resumeJobId: job.jobId }))
      .rejects.toThrow(/belongs to opencode/i);
  }, 30_000);

  it("rejects briefs longer than the command-line budget", async () => {
    const { mgr } = makeManager();
    const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "opencode" });
    const job = await mgr.dispatchTask(worker.workerId, "x".repeat(OPENCODE_MAX_BRIEF_CHARS + 1));
    const result = await mgr.waitTaskUntilTerminal(job.jobId);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/limited to/);
  });
});

describe("opencode helpers", () => {
  it("maps opencode tool names to the names job-activity understands", () => {
    expect(mapOpenCodeToolName("write")).toBe("write_file");
    expect(mapOpenCodeToolName("edit")).toBe("edit_file");
    expect(mapOpenCodeToolName("shell")).toBe("run_command");
    expect(mapOpenCodeToolName("webfetch")).toBe("webfetch");
  });

  it("prefers OPENCODE_BIN and follows an npm .cmd shim to the native exe on Windows", () => {
    expect(resolveOpenCodeExecutable({ OPENCODE_BIN: "C:\\x\\opencode.exe" })).toBe("C:\\x\\opencode.exe");
    const shim = 'SETLOCAL\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n';
    const found = resolveOpenCodeExecutable(
      { PATH: "C:\\bin;C:\\nodejs" },
      "win32",
      (file) => file === "C:\\nodejs\\opencode.cmd" || file === "C:\\nodejs\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
      () => shim
    );
    expect(found).toBe("C:\\nodejs\\node_modules\\@opencode\\cli\\bin\\opencode.exe");
    expect(() => resolveOpenCodeExecutable({ PATH: "" }, "win32", () => false)).toThrow(/not found/);
  });
});
