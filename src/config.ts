/**
 * SendSeven MCP Server Configuration
 *
 * Environment bindings and configuration types for Cloudflare Workers.
 */

import type { SendSevenMCP, SendSevenMuseMCP } from "./index.js";
import { MCP_SERVER_VERSION } from "./version.js";

export interface Env {
  // SendSeven API
  SENDSEVEN_API_URL: string;
  SENDSEVEN_AUTH_URL: string;        // Backend token endpoint base (api.sendseven.com/api/v1/oauth-apps)
  SENDSEVEN_CONSENT_URL: string;     // Frontend consent page (app.sendseven.com/oauth/consent)

  // MCP Server info
  MCP_SERVER_NAME: string;
  MCP_SERVER_VERSION: string;

  // OAuth credentials (secrets)
  SENDSEVEN_OAUTH_CLIENT_ID: string;
  SENDSEVEN_OAUTH_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;

  // Durable Objects
  MCP_OBJECT: DurableObjectNamespace<SendSevenMCP>;
  // Separate namespace for the Muse variant (/mcp/muse). Sessions live in
  // their own namespace so a session id from /mcp can never resolve here.
  MCP_OBJECT_MUSE: DurableObjectNamespace<SendSevenMuseMCP>;

  // KV for OAuth state
  OAUTH_KV: KVNamespace;

  // Rate limiting for POST /register (DCR registration-spam control, see
  // register-guard.ts). Optional: falls back to an OAUTH_KV counter when
  // this binding isn't configured (e.g. local dev).
  RATE_LIMITER?: RateLimit;

  // OpenAI domain-verification token, served at /.well-known/openai-apps-challenge.
  // Optional secret: issued in the OpenAI developer dashboard (wrangler secret put OPENAI_APPS_CHALLENGE).
  OPENAI_APPS_CHALLENGE?: string;

  // Tool-usage analytics (Workers Analytics Engine, see analytics.ts).
  // Optional: without the binding nothing is recorded.
  ANALYTICS?: AnalyticsEngineDataset;
}

/**
 * Props passed to McpAgent after OAuth authentication.
 * Encrypted and stored in the auth token by OAuthProvider.
 */
export interface Props extends Record<string, unknown> {
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  tenantId: string;
  userId: string;
  email: string;
  scopes: string[];
}

/** @deprecated Use SKILL_GROUPS + scopesForSkills() instead */
export const MCP_REQUESTED_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "conversations:read",
  "conversations:create",
  "conversations:update",
  "messages:read",
  "messages:create",
  "contacts:read",
  "contacts:create",
  "lists:read",
  "campaigns:read",
  "campaigns:create",
  "campaigns:send",
  "analytics:read",
  "knowledge_base:read",
  "channels:read",
  "notes:create",
  "tags:read",
  "tags:create",
] as const;

/** Skill groups shown during onboarding. Each group maps to required OAuth scopes. */
export const SKILL_GROUPS = [
  {
    id: "conversations",
    label: "Conversations",
    description: "View, reply to, snooze, close, and assign customer conversations; add internal notes; email transcripts",
    icon: "message-square",
    scopes: ["conversations:read", "conversations:create", "conversations:update", "messages:read", "messages:create", "notes:create", "team:read", "channels:read"],
    default: true,
  },
  {
    id: "messaging",
    label: "Messaging",
    description: "Send messages and WhatsApp templates via WhatsApp, Telegram, SMS, Messenger, Instagram",
    icon: "send",
    scopes: ["messages:create", "contacts:read", "contacts:create", "channels:read"],
    default: true,
  },
  {
    id: "email",
    label: "Email",
    description: "Send emails with subject lines, HTML body, CC/BCC, and mailbox selection",
    icon: "mail",
    scopes: ["messages:create", "contacts:read", "contacts:create", "channels:read"],
    default: true,
  },
  {
    id: "contacts",
    label: "Contacts",
    description: "Search, create, update, and manage contacts and tags",
    icon: "users",
    scopes: ["contacts:read", "contacts:create", "contacts:update", "tags:read", "tags:create"],
    default: true,
  },
  {
    id: "campaigns",
    label: "Campaigns",
    description: "Create and send messaging and email campaigns",
    icon: "megaphone",
    scopes: ["campaigns:read", "campaigns:create", "campaigns:send", "lists:read", "channels:read"],
    default: false,
  },
  {
    id: "knowledge_base",
    label: "Knowledge Base",
    description: "Search your FAQ, website content, and uploaded files with AI (conversation summaries are never searched)",
    icon: "book-open",
    scopes: ["knowledge_base:read"],
    default: false,
  },
  {
    id: "webhooks",
    label: "Webhooks (Developer)",
    description: "List, create, and delete webhook endpoints for real-time events",
    icon: "webhook",
    scopes: ["webhooks:read", "webhooks:create", "webhooks:delete"],
    default: false,
  },
  {
    id: "team_chat_bots",
    label: "Team Chat Bots",
    description: "Post bot messages to a Team Chat channel or send a bot direct message to a team member, and list Team Chat channels",
    icon: "message-circle",
    // team_chat:read (added 2026-09-09) powers the read-only list_team_chat_channels
    // tool; teamchat:write (deliberately no underscore) powers the bot-message-send
    // tools. Existing connected users need to reconnect once to pick up this scope.
    scopes: ["teamchat:write", "team_chat:read"],
    default: false,
  },
  {
    id: "agent_builder",
    label: "Agent Builder",
    description: "Build, test and (with your confirmation) publish Conversational Agents and their skills, and attach them to channels",
    icon: "bot",
    // automation:publish is needed to publish/activate an agent and to attach it
    // to a channel (bot activation rules). Publishing always needs an explicit
    // confirm from the user inside the tool call.
    scopes: ["automation:read", "automation:create", "automation:update", "automation:publish", "channels:read", "tags:read"],
    default: true,
  },
  {
    id: "knowledge_base_authoring",
    label: "Knowledge Base Authoring",
    description: "Add documents, FAQ entries and website crawls to your knowledge base and organise folders",
    icon: "book-open",
    scopes: ["knowledge_base:read", "knowledge_base:create", "knowledge_base:update"],
    default: true,
  },
  {
    id: "contact_data_model",
    label: "Contact Data Model",
    description: "Create custom contact fields, lists and tags that agents and flows use",
    icon: "database",
    scopes: ["custom_fields:read", "custom_fields:create", "custom_fields:update", "lists:read", "lists:create", "lists:update", "tags:read", "tags:create"],
    default: true,
  },
  {
    id: "flows",
    label: "Flows",
    description: "Design, validate, test and (with your confirmation) publish automation flows",
    icon: "workflow",
    scopes: ["flows:read", "flows:write", "flows:publish"],
    default: true,
  },
] as const;

/** Base scopes always requested (auth infrastructure) */
export const BASE_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

// ─── Server variants ─────────────────────────────────────────────

/**
 * "standard" is /mcp (Claude, ChatGPT, ...). "muse" is /mcp/muse, the
 * endpoint submitted to Meta's Muse connector platform. Muse policy 2.2
 * prohibits bulk messaging, so that variant has no campaign-sending tool and
 * never requests the campaign create/send scopes. The variant is decided by
 * the URL path (and, at /authorize, by the OAuth `resource` parameter), never
 * by anything the client sends in a request body.
 */
export type McpVariant = "standard" | "muse";

/** Tools that are not registered on the Muse variant. */
export const MUSE_EXCLUDED_TOOLS = ["create_and_send_campaign"] as const;

/** Scopes the Muse consent flow never requests (they only power campaign sending). */
export const MUSE_WITHHELD_SCOPES = ["campaigns:create", "campaigns:send"] as const;

/** Path of the Muse endpoint. */
export const MUSE_PATH = "/mcp/muse";

/**
 * Muse host verification token. Public by design: Muse fetches
 * /.well-known/muse-challenge/<token> and expects "muse-challenge=<token>".
 */
export const MUSE_CHALLENGE_TOKEN = "7089531ac69162730ee136875798cf0c3fb370d1780208c6f7a20c0814dfec59";

/** Plain-text reply for the Muse verification URL, or null for any other request. */
export function museChallengeResponse(method: string, pathname: string): Response | null {
  if (method !== "GET" && method !== "HEAD") return null;
  if (pathname !== `/.well-known/muse-challenge/${MUSE_CHALLENGE_TOKEN}`) return null;
  return new Response(method === "HEAD" ? null : `muse-challenge=${MUSE_CHALLENGE_TOKEN}`, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Skill groups as shown to / requested by a given variant. */
export function skillGroupsFor(variant: McpVariant = "standard") {
  if (variant === "standard") return SKILL_GROUPS;
  const withheld = MUSE_WITHHELD_SCOPES as readonly string[];
  return SKILL_GROUPS.map((g) =>
    g.id === "campaigns"
      ? {
          ...g,
          label: "Campaign status",
          description: "View messaging campaigns, their delivery statistics and your contact lists (read-only; sending campaigns is not available here)",
          scopes: g.scopes.filter((s) => !withheld.includes(s)),
        }
      : g
  );
}

/**
 * Detect the Muse flow from the OAuth `resource` parameter (RFC 8707). MCP
 * clients send the exact server URL they were given, so Muse sends
 * https://mcp.sendseven.com/mcp/muse. Fail-safe direction: anything else
 * (no resource, other path) is "standard", which only means the broader
 * default scope set is requested; the tool list at /mcp/muse is independent of this.
 */
export function variantFromResource(resource: string | string[] | undefined): McpVariant {
  const list = Array.isArray(resource) ? resource : resource ? [resource] : [];
  const isMuse = (r: string): boolean => {
    try {
      const p = new URL(r).pathname.replace(/\/+$/, "");
      return p === MUSE_PATH;
    } catch {
      return false;
    }
  };
  return list.length > 0 && list.every(isMuse) ? "muse" : "standard";
}

/** Path of the standard endpoint. */
export const MCP_PATH = "/mcp";

/** RFC 9728: metadata lives at the well-known prefix + the resource path. */
export const RESOURCE_METADATA_PREFIX = "/.well-known/oauth-protected-resource";

/** Endpoints that publish Protected Resource Metadata, and the variant each one serves. */
const RESOURCE_VARIANTS: Readonly<Record<string, McpVariant>> = { [MCP_PATH]: "standard", [MUSE_PATH]: "muse" };

/**
 * Protected Resource Metadata (RFC 9728) for /mcp and /mcp/muse, so clients
 * can discover our authorization server and register themselves. Each endpoint
 * has its own document because `resource` must equal the URL the client
 * connects to; the bare well-known path stays a 404 for the same reason.
 */
export function resourceMetadataResponse(method: string, url: URL): Response | null {
  if (method !== "GET" && method !== "HEAD") return null;
  if (!url.pathname.startsWith(RESOURCE_METADATA_PREFIX)) return null;
  const path = url.pathname.slice(RESOURCE_METADATA_PREFIX.length);
  if (!Object.hasOwn(RESOURCE_VARIANTS, path)) return null;
  const body = JSON.stringify({
    resource: `${url.origin}${path}`,
    authorization_servers: [url.origin],
    scopes_supported: scopesForSkills(SKILL_GROUPS.map((g) => g.id), RESOURCE_VARIANTS[path]),
    bearer_methods_supported: ["header"],
    resource_name: "SendSeven",
    resource_documentation: "https://docs.sendseven.com/docs/guides/mcp/mcp-server",
  });
  return new Response(method === "HEAD" ? null : body, {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}

/** Point 401s from an MCP endpoint at its metadata; every other response passes through. */
export function withResourceMetadata(url: URL, response: Response): Response {
  const path = url.pathname.replace(/\/+$/, "");
  if (response.status !== 401 || !Object.hasOwn(RESOURCE_VARIANTS, path)) return response;
  const headers = new Headers(response.headers);
  const challenge = headers.get("WWW-Authenticate") ?? 'Bearer realm="OAuth"';
  headers.set("WWW-Authenticate", `${challenge}, resource_metadata="${url.origin}${RESOURCE_METADATA_PREFIX}${path}"`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Compute OAuth scopes from selected skill group IDs */
export function scopesForSkills(skillIds: string[], variant: McpVariant = "standard"): string[] {
  const scopes = new Set<string>(BASE_SCOPES);
  for (const group of skillGroupsFor(variant)) {
    if (skillIds.includes(group.id)) {
      for (const scope of group.scopes) {
        scopes.add(scope);
      }
    }
  }
  return Array.from(scopes);
}

/** Rate limits by pricing plan */
export const RATE_LIMITS = {
  payg: { requestsPerMinute: 20, dailyLimit: 1000 },
  scale: { requestsPerMinute: 100, dailyLimit: 10000 },
  business: { requestsPerMinute: 500, dailyLimit: 50000 },
} as const;

/** MCP server metadata */
export const SERVER_INFO = {
  name: "sendseven-mcp",
  version: MCP_SERVER_VERSION,
  description: "SendSeven MCP Server - AI-native messaging API for multi-channel communication",
  vendor: "SendSeven GmbH",
  homepage: "https://sendseven.com",
} as const;
