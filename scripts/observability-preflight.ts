import { readFileSync } from "node:fs";

const ROOMS = "rooms/wrangler.jsonc";
const LIBRARY = "library/wrangler.jsonc";
const ROOT = "wrangler.jsonc";
const ROOT_SINKS = [
  "logpush",
  "tail_consumers",
  "streaming_tail_consumers",
  "otlp",
  "logfwdr",
] as const;

type Config = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

export function observabilityErrors(configs: Record<string, Config>): string[] {
  const errors: string[] = [];
  const rooms = configs[ROOMS];
  const roomsObs = rooms?.["observability"];
  const roomsLogs = isRecord(roomsObs) ? roomsObs["logs"] : undefined;
  if (
    !isRecord(roomsObs) ||
    !exactKeys(roomsObs, ["enabled", "redact_query_string", "logs"]) ||
    roomsObs["enabled"] !== true ||
    roomsObs["redact_query_string"] !== true ||
    !isRecord(roomsLogs) ||
    !exactKeys(roomsLogs, ["enabled", "invocation_logs"]) ||
    roomsLogs["enabled"] !== true ||
    roomsLogs["invocation_logs"] !== false
  ) {
    errors.push(
      `${ROOMS}: observability must enable logs, redact queries, disable invocation logs`,
    );
  }
  for (const file of [LIBRARY, ROOT]) {
    const obs = configs[file]?.["observability"];
    if (!isRecord(obs) || !exactKeys(obs, ["enabled"]) || obs["enabled"] !== false) {
      errors.push(`${file}: observability must be explicitly disabled`);
    }
  }
  for (const [file, config] of Object.entries(configs)) {
    for (const sink of ROOT_SINKS) {
      if (sink in config) errors.push(`${file}: root-level log sink ${sink} is not allowed`);
    }
  }
  return errors;
}

function load(): Record<string, Config> {
  const configs: Record<string, Config> = {};
  for (const file of [ROOMS, LIBRARY, ROOT]) {
    configs[file] = Bun.JSONC.parse(readFileSync(file, "utf8")) as Config;
  }
  return configs;
}

if (import.meta.main) {
  const errors = observabilityErrors(load());
  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exit(1);
  }
}
