import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { z } from "zod";

// Read-only on purpose: the agent can never send, delete or modify email,
// even if the code or the model misbehaves.
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

const TokenResponse = z.object({
  access_token: z.string(),
  expires_in: z.number(),
  refresh_token: z.string().optional(),
});

const StoredToken = z.object({ refresh_token: z.string() });

/**
 * Hands out short-lived access tokens, refreshing them from the long-lived
 * refresh token saved by `pnpm agent gmail-auth`.
 */
export class GmailTokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly client: OAuthClient,
    private readonly tokenPath: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async accessToken(): Promise<string> {
    // Refresh a minute early so a token never expires mid-request.
    if (this.cached && this.cached.expiresAt - 60_000 > Date.now()) return this.cached.token;

    if (!existsSync(this.tokenPath)) {
      throw new Error(`No Gmail authorization found. Run: pnpm agent gmail-auth`);
    }
    const { refresh_token } = StoredToken.parse(JSON.parse(readFileSync(this.tokenPath, "utf8")));
    const response = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.client.clientId,
        client_secret: this.client.clientSecret,
        refresh_token,
        grant_type: "refresh_token",
      }),
    });
    if (!response.ok) {
      throw new Error(
        `Gmail token refresh failed (${response.status}). Re-run: pnpm agent gmail-auth`,
      );
    }
    const token = TokenResponse.parse(await response.json());
    this.cached = { token: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
    return token.access_token;
  }
}

/**
 * One-time consent flow for a desktop app (OAuth "installed app" with a
 * loopback redirect and PKCE). Prints a URL, waits for Google to redirect back
 * to a local port, then stores the refresh token with owner-only permissions.
 */
export async function authorizeGmail(client: OAuthClient, tokenPath: string): Promise<void> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");

  const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let redirectUri = "";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const error = url.searchParams.get("error");
      const received = url.searchParams.get("code");
      if (url.searchParams.get("state") !== state || (!received && !error)) {
        res.writeHead(400).end("Unexpected request.");
        return;
      }
      res.end(error ? `Authorization failed: ${error}` : "Authorized. You can close this tab.");
      server.close();
      if (error || !received) reject(new Error(`Authorization failed: ${error}`));
      else resolve({ code: received, redirectUri });
    });
    // Port 0 = any free port; desktop OAuth clients accept any loopback port.
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("No port"));
      redirectUri = `http://127.0.0.1:${address.port}`;
      const params = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GMAIL_SCOPE,
        access_type: "offline",
        prompt: "consent",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      });
      console.error(
        `Open this URL in your browser and approve read-only access:\n\n${AUTH_URL}?${params}\n`,
      );
    });
  });

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code: code.code,
      code_verifier: verifier,
      redirect_uri: code.redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!response.ok)
    throw new Error(`Token exchange failed: ${response.status} ${await response.text()}`);
  const token = TokenResponse.parse(await response.json());
  if (!token.refresh_token) throw new Error("Google returned no refresh token; try again.");

  mkdirSync(dirname(tokenPath), { recursive: true });
  writeFileSync(tokenPath, JSON.stringify({ refresh_token: token.refresh_token }), { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  console.error(`Saved Gmail authorization to ${tokenPath}`);
}
