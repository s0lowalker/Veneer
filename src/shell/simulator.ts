import type { World } from "../world.js";
import { commands, output } from "./commands.js";
import { parseShell } from "./parser.js";
import type { ParsedSegment } from "./parser.js";

export type SegmentResult =
  | { command: string; status: "handled"; stdout: string; stderr: string; exitCode: number }
  | { command: string; status: "unsupported"; reason: string };

export interface ShellResult {
  segments: SegmentResult[];
  handledOutput: string;
  sleepMs: number;
  allHandled: boolean;
}

type PipelineResult = { segment: SegmentResult; sleepMs: number };

function unsupported(command: string, reason: string): PipelineResult {
  return { segment: { command, status: "unsupported", reason }, sleepMs: 0 };
}

function runPipeline(parsed: ParsedSegment, world: World, now: Date): PipelineResult {
  if (parsed.reason) {
    return unsupported(parsed.command, parsed.reason);
  }

  let previous = output();
  let stderr = "";
  let sleepMs = 0;
  for (const [name, ...args] of parsed.pipeline) {
    if (!Object.hasOwn(commands, name)) {
      return unsupported(parsed.command, `unsupported command: ${name}`);
    }
    const result = commands[name](args, { world, now, stdin: previous.stdout });
    if (!result) {
      return unsupported(parsed.command, `unsupported arguments for ${name}`);
    }
    previous = result;
    stderr += result.stderr;
    sleepMs = Math.min(30_000, sleepMs + result.sleepMs);
  }

  return {
    segment: {
      command: parsed.command,
      status: "handled",
      stdout: previous.stdout.toString("utf8"),
      stderr,
      exitCode: previous.exitCode,
    },
    sleepMs,
  };
}

export class ShellSimulator {
  constructor(private readonly world: World) {}

  run(command: string, _attackerId: string, now: Date = new Date()): ShellResult {
    const segments: SegmentResult[] = [];
    let previousExit: number | undefined = 0;
    let handledOutput = "";
    let sleepMs = 0;
    let allHandled = true;

    for (const parsed of parseShell(command)) {
      if (parsed.connector !== ";" && previousExit !== undefined) {
        const expectedSuccess = parsed.connector === "&&";
        if ((previousExit === 0) !== expectedSuccess) {
          continue;
        }
      }

      const result: PipelineResult = parsed.connector !== ";" && previousExit === undefined
        ? unsupported(parsed.command, "previous exit code is unknown")
        : runPipeline(parsed, this.world, now);
      const { segment } = result;
      segments.push(segment);
      if (segment.status === "handled") {
        previousExit = segment.exitCode;
        handledOutput += segment.stdout + segment.stderr;
        sleepMs = Math.min(30_000, sleepMs + result.sleepMs);
      } else {
        previousExit = undefined;
        allHandled = false;
      }
    }

    return { segments, handledOutput, sleepMs, allHandled };
  }
}
