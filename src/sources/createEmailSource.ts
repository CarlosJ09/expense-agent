import type { Config } from "../config.ts";
import type { EmailSource } from "./EmailSource.ts";
import { FixtureEmailSource } from "./FixtureEmailSource.ts";
import { GmailEmailSource } from "./GmailEmailSource.ts";
import { GmailTokenProvider } from "./gmailAuth.ts";

export function createEmailSource(config: Config): EmailSource {
  if (config.emailSource === "fixtures") return new FixtureEmailSource(config.fixturesDir);
  // loadConfig guarantees gmail settings exist (and real data is allowed) when the source is gmail.
  if (!config.gmail) throw new Error("Gmail is not configured");
  const tokens = new GmailTokenProvider(config.gmail, config.gmail.tokenPath);
  return new GmailEmailSource({
    senders: config.gmail.senders,
    accessToken: () => tokens.accessToken(),
  });
}
