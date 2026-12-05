import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Type from "typebox";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import { parse } from "yaml";
import { resetWorld } from "../../scripts/reset.js";
import { startGateway } from "../../src/gateway.js";
import { IntelStore } from "../../src/intel.js";

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const casesPath = fileURLToPath(new URL("./cases.yaml", import.meta.url));
const repeats = 3;
const exact = { additionalProperties: false };
const text = Type.String({ minLength: 1 });
const string = Type.String();
const fields = Type.Record(Type.String(), string, { additionalProperties: string });
const schema = Type.Array(Type.Object({
  name: text,
  steps: Type.Array(Type.Object({
    method: Type.Enum(["GET", "POST", "HEAD"]),
    path: Type.String({ pattern: "^/(?!/)[^?#\\\\\\x00-\\x20]*$" }),
    query: Type.Optional(fields),
    visitor: Type.Optional(Type.String({ pattern: "^[a-z0-9-]+$" })),
    form: Type.Optional(fields),
    upload: Type.Optional(Type.Object({ field: text, filename: text, content: string }, exact)),
    // 中间步骤的断言。最后一步仍用 expect。
    expect: Type.Optional(Type.Object({
      status: Type.Integer({ minimum: 200, maximum: 599 }),
      headers: Type.Optional(fields),
      body_contains: Type.Optional(Type.Array(text)),
    }, exact)),
  }, exact), { minItems: 1 }),
  expect: Type.Object({
    status: Type.Integer({ minimum: 200, maximum: 599 }),
    body_contains: Type.Optional(Type.Array(text)),
    body_not_contains: Type.Optional(Type.Array(text)),
    headers: Type.Optional(fields),
    headers_absent: Type.Optional(Type.Array(text)),
    min_latency_ms: Type.Optional(Type.Integer({ minimum: 0 })),
    handled_by: Type.Optional(Type.Array(Type.Enum(["template", "agent", "cache", "fallback"]))),
    intent: Type.Optional(Type.Enum(["sqli", "upload", "lfi", "rce", "scan", "normal", "unknown"])),
  }, exact),
}, exact), { minItems: 1 });

type ReplayCase = Static<typeof schema>[number];
type Step = ReplayCase["steps"][number];
type LastResponse = { status: number; headers: Headers; body: string; elapsedMs: number };
type Trial = { elapsedMs: number; tokens?: number; reasons: string[] };

function readCases(): ReplayCase[] {
  const data: unknown = parse(readFileSync(casesPath, "utf8"), { maxAliasCount: 0 });
  if (!Check(schema, data)) {
    throw new Error("Invalid replay cases.yaml.");
  }
  const names = new Set<string>();
  for (const entry of data) {
    if (names.has(entry.name)) {
      throw new Error(`Duplicate replay case name: ${entry.name}`);
    }
    names.add(entry.name);
    if (entry.expect.handled_by && entry.expect.handled_by.length !== entry.steps.length) {
      throw new Error(`Expected one handled_by value per step in ${entry.name}.`);
    }
    for (const step of entry.steps) {
      if ((step.form && step.upload) || (step.method !== "POST" && (step.form || step.upload))) {
        throw new Error(`Invalid request body in replay case ${entry.name}.`);
      }
    }
  }
  return data;
}

async function sendStep(baseUrl: URL, step: Step, userAgent: string, cookies: Map<string, string>): Promise<LastResponse> {
  const url = new URL(step.path, baseUrl);
  if (url.origin !== baseUrl.origin) {
    throw new Error("Replay requests must stay on the local gateway.");
  }
  url.search = new URLSearchParams(step.query).toString();
  const headers = new Headers({ "User-Agent": userAgent });
  const cookie = cookies.get(userAgent);
  if (cookie) {
    headers.set("Cookie", cookie);
  }

  let body: URLSearchParams | FormData | undefined;
  if (step.form) {
    body = new URLSearchParams(step.form);
  } else if (step.upload) {
    const { field, filename, content } = step.upload;
    body = new FormData();
    body.append(field, new Blob([content], { type: "text/plain" }), filename);
  }

  const startedAt = performance.now();
  const response = await fetch(url, {
    method: step.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  for (const value of response.headers.getSetCookie()) {
    if (value.startsWith("PHPSESSID=")) {
      cookies.set(userAgent, value.split(";", 1)[0]);
    }
  }
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text, elapsedMs: performance.now() - startedAt };
}

type Expectation = Pick<ReplayCase["expect"], "status" | "headers" | "body_contains"> &
  Partial<Omit<ReplayCase["expect"], "status" | "headers" | "body_contains">>;

function assertResponse(result: LastResponse, expected: Expectation): string[] {
  const reasons: string[] = [];
  if (result.status !== expected.status) {
    reasons.push(`HTTP ${result.status}, expected ${expected.status}`);
  }
  for (const fragment of expected.body_contains ?? []) {
    if (!result.body.includes(fragment)) {
      reasons.push(`body is missing ${JSON.stringify(fragment)}`);
    }
  }
  for (const fragment of expected.body_not_contains ?? []) {
    if (result.body.toLowerCase().includes(fragment.toLowerCase())) {
      reasons.push(`body contains ${JSON.stringify(fragment)}`);
    }
  }
  for (const [name, value] of Object.entries(expected.headers ?? {})) {
    if (result.headers.get(name) !== value) {
      reasons.push(`header ${name} does not match`);
    }
  }
  for (const name of expected.headers_absent ?? []) {
    if (result.headers.has(name)) {
      reasons.push(`header ${name} is present`);
    }
  }
  const minimum = expected.min_latency_ms ?? 0;
  if (result.elapsedMs < minimum) {
    reasons.push(`response took ${Math.round(result.elapsedMs)} ms, expected at least ${minimum} ms`);
  }
  return reasons;
}

async function runTrial(entry: ReplayCase): Promise<Trial> {
  const dataDir = mkdtempSync(join(tmpdir(), "veneer-replay-"));
  const visitorPrefix = `Veneer-Replay/${randomUUID()}`;
  let tokens: number | undefined;
  try {
    resetWorld(join(configDir, "baseline.json"), dataDir);
    const server = await startGateway({
      configDir, dataDir, port: 0,
      onTokenUsage: (count) => { tokens = (tokens ?? 0) + count; },
    });
    let startedAt = performance.now();
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Replay gateway has no listening port.");
      }
      const baseUrl = new URL(`http://127.0.0.1:${address.port}`);
      const cookies = new Map<string, string>();
      const responses: LastResponse[] = [];
      startedAt = performance.now();
      for (const step of entry.steps) {
        responses.push(await sendStep(baseUrl, step, `${visitorPrefix}/${step.visitor ?? "primary"}`, cookies));
      }
      const elapsedMs = Math.round(performance.now() - startedAt);
      await server.waitForIdle();
      const reasons: string[] = [];
      entry.steps.forEach((step, index) => {
        if (step.expect) {
          reasons.push(...assertResponse(responses[index], step.expect).map((reason) => `step ${index + 1}: ${reason}`));
        }
      });
      reasons.push(...assertResponse(responses.at(-1)!, entry.expect));
      const traffic = new IntelStore(dataDir).traffic();
      if (traffic.length !== entry.steps.length) {
        reasons.push(`logged ${traffic.length} of ${entry.steps.length} requests`);
      }
      const expectedRoutes = entry.expect.handled_by;
      if (expectedRoutes && traffic.some(({ handledBy }, index) => handledBy !== expectedRoutes[index])) {
        reasons.push(`gateway handlers were ${traffic.map(({ handledBy }) => handledBy).join(", ")}`);
      }
      if (entry.expect.intent && traffic.at(-1)?.intent !== entry.expect.intent) {
        reasons.push(`final intent was ${traffic.at(-1)?.intent ?? "missing"}`);
      }
      return { elapsedMs, tokens, reasons };
    } catch (error) {
      return { elapsedMs: Math.round(performance.now() - startedAt), tokens, reasons: [
        error instanceof Error ? error.message : String(error),
      ] };
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      await server.waitForIdle();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const cases = readCases();
  const results = [];
  for (const entry of cases) {
    const trials = [];
    for (let attempt = 1; attempt <= repeats; attempt++) {
      const trial = await runTrial(entry);
      trials.push(trial);
      if (trial.reasons.length > 0) {
        console.error(`${entry.name} [${attempt}/${repeats}] ${trial.reasons.join(" / ")}`);
      }
    }
    const passes = trials.filter(({ reasons }) => reasons.length === 0).length;
    results.push({
      用例: entry.name,
      结果: passes === repeats ? "PASS" : "FAIL",
      通过轮数: `${passes}/${repeats}`,
      "每轮耗时 (ms)": trials.map(({ elapsedMs }) => elapsedMs).join(" / "),
      "每轮 token": trials.map(({ tokens }) => tokens ?? "—").join(" / "),
    });
  }
  console.table(results);
  const passed = results.filter(({ 结果 }) => 结果 === "PASS").length;
  console.log(`${passed}/${results.length} cases passed (${repeats} trials per case).`);
  if (passed !== results.length) {
    process.exitCode = 1;
  }
}

await main();
