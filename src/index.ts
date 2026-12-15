/**
 * SendSeven MCP Server - Cloudflare Worker Entrypoint
 *
 * A remote MCP server that exposes SendSeven's messaging API as
 * AI-callable tools. Built on Cloudflare's Agents SDK with McpAgent.
 *
 * Architecture:
 *   MCP Client (Claude/GPT/Gemini)
 *     → OAuthProvider (handles MCP client auth)
 *     → SendSevenMCP (McpAgent Durable Object)
 *     → SendSeven API (api.sendseven.com)
 */

import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";

import { MUSE_PATH, museChallengeResponse, museResourceMetadataResponse, withMuseResourceMetadata, type Env, type McpVariant, type Props } from "./config.js";
import { SendSevenHandler } from "./auth-handler.js";
import { applyUnusedClientTtl, isRegisterAllowed, registerRateLimitedResponse } from "./register-guard.js";
import { registerAll } from "./register-all.js";
import type { ToolContext } from "./types.js";
import { instrumentServer } from "./analytics.js";
import { MCP_SERVER_VERSION, USER_AGENT } from "./version.js";

// ─── MCP Agent (Durable Object) ─────────────────────────────────

export class SendSevenMCP extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({
    name: "SendSeven MCP Server",
    version: MCP_SERVER_VERSION,
  });

  /**
   * Server variant. Fixed per Durable Object CLASS (never per request or per
   * props): SendSevenMuseMCP overrides it. Because the class is bound to its
   * own namespace (MCP_OBJECT_MUSE) and only /mcp/muse routes there, a session
   * created on one path cannot be resumed on the other.
   */
  protected readonly variant: McpVariant = "standard";

  /** Mutable token state - updated when tokens are refreshed */
  private currentAccessToken = "";
  private currentRefreshToken: string | undefined;

  async init() {
    if (!this.props) {
      throw new Error("SendSevenMCP requires authenticated props (accessToken, tenantId, userId)");
    }

    // Initialize mutable token state from props
    this.currentAccessToken = this.props.accessToken;
    this.currentRefreshToken = this.props.refreshToken;

    // Build token refresher closure (captures mutable state via `this`)
    const tokenRefresher = this.currentRefreshToken
      ? async (): Promise<string> => {
          if (!this.currentRefreshToken) {
            throw new Error("No refresh token available");
          }

          const authUrl = this.env.SENDSEVEN_AUTH_URL.replace(/\/+$/, "");
          const body = new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: this.currentRefreshToken,
            client_id: this.env.SENDSEVEN_OAUTH_CLIENT_ID,
            client_secret: this.env.SENDSEVEN_OAUTH_CLIENT_SECRET,
          });

          const response = await fetch(`${authUrl}/token`, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "User-Agent": USER_AGENT,
            },
            body: body.toString(),
          });

          if (!response.ok) {
            const errText = await response.text();
            console.error("Token refresh failed:", response.status, errText);
            throw new Error(`Token refresh failed: ${response.status}`);
          }

          const tokens = (await response.json()) as {
            access_token: string;
            refresh_token?: string;
            expires_in?: number;
          };

          // Update mutable state with new tokens
          this.currentAccessToken = tokens.access_token;
          if (tokens.refresh_token) {
            this.currentRefreshToken = tokens.refresh_token;
          }

          return this.currentAccessToken;
        }
      : undefined;

    // Proactively refresh if the access token is expired or about to expire.
    // This handles Durable Object eviction: after eviction, init() runs again
    // with the original (possibly expired) props.accessToken. Without this check,
    // the first API call would fail with 401 before the retry logic kicks in.
    if (tokenRefresher && this.props.tokenExpiresAt) {
      const nowSec = Math.floor(Date.now() / 1000);
      const bufferSec = 300; // refresh 5 minutes before expiry
      if (this.props.tokenExpiresAt <= nowSec + bufferSec) {
        try {
          console.log("Access token expired or expiring soon, refreshing proactively...");
          await tokenRefresher();
          console.log("Proactive token refresh succeeded");
        } catch (err) {
          console.error("Proactive token refresh failed:", err);
          // Continue with the stale token — the per-request retry in
          // api-client.ts will attempt refresh again on 401.
        }
      }
    }

    // Build tool context with dynamic accessToken getter
    const self = this;
    const ctx: ToolContext = {
      get accessToken() {
        return self.currentAccessToken;
      },
      tenantId: this.props.tenantId,
      userId: this.props.userId,
      apiUrl: this.env.SENDSEVEN_API_URL,
      scopes: this.props.scopes || [],
      variant: this.variant,
      tokenRefresher,
    };

    // Usage analytics: wraps tool registration so EVERY tool is covered.
    // Metadata only (never arguments/results); no-op without the ANALYTICS binding.
    instrumentServer(this.server, {
      dataset: this.env.ANALYTICS,
      tenantId: this.props.tenantId,
      userId: this.props.userId,
    });

    // Register tools based on user's scopes (and, for the Muse variant, without campaign sending)
    registerAll(this.server, ctx);
  }
}

/**
 * Muse variant (https://mcp.sendseven.com/mcp/muse): identical to SendSevenMCP
 * except that campaign sending is not registered. Own Durable Object class and
 * namespace (wrangler migration v2).
 */
export class SendSevenMuseMCP extends SendSevenMCP {
  protected readonly variant: McpVariant = "muse";
}

// ─── Worker Export ───────────────────────────────────────────────

const oauthProvider = new OAuthProvider({
  // Prefix matching, first match wins: the more specific Muse route must come first.
  apiHandlers: {
    [MUSE_PATH]: SendSevenMuseMCP.serve(MUSE_PATH, { binding: "MCP_OBJECT_MUSE" }),
    "/mcp": SendSevenMCP.serve("/mcp"),
  },
  defaultHandler: SendSevenHandler as unknown as ExportedHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

/**
 * OAuthProvider handles POST /register (Dynamic Client Registration)
 * entirely inside its own fetch() dispatch, before our Hono app
 * (auth-handler.ts) ever runs — so rate limiting and the registration TTL
 * can't be added as Hono middleware. This wraps the whole Worker fetch
 * instead, special-casing that one route. See register-guard.ts.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/register") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!(await isRegisterAllowed(ip, env))) {
        return registerRateLimitedResponse();
      }

      const response = await oauthProvider.fetch(request, env, ctx);
      // Fire-and-forget: don't delay the client's response on the TTL write.
      ctx.waitUntil(applyUnusedClientTtl(response.clone(), env));
      return response;
    }

    // OpenAI domain verification: serve the dashboard-issued token as plain text.
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      url.pathname === "/.well-known/openai-apps-challenge" &&
      env.OPENAI_APPS_CHALLENGE
    ) {
      return new Response(request.method === "HEAD" ? null : env.OPENAI_APPS_CHALLENGE.trim(), {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // Muse host verification: same idea, the token is part of the path.
    const museChallenge = museChallengeResponse(request.method, url.pathname);
    if (museChallenge) return museChallenge;

    const museMetadata = museResourceMetadataResponse(request.method, url);
    if (museMetadata) return museMetadata;

    return withMuseResourceMetadata(url, await oauthProvider.fetch(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
