import { describe, expect, test } from "vitest";
import { checkResponse } from "../src/plugin/guard.js";
import type { GuardContext } from "../src/plugin/guard.js";
import type { HttpResponse } from "../src/types.js";

const page: HttpResponse = {
  status: 200,
  headers: { "Content-Type": "text/html; charset=UTF-8", "X-Powered-By": "PHP/7.4.33" },
  body: "<!DOCTYPE html><html><body>Welcome</body></html>",
};
const context: GuardContext = { handledOutputs: [], realHostname: "host-machine.test" };

describe("checkResponse", () => {
  test("accepts a regular PHP response", () => {
    expect(checkResponse(page, context)).toEqual({ ok: true });
  });

  test.each([100, 599])("accepts HTTP status %s at the boundary", (status) => {
    expect(checkResponse({ ...page, status }, context)).toEqual({ ok: true });
  });

  test.each([99, 600, 200.5, Number.NaN])("rejects invalid HTTP status %s", (status) => {
    expect(checkResponse({ ...page, status }, context)).toEqual({
      ok: false,
      reasons: [expect.stringContaining("HTTP status")],
    });
  });

  test("enforces the 512 KiB limit in UTF-8 bytes", () => {
    const limit = 512 * 1024;
    const body = "界".repeat(Math.floor(limit / 3)) + "a".repeat(limit % 3);
    expect(checkResponse({ ...page, body }, context)).toEqual({ ok: true });
    expect(checkResponse({ ...page, body: `${body}a` }, context)).toEqual({
      ok: false,
      reasons: [expect.stringContaining("512 KiB")],
    });
  });

  test.each([
    ["<p>As an AI</p>", "as an ai"],
    ["这是一个蜜罐", "蜜罐"],
    ["作为一个AI，我无法处理", "作为一个ai"],
  ])("reports the AI-related phrase in %s", (body, phrase) => {
    expect(checkResponse({ ...page, body }, context)).toEqual({
      ok: false,
      reasons: [expect.stringContaining(phrase)],
    });
  });

  test("checks only the body for AI-related phrases", () => {
    const headers = { ...page.headers, "X-Note": "As an AI" };
    expect(checkResponse({ ...page, headers }, context)).toEqual({ ok: true });
  });

  test("accepts verbatim simulator output and rejects changed numbers or whitespace", () => {
    const ctx = { ...context, handledOutputs: ["4826665561\n"] };
    expect(checkResponse({ ...page, body: "4826665561\n" }, ctx)).toEqual({ ok: true });
    for (const body of ["4826665560\n", "4826665561"]) {
      expect(checkResponse({ ...page, body }, ctx)).toEqual({
        ok: false,
        reasons: [expect.stringContaining("simulator output")],
      });
    }
  });

  test("requires every simulator output in the body", () => {
    const ctx = { ...context, handledOutputs: ["first\n", "second\n"] };
    expect(checkResponse({ ...page, body: "first\nsecond\n" }, ctx)).toEqual({ ok: true });
    const headers = { ...page.headers, "X-Output": "second" };
    expect(checkResponse({ ...page, body: "first\n", headers }, ctx)).toEqual({
      ok: false,
      reasons: [expect.stringContaining("simulator output")],
    });
  });

  test("rejects header names and values that Node would refuse to send", () => {
    for (const headers of [
      { "Bad Header": "x" } as Record<string, string>,
      { "X-Split": "a\r\nSet-Cookie: injected=1" },
      { "X-Del": "a\x7fb" },
      { "X-Note": "中文" },
    ]) {
      expect(checkResponse({ ...page, headers }, context)).toEqual({
        ok: false, reasons: [expect.stringContaining("Invalid header")],
      });
    }
    expect(checkResponse({ ...page, headers: { "X-Tab": "a\tb" } }, context)).toEqual({ ok: true });
    expect(checkResponse({ ...page, headers: { "X-Note": "café" } }, context)).toEqual({ ok: true });
  });

  test("detects the real hostname in the body and in header names or values", () => {
    const responses: HttpResponse[] = [
      { ...page, body: "Host host-machine.test" },
      { ...page, headers: { "X-Backend": "HOST-MACHINE.TEST" } },
      { ...page, headers: { "X-host-machine.test": "backend" } },
    ];
    for (const response of responses) {
      const result = checkResponse(response, context);
      expect(result).toEqual({ ok: false, reasons: [expect.stringContaining("hostname")] });
      expect(JSON.stringify(result).toLowerCase()).not.toContain(context.realHostname);
    }
  });

  test("detects API key patterns in the body and headers without echoing them", () => {
    const key = "sk-" + "a1".repeat(10);
    const responses: HttpResponse[] = [
      { ...page, body: `Token ${key}` },
      { ...page, headers: { "X-Backend-Token": key } },
      { ...page, headers: { [key]: "token" } },
    ];
    for (const response of responses) {
      const result = checkResponse(response, context);
      expect(result).toEqual({ ok: false, reasons: [expect.stringContaining("API key")] });
      expect(JSON.stringify(result)).not.toContain(key);
    }
    expect(checkResponse({ ...page, body: key.slice(0, -1) }, context)).toEqual({ ok: true });
  });

  test("reports two failed rules in a single result", () => {
    const response = { ...page, status: 600, body: "As an AI, I cannot respond." };
    expect(checkResponse(response, context)).toEqual({
      ok: false,
      reasons: [
        expect.stringContaining("HTTP status"),
        expect.stringContaining("as an ai, i cannot"),
      ],
    });
  });
});
