import { readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { World } from "../src/world.js";

export function resetWorld(baselinePath: string, dataDir: string, clearLogs = false): void {
  const world = World.load(baselinePath, join(dataDir, "world.json"), { useBaseline: true });
  world.reset();

  if (clearLogs) {
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        rmSync(join(dataDir, entry.name), { force: true });
      }
    }
  }
}

const entryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === entryPath) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--all")) {
    console.error("Usage: npm run reset -- [--all]");
    process.exitCode = 1;
  } else {
    const root = fileURLToPath(new URL("../", import.meta.url));
    resetWorld(join(root, "config", "baseline.json"), join(root, "data"), args[0] === "--all");
    console.log("Restored data/world.json from config/baseline.json.");
    if (args[0] === "--all") {
      console.log("Removed top-level JSONL logs from data/.");
    }
  }
}
