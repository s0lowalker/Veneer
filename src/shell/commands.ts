import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { DirEntry, World } from "../world.js";

export interface CommandContext {
  world: World;
  stdin: Buffer;
  now: Date;
}

export interface CommandOutput {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
  sleepMs: number;
}

type Command = (args: string[], context: CommandContext) => CommandOutput | undefined;
type HostFormatter = (host: ReturnType<World["host"]>) => string;
type Input = { ok: true; data: Buffer } | { ok: false; error: string };

const empty = Buffer.alloc(0);

export function output(stdout: Buffer | string = empty, stderr = "", exitCode = 0, sleepMs = 0): CommandOutput {
  return { stdout: typeof stdout === "string" ? Buffer.from(stdout) : stdout, stderr, exitCode, sleepMs };
}

function hostCommand(format: HostFormatter): Command {
  return (args, { world }) => args.length === 0 ? output(`${format(world.host())}\n`) : undefined;
}

const id = hostCommand(({ uid, gid, user }) => `uid=${uid}(${user}) gid=${gid}(${user}) groups=${gid}(${user})`);
const whoami = hostCommand(({ user }) => user);
const hostname = hostCommand(({ hostname }) => hostname);
const pwd = hostCommand(({ cwd }) => cwd);

const uname: Command = (args, { world }) => {
  const { kernel, arch, hostname } = world.host();
  if (args.length === 0) {
    return output("Linux\n");
  }
  if (args.length !== 1) {
    return undefined;
  }
  switch (args[0]) {
    case "-r": return output(`${kernel}\n`);
    case "-m": return output(`${arch}\n`);
    case "-a": {
      const version = world.read("/proc/version");
      const build = version.ok ? version.file.content.match(/#.*$/m)?.[0] : undefined;
      return output(`Linux ${hostname} ${kernel} ${build ? `${build} ` : ""}${arch} GNU/Linux\n`);
    }
    default: return undefined;
  }
};

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

const uptime: Command = (args, { world, now }) => {
  if (args.length > 0) {
    return undefined;
  }
  const minutes = Math.floor(world.uptimeSeconds(now) / 60);
  const days = Math.floor(minutes / 1440);
  const clock = now.toISOString().slice(11, 19);
  const elapsed = `${twoDigits(Math.floor(minutes / 60) % 24)}:${twoDigits(minutes % 60)}`;
  return output(` ${clock} up ${days} ${days === 1 ? "day" : "days"}, ${elapsed},  1 user,  load average: 0.08, 0.03, 0.01\n`);
};

const fileErrors = {
  not_found: "No such file or directory",
  permission_denied: "Permission denied",
  is_directory: "Is a directory",
};

function input(path: string, { world, stdin }: CommandContext): Input {
  if (path === "-") {
    return { ok: true, data: stdin };
  }
  const result = world.read(path);
  return result.ok ? { ok: true, data: Buffer.from(result.file.content) } : { ok: false, error: fileErrors[result.error] };
}

function fileOperands(args: string[]): string[] | undefined {
  if (args[0] === "--") {
    return args.slice(1);
  }
  if (args.some((arg) => arg.startsWith("-") && arg !== "-")) {
    return undefined;
  }
  return args;
}

function withInputs(
  name: string,
  paths: string[],
  context: CommandContext,
  format: (data: Buffer, path: string) => Buffer | string,
): CommandOutput {
  const stdout: Buffer[] = [];
  let stderr = "";
  let stdinConsumed = false;
  for (const path of paths.length > 0 ? paths : ["-"]) {
    const source = input(path, stdinConsumed ? { ...context, stdin: empty } : context);
    stdinConsumed ||= path === "-";
    if (!source.ok) {
      stderr += `${name}: ${path}: ${source.error}\n`;
      continue;
    }
    const body = format(source.data, path);
    stdout.push(typeof body === "string" ? Buffer.from(body) : body);
  }
  return output(Buffer.concat(stdout), stderr, stderr ? 1 : 0);
}

const cat: Command = (args, context) => {
  const paths = fileOperands(args);
  return paths ? withInputs("cat", paths, context, (data) => data) : undefined;
};

const echo: Command = (args) => {
  let index = 0;
  let newline = true;
  let escapes = false;

  while (/^-[neE]+$/.test(args[index] ?? "")) {
    for (const flag of args[index].slice(1)) {
      if (flag === "n") {
        newline = false;
      } else {
        escapes = flag === "e";
      }
    }
    index++;
  }

  let text = args.slice(index).join(" ");
  if (escapes) {
    const replacements: Record<string, string> = { n: "\n", t: "\t", "\\": "\\" };
    text = text.replace(/\\([nt\\])/g, (_match, escaped: string) => replacements[escaped]);
  }
  return output(newline ? `${text}\n` : text);
};

function checksum(name: string, algorithm: string): Command {
  return (args, context) => {
    const paths = fileOperands(args);
    if (!paths) {
      return undefined;
    }
    return withInputs(name, paths, context, (data, path) => {
      const hash = createHash(algorithm).update(data).digest("hex");
      const needsEscape = /[\\\n\r]/.test(path);
      const filename = path.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
      return `${needsEscape ? "\\" : ""}${hash}  ${filename}\n`;
    });
  };
}

const md5sum = checksum("md5sum", "md5");
const sha1sum = checksum("sha1sum", "sha1");
const sha256sum = checksum("sha256sum", "sha256");

const base64: Command = (args, context) => {
  const decode = args[0] === "-d";
  const paths = fileOperands(decode ? args.slice(1) : args);
  if (!paths || paths.length > 1) {
    return undefined;
  }
  const path = paths[0] ?? "-";
  const source = input(path, context);
  if (!source.ok) {
    return output(empty, `base64: ${path}: ${source.error}\n`, 1);
  }
  if (!decode) {
    return output(source.data.toString("base64").replace(/.{1,76}/g, "$&\n"));
  }

  const data = source.data.toString("latin1").replaceAll("\n", "");
  const prefix = data.match(/^[a-zA-Z0-9+/]*/)?.[0] ?? "";
  const padding = data.slice(prefix.length);
  const expectedPadding = ["", undefined, "==", "="][prefix.length % 4];
  const decoded = Buffer.from(prefix, "base64");
  return padding === expectedPadding ? output(decoded) : output(decoded, "base64: invalid input\n", 1);
};

const wc: Command = (args, context) => {
  const flag = args[0];
  const paths = fileOperands(args.slice(1));
  if ((flag !== "-l" && flag !== "-c") || !paths) {
    return undefined;
  }
  const counts: { count: number; name: string }[] = [];
  const result = withInputs("wc", paths, context, (data, path) => {
    let count = data.length;
    if (flag === "-l") {
      count = 0;
      for (const byte of data) {
        count += Number(byte === 10);
      }
    }
    counts.push({ count, name: paths.length === 0 ? "" : ` ${path}` });
    return empty;
  });
  if (paths.length > 1) {
    counts.push({ count: counts.reduce((total, entry) => total + entry.count, 0), name: " total" });
  }
  const width = paths.length > 1 ? String(counts.at(-1)?.count ?? 0).length : 0;
  const text = counts.map(({ count, name }) => `${String(count).padStart(width)}${name}\n`).join("");
  return output(text, result.stderr, result.exitCode);
};

function firstLines(data: Buffer, count: number): Buffer {
  let position = 0;
  for (let line = 0; line < count; line++) {
    const next = data.indexOf(10, position);
    if (next === -1) {
      return data;
    }
    position = next + 1;
  }
  return data.subarray(0, position);
}

function lastLines(data: Buffer, count: number): Buffer {
  let position = data.length;
  if (count === 0) {
    return empty;
  }
  if (data.at(-1) === 10) {
    position--;
  }
  for (let line = 0; line < count; line++) {
    if (position <= 0) {
      return data;
    }
    position = data.lastIndexOf(10, position - 1);
  }
  return data.subarray(position + 1);
}

function selectLines(name: string, select: (data: Buffer, count: number) => Buffer): Command {
  return (args, context) => {
    if (args[0] !== "-n" || !/^\d+$/.test(args[1] ?? "")) {
      return undefined;
    }
    const paths = fileOperands(args.slice(2));
    if (!paths) {
      return undefined;
    }

    let printed = false;
    return withInputs(name, paths, context, (data, path) => {
      const lines = select(data, Number(args[1]));
      if (paths.length < 2) {
        return lines;
      }
      const header = `${printed ? "\n" : ""}==> ${path === "-" ? "standard input" : path} <==\n`;
      printed = true;
      return Buffer.concat([Buffer.from(header), lines]);
    });
  };
}

const head = selectLines("head", firstLines);
const tail = selectLines("tail", lastLines);

interface LsRow {
  name: string;
  mode: string;
  links: number;
  owner: string;
  size: number;
  mtime: string;
}

function fileMode(isDir: boolean, mode: string): string {
  let text = isDir ? "d" : "-";
  const bits = Number.parseInt(mode, 8);
  for (const [index, letter] of [..."rwxrwxrwx"].entries()) {
    text += (bits & (1 << (8 - index))) !== 0 ? letter : "-";
  }
  return text;
}

function lsRow(entry: DirEntry, path: string, world: World): LsRow {
  if (entry.file) {
    const { content, mode, owner, mtime } = entry.file;
    return { name: entry.name, mode: fileMode(false, mode), links: 1, owner, size: Buffer.byteLength(content), mtime };
  }

  const children = world.list(path) ?? [];
  const host = world.host();
  let mtime = "";
  let links = 2;
  for (const child of children) {
    links += Number(child.isDir);
    if (child.file && child.file.mtime > mtime) {
      mtime = child.file.mtime;
    }
  }
  const owner = path === "/var/www/html" || path.startsWith("/var/www/html/") ? host.user : "root";
  return { name: entry.name, mode: fileMode(true, "0755"), links, owner, size: 4096, mtime: mtime || host.bootTime };
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function lsTimestamp(mtime: string, now: Date): string {
  const time = new Date(mtime);
  const age = now.getTime() - time.getTime();
  const recent = age >= 0 && age < 15_778_476_000;
  const clockOrYear = recent
    ? `${twoDigits(time.getUTCHours())}:${twoDigits(time.getUTCMinutes())}`
    : ` ${time.getUTCFullYear()}`;
  return `${months[time.getUTCMonth()]} ${String(time.getUTCDate()).padStart(2)} ${clockOrYear}`;
}

function lsLong(rows: LsRow[], now: Date): string {
  let linkWidth = 1;
  let ownerWidth = 0;
  let sizeWidth = 1;
  for (const { links, owner, size } of rows) {
    linkWidth = Math.max(linkWidth, String(links).length);
    ownerWidth = Math.max(ownerWidth, owner.length);
    sizeWidth = Math.max(sizeWidth, String(size).length);
  }
  return rows.map(({ name, mode, links, owner, size, mtime }) =>
    `${mode} ${String(links).padStart(linkWidth)} ${owner.padEnd(ownerWidth)} ${owner.padEnd(ownerWidth)} ${String(size).padStart(sizeWidth)} ${lsTimestamp(mtime, now)} ${name}\n`,
  ).join("");
}

const ls: Command = (args, { world, now }) => {
  let index = 0;
  let long = false;
  let all = false;
  while (/^-[la]+$/.test(args[index] ?? "")) {
    long ||= args[index].includes("l");
    all ||= args[index].includes("a");
    index++;
  }

  const paths = fileOperands(args.slice(index));
  if (!paths || paths.length > 1) {
    return undefined;
  }
  const path = paths[0] ?? ".";
  const normalized = world.normalize(path);
  const entries = world.list(normalized);
  if (!entries) {
    const entry = world.list(posix.dirname(normalized))?.find(({ name }) => name === posix.basename(normalized));
    if (!entry) {
      return output(empty, `ls: cannot access '${path}': No such file or directory\n`, 2);
    }
    return output(long ? lsLong([lsRow({ ...entry, name: path }, normalized, world)], now) : `${path}\n`);
  }

  const visible = all ? [...entries, { name: ".", isDir: true }, { name: "..", isDir: true }]
    : entries.filter(({ name }) => !name.startsWith("."));
  visible.sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
  if (!long) {
    return output(visible.map(({ name }) => `${name}\n`).join(""));
  }
  const rows = visible.map((entry) => lsRow(entry, world.normalize(entry.name, normalized), world));
  const blocks = rows.reduce((total, row) => total + 4 * Math.ceil(row.size / 4096), 0);
  return output(`total ${blocks}\n${lsLong(rows, now)}`);
};

const sleep: Command = (args) => {
  if (args.length !== 1 || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(args[0])) {
    return undefined;
  }
  return output(empty, "", 0, Math.min(30_000, Math.round(Number(args[0]) * 1000)));
};

const timeoutMs = 10_000;

function webTarget(args: string[]): { host: string; port: string } | undefined {
  const paths = fileOperands(args);
  if (paths?.length !== 1 || !paths[0]) {
    return undefined;
  }
  const target = paths[0].includes("://") ? paths[0] : `http://${paths[0]}`;
  const url = URL.parse(target);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return undefined;
  }
  return { host: url.hostname, port: url.port || (url.protocol === "https:" ? "443" : "80") };
}

const curl: Command = (args) => {
  const target = webTarget(args);
  if (!target) {
    return undefined;
  }
  const { host, port } = target;
  return output(empty, `curl: (28) Failed to connect to ${host} port ${port}: Connection timed out\n`, 28, timeoutMs);
};

const wget: Command = (args) => {
  const target = webTarget(args);
  if (!target) {
    return undefined;
  }
  const { host, port } = target;
  return output(empty, `Connecting to ${host}:${port}... failed: Connection timed out.\nGiving up.\n`, 4, timeoutMs);
};

function isHost(host: string): boolean {
  return host.length > 0 && !host.startsWith("-") && /^[\w.:[\]-]+$/.test(host);
}

const nc: Command = (args) => {
  const paths = fileOperands(args);
  if (paths?.length !== 2) {
    return undefined;
  }
  const [host, port] = paths;
  if (!isHost(host) || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    return undefined;
  }
  return output(empty, `nc: connect to ${host} port ${port} (tcp) failed: Connection timed out\n`, 1, timeoutMs);
};

const ping: Command = (args) => {
  const paths = fileOperands(args);
  if (paths?.length !== 1 || !isHost(paths[0])) {
    return undefined;
  }
  const host = paths[0];
  return output(`\n--- ${host} ping statistics ---\n1 packets transmitted, 0 received, 100% packet loss, time 10000ms\n`, "", 1, timeoutMs);
};

export const commands: Readonly<Record<string, Command>> = {
  id, whoami, hostname, pwd, uname, uptime, ls, cat, echo,
  md5sum, sha1sum, sha256sum, base64, wc, head, tail, sleep, curl, wget, nc, ping,
};
