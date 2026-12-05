import type { AttackRequest, Intent, Persona } from "./types.js";
import type { World } from "./world.js";

export interface Classification {
  route: "static" | "agent" | "not_found";
  intent: Intent;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeBase64(value: string): string {
  const encoded = value.trim();
  if (encoded.length < 4 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) {
    return "";
  }
  const bytes = Buffer.from(encoded, "base64");
  const canonical = encoded.replaceAll("-", "+").replaceAll("_", "/");
  if (bytes.toString("base64").replace(/=+$/, "") !== canonical.replace(/=+$/, "")) {
    return "";
  }
  const decoded = bytes.toString("utf8");
  return /[\ufffd\x00-\x08\x0e-\x1f]/.test(decoded) ? "" : decode(decoded);
}

function classifyIntent(req: AttackRequest): Intent {
  if (req.uploads.length > 0 || /^multipart\/form-data(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    return "upload";
  }
  const queryKeys = Object.keys(req.query).map(decode);
  if (queryKeys.some((key) => /^(cmd|exec|system)$/i.test(key))) {
    return "rce";
  }
  const rawValues = Object.values(req.query);
  if (req.body !== null) {
    if (/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
      for (const value of new URLSearchParams(req.body).values()) {
        rawValues.push(value);
      }
    } else {
      rawValues.push(req.body);
    }
  }

  const values = rawValues.flatMap((value) => {
    const decoded = decode(value);
    return [value, decoded, decodeBase64(decoded)];
  });
  if (values.some((value) => /(?:^|[/\\])\.\.[/\\]|\/etc\//i.test(value))) {
    return "lfi";
  }
  if (values.some((value) => /'|\b(?:union|select)\b|\bor\s+1\s*=\s*1\b/i.test(value))) {
    return "sqli";
  }
  return "unknown";
}

export function classify(req: AttackRequest, persona: Persona, world: World): Classification {
  const intent = classifyIntent(req);
  const safeMethod = req.method === "GET" || req.method === "HEAD";
  if (safeMethod && req.body === null && intent !== "upload" && Object.keys(req.query).length === 0 &&
    persona.static.some(({ path }) => path === req.path)) {
    return { route: "static", intent: "normal" };
  }

  if (persona.endpoints.some(({ path, method }) => path === req.path && method === req.method)) {
    return { route: "agent", intent };
  }

  if (req.path.startsWith("/uploads/") && req.path.endsWith(".php") &&
    world.normalize(req.path) === req.path && world.read(`/var/www/html${req.path}`).ok) {
    return { route: "agent", intent: "rce" };
  }
  return { route: "not_found", intent };
}
