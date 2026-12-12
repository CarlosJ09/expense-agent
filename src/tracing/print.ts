// `pnpm trace [file]`: pretty-prints a JSONL trace. Without a file, shows the latest one.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "../agent/loop.ts";
import { formatEvent } from "./format.ts";

function latestTrace(dir: string): string {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".jsonl"))
    .map((file) => join(dir, file))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!files[0]) throw new Error(`No traces in ${dir}/`);
  return files[0];
}

try {
  const file = process.argv[2] ?? latestTrace(process.env.TRACES_DIR ?? "traces");
  console.log(file);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const { ts, ...event } = JSON.parse(line) as AgentEvent & { ts: string };
    console.log(`${ts.slice(11, 19)} ${formatEvent(event as AgentEvent)}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
