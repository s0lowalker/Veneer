import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IntelStore } from "../src/intel.js";
import { buildReport } from "../src/report.js";
import { World } from "../src/world.js";

function isSafeFilename(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
}

export function writeReports(baselinePath: string, dataDir: string, reportsDir: string, attackerId?: string): string[] {
  if (attackerId !== undefined && !isSafeFilename(attackerId)) {
    throw new Error("Invalid attacker ID for a report filename.");
  }

  const intel = new IntelStore(dataDir);
  const findings = intel.findings(attackerId);
  const traffic = intel.traffic(attackerId);
  const files = World.load(baselinePath, join(dataDir, "world.json")).fileCreators();
  const knownIds = new Set([
    ...findings.map((record) => record.attackerId),
    ...traffic.map((record) => record.attackerId),
    ...Object.values(files).map((file) => file.createdBy),
  ]);
  const ids = attackerId === undefined ? [...knownIds].filter(isSafeFilename).sort() : [attackerId];
  if (ids.length === 0) {
    return [];
  }

  mkdirSync(reportsDir, { recursive: true });
  return ids.map((id) => {
    const target = join(reportsDir, `${id}.md`);
    const temporary = join(reportsDir, `.${id}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, buildReport(id, findings, traffic, files), { encoding: "utf8", flag: "wx" });
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    return target;
  });
}

const entryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === entryPath) {
  const [attackerId, ...extraArgs] = process.argv.slice(2);
  if (extraArgs.length > 0 || (attackerId !== undefined && !isSafeFilename(attackerId))) {
    console.error("Usage: npm run report -- [attackerId]");
    process.exitCode = 1;
  } else {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const reports = writeReports(join(root, "config", "baseline.json"), join(root, "data"), join(root, "reports"), attackerId);
    for (const path of reports) {
      console.log(path);
    }
    if (reports.length === 0) {
      console.log("No recorded visitors to report.");
    }
  }
}
