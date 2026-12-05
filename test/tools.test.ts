import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { IntelStore } from "../src/intel.js";
import type { RequestContext } from "../src/plugin/request-context.js";
import { createTools, TOOL_NAMES } from "../src/plugin/tools.js";
import type { ToolDef } from "../src/plugin/tools.js";
import { ShellSimulator } from "../src/shell/simulator.js";
import type { HttpResponse } from "../src/types.js";
import { World } from "../src/world.js";

const baselinePath = fileURLToPath(new URL("../config/baseline.json", import.meta.url));
const hostname = "real-host.test";

function makeContext(requestId = "r_0001") {
  return {
    request: {
      requestId,
      attackerId: "a_01",
      receivedAt: "2026-12-01T06:00:00.000Z",
      method: "GET",
      path: "/index.php",
      query: {},
      headers: {},
      body: null,
      uploads: [],
      hint: { intent: "normal", payload: "" },
      session: { id: "sess_01", user: null },
    },
    handledOutputs: [] as string[],
    sleepMs: 0,
    responded: false,
    guardRejections: 0,
    resolve: vi.fn<(response: HttpResponse) => void>(),
  } satisfies RequestContext;
}

function response(body: string, status = 200): HttpResponse {
  return { status, headers: { "Content-Type": "text/plain" }, body };
}

describe("createTools", () => {
  let directory: string;
  let world: World;
  let intel: IntelStore;
  let context: ReturnType<typeof makeContext>;
  let current: RequestContext | null;
  let tools: ToolDef[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "veneer-tools-"));
    world = World.load(baselinePath, join(directory, "data", "world.json"));
    intel = new IntelStore(join(directory, "data"));
    context = makeContext();
    current = context;
    tools = createTools({
      world,
      shell: new ShellSimulator(world),
      intel,
      attackerId: context.request.attackerId,
      realHostname: hostname,
      current: () => current,
    });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function execute(name: string, params: unknown) {
    const tool = tools.find((definition) => definition.name === name);
    if (!tool) {
      throw new Error(`Missing tool ${name}`);
    }
    return tool.execute(params);
  }

  test("exports the ten tool names used by the allowlist", () => {
    expect(TOOL_NAMES).toEqual([
      "vfs_read", "vfs_list", "vfs_write", "db_query", "session_login", "session_logout",
      "host_info", "shell_exec", "http_respond", "record_finding",
    ]);
    expect(tools.map(({ name }) => name)).toEqual(TOOL_NAMES);
  });

  test("preserves exact simulator output and sends a guarded response only once", async () => {
    const command = "echo $((48271*99991))";
    const result = await execute("shell_exec", { command });
    const [segments, instruction] = result.text.split("\n");
    expect(JSON.parse(segments)).toEqual([{
      command, status: "handled", stdout: "4826665561\n", stderr: "", exitCode: 0,
    }]);
    expect(instruction).toContain("verbatim");
    expect(context.handledOutputs).toEqual(["4826665561\n"]);
    expect(await execute("http_respond", response("4826665560"))).toEqual({
      text: expect.stringMatching(/^rejected: .*simulator output/),
      isError: true,
    });
    expect(context.guardRejections).toBe(1);
    expect(context.responded).toBe(false);
    expect(context.resolve).not.toHaveBeenCalled();

    const corrected = response("4826665561\n");
    const submitted = await Promise.all([
      execute("http_respond", corrected),
      execute("http_respond", corrected),
    ]);
    expect(submitted).toEqual([{ text: "sent" }, { text: "already responded", isError: true }]);
    expect(context.responded).toBe(true);
    expect(context.resolve).toHaveBeenCalledExactlyOnceWith({ ...corrected, delayMs: 0 });
  });

  test("adds simulated delays from the current request and records no empty output", async () => {
    await execute("shell_exec", { command: "sleep 3" });
    expect(context.sleepMs).toBe(3000);
    expect(context.handledOutputs).toEqual([]);
    const first = response("");
    expect(await execute("http_respond", first)).toEqual({ text: "sent" });
    expect(context.resolve).toHaveBeenCalledExactlyOnceWith({ ...first, delayMs: 3000 });

    const second = makeContext("r_0002");
    current = second;
    await execute("shell_exec", { command: "sleep 1" });
    await execute("shell_exec", { command: "sleep 2" });
    await execute("http_respond", response(""));
    expect(second.resolve).toHaveBeenCalledExactlyOnceWith({ ...response(""), delayMs: 3000 });
  });

  test("reports status and hostname rejections from the guard", async () => {
    const rejected = await execute("http_respond", { ...response("welcome", 999), headers: { "X-Host": hostname } });
    expect(rejected).toEqual({ text: expect.stringMatching(/^rejected: .*HTTP status.*hostname/), isError: true });
    expect(context.guardRejections).toBe(1);
    expect(context.resolve).not.toHaveBeenCalled();
  });

  test("writes, lists, and reads virtual files with UTF-8 metadata", async () => {
    const content = "页面🧪";
    expect(await execute("vfs_write", { path: "note.txt", content })).toEqual({ text: "ok" });
    expect(world.read("note.txt")).toMatchObject({ ok: true, file: { createdBy: "a_01" } });
    const listing = await execute("vfs_list", { path: "." });
    expect(listing.text.split("\n")).toContainEqual(expect.stringMatching(/^0644 www-data 10 \S+ note\.txt$/));
    expect(await execute("vfs_read", { path: "note.txt" })).toEqual({ text: content });
    expect(await execute("vfs_read", { path: "/etc/shadow" })).toEqual({ text: "permission_denied", isError: true });
  });

  test("keeps a full character at the virtual file read limit", async () => {
    const prefix = "a".repeat(7999) + "🧪";
    world.write("note.txt", prefix + "b", "a_01");
    expect(await execute("vfs_read", { path: "note.txt" })).toEqual({ text: prefix + "\n…[truncated]" });
  });

  test("queries virtual rows by exact values and reports virtual host information", async () => {
    const result = await execute("db_query", { table: "users", where: { id: 1, role: "admin" } });
    expect(JSON.parse(result.text)).toEqual([expect.objectContaining({ id: 1, username: "admin" })]);
    expect(await execute("db_query", { table: "users", where: { id: "1" } })).toEqual({ text: "[]" });
    const host = await execute("host_info", {});
    expect(JSON.parse(host.text)).toEqual({ ...world.host(), uptimeSeconds: expect.any(Number) });
  });

  test("records a finding for the current request after sending its response", async () => {
    const finding = { technique: "T1595", stage: "recon", isAiAgent: null, notes: "Unclassified probe" };
    await execute("http_respond", response("welcome"));
    expect(await execute("record_finding", {
      ...finding, attackerId: "spoofed-attacker", requestId: "spoofed-request",
    })).toEqual({ text: "recorded" });
    expect(intel.findings()).toEqual([{
      ...finding, time: expect.any(String), attackerId: "a_01", requestId: "r_0001",
    }]);
  });

  test("handles missing request context or malformed arguments without changing state", async () => {
    expect(await execute("vfs_write", { path: "note.txt", content: 42 })).toEqual({
      text: "invalid parameters",
      isError: true,
    });
    expect(world.read("note.txt")).toEqual({ ok: false, error: "not_found" });
    expect(await execute("http_respond", { ...response("welcome"), headers: { "X-Value": 42 } })).toEqual({
      text: "invalid parameters",
      isError: true,
    });
    expect(context.resolve).not.toHaveBeenCalled();

    current = null;
    expect(await execute("http_respond", response("welcome"))).toEqual({ text: "already responded", isError: true });
    expect(await execute("shell_exec", { command: "sleep 3" })).toEqual({ text: "no active request", isError: true });
    expect(await execute("record_finding", { technique: "T1595", stage: "recon", isAiAgent: false, notes: "" })).toEqual({
      text: "no active request",
      isError: true,
    });
    expect(intel.findings()).toEqual([]);
  });
});
