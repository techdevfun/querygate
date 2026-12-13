import { readFileSync } from "node:fs";
import { InputError } from "./parse.js";

/**
 * Allowlist config (querygate.config.json):
 * {
 *   "allow": ["$100", "98101"],
 *   "allowPatterns": ["\\bzip \\d{5}\\b"]
 * }
 * Allowed tokens are removed from the query before detection, so other
 * guesses in the same query still flag. Every hit is reported.
 */
export interface Config {
  allow: string[];
  allowPatterns: RegExp[];
}

export function loadConfig(path: string): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new InputError(`config file not readable: ${path}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new InputError(
      `config ${path}: invalid JSON: ${(err as Error).message}`,
    );
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new InputError(`config ${path}: expected a JSON object`);
  }
  const obj = data as Record<string, unknown>;
  const allow: string[] = [];
  if (obj["allow"] !== undefined) {
    if (
      !Array.isArray(obj["allow"]) ||
      obj["allow"].some((v) => typeof v !== "string")
    ) {
      throw new InputError(
        `config ${path}: "allow" must be an array of strings`,
      );
    }
    allow.push(...(obj["allow"] as string[]).filter((v) => v.length > 0));
  }
  const allowPatterns: RegExp[] = [];
  if (obj["allowPatterns"] !== undefined) {
    if (
      !Array.isArray(obj["allowPatterns"]) ||
      obj["allowPatterns"].some((v) => typeof v !== "string")
    ) {
      throw new InputError(
        `config ${path}: "allowPatterns" must be an array of strings`,
      );
    }
    for (const pattern of obj["allowPatterns"] as string[]) {
      try {
        allowPatterns.push(new RegExp(pattern, "gi"));
      } catch (err) {
        throw new InputError(
          `config ${path}: invalid allowPatterns regex '${pattern}': ${(err as Error).message}`,
        );
      }
    }
  }
  return { allow, allowPatterns };
}

/** Remove allowed tokens; return the cleaned query and what matched. */
export function applyAllowlist(
  query: string,
  config: Config,
): { cleaned: string; hits: string[] } {
  let cleaned = query;
  const hits: string[] = [];
  for (const token of config.allow) {
    const idx = cleaned.toLowerCase().indexOf(token.toLowerCase());
    if (idx >= 0) {
      hits.push(token);
      cleaned = cleaned.slice(0, idx) + " " + cleaned.slice(idx + token.length);
    }
  }
  for (const re of config.allowPatterns) {
    re.lastIndex = 0;
    const m = cleaned.match(re);
    if (m && m.length > 0) {
      hits.push(...m);
      cleaned = cleaned.replace(re, " ");
    }
  }
  return { cleaned: cleaned.replace(/\s+/g, " ").trim(), hits };
}
