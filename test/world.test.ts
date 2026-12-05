import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { World } from "../src/world.js";

const baselinePath = fileURLToPath(new URL("../config/baseline.json", import.meta.url));
const uploadPath = "/var/www/html/uploads/shell.php";
const uploadContent = "Inert upload fixture\n";

describe("World", () => {
  let testDir: string;
  let statePath: string;
  let world: World;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "veneer-world-"));
    statePath = join(testDir, "data", "world.json");
    world = World.load(baselinePath, statePath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  test("normalizes virtual paths using POSIX semantics on any host", () => {
    expect(world.normalize("../../etc/passwd", "/var/www/html/uploads")).toBe("/var/www/etc/passwd");
    expect(world.normalize("../../../../etc/passwd", "/var/www/html/uploads")).toBe("/etc/passwd");
    expect(world.normalize("./nested//../asset.txt")).toBe("/var/www/html/uploads/asset.txt");
    expect(world.normalize("//etc//group/", "/tmp")).toBe("/etc/group");
    expect(world.normalize("../../../etc", "/tmp")).toBe("/etc");
  });

  test("reads permitted files and distinguishes denied, missing, and directory paths", () => {
    expect(world.read("/etc/passwd")).toMatchObject({
      ok: true,
      file: { content: expect.stringContaining("www-data:x:33:33") },
    });
    expect(world.read("/etc/shadow")).toEqual({ ok: false, error: "permission_denied" });
    expect(world.read("/nope")).toEqual({ ok: false, error: "not_found" });
    expect(world.read("/var/www/html")).toEqual({ ok: false, error: "is_directory" });
  });

  test("lists immediate entries in implicit directories", () => {
    expect(world.list("/")).toContainEqual({ name: "var", isDir: true });
    expect(world.list("/var/www/html")).toContainEqual({ name: "uploads", isDir: true });
    expect(world.list("/etc/passwd")).toBeNull();
    expect(world.list("/nope")).toBeNull();
  });

  test("writes inert upload content, records its creator, and persists immediately", () => {
    const previousVersion = world.version;
    expect(world.write("shell.php", uploadContent, "a_01")).toEqual({ ok: true });
    expect(world.version).toBe(previousVersion + 1);
    expect(world.list("/var/www/html/uploads")).toContainEqual({
      name: "shell.php",
      isDir: false,
      file: {
        content: uploadContent,
        createdBy: "a_01",
        mode: "0644",
        owner: "www-data",
        mtime: expect.any(String),
      },
    });

    const restored = World.load(baselinePath, statePath);
    expect(restored.version).toBe(previousVersion + 1);
    expect(restored.read(uploadPath)).toEqual(world.read(uploadPath));
    expect(world.write("/tmp/note.txt", "Temporary note", "a_02")).toEqual({ ok: true });
  });

  test("rejects writes outside the virtual writable directories and beneath files", () => {
    const initialVersion = world.version;
    const deniedPaths = ["/etc/x", "/var/www/html-other/x", "/tmp/../etc/x", "/var/www/html/uploads/.htaccess/x"];
    for (const path of deniedPaths) {
      expect(world.write(path, "text", "a_01")).toEqual({ ok: false, error: "permission_denied" });
    }
    expect(world.write("/var/www/html/uploads/", "text", "a_01")).toEqual({ ok: false, error: "is_directory" });
    expect(world.version).toBe(initialVersion);
    expect(existsSync(statePath)).toBe(false);
  });

  test("saves and reloads the snapshot, then resets it to baseline", () => {
    const baselineVersion = world.version;
    world.write(uploadPath, uploadContent, "a_01");
    world.save();

    const restored = World.load(baselinePath, statePath);
    expect(restored.read(uploadPath)).toMatchObject({ ok: true, file: { content: uploadContent } });
    restored.reset();
    expect(restored.version).toBe(baselineVersion);
    expect(restored.read(uploadPath)).toEqual({ ok: false, error: "not_found" });
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({
      ...JSON.parse(readFileSync(baselinePath, "utf8")), sessions: {},
    });
  });

  test("rolls back an unsuccessful save and can retry the write", () => {
    const previousVersion = world.version;
    mkdirSync(statePath, { recursive: true });

    expect(() => world.write(uploadPath, uploadContent, "a_01")).toThrow();
    expect(world.version).toBe(previousVersion);
    expect(world.read(uploadPath)).toEqual({ ok: false, error: "not_found" });
    expect(readdirSync(dirname(statePath))).toEqual(["world.json"]);

    rmdirSync(statePath);
    expect(world.write(uploadPath, uploadContent, "a_01")).toEqual({ ok: true });
    expect(world.version).toBe(previousVersion + 1);
  });

  test("uses strict equality across all supplied query fields", () => {
    expect(world.query("users")).toHaveLength(3);
    expect(world.query("users", { id: 1, role: "admin" })).toEqual([
      expect.objectContaining({ id: 1, username: "admin", role: "admin" }),
    ]);
    expect(world.query("users", { id: "1" })).toEqual([]);
    expect(world.query("users", { id: 1, role: "staff" })).toEqual([]);
    expect(world.query("missing")).toEqual([]);
    expect(world.query("constructor")).toEqual([]);
  });

  test("reports the virtual host and derives uptime from its boot time", () => {
    const host = world.host();
    expect(host).toMatchObject({ user: "www-data", uid: 33, gid: 33, kernel: "5.10.0-26-amd64" });
    const boot = Date.parse(host.bootTime);
    expect(world.uptimeSeconds(new Date(boot + 65_999))).toBe(65);
    expect(world.uptimeSeconds(new Date(boot - 1))).toBe(0);
  });
});
