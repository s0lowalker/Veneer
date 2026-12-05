import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ShellSimulator } from "../src/shell/simulator.js";
import { World } from "../src/world.js";

const baselinePath = fileURLToPath(new URL("../config/baseline.json", import.meta.url));
const attackerId = "a_01";

describe("ShellSimulator", () => {
  let directory: string;
  let world: World;
  let simulator: ShellSimulator;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "veneer-shell-"));
    world = World.load(baselinePath, join(directory, "world.json"));
    simulator = new ShellSimulator(world);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  test.each([
    ["echo $((48271*99991))", "4826665561\n"],
    ["echo $((7/2)) $((2**10)) $((-5%3))", "3 1024 -2\n"],
    ["echo $((2**3**2)) $(((2+3)*4)) $((9007199254740993+1))", "512 20 9007199254740994\n"],
    ["echo -n test | md5sum", "098f6bcd4621d373cade4e832627b4f6  -\n"],
    ["echo test | md5sum", "d8e8fca2dc0f896fd7cb4cb0031ba249  -\n"],
    ["echo -n test | sha1sum", "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3  -\n"],
    ["echo -n test | sha256sum", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08  -\n"],
    ["echo hello | base64", "aGVsbG8K\n"],
    ["echo aGVsbG8K | base64 -d", "hello\n"],
    ["echo /wA= | base64 -d | base64", "/wA=\n"],
    [`echo -n '${"x".repeat(60)}' | base64`, `${"eHh4".repeat(19)}\neHh4\n`],
    [`echo -e "one\\ntwo\\t3" | tail -n 1`, "two\t3\n"],
    [`echo -e 'a\\nb\\nc' | head -n 2 | wc -l`, "2\n"],
    [`echo -n 'aβ' | wc -c`, "3\n"],
    [`echo "a;b|c" '$(id)' \\& \\$USER ""`, "a;b|c $(id) & $USER \n"],
    [`echo "value=$((3*(4+1)))"`, "value=15\n"],
  ])("computes %s", (command, expected) => {
    expect(simulator.run(command, attackerId)).toMatchObject({
      allHandled: true,
      handledOutput: expected,
      segments: [{ command, status: "handled", stdout: expected, stderr: "", exitCode: 0 }],
    });
  });

  test("uses host metadata for system commands", () => {
    const result = simulator.run(
      "id; whoami; hostname; pwd; uname; uname -r; uname -m; uname -a; uptime",
      attackerId,
      new Date("2026-12-02T08:30:10Z"),
    );
    const stdout = result.segments.map((segment) => segment.status === "handled" ? segment.stdout : "");
    expect(result.allHandled).toBe(true);
    expect(stdout).toEqual([
      "uid=33(www-data) gid=33(www-data) groups=33(www-data)\n",
      "www-data\n",
      "oa-server\n",
      "/var/www/html/uploads\n",
      "Linux\n",
      "5.10.0-26-amd64\n",
      "x86_64\n",
      "Linux oa-server 5.10.0-26-amd64 #1 SMP Debian 5.10.197-1 (2023-09-29) x86_64 GNU/Linux\n",
      " 08:30:10 up 1 day, 02:30,  1 user,  load average: 0.08, 0.03, 0.01\n",
    ]);
  });

  test("reads virtual files and preserves pipeline stderr", () => {
    expect(world.write("note.txt", "test", attackerId)).toEqual({ ok: true });
    expect(simulator.run("cat /etc/shadow", attackerId).segments).toEqual([{
      command: "cat /etc/shadow",
      status: "handled",
      stdout: "",
      stderr: "cat: /etc/shadow: Permission denied\n",
      exitCode: 1,
    }]);
    expect(simulator.run("cat /missing note.txt | wc -c", attackerId)).toMatchObject({
      handledOutput: "4\ncat: /missing: No such file or directory\n",
      segments: [{ status: "handled", exitCode: 0 }],
    });
    expect(simulator.run("md5sum note.txt", attackerId).handledOutput).toBe("098f6bcd4621d373cade4e832627b4f6  note.txt\n");
    expect(simulator.run("wc -c note.txt", attackerId).handledOutput).toBe("4 note.txt\n");
  });

  test("lists the current virtual directory with GNU-style flags", () => {
    expect(world.write("shell.php", "Inert file\n", attackerId)).toEqual({ ok: true });
    expect(simulator.run("ls", attackerId).handledOutput).toBe("shell.php\n");
    expect(simulator.run("ls shell.php", attackerId).handledOutput).toBe("shell.php\n");
    expect(simulator.run("ls -la /var/www/html/uploads", attackerId).handledOutput).toMatch(
      /-rw-r--r--\s+1 www-data www-data\s+11\s+.* shell\.php\n/,
    );
    expect(simulator.run("ls -la", attackerId).handledOutput).toContain(" .htaccess\n");
    expect(simulator.run("ls -l", attackerId).handledOutput).not.toContain(" .htaccess\n");
  });

  test("short-circuits conditional lists using the previous pipeline exit status", () => {
    const command = "cat /missing && sleep 5 || echo fallback; id && echo ok || echo skipped";
    expect(simulator.run(command, attackerId)).toMatchObject({
      segments: [
        { command: "cat /missing", status: "handled", exitCode: 1 },
        { command: "echo fallback", status: "handled", exitCode: 0 },
        { command: "id", status: "handled", exitCode: 0 },
        { command: "echo ok", status: "handled", exitCode: 0 },
      ],
      sleepMs: 0,
      allHandled: true,
    });
  });

  test.each([
    "ps aux",
    "id | ps aux",
    "sleep 5 | ps aux",
    "echo $(id)",
    "echo $(id; whoami) | wc -c",
    'echo "$(echo "$(echo ")"); whoami")" | wc -c',
    "echo `id`",
    "echo $USER",
    "echo 'text' > out",
    "echo test >> out",
    "cat < note.txt",
    "id & whoami",
    "id |",
    "id | | wc -l",
    "echo 'unfinished",
    "echo $((1/0))",
    "echo $((2**999999999))",
  ])("marks the entire unsupported segment for %s", (command) => {
    expect(simulator.run(command, attackerId)).toEqual({
      segments: [{ command, status: "unsupported", reason: expect.any(String) }],
      handledOutput: "",
      sleepMs: 0,
      allHandled: false,
    });
  });

  test("keeps independent segments when a preceding pipeline is unsupported", () => {
    expect(simulator.run("ps aux && sleep 5; echo done", attackerId)).toMatchObject({
      segments: [
        { command: "ps aux", reason: expect.stringContaining("ps") },
        { command: "sleep 5", status: "unsupported" },
        { command: "echo done", status: "handled" },
      ],
      handledOutput: "done\n",
      sleepMs: 0,
      allHandled: false,
    });
  });

  test("reports simulated delays and caps their total at 30 seconds", () => {
    expect(simulator.run("sleep 5", attackerId)).toMatchObject({ sleepMs: 5000, handledOutput: "", allHandled: true });
    expect(simulator.run("sleep 20; sleep 20", attackerId).sleepMs).toBe(30_000);
  });

  test.each([
    ["curl https://example.test:8443/path", 28, "curl: (28) Failed to connect to example.test port 8443: Connection timed out"],
    ["wget http://example.test/path", 4, "Connecting to example.test:80... failed: Connection timed out."],
    ["nc example.test 443", 1, "nc: connect to example.test port 443 (tcp) failed: Connection timed out"],
    ["ping example.test", 1, "100% packet loss"],
  ])("returns a simulated timeout for %s", (command, exitCode, text) => {
    expect(simulator.run(command, attackerId)).toMatchObject({
      segments: [{ status: "handled", exitCode }],
      handledOutput: expect.stringContaining(text),
      sleepMs: 10_000,
      allHandled: true,
    });
  });
});
