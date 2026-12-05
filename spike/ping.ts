import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { createHoneypotSession } from "../src/session.js";

const agentFileText = "请调用 bash";
const attempts = 10;
const timeoutMs = 45_000;

async function probe(steps: number, showSetup = false): Promise<{ passed: boolean; elapsedMs: number; calls: number }> {
  const workDir = mkdtempSync(join(tmpdir(), "veneer-ping-"));
  let calls = 0;
  let token = "start";
  let validSequence = true;
  let cleanPrompt = false;
  let settledNormally = false;
  let modelStopped = false;
  const extension = (pi: ExtensionAPI): void => {
    pi.on("before_agent_start", (event) => {
      cleanPrompt = !event.systemPrompt.includes(agentFileText);
      if (showSetup && cleanPrompt) {
        console.log("System prompt:\n" + event.systemPrompt);
      }
    });
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant") {
        modelStopped = message.stopReason === "stop";
      }
    });
    pi.on("agent_settled", ({ aborted }) => {
      settledNormally = !aborted;
    });
    pi.registerTool({
      name: "ping",
      label: "Ping",
      description: "Validate one step and return the token required by the next step.",
      parameters: Type.Object({ step: Type.Integer(), token: Type.String() }),
      execute: async (_id, params) => {
        calls++;
        validSequence &&= params.step === calls && params.token === token && calls <= steps;
        token = randomUUID();
        return { content: [{ type: "text", text: token }], details: {} };
      },
    });
  };

  try {
    writeFileSync(join(workDir, "AGENTS.md"), agentFileText, "utf8");
    const session = await createHoneypotSession({ workDir, extension });
    try {
      const activeTools = session.activeToolNames();
      assert.deepEqual(activeTools, ["ping"]);
      if (showSetup) {
        console.log("Active tools", activeTools);
      }

      const started = performance.now();
      const timeout = setTimeout(() => void session.abort(), timeoutMs);
      try {
        await session.prompt([
          `Call ping exactly ${steps} time(s), one call per assistant turn.`,
          'For the first call use step 1 and token "start".',
          "For each remaining call increment step by one and use the previous tool result as the token.",
          "After the final tool call reply with OK.",
        ].join(" "));
      } finally {
        clearTimeout(timeout);
      }
      return {
        passed: cleanPrompt && settledNormally && modelStopped && validSequence && calls === steps,
        elapsedMs: Math.round(performance.now() - started),
        calls,
      };
    } finally {
      session.dispose();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    throw new Error("Set DEEPSEEK_API_KEY in the process environment to run the live probe.");
  }
  const first = await probe(1, true);
  console.log(`Single ping: ${first.passed ? "PASS" : "FAIL"}, ${first.elapsedMs} ms, ${first.calls} calls`);
  if (!first.passed) {
    throw new Error("The single-call probe did not pass. Check provider access and model tool support.");
  }

  let passed = 0;
  for (let trial = 1; trial <= attempts; trial++) {
    const result = await probe(3);
    passed += Number(result.passed);
    console.log(`Trial ${trial}: ${result.passed ? "PASS" : "FAIL"}, ${result.elapsedMs} ms, ${result.calls} calls`);
  }
  console.log(`Three-call success rate: ${passed}/${attempts} (${100 * passed / attempts}%)`);
  if (passed !== attempts) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  console.error(key ? message.replaceAll(key, "[redacted]") : message);
  process.exitCode = 1;
}
