import type { Config } from "../config.ts";
import type { EmailSource } from "./EmailSource.ts";
import { FixtureEmailSource } from "./FixtureEmailSource.ts";

export function createEmailSource(config: Config): EmailSource {
  if (config.emailSource === "gmail") {
    throw new Error("The Gmail source is not available yet.");
  }
  return new FixtureEmailSource(config.fixturesDir);
}
