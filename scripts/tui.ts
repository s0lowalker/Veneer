#!/usr/bin/env -S tsx
// 独立启动蜜罐 Agent 的交互式 TUI：不经过网关，直接在终端里对同一套工具
// （vfs_read、shell_exec、session_login、http_respond 等）和系统提示发消息，
// 方便人工调试提示词、核对工具调用顺序，或者手动模拟一次攻击请求。
//
// 用法：
//   npx tsx scripts/tui.ts
//   npx tsx scripts/tui.ts --data-dir data/tui-2 --attacker a_manual
//
// 需要先设置 DEEPSEEK_API_KEY（和可选的 DEEPSEEK_BASE_URL / DEEPSEEK_MODEL）。
// 默认使用独立的数据目录 data/tui/，不会影响 npm start 跑的网关或其 data/world.json。
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory } from "@earendil-works/pi-coding-agent";
import { IntelStore } from "../src/intel.js";
import { createHoneypotExtension } from "../src/plugin/index.js";
import { buildRequestMessage } from "../src/plugin/prompts.js";
import type { RequestContext } from "../src/plugin/request-context.js";
import { TOOL_NAMES } from "../src/plugin/tools.js";
import { loadPersona } from "../src/persona.js";
import { ShellSimulator } from "../src/shell/simulator.js";
import type { AttackRequest } from "../src/types.js";
import { World } from "../src/world.js";

// 解析 "/http-request METHOD PATH[?query] [body text...]"。
// PATH 之后的剩余部分整体作为请求体；没有的话 body 为 null。
function parseHttpRequestArgs(args: string): { method: string; path: string; query: Record<string, string>; body: string | null } {
  const trimmed = args.trim();
  const firstSpace = trimmed.indexOf(" ");
  if (firstSpace < 0) {
    throw new Error("Usage: /http-request METHOD PATH [body text]");
  }
  const method = trimmed.slice(0, firstSpace).toUpperCase();
  const rest = trimmed.slice(firstSpace + 1).trimStart();
  const nextSpace = rest.indexOf(" ");
  const rawPath = nextSpace < 0 ? rest : rest.slice(0, nextSpace);
  const body = nextSpace < 0 ? null : rest.slice(nextSpace + 1);
  const [path, rawQuery = ""] = rawPath.split(/\?(.*)/s, 2);
  if (!path.startsWith("/")) {
    throw new Error("PATH must start with /.");
  }
  return { method, path, query: Object.fromEntries(new URLSearchParams(rawQuery)), body };
}

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

function parseArgs(argv: string[]): { dataDir: string; attackerId: string } {
  let dataDir = join(projectRoot, "data", "tui");
  let attackerId = `a_tui${randomBytes(3).toString("hex")}`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) {
      dataDir = resolve(argv[++i]);
    } else if (argv[i] === "--attacker" && argv[i + 1]) {
      attackerId = argv[++i];
    } else {
      console.error(`Unknown argument: ${argv[i]}`);
      process.exit(1);
    }
  }
  return { dataDir, attackerId };
}

async function main(): Promise<void> {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    console.error("Set DEEPSEEK_API_KEY before running the TUI.");
    process.exit(1);
  }

  const { dataDir, attackerId } = parseArgs(process.argv.slice(2));
  mkdirSync(dataDir, { recursive: true });

  const configDir = join(projectRoot, "config");
  const persona = loadPersona(join(configDir, "persona.yaml"));
  const world = World.load(join(configDir, "baseline.json"), join(dataDir, "world.json"));
  const intel = new IntelStore(dataDir);
  const shell = new ShellSimulator(world);

  // TUI 里一次只手动模拟一个请求：/http-request 另起一个 current，之前那个的 http_respond
  // 调用（如果模型还没调）会因为 current() 已经指向别处而失效。
  const sessionId = `tui-session-${attackerId}`;
  let current: RequestContext | null = null;
  let sequence = 0;

  const honeypot = createHoneypotExtension({
    world, intel, shell, persona, attackerId, realHostname: "veneer-tui",
    current: () => current,
  });
  const extension = (pi: Parameters<typeof honeypot>[0]) => {
    honeypot(pi);
    pi.registerCommand("http-request", {
      description: "Simulate an HTTP request: /http-request METHOD PATH[?query] [body text]",
      handler: async (args, ctx) => {
        let parsed: ReturnType<typeof parseHttpRequestArgs>;
        try {
          parsed = parseHttpRequestArgs(args);
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          return;
        }
        sequence++;
        const headers: Record<string, string> = { "user-agent": "Veneer-TUI/1.0" };
        if (parsed.body !== null) {
          // 和浏览器表单提交一致，方便直接写 "username=admin&password=x" 这样的 body。
          headers["content-type"] = "application/x-www-form-urlencoded";
        }
        const request: AttackRequest = {
          requestId: `tui_${String(sequence).padStart(4, "0")}`,
          attackerId,
          receivedAt: new Date().toISOString(),
          method: parsed.method,
          path: parsed.path,
          query: parsed.query,
          headers,
          body: parsed.body,
          uploads: [],
          hint: { intent: "unknown", payload: "" },
          session: { id: sessionId, user: world.sessionUser(sessionId) },
        };
        current = {
          request, handledOutputs: [], sleepMs: 0, responded: false, guardRejections: 0,
          resolve(response) {
            console.log(`\n[http_respond] ${response.status} ${JSON.stringify(response.headers)}\n${response.body}\n`);
          },
        };
        await pi.sendUserMessage(buildRequestMessage(request), { expandPromptTemplates: false });
      },
    });
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    const baseUrl = process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com";
    const modelId = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";
    const catalogModel = modelRuntime.getModel("deepseek", modelId);
    modelRuntime.registerProvider("deepseek", {
      baseUrl, apiKey: "$DEEPSEEK_API_KEY", api: "openai-completions",
      models: [catalogModel ? { ...catalogModel, baseUrl } : {
        id: modelId, name: modelId, reasoning: true, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64_000, maxTokens: 4096, compat: { thinkingFormat: "deepseek" },
      }],
    });
    const model = modelRuntime.getModel("deepseek", modelId);

    const services = await createAgentSessionServices({
      cwd, settingsManager, modelRuntime,
      resourceLoaderOptions: {
        extensionFactories: [extension],
        noSkills: true, noPromptTemplates: true, noContextFiles: true,
      },
    });
    return {
      // noTools: "builtin" 关闭 pi 自带的 bash/edit/read/write 等工具，只留下白名单里的
      // 蜜罐工具（见 createHoneypotExtension），避免模型在 TUI 里碰到真实文件系统。
      ...(await createAgentSessionFromServices({
        services, sessionManager, sessionStartEvent, model, noTools: "builtin", tools: [...TOOL_NAMES],
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: dataDir,
    agentDir: getAgentDir(),
    sessionManager: SessionManager.inMemory(dataDir),
  });
  await runtime.session.bindExtensions({});

  console.log(`Veneer TUI — attacker ${attackerId}, data dir ${dataDir}`);
  console.log("Use /http-request METHOD PATH[?query] [body] to simulate one request, e.g.:");
  console.log("  /http-request GET /view.php?page=../../../../etc/passwd");
  console.log("  /http-request POST /login.php username=admin'%20--%20&password=x");
  console.log("Plain chat messages are ordinary instructions to the model, not simulated requests.\n");

  const interactiveMode = new InteractiveMode(runtime, {});
  await interactiveMode.run();
  await runtime.dispose();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
