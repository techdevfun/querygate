/**
 * Query-log parsing. Supported shapes:
 * - plain text: one query per line (# comments and blank lines skipped)
 * - JSON array: strings, or objects with query / search_query / q,
 *   including nested tool-call objects
 * - JSON object with a "queries" array
 * - JSONL: one object per line, flat or nested tool-call shape
 *   ({name, input: {query}} or {tool, arguments: {query}}; arguments
 *   may itself be a JSON string)
 *
 * Malformed input is an error with the offending line named. An empty
 * log is an error too: a gate that passes on no data is worse than none.
 */

export interface ParsedLog {
  queries: string[];
  format: "text" | "json" | "jsonl";
  skipped: number;
}

export class InputError extends Error {}

const QUERY_KEYS = ["query", "search_query", "q", "searchQuery"];

function queryFromObject(obj: Record<string, unknown>): string | undefined {
  for (const key of QUERY_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  for (const nestKey of [
    "input",
    "arguments",
    "args",
    "params",
    "parameters",
  ]) {
    let nested = obj[nestKey];
    if (typeof nested === "string") {
      try {
        nested = JSON.parse(nested) as unknown;
      } catch {
        continue;
      }
    }
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = queryFromObject(nested as Record<string, unknown>);
      if (found) return found;
    }
  }
  return undefined;
}

function queriesFromArray(arr: unknown[], source: string): ParsedLog {
  const queries: string[] = [];
  let skipped = 0;
  arr.forEach((item, i) => {
    if (typeof item === "string") {
      if (item.trim().length > 0) queries.push(item.trim());
      else skipped += 1;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const q = queryFromObject(item as Record<string, unknown>);
      if (q) queries.push(q);
      else skipped += 1;
    } else {
      throw new InputError(
        `${source}: entry ${i + 1} is neither a string nor an object with a query field`,
      );
    }
  });
  return { queries, format: "json", skipped };
}

function parseJsonl(lines: string[], source: string): ParsedLog {
  const queries: string[] = [];
  let skipped = 0;
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed) as unknown;
    } catch {
      throw new InputError(
        `${source}: line ${i + 1} is not valid JSON: ${trimmed.slice(0, 80)}`,
      );
    }
    if (typeof obj === "string") {
      if (obj.trim().length > 0) queries.push(obj.trim());
      else skipped += 1;
    } else if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const q = queryFromObject(obj as Record<string, unknown>);
      if (q) queries.push(q);
      else skipped += 1; // other tool calls in the same log
    } else {
      throw new InputError(`${source}: line ${i + 1} is not a query object`);
    }
  });
  return { queries, format: "jsonl", skipped };
}

export function parseLog(content: string, source: string): ParsedLog {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new InputError(`${source}: file is empty, no queries to audit`);
  }
  const lower = source.toLowerCase();
  let parsed: ParsedLog;
  if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) {
    parsed = parseJsonl(content.split("\n"), source);
  } else if (trimmed.startsWith("[")) {
    let data: unknown;
    try {
      data = JSON.parse(trimmed) as unknown;
    } catch (err) {
      throw new InputError(
        `${source}: invalid JSON array: ${(err as Error).message}`,
      );
    }
    if (!Array.isArray(data))
      throw new InputError(`${source}: expected a JSON array`);
    parsed = queriesFromArray(data, source);
  } else if (trimmed.startsWith("{")) {
    // Either one JSON object (maybe with a queries array) or JSONL.
    let data: unknown;
    let singleOk = true;
    try {
      data = JSON.parse(trimmed) as unknown;
    } catch {
      singleOk = false;
    }
    if (singleOk && data && typeof data === "object" && !Array.isArray(data)) {
      const obj = data as Record<string, unknown>;
      if (Array.isArray(obj["queries"])) {
        parsed = queriesFromArray(obj["queries"], source);
      } else {
        const q = queryFromObject(obj);
        parsed = { queries: q ? [q] : [], format: "json", skipped: q ? 0 : 1 };
      }
    } else {
      parsed = parseJsonl(content.split("\n"), source);
    }
  } else {
    const queries = content
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    parsed = { queries, format: "text", skipped: 0 };
  }
  if (parsed.queries.length === 0) {
    throw new InputError(
      `${source}: no search queries found (${parsed.skipped} entr${parsed.skipped === 1 ? "y" : "ies"} without a query field skipped)`,
    );
  }
  return parsed;
}
