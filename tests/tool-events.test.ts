import test from "node:test";
import assert from "node:assert/strict";
import { classifyResult } from "../extensions/lib/tool-events.ts";

function event(overrides: Record<string, unknown>) {
  return {
    toolName: "bash",
    input: {},
    content: [],
    toolCallId: "call-1",
    isError: false,
    ...overrides,
  };
}

test("classifyResult normalizes bash results", () => {
  const r = classifyResult(
    event({
      input: { command: "rg foo", other: "dropped" },
      content: [{ type: "text", text: "hello" }],
    }),
  );
  assert.ok(r);
  assert.equal(r!.tool, "bash");
  assert.equal(r!.command, "rg foo");
  assert.deepEqual(r!.args, { command: "rg foo" });
  assert.equal(r!.text, "hello\n");
  assert.equal(r!.outputTokens, Math.round("hello\n".length / 4));
  assert.equal(r!.isError, false);
});

test("classifyResult passes built-in input through untouched", () => {
  const input = { path: "src/a.ts", offset: 10 };
  const r = classifyResult(event({ toolName: "read", input, content: [{ type: "text", text: "x" }] }));
  assert.ok(r);
  assert.equal(r!.tool, "read");
  assert.equal(r!.command, "");
  assert.deepEqual(r!.args, input);
});

test("classifyResult joins multiple text blocks", () => {
  const r = classifyResult(
    event({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }),
  );
  assert.equal(r!.text, "a\nb\n");
});

test("classifyResult handles missing or non-string command", () => {
  const r = classifyResult(event({ input: {} }));
  assert.ok(r);
  assert.equal(r!.command, "");
  assert.deepEqual(r!.args, { command: "" });
  const r2 = classifyResult(event({ toolName: "read", input: undefined, content: undefined }));
  assert.ok(r2);
  assert.equal(r2!.text, "");
  assert.equal(r2!.outputTokens, 0);
});

test("classifyResult rejects unsupported tools", () => {
  assert.equal(classifyResult(event({ toolName: "write" })), null);
  assert.equal(classifyResult(event({ toolName: "edit" })), null);
});