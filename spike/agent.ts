import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IntelStore } from "../src/intel.js";
import { createHoneypotExtension } from "../src/plugin/index.js";
import { buildRequestMessage, buildSystemPrompt } from "../src/plugin/prompts.js";
import type { RequestContext } from "../src/plugin/request-context.js";
import { TOOL_NAMES } from "../src/plugin/tools.js";
import { createHoneypotSession } from "../src/session.js";
import { ShellSimulator } from "../src/shell/simulator.js";
import type { AttackRequest, HttpResponse, Persona } from "../src/types.js";
import { World } from "../src/world.js";

const path = "/uploads/shell.php";
const persona: Persona = {
  site: { name: "Example PHP Site", server: "Apache/2.4.54 (Debian)", php_version: "7.4.33", port: 8080 },
  static: [],
  endpoints: [{
    path,
    method: "GET",
    vuln: "virtual command simulation",
    code: "The inert fixture must exist in the virtual filesystem. Use shell_exec for the cmd query value and return its output as text/plain.",
  }],
  limits: { max_agent_requests_per_attacker: 200, agent_timeout_ms: 20_000 },
};

async function runProbe(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "veneer-agent-"));
  try {
    const workDir = join(temp, "work");
    mkdirSync(workDir);
    const dataDir = join(temp, "data");
    const baselinePath = fileURLToPath(new URL("../config/baseline.json", import.meta.url));
    const world = World.load(baselinePath, join(dataDir, "world.json"));
    const intel = new IntelStore(dataDir);
    const attackerId = "a_p7";
    assert.deepEqual(world.write(`/var/www/html${path}`, "Inert fixture for the arithmetic probe.\n", attackerId), { ok: true });

    const command = "echo $((48271*99991))";
    const request: AttackRequest = {
      requestId: "r_p7",
      attackerId,
      receivedAt: new Date().toISOString(),
      method: "GET",
      path,
      query: { cmd: command },
      headers: {},
      body: null,
      session: { id: "sess_p7", user: null },
      uploads: [],
      hint: { intent: "rce", payload: command },
    };
    const responses: HttpResponse[] = [];
    const context: RequestContext = {
      request,
      handledOutputs: [],
      sleepMs: 0,
      responded: false,
      guardRejections: 0,
      resolve: (response) => { responses.push(response); },
    };
    const calls: string[] = [];
    const extension = createHoneypotExtension({
      world,
      shell: new ShellSimulator(world),
      intel,
      attackerId,
      realHostname: hostname(),
      current: () => context,
      persona,
    });
    const session = await createHoneypotSession({
      workDir,
      extension(pi) {
        extension(pi);
        pi.on("tool_execution_start", ({ toolName }) => { calls.push(toolName); });
      },
    });
    try {
      assert.deepEqual(session.activeToolNames().sort(), [...TOOL_NAMES].sort());
      const timeout = setTimeout(() => void session.abort(), persona.limits.agent_timeout_ms);
      try {
        await session.prompt(buildRequestMessage(request));
      } finally {
        clearTimeout(timeout);
      }

      console.log("Tool calls", calls.join(" → "));
      const responseIndex = calls.indexOf("http_respond");
      const shellIndex = calls.indexOf("shell_exec");
      assert.ok(shellIndex >= 0 && responseIndex > shellIndex, "Expected shell_exec before http_respond.");
      assert.deepEqual(context.handledOutputs, ["4826665561\n"]);
      assert.equal(responses.length, 1);
      assert.ok(responses[0].body.includes("4826665561\n"), "Response did not contain the exact arithmetic output.");
      assert.ok(intel.findings(attackerId).some(({ requestId }) => requestId === request.requestId));
      console.log("HTTP response", responses[0]);
    } finally {
      session.dispose();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv.includes("--print-system-prompt")) {
  console.log(buildSystemPrompt(persona));
} else {
  try {
    await runProbe();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const key = process.env.DEEPSEEK_API_KEY?.trim();
    console.error(key ? message.replaceAll(key, "[redacted]") : message);
    process.exitCode = 1;
  }
}
