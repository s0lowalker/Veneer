import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeReports } from "../scripts/report.js";
import { resetWorld } from "../scripts/reset.js";
import { IntelStore } from "../src/intel.js";
import type { TrafficRecord } from "../src/intel.js";
import { buildReport } from "../src/report.js";
import type { Finding } from "../src/types.js";
import { World } from "../src/world.js";

const baselinePath = fileURLToPath(new URL("../config/baseline.json", import.meta.url));
const finding: Finding = {
  time: "2026-12-05T00:00:03.000Z",
  attackerId: "a_01",
  requestId: "r_02",
  technique: "T1595",
  stage: "recon",
  isAiAgent: true,
  notes: "Observed request metadata.",
};
const visit: TrafficRecord = {
  time: "2026-12-05T00:00:03.000Z",
  attackerId: "a_01",
  requestId: "r_02",
  method: "GET",
  path: "/view.php",
  query: { doc: "guide" },
  intent: "normal",
  handledBy: "agent",
  status: 200,
  latencyMs: 100,
};

function writeJsonl(path: string, entries: readonly object[]): void {
  writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
}

describe("P9 reports and reset", () => {
  let directory: string;
  let dataDir: string;
  let reportsDir: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "veneer-report-"));
    dataDir = join(directory, "data");
    reportsDir = join(directory, "reports");
    mkdirSync(dataDir);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  test("aggregates a fixed JSONL sample by visitor and sorts Agent requests by time", () => {
    writeJsonl(join(dataDir, "intel.jsonl"), [
      finding,
      { ...finding, stage: "other", isAiAgent: null },
      { ...finding, technique: "T1590", stage: "discovery", isAiAgent: false },
      { ...finding, technique: "T1590", stage: "recon" },
      { ...finding, attackerId: "a_02", technique: "T1591" },
    ]);
    writeJsonl(join(dataDir, "traffic.jsonl"), [
      { ...visit, time: "2026-12-05T00:00:06.000Z", handledBy: "cache", path: "/cached" },
      visit,
      { ...visit, time: "2026-12-05T00:00:01.000Z", path: "/first", handledBy: "template" },
      { ...visit, time: "2026-12-05T00:00:02.000Z", path: "/documents", query: {}, status: 404 },
      { ...visit, attackerId: "a_02", path: "/other-visitor" },
    ]);
    const intel = new IntelStore(dataDir);
    const report = buildReport("a_01", intel.findings(), intel.traffic(), {
      "/tmp/owned.txt": { createdBy: "a_01" },
      "/tmp/other.txt": { createdBy: "a_02" },
      "/tmp/system.txt": {},
    });

    expect(report).toContain("## 概要");
    expect(report).toContain("| 首次访问 | 2026-12-05T00:00:01.000Z |");
    expect(report).toContain("| 最后访问 | 2026-12-05T00:00:06.000Z |");
    expect(report).toContain("| 请求总数 | 4 |");
    expect(report).toContain("| 交给 Agent 的请求数 | 2 |");
    expect(report).toContain("| 最深阶段 | discovery |");
    expect(report).toContain("| AI Agent 多数判断 | 是 |");
    expect(report).toContain("## ATT&CK 技术");
    expect(report).toContain("| T1595 | 2 |");
    expect(report).toContain("| T1590 | 2 |");
    expect(report).not.toContain("T1591");
    expect(report).toContain("```mermaid\nsequenceDiagram\n");
    expect(report.match(/Visitor->>Gateway:[^\n]+/g)).toEqual([
      "Visitor->>Gateway: GET /documents (HTTP 404)",
      "Visitor->>Gateway: GET /view.php?doc=guide (HTTP 200)",
    ]);
    expect(report).toContain("- /tmp/owned.txt");
    expect(report).not.toMatch(/other\.txt|system\.txt/);
  });

  test("neutralizes diagram punctuation and line breaks and caps query text at 60 code points", () => {
    const params = `a;#"'\n` + "🧪".repeat(80);
    const report = buildReport("a_01", [], [{
      ...visit,
      query: { q: params },
      path: "/test\nend",
    }], { "/tmp/<b>label</b>": { createdBy: "a_01" } });
    const lines = report.match(/Visitor->>Gateway:[^\n]+/g);
    expect(lines).toHaveLength(1);
    expect(lines?.[0]).toContain("/test end?q=a；＃＂＇ ");
    expect(lines?.[0]).not.toMatch(/[;#"']/);
    const query = /\?(.+) \(HTTP 200\)$/.exec(lines?.[0] ?? "")?.[1] ?? "";
    expect(Array.from(query)).toHaveLength(60);
    expect(query.endsWith("…")).toBe(true);
    expect(report).toContain("/tmp/&#60;b&#62;label&#60;/b&#62;");
  });

  test("reports an unknown majority for tied or missing evidence", () => {
    const tied = buildReport("a_01", [finding, { ...finding, isAiAgent: false }], [], {});
    expect(tied).toContain("| AI Agent 多数判断 | 未知 |");
    const empty = buildReport("a_01", [], [], {});
    expect(empty).toContain("| 最深阶段 | 未知 |");
    expect(empty).toContain("| 首次访问 | 未知 |");
    expect(empty).toContain("| AI Agent 多数判断 | 未知 |");
    expect(empty).not.toContain("Visitor->>Gateway");
  });

  test("writes a report for the selected visitor or for each visitor in the snapshot and logs", () => {
    writeJsonl(join(dataDir, "intel.jsonl"), [finding]);
    writeJsonl(join(dataDir, "traffic.jsonl"), [{ ...visit, attackerId: "a_02" }]);
    const world = World.load(baselinePath, join(dataDir, "world.json"));
    expect(world.write("/tmp/example.txt", "private file contents", "a_03")).toEqual({ ok: true });
    expect(writeReports(baselinePath, dataDir, reportsDir, "a_01")).toEqual([join(reportsDir, "a_01.md")]);
    expect(existsSync(join(reportsDir, "a_02.md"))).toBe(false);
    expect(writeReports(baselinePath, dataDir, reportsDir)).toEqual(
      ["a_01", "a_02", "a_03"].map((id) => join(reportsDir, `${id}.md`)),
    );
    const fromWorld = readFileSync(join(reportsDir, "a_03.md"), "utf8");
    expect(fromWorld).toContain("- /tmp/example.txt");
    expect(fromWorld).not.toContain("private file contents");
    expect(() => writeReports(baselinePath, dataDir, reportsDir, "../outside")).toThrow(/Invalid attacker ID/);
  });

  test("restores the baseline and clears only top-level JSONL files with --all", () => {
    const snapshot = join(dataDir, "world.json");
    writeFileSync(snapshot, "{interrupted write");
    const logs = ["intel.jsonl", "traffic.jsonl", "extra.jsonl"];
    for (const log of logs) {
      writeFileSync(join(dataDir, log), "{}\n");
    }
    const nested = join(dataDir, "nested.jsonl");
    mkdirSync(nested);
    writeFileSync(join(nested, "kept.jsonl"), "{}\n");
    const notes = join(dataDir, "notes.txt");
    writeFileSync(notes, "keep");

    resetWorld(baselinePath, dataDir);
    // The saved snapshot adds an empty sessions map, so compare parsed JSON rather
    // than raw text.
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(JSON.parse(readFileSync(snapshot, "utf8"))).toEqual({ ...baseline, sessions: {} });
    expect(logs.every((file) => existsSync(join(dataDir, file)))).toBe(true);
    resetWorld(baselinePath, dataDir, true);
    expect(JSON.parse(readFileSync(snapshot, "utf8"))).toEqual({ ...baseline, sessions: {} });
    expect(logs.every((file) => !existsSync(join(dataDir, file)))).toBe(true);
    expect(existsSync(join(nested, "kept.jsonl"))).toBe(true);
    expect(existsSync(notes)).toBe(true);
  });
});
