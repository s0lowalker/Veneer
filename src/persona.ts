import { readFileSync } from "node:fs";
import Type from "typebox";
import { Check, Errors } from "typebox/value";
import { parse } from "yaml";
import type { Persona } from "./types.js";

const text = Type.String({ minLength: 1 });
const route = Type.String({ pattern: "^/[^\\s?#\\\\\\x00-\\x1f\\x7f]*$" });
const filename = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*\\.html$" });
const exact = { additionalProperties: false };

const schema = Type.Object({
  site: Type.Object({
    name: text,
    server: Type.String({ pattern: "^[\\x20-\\x7e]+$" }),
    php_version: Type.String({ pattern: "^[0-9][A-Za-z0-9.+-]*$" }),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
  }, exact),
  static: Type.Array(Type.Union([
    Type.Object({ path: route, template: filename }, exact),
    Type.Object({ path: route, file: route }, exact),
  ])),
  endpoints: Type.Array(Type.Object({
    path: route,
    method: Type.String({ pattern: "^[A-Z]+$" }),
    vuln: text,
    code: Type.Optional(text),
    requires_login: Type.Optional(Type.Boolean()),
  }, exact)),
  limits: Type.Object({
    max_agent_requests_per_attacker: Type.Integer({ minimum: 1 }),
    agent_timeout_ms: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  }, exact),
}, exact);

export function loadPersona(path: string): Persona {
  const data: unknown = parse(readFileSync(path, "utf8"), { maxAliasCount: 0 });
  if (!Check(schema, data)) {
    const errors = [...Errors(schema, data)].map((error) => error.instancePath || "/");
    throw new Error(`Invalid persona configuration at ${errors.join(", ")}.`);
  }

  const staticPaths = data.static.map((entry) => entry.path);
  const endpointKeys = data.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`);
  if (new Set(staticPaths).size !== staticPaths.length || new Set(endpointKeys).size !== endpointKeys.length) {
    throw new Error("Duplicate routes in persona configuration.");
  }
  return data;
}
