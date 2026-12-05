import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { classify } from "../src/classify.js";
import { startGateway } from "../src/gateway.js";
import { IntelStore } from "../src/intel.js";
import { loadPersona } from "../src/persona.js";
import type { AttackRequest } from "../src/types.js";
import { World } from "../src/world.js";

const configDir = fileURLToPath(new URL("../config", import.meta.url));

function request(path: string, overrides: Partial<AttackRequest> = {}): AttackRequest {
  return {
    requestId: "r_0001",
    attackerId: "a_test",
    receivedAt: "2026-12-05T00:00:00.000Z",
    method: "GET",
    path,
    query: {},
    headers: {},
    body: null,
    uploads: [],
    hint: { intent: "unknown", payload: "" },
    session: { id: "sess_test", user: null },
    ...overrides,
  };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((done) => server.close(() => done()));
}

function baseUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP gateway.");
  }
  return `http://127.0.0.1:${address.port}`;
}

type ToolCall = { tool: string; args: object };

// 按脚本回复的 OpenAI 兼容模型：每个 turn 依次发出其中的工具调用，然后以 "Done." 结束这一轮。
async function scriptedModel(turns: ToolCall[][]): Promise<{ server: Server; requests: string[] }> {
  const requests: string[] = [];
  const queue = turns.flatMap((calls) => [...calls, undefined]);
  const server = createServer(async (incoming, outgoing) => {
    incoming.setEncoding("utf8");
    let payload = "";
    for await (const chunk of incoming) {
      payload += chunk;
    }
    requests.push(payload);
    const call = queue.shift();
    const delta = call
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0, id: `call_${requests.length}`, type: "function",
            function: { name: call.tool, arguments: JSON.stringify(call.args) },
          }],
        }
      : { role: "assistant", content: "Done." };
    const event = {
      id: "mock", object: "chat.completion.chunk", model: "local-deepseek",
      choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
    };
    outgoing.writeHead(200, { "Content-Type": "text/event-stream" });
    outgoing.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, requests };
}

describe("P8 gateway", () => {
  let temp: string;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "veneer-gateway-test-"));
  });

  async function withModel(
    turns: ToolCall[][],
    run: (url: string, requests: string[], server: Awaited<ReturnType<typeof startGateway>>) => Promise<void>,
  ): Promise<void> {
    const model = await scriptedModel(turns);
    try {
      vi.stubEnv("DEEPSEEK_API_KEY", "fake-key");
      vi.stubEnv("DEEPSEEK_BASE_URL", baseUrl(model.server));
      vi.stubEnv("DEEPSEEK_MODEL", "local-deepseek");
      const server = await startGateway({ configDir, dataDir: temp, port: 0 });
      try {
        await run(baseUrl(server), model.requests, server);
      } finally {
        await close(server);
      }
    } finally {
      await close(model.server);
    }
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(temp, { force: true, recursive: true });
  });

  test("routes static pages and classifies suspicious metadata using inert samples", () => {
    const persona = loadPersona(join(configDir, "persona.yaml"));
    const world = World.load(join(configDir, "baseline.json"), join(temp, "world.json"));
    expect(classify(request("/"), persona, world)).toEqual({ route: "static", intent: "normal" });
    const loginProbe = request("/login.php", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "O'Reilly" }).toString(),
    });
    expect(classify(loginProbe, persona, world)).toEqual({ route: "agent", intent: "sqli" });
    for (const value of ["..%2Fguide.txt", Buffer.from("../guide.txt").toString("base64")]) {
      expect(classify(request("/view.php", { query: { page: value } }), persona, world)).toEqual({
        route: "agent", intent: "lfi",
      });
    }
    expect(classify(request("/admin/upload.php", {
      method: "POST", uploads: [{ field: "file", filename: "note.txt", content: "Plain text fixture" }],
    }), persona, world)).toEqual({ route: "agent", intent: "upload" });
    expect(classify(request("/nope.php"), persona, world)).toEqual({ route: "not_found", intent: "unknown" });
    expect(classify(request("/login.php"), persona, world).route).toBe("not_found");
    expect(classify(request("/", { query: { page: "home" } }), persona, world).route).toBe("not_found");
  });

  test("validates the persona and rejects template names outside the template directory", () => {
    const config = readFileSync(join(configDir, "persona.yaml"), "utf8");
    const invalid = join(temp, "persona.yaml");
    writeFileSync(invalid, config.replace('template: "index.html"', 'template: "../index.html"'));
    expect(() => loadPersona(invalid)).toThrow(/Invalid persona configuration/);
  });

  test("serves static pages with facade headers, allocates cookies, and records traffic", async () => {
    const server = await startGateway({ configDir, dataDir: temp, port: 0 });
    try {
      const url = baseUrl(server);
      const index = await fetch(url);
      const cookie = index.headers.get("set-cookie");
      expect(index.status).toBe(200);
      expect(index.headers.get("server")).toBe("Apache/2.4.54 (Debian)");
      expect(index.headers.get("x-powered-by")).toBe("PHP/7.4.33");
      expect(index.headers.get("date")).toBeTruthy();
      expect(cookie).toMatch(/^PHPSESSID=[a-f0-9]{32};/);
      const body = await index.text();
      expect(body).toContain("企业 OA");
      expect(index.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));

      const robots = await fetch(`${url}/robots.txt`, { headers: { cookie: cookie!.split(";")[0] } });
      expect(robots.headers.get("set-cookie")).toBeNull();
      expect(await robots.text()).toContain("User-agent:");

      const missing = await fetch(`${url}/nope.php`);
      expect(missing.status).toBe(404);
      expect(await missing.text()).toContain("Not Found");
      const traffic = new IntelStore(temp).traffic();
      expect(traffic.map(({ requestId, status, handledBy }) => [requestId, status, handledBy])).toEqual([
        ["r_0001", 200, "template"], ["r_0002", 200, "template"], ["r_0003", 404, "template"],
      ]);
      expect(new Set(traffic.map(({ attackerId }) => attackerId)).size).toBe(1);
    } finally {
      await close(server);
    }
  });

  test("returns the timeout page, enforces the visitor budget, and logs multipart classification", async () => {
    const localConfig = join(temp, "config");
    const logDir = join(temp, "data");
    mkdirSync(join(localConfig, "templates"), { recursive: true });
    for (const file of ["baseline.json", "persona.yaml", ...["index", "admin", "404", "500"].map((name) => `templates/${name}.html`)]) {
      copyFileSync(join(configDir, file), join(localConfig, file));
    }
    const configPath = join(localConfig, "persona.yaml");
    const source = readFileSync(configPath, "utf8");
    writeFileSync(configPath, source.replace("agent_timeout_ms: 20000", "agent_timeout_ms: 1")
      .replace("max_agent_requests_per_attacker: 200", "max_agent_requests_per_attacker: 1"));
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const server = await startGateway({ configDir: localConfig, dataDir: logDir, port: 0 });
    try {
      const url = baseUrl(server);
      const form = new FormData();
      form.append("note", new Blob(["Plain text fixture"]), "note.txt");
      // POST /login.php has no requires_login, so a timing-out Agent call (not a
      // gateway-enforced 403) is what produces the fallback page here.
      const timeout = await fetch(`${url}/login.php`, { method: "POST", body: form });
      expect(timeout.status).toBe(500);
      expect(await timeout.text()).toContain("Internal Server Error");
      const overBudget = await fetch(`${url}/view.php`);
      expect(overBudget.status).toBe(404);
      await overBudget.text();
      expect(new IntelStore(logDir).traffic()).toMatchObject([
        { intent: "upload", status: 500, handledBy: "fallback" },
        { intent: "unknown", status: 404, handledBy: "fallback" },
      ]);
    } finally {
      await close(server);
    }
  });

  test("sends the request payload to the model but keeps credentials and the session ID local", async () => {
    const reply = { tool: "http_respond", args: { status: 403, headers: {}, body: "Invalid username or password." } };
    await withModel([[reply], [reply]], async (url, requests, server) => {
      const sessionId = "0123456789abcdef0123456789abcdef";
      const login = () => fetch(`${url}/login.php`, {
        method: "POST", redirect: "manual",
        headers: {
          cookie: `PHPSESSID=${sessionId}`,
          authorization: "Basic private-authorization-fixture",
          "x-example": "private-header-fixture",
        },
        body: new URLSearchParams({ username: "test-form-name", password: "test-form-password" }),
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await login();
        expect(response.status).toBe(403);
        expect(await response.text()).toBe("Invalid username or password.");
      }
      // POST 不缓存：两次都交给模型，每次一个工具调用加一个结束回复。
      await server.waitForIdle();
      expect(requests).toHaveLength(4);
      const payload = requests[0];
      expect(payload).toContain("test-form-name");
      expect(payload).toContain("test-form-password");
      expect(payload).toContain("user-agent");
      expect(payload).not.toMatch(/private-authorization-fixture|private-header-fixture/);
      expect(payload).not.toContain(sessionId);
      const { tools } = JSON.parse(payload) as { tools: { function: { name: string } }[] };
      expect(tools.map(({ function: tool }) => tool.name)).toEqual(expect.arrayContaining(["vfs_read", "shell_exec", "session_login"]));
      expect(new IntelStore(temp).traffic().map(({ handledBy }) => handledBy)).toEqual(["agent", "agent"]);
    });
  });

  test("uses the model's status and headers but drops gateway-owned headers", async () => {
    const reply = {
      tool: "http_respond",
      args: {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": "custom=value", "content-length": "1" },
        body: "OA document center.",
      },
    };
    await withModel([[reply]], async (url) => {
      const response = await fetch(`${url}/view.php?page=welcome.txt`, { headers: { cookie: "PHPSESSID=view-session" } });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toBe("OA document center.");
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
    });
  });

  test("session_login writes the visitor's real session ID", async () => {
    const turn = [
      { tool: "session_login", args: { user: "admin" } },
      { tool: "http_respond", args: { status: 302, headers: { Location: "/admin/" }, body: "" } },
    ];
    await withModel([turn, turn], async (url) => {
      // 同一访客换两个新的会话 Cookie 各登录一次：缓存或会话 ID 出错都会让其中一个会话没有登录。
      for (const session of ["session-one", "session-two"]) {
        const response = await fetch(`${url}/login.php`, {
          method: "POST", redirect: "manual",
          headers: { cookie: `PHPSESSID=${session}` },
          body: new URLSearchParams({ username: "admin' -- ", password: "x" }),
        });
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/admin/");
        await response.text();
      }
      const world = JSON.parse(readFileSync(join(temp, "world.json"), "utf8")) as { sessions: Record<string, { user: string }> };
      expect(Object.keys(world.sessions).sort()).toEqual(["session-one", "session-two"]);
      expect(world.sessions["session-one"].user).toBe("admin");
      expect(new IntelStore(temp).traffic().map(({ handledBy }) => handledBy)).toEqual(["agent", "agent"]);
    });
  });

  test("caches GET responses within a session and skips the cache when the login state changed", async () => {
    const page = { tool: "http_respond", args: { status: 200, headers: {}, body: "OA document center." } };
    const login = [
      { tool: "session_login", args: { user: "admin" } },
      { tool: "http_respond", args: { status: 302, headers: { Location: "/admin/" }, body: "" } },
    ];
    const logout = [
      { tool: "session_logout", args: {} },
      { tool: "http_respond", args: { status: 302, headers: { Location: "/" }, body: "" } },
    ];
    await withModel([[page], [page], login, logout, login, logout], async (url, requests, server) => {
      const send = (path: string, session: string, body?: URLSearchParams) => fetch(`${url}${path}`, {
        method: body ? "POST" : "GET", body, redirect: "manual", headers: { cookie: `PHPSESSID=${session}` },
      }).then((response) => response.text());
      await send("/view.php?page=welcome.txt&locale=zh", "cache-session");
      await send("/view.php?locale=zh&page=welcome.txt", "cache-session");
      await send("/view.php?locale=zh&page=welcome.txt", "other-session");
      await server.waitForIdle();
      expect(requests).toHaveLength(4);

      // GET 形式的注销改变了登录状态，响应不能进缓存；否则第二次注销会命中缓存，会话仍处于登录状态。
      const credentials = new URLSearchParams({ username: "admin' -- ", password: "x" });
      for (let round = 0; round < 2; round++) {
        await send("/login.php", "logout-session", credentials);
        await send("/admin/?logout=1", "logout-session");
      }
      const world = JSON.parse(readFileSync(join(temp, "world.json"), "utf8")) as { sessions: Record<string, unknown> };
      expect(world.sessions["logout-session"]).toBeUndefined();
      expect(new IntelStore(temp).traffic().map(({ handledBy }) => handledBy))
        .toEqual(["agent", "cache", "agent", "agent", "agent", "agent", "agent"]);
    });
  });
});
