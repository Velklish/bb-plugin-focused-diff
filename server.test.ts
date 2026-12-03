import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, experimental_scanPublicSdkOnly, makeThreadResponse, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });
function fileEvent(seq: number, path: string, status = "completed") {
  return { seq, type: "item/completed", data: { item: { type: "fileChange", status, changes: [{ path }] } } };
}
async function setup(events: Record<string, ReturnType<typeof fileEvent>[]> = {}, branches: { mergeBaseBranch?: string | null; baseBranch?: string | null; defaultBranch?: string } = {}, settings: { project?: string } = { project: "selected" }) {
  const metadata = new Map<string, Record<string, unknown>>();
  const threadEnvironments = new Map<string, string | null>([["outside", "env-outside"], ["no-environment", null]]);
  const calls: { method: string; hostId: string; input: unknown }[] = [];
  const host = createFakePluginHost({ pluginId: "focused-diff", sdk: {
    environments: { get: async ({ environmentId }) => ({ id: environmentId, hostId: "host", path: environmentId === "env-outside" ? "/other-workspace" : "/workspace", ...branches }) },
    threads: {
      get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "outside" ? "outside" : "selected", environmentId: threadEnvironments.has(threadId) ? threadEnvironments.get(threadId) : "env" }),
      getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
      updatePluginMetadata: async ({ threadId, set }) => {
        const value = { ...metadata.get(threadId), ...set }; metadata.set(threadId, value); return value;
      },
      events: { list: async ({ threadId, afterSeq, limit }) => (events[threadId] ?? []).filter(event => event.seq > Number(afterSeq)).slice(0, Number(limit)) },
    },
  }, settings, agentSkillIds: ["focused-diff"], experimental_callHostRpc: async call => {
    calls.push({ method: call.method, hostId: call.hostId, input: call.input });
    if (call.method === "resolve") {
      const { paths } = call.input as { paths: string[] };
      return { repositories: [...new Set(paths.map(path => path.split("/").slice(0, 4).join("/")))], errors: [] };
    }
    if (call.method === "status") return { repositories: [], errors: [] };
    return { patch: "@@ -1 +1 @@\n-old\n+new\n", binary: false, notice: null };
  } });
  await plugin(host.bb); disposals.push(() => host.harness.lifecycle.dispose());
  return { ...host, metadata, calls, threadEnvironments };
}
describe("repositories modified by the current thread", () => {
  it("does not track, inspect Git, or write metadata outside the selected project", async () => {
    const { harness, calls, metadata } = await setup({ outside: [fileEvent(1, "/workspace/repos/cargo/a.cs")] });
    expect(await harness.behavior.callRpc("scope", { threadId: "outside" })).toEqual({ enabled: false });
    expect(await harness.behavior.callRpc("status", { threadId: "outside" })).toEqual({ repositories: [], errors: [], trackedCount: 0, trackingPending: false });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: "outside", projectId: "outside", environmentId: "env" }), sequence: 1 });
    await expect(harness.behavior.callAgentTool("focused_diff_track_repository", { path: "/workspace/repos/cargo" }, { threadId: "outside" })).rejects.toThrow("not enabled");
    expect(calls).toEqual([]); expect(metadata.size).toBe(0);
  });
  it("honors a pinned project until the setting is cleared", async () => {
    const { harness } = await setup();
    const selected = makePluginAgentConfigurationContext({ project: { id: "selected" } });
    const outside = makePluginAgentConfigurationContext({ project: { id: "outside" } });
    expect(await harness.resolveAgentConfiguration(selected)).toMatchObject({ tools: [expect.objectContaining({ name: "focused_diff_track_repository" })], skills: ["focused-diff"] });
    expect(await harness.resolveAgentConfiguration(outside)).toMatchObject({ tools: [], skills: [] });
    await harness.behavior.setSettings({ project: null });
    expect(await harness.resolveAgentConfiguration(outside)).toMatchObject({ tools: [expect.objectContaining({ name: "focused_diff_track_repository" })], skills: ["focused-diff"] });
    expect(await harness.behavior.callRpc("scope", { threadId: "outside" })).toEqual({ enabled: true });
  });
  it("uses each thread's own checkout and tracking when no project is pinned", async () => {
    const { harness, calls, metadata } = await setup({ outside: [fileEvent(1, "/other-workspace/repos/other/a.cs")] }, {}, {});
    for (const project of ["selected", "outside"]) {
      const context = makePluginAgentConfigurationContext({ project: { id: project } });
      expect(await harness.resolveAgentConfiguration(context)).toMatchObject({ tools: [expect.objectContaining({ name: "focused_diff_track_repository" })], skills: ["focused-diff"] });
    }
    expect(await harness.behavior.callRpc("scope", { threadId: "one" })).toEqual({ enabled: true });
    expect(await harness.behavior.callRpc("scope", { threadId: "outside" })).toEqual({ enabled: true });
    await harness.behavior.runCli(["track", "--path", "/workspace/repos/cargo"], { threadId: "one" });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: "outside", projectId: "outside", environmentId: "env-outside" }), sequence: 1 });
    expect(metadata.get("outside")).toMatchObject({ tracking: { cursor: 1, repositories: [{ environmentId: "env-outside", path: "/other-workspace/repos/other" }] } });
    await harness.behavior.callRpc("status", { threadId: "one" });
    const result = await harness.behavior.runCli(["status", "--json"], { threadId: "outside" });
    expect(JSON.parse(result.stdout ?? "")).toMatchObject({ trackedCount: 1 });
    expect(calls.filter(call => call.method === "status").map(call => call.input)).toEqual([
      { rootPath: "/workspace", repositoryPaths: ["/workspace/repos/cargo"] },
      { rootPath: "/other-workspace", repositoryPaths: ["/other-workspace/repos/other"] },
    ]);
    await harness.behavior.callRpc("diff", { threadId: "outside", repositoryPath: "/other-workspace/repos/other", path: "a.cs", layer: "unstaged" });
    expect(calls.at(-1)).toMatchObject({ method: "diff", input: { rootPath: "/other-workspace", repositoryPath: "/other-workspace/repos/other" } });
  });
  it("waits for the environment to attach before reading Git in automatic mode", async () => {
    const { harness, calls, metadata, threadEnvironments } = await setup({}, {}, {});
    expect(await harness.behavior.callRpc("scope", { threadId: "no-environment" })).toEqual({ enabled: true });
    expect(await harness.behavior.callRpc("status", { threadId: "no-environment" })).toMatchObject({ trackedCount: 0 });
    expect(calls).toEqual([]); expect(metadata.size).toBe(0);
    threadEnvironments.set("no-environment", "env");
    await harness.behavior.callRpc("status", { threadId: "no-environment" });
    expect(calls).toEqual([{ method: "status", hostId: "host", input: { rootPath: "/workspace", repositoryPaths: [] } }]);
  });
  it("backfills successful file changes and keeps another thread's repositories out", async () => {
    const { harness, calls, metadata } = await setup({ one: [fileEvent(1, "/workspace/repos/cargo/a.cs"), fileEvent(2, "/workspace/repos/unrelated/a.cs", "failed")], two: [fileEvent(3, "/workspace/repos/other/a.cs")] });
    expect(await harness.behavior.callRpc("status", { threadId: "one" })).toMatchObject({ trackedCount: 1 });
    expect(calls.find(call => call.method === "status")).toEqual({ method: "status", hostId: "host", input: { rootPath: "/workspace", repositoryPaths: ["/workspace/repos/cargo"] } });
    expect(metadata.has("two")).toBe(false);
    await harness.behavior.callRpc("status", { threadId: "one" });
    expect(calls.filter(call => call.method === "resolve")).toHaveLength(1);
  });
  it("requests the current checkout even when the thread has no registered repositories", async () => {
    const { harness, calls } = await setup();
    expect(await harness.behavior.callRpc("status", { threadId: "empty" })).toEqual({ repositories: [], errors: [], trackedCount: 0, trackingPending: false });
    expect(calls).toEqual([{ method: "status", hostId: "host", input: { rootPath: "/workspace", repositoryPaths: [] } }]);
  });
  it("serializes concurrent explicit registrations without losing either repository", async () => {
    const { harness, metadata } = await setup();
    await Promise.all([
      harness.behavior.runCli(["track", "--path", "/workspace/repos/first"], { threadId: "one" }),
      harness.behavior.runCli(["track", "--path", "/workspace/repos/second"], { threadId: "one" }),
    ]);
    expect(metadata.get("one")).toEqual({ tracking: { cursor: 0, repositories: [{ environmentId: "env", path: "/workspace/repos/first" }, { environmentId: "env", path: "/workspace/repos/second" }] } });
  });
  it("rejects a diff for a repository absent from this thread", async () => {
    const { harness, calls } = await setup();
    await expect(harness.behavior.callRpc("diff", { threadId: "one", repositoryPath: "/workspace/repos/other", path: "a.cs", layer: "unstaged" })).rejects.toThrow("not tracked");
    expect(calls).toEqual([{ method: "resolve", hostId: "host", input: { rootPath: "/workspace", paths: ["/workspace"] } }]);
  });
  it("allows a diff for the current checkout without registering it", async () => {
    const { harness, calls, metadata } = await setup();
    await harness.behavior.callRpc("diff", { threadId: "one", repositoryPath: "/workspace", path: "a.cs", layer: "committed", baseBranch: "main" });
    expect(calls.at(-1)).toEqual({ method: "diff", hostId: "host", input: { rootPath: "/workspace", repositoryPath: "/workspace", path: "a.cs", layer: "committed", baseBranch: "main" } });
    expect(metadata.size).toBe(0);
  });
  it.each([
    [{ mergeBaseBranch: "chosen", baseBranch: "release", defaultBranch: "main" }, "chosen"],
    [{ mergeBaseBranch: null, baseBranch: "release", defaultBranch: "main" }, "release"],
    [{ mergeBaseBranch: null, baseBranch: null, defaultBranch: "trunk" }, "trunk"],
  ])("uses BB's environment base-branch precedence: %j", async (branches, expected) => {
    const { harness, calls } = await setup({}, branches);
    await harness.behavior.callRpc("status", { threadId: "one" });
    expect(calls.at(-1)).toMatchObject({ method: "status", input: { mergeBaseBranch: expected } });
  });
  it("tracks shell work through the agent tool and routes the diff to the environment host", async () => {
    const { harness, metadata, calls } = await setup();
    await harness.behavior.callAgentTool("focused_diff_track_repository", { path: "/workspace/repos/cargo" }, { threadId: "one" });
    expect(metadata.has("one")).toBe(true);
    await harness.behavior.callRpc("diff", { threadId: "one", repositoryPath: "/workspace/repos/cargo", path: "a.cs", layer: "staged" });
    expect(calls.at(-1)).toEqual({ method: "diff", hostId: "host", input: { rootPath: "/workspace", repositoryPath: "/workspace/repos/cargo", path: "a.cs", layer: "staged" } });
  });
  it("observes completed file changes without an open frontend", async () => {
    const { harness, metadata } = await setup({ one: [fileEvent(1, "/workspace/repos/cargo/a.cs")] });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: "one", projectId: "selected", environmentId: "env" }), sequence: 1 });
    expect(metadata.get("one")).toMatchObject({ tracking: { cursor: 1, repositories: [{ path: "/workspace/repos/cargo" }] } });
  });
  it("pages through event history and ignores malformed metadata", async () => {
    const events = Array.from({ length: 103 }, (_, index) => fileEvent(index + 1, "/workspace/repos/cargo/a.cs"));
    const { harness, metadata } = await setup({ one: events });
    metadata.set("one", { unrelated: "keep", tracking: { repositories: "invalid" } });
    await harness.behavior.callRpc("status", { threadId: "one" });
    expect(metadata.get("one")).toMatchObject({ unrelated: "keep", tracking: { cursor: 103, repositories: [{ path: "/workspace/repos/cargo" }] } });
  });
});
it("uses only public SDK surfaces", () => {
  const scan = experimental_scanPublicSdkOnly(import.meta.dirname, { allow: ["react", "react-dom", "@testing-library/react", "@radix-ui/react-slot", "class-variance-authority", "clsx", "tailwind-merge"].map(name => new RegExp(`^${name}$`)) });
  expect(scan.violations).toEqual([]); expect(scan.privateDependencies).toEqual([]);
});
