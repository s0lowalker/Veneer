import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { IntelStore } from "../src/intel.js";
import type { TrafficRecord } from "../src/intel.js";
import type { Finding } from "../src/types.js";

const finding: Finding = {
  time: "2026-12-01T06:00:00.000Z",
  attackerId: "a_01",
  requestId: "r_01",
  technique: "T1595",
  stage: "recon",
  isAiAgent: null,
  notes: "观察到请求\n附加说明",
};

const traffic: TrafficRecord = {
  time: "2026-12-01T06:00:00.000Z",
  attackerId: "a_01",
  requestId: "r_01",
  method: "GET",
  path: "/index.php",
  query: { page: "home" },
  intent: "normal",
  handledBy: "template",
  status: 200,
  latencyMs: 12,
};

describe("IntelStore", () => {
  let tempDir: string;
  let logDir: string;
  let store: IntelStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "veneer-intel-"));
    logDir = join(tempDir, "nested", "data");
    store = new IntelStore(logDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("returns empty results before any logs are written", () => {
    expect(store.findings()).toEqual([]);
    expect(store.traffic("a_01")).toEqual([]);
    expect(existsSync(logDir)).toBe(false);
  });

  test("appends findings in order and filters by attacker ID", () => {
    const second = { ...finding, requestId: "r_02", attackerId: "a_02", isAiAgent: false };
    const third = { ...finding, requestId: "r_03", isAiAgent: true };
    store.recordFinding(finding);
    store.recordFinding(second);
    store.recordFinding(third);

    const file = readFileSync(join(logDir, "intel.jsonl"), "utf8");
    expect(file).toBe([finding, second, third].map((record) => `${JSON.stringify(record)}\n`).join(""));
    const reopened = new IntelStore(logDir);
    expect(reopened.findings()).toEqual([finding, second, third]);
    expect(reopened.findings("a_01")).toEqual([finding, third]);
    expect(reopened.findings("a_00")).toEqual([]);
  });

  test("skips malformed JSON and wrong record shapes without losing neighboring lines", () => {
    store.recordFinding(finding);
    appendFileSync(join(logDir, "intel.jsonl"), '{"broken":\r\nnull\r\n{"attackerId":"a_01"}\r\n\r\n', "utf8");
    const next = { ...finding, requestId: "r_02" };
    store.recordFinding(next);

    expect(store.findings()).toEqual([finding, next]);
    expect(store.findings("a_01")).toEqual([finding, next]);
  });

  test("keeps subsequent appends readable after an interrupted final line", () => {
    store.recordFinding(finding);
    appendFileSync(join(logDir, "intel.jsonl"), '{"time":', "utf8");
    const next = { ...finding, requestId: "r_02" };
    store.recordFinding(next);

    expect(store.findings()).toEqual([finding, next]);
  });

  test("stores traffic separately and filters records in append order", () => {
    const other = {
      ...traffic,
      attackerId: "a_02",
      requestId: "r_02",
      handledBy: "fallback" as const,
      query: { "arbitrary\nkey": "string value" },
    };
    store.recordFinding(finding);
    store.recordTraffic(traffic);
    store.recordTraffic(other);

    expect(readFileSync(join(logDir, "traffic.jsonl"), "utf8")).toBe(
      `${JSON.stringify(traffic)}\n${JSON.stringify(other)}\n`,
    );
    expect(store.findings()).toEqual([finding]);
    expect(new IntelStore(logDir).traffic()).toEqual([traffic, other]);
    expect(store.traffic("a_02")).toEqual([other]);
  });

  test("truncates query values after 2000 Unicode code points and preserves the input", () => {
    const exact = "x".repeat(2000);
    const unicode = "x".repeat(1999) + "🧪";
    const query = { exact, unicode, long: "abc" + exact, longUnicode: unicode + "y" };
    store.recordTraffic({ ...traffic, query });

    const expected = { exact, unicode, long: "abc" + "x".repeat(1997) + "…[truncated]", longUnicode: unicode + "…[truncated]" };
    expect(store.traffic()).toEqual([{ ...traffic, query: expected }]);
    expect(query.long).toBe("abc" + exact);
    expect(query.longUnicode).toBe(unicode + "y");
  });
});
