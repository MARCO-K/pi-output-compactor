// tool-events.ts
//
// Tool Result Intake: the one interface both extensions use to read a
// tool_result event. pi's type guards are structural (toolName equality), so
// this module needs no pi import and stays testable without the runtime.

import { estimateTokens } from "./compaction.ts";

export type SupportedTool = "bash" | "read" | "grep" | "find" | "ls";

/** The subset of pi's ToolResultEvent this module reads. Structurally compatible. */
export interface ToolResultLike {
  toolName: string;
  input?: Record<string, unknown>;
  content?: unknown;
  toolCallId: string;
  isError?: boolean;
}

export interface ClassifiedToolResult {
  tool: SupportedTool;
  /** Normalized call args: bash → { command }; built-in tools → raw input. */
  args: Record<string, unknown>;
  /** Bash command string, or "" for built-in tools. */
  command: string;
  /** Concatenated text content. */
  text: string;
  /** estimateTokens(text.length). */
  outputTokens: number;
  toolCallId: string;
  isError: boolean;
}

const SUPPORTED: ReadonlySet<string> = new Set(["bash", "read", "grep", "find", "ls"]);

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && "text" in block && typeof (block as { text: unknown }).text === "string") {
      out += (block as { text: string }).text + "\n";
    }
  }
  return out;
}

/** Classify a tool_result event, or null for tools this repo does not handle. */
export function classifyResult(event: ToolResultLike): ClassifiedToolResult | null {
  if (!SUPPORTED.has(event.toolName)) return null;
  const tool = event.toolName as SupportedTool;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const command = tool === "bash" && typeof input.command === "string" ? input.command : "";
  const text = textOfContent(event.content);
  return {
    tool,
    args: tool === "bash" ? { command } : input,
    command,
    text,
    outputTokens: estimateTokens(text.length),
    toolCallId: event.toolCallId,
    isError: event.isError === true,
  };
}