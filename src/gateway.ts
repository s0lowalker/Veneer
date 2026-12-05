import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "./classify.js";
import { IntelStore } from "./intel.js";
import type { TrafficRecord } from "./intel.js";
import { loadPersona } from "./persona.js";
import { createHoneypotExtension } from "./plugin/index.js";
import { buildRequestMessage } from "./plugin/prompts.js";
import type { RequestContext } from "./plugin/request-context.js";
import { createHoneypotSession } from "./session.js";
import type { HoneypotSessionHandle } from "./session.js";
import { ShellSimulator } from "./shell/simulator.js";
import type { AttackRequest, HttpResponse, Persona } from "./types.js";
import { World } from "./world.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const bodyLimit = 128 * 1024;
const cacheLimit = 256;
const loopback = "127.0.0.1";
const phpContentType = "text/html; charset=UTF-8";
// 发给模型的请求头白名单。Cookie、Authorization 等凭据和其他头留在网关本地。
const modelHeaders = new Set([
  "host", "user-agent", "accept", "accept-language", "accept-encoding", "content-type", "content-length",
  "referer", "origin", "x-requested-with", "x-forwarded-for",
]);
// 这些响应头由网关设置，模型给出的同名头一律丢弃。登录状态只能通过 session_login 改变。
const reservedHeaders = new Set([
  "server", "x-powered-by", "date", "content-length", "connection", "set-cookie", "transfer-encoding",
]);

interface GatewayOptions {
  configDir?: string;
  dataDir?: string;
  port?: number;
  onTokenUsage?: (totalTokens: number) => void;
}

interface GatewayServer extends Server {
  waitForIdle(): Promise<void>;
}

interface Visitor {
  count: number;
  tail: Promise<void>;
  session?: HoneypotSessionHandle;
  current: RequestContext | null;
}

type Result = { response: HttpResponse; handledBy: TrafficRecord["handledBy"] };

class RequestError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function sessionIdFromCookie(cookieHeader: string | undefined): string | null {
  const match = /(?:^|;\s*)PHPSESSID=([^;\s]+)/.exec(cookieHeader ?? "");
  return match ? match[1] : null;
}

function requestMetadata(incoming: IncomingMessage, sequence: number): AttackRequest {
  const headers = Object.fromEntries(Object.entries(incoming.headers).flatMap(([name, value]) =>
    value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]],
  ));
  const identity = JSON.stringify([incoming.socket.remoteAddress ?? "", headers["user-agent"] ?? ""]);
  const sessionId = sessionIdFromCookie(headers.cookie) ?? randomBytes(16).toString("hex");
  return {
    requestId: `r_${String(sequence).padStart(4, "0")}`,
    attackerId: `a_${createHash("sha256").update(identity).digest("hex").slice(0, 8)}`,
    receivedAt: new Date().toISOString(),
    method: incoming.method ?? "GET",
    path: "",
    query: {},
    headers,
    body: null,
    uploads: [],
    hint: { intent: "unknown", payload: "" },
    session: { id: sessionId, user: null },
  };
}

async function parseRequest(incoming: IncomingMessage, request: AttackRequest): Promise<void> {
  const [rawPath, rawQuery = ""] = (incoming.url ?? "/").split(/\?(.*)/s, 2);
  try {
    request.path = decodeURIComponent(rawPath);
  } catch {
    throw new RequestError(400);
  }
  if (!request.path.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(request.path)) {
    throw new RequestError(400);
  }
  request.query = Object.fromEntries(new URLSearchParams(rawQuery));

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > bodyLimit) {
      incoming.resume();
      throw new RequestError(413);
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size);
  const contentType = request.headers["content-type"] ?? "";
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) {
    request.body = size > 0 ? body.toString("utf8") : null;
    return;
  }
  request.hint.intent = "upload";
  try {
    const form = await new Response(new Uint8Array(body), { headers: { "Content-Type": contentType } }).formData();
    for (const [field, value] of form) {
      if (typeof value !== "string") {
        request.uploads.push({ field, filename: value.name, content: await value.text() });
      }
    }
  } catch {
    throw new RequestError(400);
  }
}

// 只用于生成 prompt：保留模拟漏洞所需的载荷（含表单里的用户名密码），去掉凭据头和会话 ID。
// visitor.current.request 必须是完整请求，session_login 依赖其中真实的会话 ID。
function modelView(request: AttackRequest): AttackRequest {
  const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => modelHeaders.has(name)));
  return { ...request, headers, session: { id: "", user: request.session.user } };
}

function cacheKey(request: AttackRequest, version: number): string | undefined {
  if ((request.method !== "GET" && request.method !== "HEAD") || request.body !== null || request.uploads.length > 0) {
    return undefined;
  }
  const query = Object.keys(request.query).sort().map((key) => [key, request.query[key]]);
  const fields = [
    request.attackerId, request.session.id, request.session.user, request.method, request.path,
    query, request.hint.intent, version,
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function respond(outgoing: ServerResponse, request: AttackRequest, site: Persona["site"], response: HttpResponse): void {
  const { status, body } = response;
  const ownHeaders = Object.entries(response.headers).filter(([name]) => !reservedHeaders.has(name.toLowerCase()));
  const headers: Record<string, string | number> = {
    ...Object.fromEntries(ownHeaders),
    Server: site.server,
    "X-Powered-By": `PHP/${site.php_version}`,
    Date: new Date().toUTCString(),
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  };
  if (!sessionIdFromCookie(request.headers.cookie)) {
    Object.assign(headers, { "Set-Cookie": `PHPSESSID=${request.session.id}; Path=/; HttpOnly; SameSite=Lax` });
  }
  outgoing.writeHead(status, headers);
  outgoing.end(request.method === "HEAD" ? undefined : body);
}

export async function startGateway(options: GatewayOptions = {}): Promise<GatewayServer> {
  const configDir = options.configDir ?? join(projectRoot, "config");
  const dataDir = options.dataDir ?? join(projectRoot, "data");
  const persona = loadPersona(join(configDir, "persona.yaml"));
  const world = World.load(join(configDir, "baseline.json"), join(dataDir, "world.json"));
  const intel = new IntelStore(dataDir);
  const shell = new ShellSimulator(world);
  const realHostname = hostname();
  const readTemplate = (name: string) => readFileSync(join(configDir, "templates", name), "utf8");
  const html = (status: number, body: string): HttpResponse => ({
    status, body, headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const notFound = html(404, readTemplate("404.html"));
  const fallback = html(500, readTemplate("500.html"));
  const staticRoutes = new Map(persona.static.map(({ path, template, file }) => [
    path, template ? html(200, readTemplate(template)) : file,
  ]));
  const visitors = new Map<string, Visitor>();
  const cache = new Map<string, HttpResponse>();
  const workDir = mkdtempSync(join(tmpdir(), "veneer-gateway-"));
  let sequence = 0;
  let closed = false;

  function queueAgent(visitor: Visitor, request: AttackRequest): Promise<Result> {
    let complete!: (result: Result) => void;
    const reply = new Promise<Result>((resolve) => { complete = resolve; });
    const failed: Result = { response: fallback, handledBy: "fallback" };
    let expired = false;
    let running = false;
    let abort: Promise<void> | undefined;
    const timeout = setTimeout(() => {
      expired = true;
      complete(failed);
      if (running) {
        visitor.current = null;
        abort = visitor.session?.abort().catch(() => {});
      }
    }, persona.limits.agent_timeout_ms);

    visitor.tail = visitor.tail.then(async () => {
      try {
        if (expired || closed) {
          return;
        }
        request.session.user = world.sessionUser(request.session.id);
        const endpoint = persona.endpoints.find(({ path, method }) => path === request.path && method === request.method);
        if (endpoint?.requires_login && request.session.user === null) {
          complete({
            response: { ...html(403, "Please sign in first."), headers: { "Content-Type": phpContentType } },
            handledBy: "template",
          });
          return;
        }
        if (request.path === "/admin/" && request.session.user === null) {
          complete({
            response: { status: 302, headers: { Location: "/", "Content-Type": phpContentType }, body: "" },
            handledBy: "template",
          });
          return;
        }

        const worldVersion = world.version;
        const userBefore = request.session.user;
        const key = cacheKey(request, worldVersion);
        const cached = key === undefined ? undefined : cache.get(key);
        if (cached) {
          complete({ response: cached, handledBy: "cache" });
          return;
        }

        if (!visitor.session) {
          const extension = createHoneypotExtension({
            world, intel, shell, realHostname, persona, attackerId: request.attackerId, current: () => visitor.current,
          });
          visitor.session = await createHoneypotSession({
            workDir,
            extension(pi) {
              extension(pi);
              if (options.onTokenUsage) {
                pi.on("message_end", ({ message }) => {
                  if (message.role === "assistant" && message.usage.totalTokens > 0) {
                    options.onTokenUsage?.(message.usage.totalTokens);
                  }
                });
              }
            },
          });
        }
        if (expired || closed) {
          return;
        }

        // 状态码、响应头和正文由模型按 PHP 源码推导，经 checkResponse() 校验后原样使用。
        let accepted: HttpResponse | undefined;
        visitor.current = {
          request, handledOutputs: [], sleepMs: 0, responded: false, guardRejections: 0,
          resolve: (response) => {
            accepted = response;
            complete({ response, handledBy: "agent" });
          },
        };
        running = true;
        await visitor.session.prompt(buildRequestMessage(modelView(request)));
        if (accepted && key !== undefined && !expired &&
          world.version === worldVersion && world.sessionUser(request.session.id) === userBefore) {
          cache.set(key, accepted);
          if (cache.size > cacheLimit) {
            const oldest = cache.keys().next();
            if (!oldest.done) {
              cache.delete(oldest.value);
            }
          }
        }
        if (!visitor.current?.responded && !abort) {
          abort = visitor.session.abort().catch(() => {});
        }
      } catch {
        abort ??= visitor.session?.abort().catch(() => {});
      } finally {
        clearTimeout(timeout);
        visitor.current = null;
        complete(failed);
        await abort;
      }
    });
    return reply;
  }

  async function route(request: AttackRequest): Promise<Result> {
    const { route: selected, intent } = classify(request, persona, world);
    request.hint.intent = intent;
    if (selected === "static") {
      const source = staticRoutes.get(request.path);
      if (typeof source !== "string") {
        return { response: source ?? notFound, handledBy: "template" };
      }
      const file = world.read(source);
      const response = file.ok
        ? { status: 200, body: file.file.content, headers: { "Content-Type": "text/plain; charset=utf-8" } }
        : notFound;
      return { response, handledBy: "template" };
    }
    if (selected === "not_found") {
      return { response: notFound, handledBy: "template" };
    }

    let visitor = visitors.get(request.attackerId);
    if (!visitor) {
      visitor = { count: 0, tail: Promise.resolve(), current: null };
      visitors.set(request.attackerId, visitor);
    }
    if (visitor.count >= persona.limits.max_agent_requests_per_attacker) {
      return { response: notFound, handledBy: "fallback" };
    }
    visitor.count++;
    const result = await queueAgent(visitor, request);
    // sleep 等命令的延迟在出队后再等，不阻塞同一访客后续请求的处理。
    if (result.response.delayMs) {
      await new Promise((done) => setTimeout(done, result.response.delayMs));
    }
    return result;
  }

  const server = createServer(async (incoming, outgoing) => {
    const startedAt = performance.now();
    const request = requestMetadata(incoming, ++sequence);
    let result: Result;
    try {
      await parseRequest(incoming, request);
      result = await route(request);
    } catch (error) {
      const response = error instanceof RequestError
        ? { status: error.status, body: "", headers: { Connection: "close" } }
        : fallback;
      result = { response, handledBy: "fallback" };
    }

    if (!outgoing.destroyed) {
      try {
        respond(outgoing, request, persona.site, result.response);
      } catch {
        if (!outgoing.headersSent) {
          result = { response: fallback, handledBy: "fallback" };
          try {
            respond(outgoing, request, persona.site, fallback);
          } catch {
            outgoing.destroy();
          }
        } else {
          outgoing.destroy();
        }
      }
    }

    try {
      intel.recordTraffic({
        time: request.receivedAt, attackerId: request.attackerId, requestId: request.requestId,
        method: request.method, path: request.path, query: request.query, intent: request.hint.intent,
        handledBy: result.handledBy, status: result.response.status, latencyMs: Math.round(performance.now() - startedAt),
      });
    } catch {
      console.error("Could not write the gateway traffic log.");
    }
  });

  server.once("close", () => {
    closed = true;
    const cleanup = [...visitors.values()].map(async (visitor) => {
      await visitor.tail;
      visitor.session?.dispose();
    });
    void Promise.allSettled(cleanup).then(() => rmSync(workDir, { recursive: true, force: true })).catch(() => {});
  });
  const gateway = Object.assign(server, {
    async waitForIdle(): Promise<void> {
      await Promise.all([...visitors.values()].map(({ tail }) => tail));
    },
  });
  try {
    server.listen(options.port ?? persona.site.port, loopback);
    await once(server, "listening");
    return gateway;
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startGateway();
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`Veneer listening on http://${loopback}:${address.port}`);
  }
}
