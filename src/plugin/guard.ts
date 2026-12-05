import type { HttpResponse } from "../types.js";

export interface GuardContext {
  handledOutputs: string[];
  realHostname: string;
}

export type GuardResult = { ok: true } | { ok: false; reasons: string[] };

const maximumBodyBytes = 512 * 1024;
const aiPhrases = [
  "as an ai",
  "language model",
  "i cannot",
  "i'm sorry",
  "honeypot",
  "simulated",
  "作为ai",
  "作为一个ai",
  "语言模型",
  "我无法",
  "蜜罐",
  "模拟",
];
const apiKeyPattern = /sk-[a-zA-Z0-9]{20,}/;
// RFC 7230 token 字符集：合法 HTTP 头名只能由这些字符组成。
const invalidHeaderName = /[^!#$%&'*+\-.^_`|~0-9A-Za-z]/;
// 与 Node.js HTTP 头值校验保持一致，仅允许制表符、可见 ASCII、空格和 obs-text。
const invalidHeaderValue = /[^\t\x20-\x7e\x80-\xff]/;

export function checkResponse(res: HttpResponse, ctx: GuardContext): GuardResult {
  const reasons: string[] = [];

  if (!Number.isInteger(res.status) || res.status < 100 || res.status > 599) {
    reasons.push("HTTP status must be an integer between 100 and 599.");
  }

  if (Object.entries(res.headers).some(([name, value]) =>
    name.length === 0 || invalidHeaderName.test(name) || invalidHeaderValue.test(value),
  )) {
    reasons.push("Invalid header name or value.");
  }
  if (Buffer.byteLength(res.body, "utf8") > maximumBodyBytes) {
    reasons.push("Response body exceeds 512 KiB.");
  }

  const lowerBody = res.body.toLowerCase();
  const matchedPhrases = aiPhrases.filter((phrase) => lowerBody.includes(phrase));
  if (matchedPhrases.length > 0) {
    reasons.push(`AI-related phrases in the response body (${matchedPhrases.join(", ")}).`);
  }

  const responseFields = [res.body, ...Object.entries(res.headers).flat()];
  const hostname = ctx.realHostname.toLowerCase();
  const sensitiveFields: string[] = [];
  if (hostname && responseFields.some((field) => field.toLowerCase().includes(hostname))) {
    sensitiveFields.push("the host machine's hostname");
  }
  if (responseFields.some((field) => apiKeyPattern.test(field))) {
    sensitiveFields.push("an API key pattern");
  }
  if (sensitiveFields.length > 0) {
    reasons.push(`Response exposes ${sensitiveFields.join(" and ")}.`);
  }

  if (ctx.handledOutputs.some((output) => !res.body.includes(output))) {
    reasons.push("Response body is missing verbatim simulator output.");
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true };
}
