import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { type BridgeConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { NormalizedEvent } from "../src/event-store.js";
import { toLiveJob } from "../src/mini-view.js";
import { WorkerManager } from "../src/worker-manager.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fixtures");
const tempDirs: string[] = [];
const managers: WorkerManager[] = [];

function makeManager(overrides: Partial<BridgeConfig> = {}, openUrl?: (url: string) => void) {
  const runsDir = mkdtempSync(path.join(tmpdir(), "mini-"));
  tempDirs.push(runsDir);
  const config: BridgeConfig = {
    executable: process.execPath,
    allowedRoots: [process.cwd(), runsDir],
    sandbox: false,
    dangerouslySkipPermissions: false,
    defaultTimeoutMs: 5_000,
    maxStderrBytes: 32_768,
    claudeBin: process.execPath,
    claudePrefixArgs: [path.join(fixtures, "fake-claude.mjs")],
    preferencesFile: path.join(runsDir, "preferences.json"),
    ...overrides
  };
  const mgr = new WorkerManager(config, [path.join(fixtures, "fake-agy.mjs")], { runsDir, ...(openUrl ? { openUrl } : {}) });
  managers.push(mgr);
  return mgr;
}

const runClaude = async (mgr: WorkerManager, task: string) => {
  const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "claude" });
  const { jobId } = await mgr.dispatchTask(worker.workerId, task);
  await mgr.waitTaskUntilTerminal(jobId);
  return jobId;
};

const get = (url: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let body = "";
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  }).on("error", reject);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const event = (eventType: NormalizedEvent["eventType"], data: Record<string, unknown>, timestamp: string): NormalizedEvent =>
  ({ cursor: 1, timestamp, eventType, workerId: "w1", jobId: "j1", data });
const summary = { job_id: "j1", worker_id: "w1", role: "implementer", workspace: "C:\\p", status: "running", brief: "do", created_at: "2026-01-01T00:00:00.000Z" };
const step = (data: Record<string, unknown>, second: number) => event("step", data, `2026-01-01T00:00:0${second}.000Z`);

describe("toLiveJob", () => {
  it("joins text deltas, keeps the latest state of a tool and reports the running one", () => {
    const tool = { step_index: 2, step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "npm test" } } };
    const live = toLiveJob(summary, [
      step({ step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "Hel" }, 1),
      step({ step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "lo" }, 2),
      step({ ...tool, state: "ACTIVE" }, 3)
    ]);
    expect(live.feed).toEqual([{ kind: "text", text: "Hello" }, { kind: "tool", text: "run_command: npm test", state: "ACTIVE" }]);
    expect(live.current).toBe("run_command: npm test");
    expect(live.last_activity_at).toBe("2026-01-01T00:00:03.000Z");

    const done = toLiveJob(summary, [step({ ...tool, state: "ACTIVE" }, 1), step({ ...tool, state: "DONE" }, 2)]);
    expect(done.feed).toEqual([{ kind: "tool", text: "run_command: npm test", state: "DONE" }]);
  });

  it("shows reasoning separately and bounds the feed", () => {
    const thinking = toLiveJob(summary, [step({ step_index: 1, step_type: "thinking", state: "ACTIVE", thinking_delta: "hmm" }, 1)]);
    expect(thinking.feed).toEqual([{ kind: "thinking", text: "hmm" }]);

    const many = Array.from({ length: 200 }, (_, i) => step({ step_index: i, step_type: "agent_response", state: "DONE", text_delta: "x".repeat(10_000) }, 1));
    const live = toLiveJob(summary, many);
    expect(live.feed.length).toBeLessThanOrEqual(40);
    expect(live.feed[0]!.text.length).toBeLessThanOrEqual(2_001);
  });

  it("shows the input, what each tool returned and the final answer", () => {
    const tool = { step_index: 2, step_type: "tool", tool_name: "run_command" };
    const live = toLiveJob({ ...summary, status: "succeeded", brief: "line one\nline two", result: "all done" }, [
      step({ ...tool, state: "DONE", tool_info: { parameters: { CommandLine: "git --version" }, output: "git version 2" } }, 1),
      step({ step_index: 3, step_type: "tool", tool_name: "read_file", state: "ERROR", tool_info: { error: { message: "file does not exist" } } }, 2)
    ]);
    expect(live.input).toBe("line one\nline two");
    expect(live.answer).toBe("all done");
    expect(live.feed.map((f) => f.output)).toEqual(["git version 2", "file does not exist"]);
  });

  it("flags denied actions, so a succeeded job does not look clean", () => {
    const denied = step({ step_index: 1, step_type: "tool", tool_name: "run_command", state: "ERROR", tool_info: { parameters: { CommandLine: "test.ps1" }, error: { message: "permission check failed for unsandboxed: user denied permission" } } }, 1);
    const live = toLiveJob({ ...summary, status: "succeeded" }, [denied]);
    expect(live.denied).toHaveLength(1);
    expect(live.denied![0]).toContain("test.ps1");

    const reported = toLiveJob(summary, [event("lifecycle", { lifecycle: "succeeded", denied_actions: ["run_command"] }, "2026-01-01T00:00:01.000Z")]);
    expect(reported.denied).toEqual(["run_command"]);
    expect(toLiveJob(summary, []).denied).toBeUndefined();
  });

  it("takes the inactivity limit from the queued event", () => {
    const live = toLiveJob(summary, [event("lifecycle", { lifecycle: "queued", inactivity_timeout_seconds: 300 }, "2026-01-01T00:00:00.000Z")]);
    expect(live.inactivity_timeout_seconds).toBe(300);
  });
});

describe("claude live events", () => {
  it("records reasoning and announces a tool before it finishes", async () => {
    const mgr = makeManager();
    const jobId = await runClaude(mgr, "SPLIT it");
    const events = (mgr as any).eventStore.readDiskJobEvents(jobId) as NormalizedEvent[];
    const steps = events.filter((e) => e.eventType === "step").map((e) => e.data);
    expect(steps).toContainEqual(expect.objectContaining({ step_type: "thinking", thinking_delta: "pondering" }));
    expect(steps.filter((s) => s.tool_name === "run_command").map((s) => s.state)).toEqual(["ACTIVE", "DONE"]);
    expect(steps).toContainEqual(expect.objectContaining({ state: "DONE", tool_name: "run_command", tool_info: expect.objectContaining({ output: "ok" }) }));
    expect(mgr.inspectTask(jobId).tool_activity).toMatchObject({ commands_run: 1, tool_errors: 0 });
  });
});

describe("mini page", () => {
  it("serves the page and the live feed behind the token", async () => {
    const mgr = makeManager({ dashboardEnabled: true, dashboardPort: 0 });
    const jobId = await runClaude(mgr, "build it");
    const base = (await mgr.getDashboardUrl())!;

    const page = await get(`${base}mini`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("api/live");

    const live = JSON.parse((await get(`${base}api/live`)).body);
    expect(live.jobs[0]).toMatchObject({ job_id: jobId, status: "succeeded" });
    expect(live.jobs[0].feed.map((f: { kind: string }) => f.kind)).toContain("tool");

    expect((await get(base.replace(/\/[0-9a-f]+\/$/, "/nope/api/live"))).status).toBe(401);
  });

  it("opens the page once, on the first job, only when enabled", async () => {
    const opened: string[] = [];
    const mgr = makeManager({ dashboardEnabled: true, dashboardPort: 0, miniAutoOpen: true }, (url) => opened.push(url));
    await runClaude(mgr, "one");
    await runClaude(mgr, "two");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/mini$/);

    const silent: string[] = [];
    await runClaude(makeManager({ dashboardEnabled: true, dashboardPort: 0 }, (url) => silent.push(url)), "three");
    expect(silent).toEqual([]);
  });
});

describe("provider and dispatch wording", () => {
  it("keeps the provider of a job this process is running", async () => {
    const mgr = makeManager();
    const jobId = await runClaude(mgr, "build it");
    expect((await mgr.getHistory({ limit: 5 })).jobs.find((j) => j.job_id === jobId)?.provider).toBe("claude");
  });

  it("says nobody will report back when dispatch does not wait", async () => {
    const mgr = makeManager();
    const worker = await mgr.createWorker({ role: "implementer", workspace: process.cwd(), provider: "claude" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(mgr).server.connect(serverSide);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(clientSide);
    for (const [name, args] of [["dispatch_task", { brief: "one" }], ["send_followup", { finding: "two" }]] as const) {
      const response = await client.callTool({ name, arguments: { worker_id: worker.workerId, ...args } });
      expect((response.content as Array<{ text: string }>)[0]!.text).toMatch(/nothing will notify you.*wait_task/i);
    }
    await client.close();
  });
});
