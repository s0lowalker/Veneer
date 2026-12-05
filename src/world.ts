import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import type { HostInfo, VfsFile, WorldData } from "./types.js";

export type ReadResult =
  | { ok: true; file: VfsFile }
  | { ok: false; error: "not_found" | "permission_denied" | "is_directory" };

export interface DirEntry {
  name: string;
  isDir: boolean;
  file?: VfsFile;
}

function readWorldData(path: string): WorldData {
  return JSON.parse(readFileSync(path, "utf8")) as WorldData;
}

function directoryPrefix(path: string): string {
  return path === "/" ? "/" : `${path}/`;
}

export class World {
  readonly #baseline: WorldData;
  readonly #statePath: string;
  readonly #recentWrites: { path: string; createdBy: string }[] = [];
  #data: WorldData;
  #sessions: Record<string, { user: string; loginAt: string }>;

  private constructor(baseline: WorldData, data: WorldData, statePath: string) {
    this.#baseline = baseline;
    this.#data = data;
    this.#statePath = statePath;
    this.#sessions = { ...data.sessions };
  }

  static load(baselinePath: string, statePath: string, { useBaseline = false } = {}): World {
    // config/baseline.json 的 Debian 11 系统文件待与 php:7.4-apache 镜像核对。
    const baseline = readWorldData(baselinePath);
    const snapshotPath = resolve(statePath);
    if (useBaseline) {
      return new World(baseline, baseline, snapshotPath);
    }
    let data = baseline;
    try {
      data = readWorldData(snapshotPath);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    return new World(baseline, data, snapshotPath);
  }

  get version(): number {
    return this.#data.version;
  }

  normalize(path: string, cwd: string = this.#data.host.cwd): string {
    return posix.resolve("/", cwd, path);
  }

  read(path: string, cwd?: string): ReadResult {
    const normalized = this.normalize(path, cwd);
    const file = this.#data.files[normalized];
    if (!file) {
      return { ok: false, error: this.#isDirectory(normalized) ? "is_directory" : "not_found" };
    }

    const othersCanRead = (Number.parseInt(file.mode, 8) & 0o004) !== 0;
    if (file.owner !== this.#data.host.user && !othersCanRead) {
      return { ok: false, error: "permission_denied" };
    }

    return { ok: true, file: { ...file } };
  }

  list(path: string, cwd?: string): DirEntry[] | null {
    const directory = this.normalize(path, cwd);
    const prefix = directoryPrefix(directory);
    const entries = new Map<string, DirEntry>();

    for (const [filePath, file] of Object.entries(this.#data.files)) {
      if (!filePath.startsWith(prefix)) {
        continue;
      }
      const relative = filePath.slice(prefix.length);
      const slash = relative.indexOf("/");
      if (slash === -1) {
        entries.set(relative, { name: relative, isDir: false, file: { ...file } });
      } else {
        const name = relative.slice(0, slash);
        entries.set(name, { name, isDir: true });
      }
    }

    return directory !== "/" && entries.size === 0 ? null : [...entries.values()];
  }

  write(
    path: string,
    content: string,
    attackerId: string,
    cwd?: string,
  ): { ok: true } | { ok: false; error: "permission_denied" | "is_directory" } {
    const normalized = this.normalize(path, cwd);
    if (this.#isDirectory(normalized)) {
      return { ok: false, error: "is_directory" };
    }
    if (!normalized.startsWith("/var/www/html/") && !normalized.startsWith("/tmp/")) {
      return { ok: false, error: "permission_denied" };
    }

    const files = this.#data.files;
    for (let parent = posix.dirname(normalized); parent !== "/"; parent = posix.dirname(parent)) {
      if (Object.hasOwn(files, parent)) {
        return { ok: false, error: "permission_denied" };
      }
    }

    const previous = files[normalized];
    const file: VfsFile = {
      content,
      mode: previous?.mode ?? "0644",
      owner: previous?.owner ?? this.#data.host.user,
      mtime: new Date().toISOString(),
      createdBy: attackerId,
    };
    this.#replaceData({ ...this.#data, version: this.version + 1, files: { ...files, [normalized]: file } });
    this.#recentWrites.push({ path: normalized, createdBy: attackerId });
    if (this.#recentWrites.length > 10) {
      this.#recentWrites.shift();
    }
    return { ok: true };
  }

  recentWrites(): { path: string; createdBy: string }[] {
    return this.#recentWrites.map((entry) => ({ ...entry }));
  }

  fileCreators(): Record<string, { createdBy: string }> {
    const creators: Record<string, { createdBy: string }> = {};
    for (const [path, file] of Object.entries(this.#data.files)) {
      if (typeof file.createdBy === "string") {
        creators[path] = { createdBy: file.createdBy };
      }
    }
    return creators;
  }

  query(table: string, where?: Record<string, string | number>): Record<string, string | number>[] {
    if (!Object.hasOwn(this.#data.db, table)) {
      return [];
    }

    const conditions = Object.entries(where ?? {});
    return this.#data.db[table]
      .filter((row) => conditions.every(([column, value]) => Object.hasOwn(row, column) && row[column] === value))
      .map((row) => ({ ...row }));
  }

  host(): HostInfo {
    return { ...this.#data.host };
  }

  // 登录状态不计入 version：它不是攻击者可通过文件系统观察到的内容，
  // 也不应使已缓存的响应失效。
  login(sessionId: string, user: string): void {
    this.#sessions[sessionId] = { user, loginAt: new Date().toISOString() };
    this.#saveSessions();
  }

  logout(sessionId: string): void {
    delete this.#sessions[sessionId];
    this.#saveSessions();
  }

  sessionUser(sessionId: string): string | null {
    return this.#sessions[sessionId]?.user ?? null;
  }

  uptimeSeconds(now: Date = new Date()): number {
    const elapsedMs = now.getTime() - Date.parse(this.#data.host.bootTime);
    return Math.max(0, Math.floor(elapsedMs / 1000));
  }

  save(): void {
    const snapshot = `${JSON.stringify({ ...this.#data, sessions: this.#sessions }, null, 2)}\n`;
    // 同目录暂存快照，写入完成后再替换状态文件。
    const temporaryPath = `${this.#statePath}.${randomUUID()}.tmp`;
    mkdirSync(dirname(this.#statePath), { recursive: true });
    try {
      writeFileSync(temporaryPath, snapshot, { encoding: "utf8", flag: "wx", flush: true });
      renameSync(temporaryPath, this.#statePath);
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  }

  reset(): void {
    const previousSessions = this.#sessions;
    this.#sessions = { ...this.#baseline.sessions };
    try {
      this.#replaceData(this.#baseline);
    } catch (error) {
      this.#sessions = previousSessions;
      throw error;
    }
    this.#recentWrites.length = 0;
  }

  #saveSessions(): void {
    try {
      this.save();
    } catch {
      // 登录状态仍在内存中保留，但持久化失败时静默忽略，
      // 行为与 #replaceData 对写入失败的处理方式保持一致。
    }
  }

  #isDirectory(path: string): boolean {
    const prefix = directoryPrefix(path);
    return path === "/" || Object.keys(this.#data.files).some((filePath) => filePath.startsWith(prefix));
  }

  #replaceData(data: WorldData): void {
    const previous = this.#data;
    this.#data = data;
    try {
      this.save();
    } catch (error) {
      this.#data = previous;
      throw error;
    }
  }
}
