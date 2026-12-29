import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type BridgeConfig } from "../src/config.js";
import { applyEffortToModel, parseProviders } from "../src/providers.js";
import { WorkerManager } from "../src/worker-manager.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fixtures");
const tempDirs: string[] = [];
const managers: WorkerManager[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "prov-"));
  tempDirs.push(dir);
  return dir;
}

function makeManager(overrides: Partial<BridgeConfig> = {}, runsDir = tempDir()) {
  const config: BridgeConfig = {
    executable: process.execPath,
    allowedRoots: [process.cwd(), runsDir],
    sandbox: false,
    dangerouslySkipPermissions: false,
    defaultTimeoutMs: 5_000,
    maxStderrBytes: 4_096,
    claudeBin: process.execPath,
    claudePrefixArgs: [path.join(fixtures, "fake-claude.mjs")],
    preferencesFile: path.join(runsDir, "preferences.json"),
    ...overrides
  };
  const mgr = new WorkerManager(config, [path.join(fixtures, "fake-agy.mjs")], { runsDir });
  managers.push(mgr);
  return { mgr, runsDir };
}

const create = (mgr: WorkerManager, extra: Record<string, unknown> = {}) =>
  mgr.createWorker({ role: "implementer", workspace: process.cwd(), ...extra });

afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("provider lock and preference", () => {
  it("rejects a provider outside AGY_PROVIDERS and defaults to the first allowed one", async () => {
    const { mgr } = makeManager({ providers: ["claude", "agy"] });
    await expect(create(mgr, { provider: "opencode" })).rejects.toThrow(/opencode.*not allowed/i);
    expect((await create(mgr)).provider).toBe("claude");
  });

  it("remembers the preference across a restart and can clear it", async () => {
    const { mgr, runsDir } = makeManager();
    expect(mgr.setPreferences({ providers: ["claude"] }).active).toEqual(["claude"]);

    const { mgr: restarted } = makeManager({}, runsDir);
    expect((await create(restarted)).provider).toBe("claude");
    await expect(create(restarted, { provider: "agy" })).rejects.toThrow(/not allowed/i);

    expect(restarted.setPreferences({ providers: [] }).active).toEqual(["agy", "opencode", "claude"]);
    expect((await create(restarted)).provider).toBe("agy");
  });

  it("never lets the preference widen the host lock", () => {
    const { mgr } = makeManager({ providers: ["agy"] });
    expect(() => mgr.setPreferences({ providers: ["opencode"] })).toThrow(/locked/i);
    expect(mgr.getProviderState()).toMatchObject({ locked: ["agy"], active: ["agy"] });
  });

  it("parses AGY_PROVIDERS and rejects unknown names", () => {
    expect(parseProviders(" agy, claude ,agy", "AGY_PROVIDERS")).toEqual(["agy", "claude"]);
    expect(parseProviders("", "AGY_PROVIDERS")).toBeUndefined();
    expect(() => parseProviders("gpt", "AGY_PROVIDERS")).toThrow(/AGY_PROVIDERS/);
    const config = loadConfig({ AGY_PROVIDERS: "agy", CLAUDE_PERMISSION_MODE: "auto" }, process.cwd(), { resolveExecutable: false });
    expect(config).toMatchObject({ providers: ["agy"], claudePermissionMode: "auto" });
    expect(() => loadConfig({ CLAUDE_PERMISSION_MODE: "bypassPermissions" }, process.cwd(), { resolveExecutable: false }))
      .toThrow(/CLAUDE_PERMISSION_MODE/);
  });
});

describe("model and effort", () => {
  it("folds a requested effort into a model slug that already names one", () => {
    expect(applyEffortToModel("gemini-helium-medium", "high")).toEqual({ model: "gemini-helium-high", effort: undefined });
    expect(applyEffortToModel("gemini-helium-medium", undefined)).toEqual({ model: "gemini-helium-medium", effort: undefined });
    expect(applyEffortToModel("plain-model", "low")).toEqual({ model: "plain-model", effort: "low" });
    expect(applyEffortToModel(undefined, "low")).toEqual({ model: undefined, effort: "low" });
  });

  it("does not hand the pinned agy model to a claude worker", async () => {
    const { mgr } = makeManager({ model: "gemini-helium-medium" });
    expect((await create(mgr, { provider: "claude" })).model).toBeUndefined();
    expect((await create(mgr)).model).toBe("gemini-helium-medium");
  });
});

describe("claude provider", () => {
  it("runs a turn, reports files and commands, and resumes the session", async () => {
    const { mgr } = makeManager({ claudeModel: "sonnet", claudePermissionMode: "auto" });
    const worker = await create(mgr, { provider: "claude" });
    const first = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(worker.workerId, "build it")).jobId);
    expect(first.status).toBe("succeeded");
    expect(first.result).toBe("reply:resumed=false:model=sonnet:mode=auto");
    expect(first.tool_activity).toMatchObject({ files_changed: ["C:\\work\\probe.txt"], commands_run: 1, tool_errors: 0 });

    const second = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(worker.workerId, "DENY follow up")).jobId);
    expect(second.result).toContain("resumed=true");
    expect(second.total_denied_actions).toBe(1);
  });

  it("surfaces claude errors and silent exits", async () => {
    const { mgr } = makeManager();
    const worker = await create(mgr, { provider: "claude" });
    const bad = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(worker.workerId, "FAIL now")).jobId);
    expect(bad.status).toBe("failed");
    expect(bad.error).toMatch(/Model unavailable: fake/);
    const exit = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(worker.workerId, "BADEXIT now")).jobId);
    expect(exit.error).toMatch(/exited before a result \(code=3/);
  });
});

describe("review regressions", () => {
  it("applies the provider lock to the legacy delegate path", async () => {
    const { mgr } = makeManager({ providers: ["claude"] });
    await expect(mgr.delegate("implementer", "do it", process.cwd())).rejects.toThrow(/agy.*not allowed/i);
  });

  it("resumes a job with the provider that ran it, also after a restart", async () => {
    const { mgr, runsDir } = makeManager();
    const worker = await create(mgr, { provider: "claude" });
    const job = await mgr.dispatchTask(worker.workerId, "build it");
    await mgr.waitTaskUntilTerminal(job.jobId);

    for (const manager of [mgr, makeManager({}, runsDir).mgr]) {
      expect((await create(manager, { resumeJobId: job.jobId })).provider).toBe("claude");
      await expect(create(manager, { provider: "agy", resumeJobId: job.jobId })).rejects.toThrow(/belongs to claude/i);
    }
  });

  it("keeps a claude tester read-only when the implementer mode is raised", async () => {
    const { mgr } = makeManager({ claudePermissionMode: "auto" });
    const tester = await create(mgr, { role: "tester", provider: "claude" });
    const result = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(tester.workerId, "review")).jobId);
    expect(result.result).toContain("mode=plan");
  });

  it("counts steps per claude message and tokens across the whole turn", async () => {
    const steps = makeManager({ maxSteps: 4 }).mgr;
    const a = await create(steps, { provider: "claude" });
    expect((await steps.waitTaskUntilTerminal((await steps.dispatchTask(a.workerId, "SPLIT it")).jobId)).status).toBe("succeeded");

    const tokens = makeManager({ maxTurnTokens: 250 }).mgr;
    const b = await create(tokens, { provider: "claude" });
    const failed = await tokens.waitTaskUntilTerminal((await tokens.dispatchTask(b.workerId, "TOKENS now")).jobId);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/token/i);
  });
});

describe("nested delegation", () => {
  it("marks worker processes and refuses to create workers from inside one", async () => {
    const { mgr } = makeManager();
    const worker = await create(mgr, { provider: "claude" });
    const result = await mgr.waitTaskUntilTerminal((await mgr.dispatchTask(worker.workerId, "ENV check")).jobId);
    expect(result.result).toBe("marker=1");

    expect(loadConfig({ AGY_BRIDGE_WORKER: "1" }, process.cwd(), { resolveExecutable: false }).insideWorker).toBe(true);
    const nested = makeManager({ insideWorker: true }).mgr;
    await expect(create(nested)).rejects.toThrow(/inside a bridge worker/i);
    await expect(nested.delegate("implementer", "do it", process.cwd())).rejects.toThrow(/inside a bridge worker/i);
  });
});
