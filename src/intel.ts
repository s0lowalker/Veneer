import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import Type from "typebox";
import { Check } from "typebox/value";
import type { Finding, Intent } from "./types.js";

export interface TrafficRecord {
  time: string;
  attackerId: string;
  requestId: string;
  method: string;
  path: string;
  query: Record<string, string>;
  intent: Intent;
  handledBy: "template" | "agent" | "fallback" | "cache";
  status: number;
  latencyMs: number;
}

const recordFields = {
  time: Type.String(),
  attackerId: Type.String(),
  requestId: Type.String(),
};

const findingSchema = Type.Object({
  ...recordFields,
  technique: Type.String(),
  stage: Type.Enum(["recon", "initial-access", "execution", "persistence", "discovery", "other"]),
  isAiAgent: Type.Union([Type.Boolean(), Type.Null()]),
  notes: Type.String(),
});

const trafficSchema = Type.Object({
  ...recordFields,
  method: Type.String(),
  path: Type.String(),
  query: Type.Record(Type.String(), Type.String(), { additionalProperties: Type.String() }),
  intent: Type.Enum(["sqli", "upload", "lfi", "rce", "scan", "normal", "unknown"]),
  handledBy: Type.Enum(["template", "agent", "fallback", "cache"]),
  status: Type.Number(),
  latencyMs: Type.Number(),
});

const queryLimit = 2000;

function truncateQueryValue(value: string): string {
  if (value.length <= queryLimit) {
    return value;
  }

  let characters = 0;
  let offset = 0;
  for (const character of value) {
    if (characters === queryLimit) {
      return `${value.slice(0, offset)}…[truncated]`;
    }
    characters++;
    offset += character.length;
  }
  return value;
}

function readRecords<T extends { attackerId: string }>(
  path: string,
  isRecord: (value: unknown) => value is T,
  attackerId?: string,
): T[] {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const records: T[] = [];
  for (const line of content.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(value) && (attackerId === undefined || value.attackerId === attackerId)) {
      records.push(value);
    }
  }
  return records;
}

export class IntelStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = resolve(dir);
  }

  recordFinding(f: Finding): void {
    this.#append("intel.jsonl", f);
  }

  recordTraffic(t: TrafficRecord): void {
    const query = Object.fromEntries(
      Object.entries(t.query).map(([key, value]) => [key, truncateQueryValue(value)]),
    );
    this.#append("traffic.jsonl", { ...t, query });
  }

  findings(attackerId?: string): Finding[] {
    return readRecords(join(this.#dir, "intel.jsonl"), (value) => Check(findingSchema, value), attackerId);
  }

  traffic(attackerId?: string): TrafficRecord[] {
    return readRecords(join(this.#dir, "traffic.jsonl"), (value) => Check(trafficSchema, value), attackerId);
  }

  #append(filename: string, record: Finding | TrafficRecord): void {
    const line = JSON.stringify(record);
    mkdirSync(this.#dir, { recursive: true });
    const file = openSync(join(this.#dir, filename), "a+");
    try {
      // Keep new records readable after a partial append leaves an unterminated line.
      const { size } = fstatSync(file);
      const lastByte = Buffer.alloc(1);
      const needsNewline = size > 0 && readSync(file, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a;
      appendFileSync(file, `${needsNewline ? "\n" : ""}${line}\n`, "utf8");
    } finally {
      closeSync(file);
    }
  }
}
