/**
 * SendSeven OAuth Handler
 *
 * Hono-based handler for the OAuth 2.0 Authorization Code + PKCE flow
 * with SendSeven as the upstream OAuth provider.
 *
 * Flow:
 * 1. MCP client initiates OAuth with our server
 * 2. /authorize → redirect to SendSeven consent screen
 * 3. User approves on SendSeven
 * 4. /callback → exchange code for tokens, extract user info
 * 5. OAuthProvider issues its own tokens to the MCP client
 */

import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import type { Env, Props } from "./config.js";
import { SKILL_GROUPS, scopesForSkills, skillGroupsFor, variantFromResource, type McpVariant } from "./config.js";
import {
  addApprovedClient,
  bindStateToSession,
  createOAuthState,
  describeRedirectDestination,
  generateCSRFProtection,
  isClientApproved,
  OAuthError,
  peekOAuthState,
  persistApprovedClient,
  signFormState,
  validateCSRFToken,
  validateOAuthState,
  verifyFormState,
} from "./workers-oauth-utils.js";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

// ─── Authorization Endpoint ─────────────────────────────────────

app.get("/authorize", async (c) => {
  try {
    // Unknown client / bad redirect_uri must not redirect (RFC 6749 §4.1.2.1): return 400.
    let oauthReqInfo;
    try {
      oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
    } catch (parseError: unknown) {
      const msg = parseError instanceof Error ? parseError.message : "Invalid authorization request";
      console.error("authorize: parseAuthRequest failed:", msg);
      return c.text(
        `Invalid authorization request: ${msg}\n\n` +
          "If you configured this connection with a fixed client_id, remove it " +
          "and let the client register automatically (this server supports " +
          "OAuth Dynamic Client Registration).",
        400
      );
    }

    const { clientId } = oauthReqInfo;

    if (!clientId) {
      return c.text("Invalid request", 400);
    }
    if (oauthReqInfo.responseType !== "code") {
      return c.text("Unsupported response_type: only \"code\" is allowed", 400);
    }

    // Already approved: skip the dialog and use the default skills
    if (await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)) {
      const pending = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
      const { setCookie: sessionCookie } = await bindStateToSession(pending.stateToken);
      const defaultScopes = scopesForSkills(SKILL_GROUPS.filter(g => g.default).map(g => g.id), variantFromResource(oauthReqInfo.resource));
      const headers = new Headers();
      headers.append("Set-Cookie", sessionCookie);
      return redirectToSendSeven(c.req.raw, pending, c.env, headers, defaultScopes);
    }

    const { token: csrfToken, setCookie } = generateCSRFProtection();
    const client = await c.env.OAUTH_PROVIDER.lookupClient(clientId);

    const clientRecord = client as Record<string, unknown> | null;
    const clientName = String(clientRecord?.clientName ?? clientRecord?.name ?? "AI Assistant");
    const redirectDestination = describeRedirectDestination(oauthReqInfo.redirectUri);

    return renderApprovalPage(c.req.raw, {
      csrfToken,
      clientName,
      redirectDestination,
      setCookie,
      encodedState: await signFormState(oauthReqInfo, c.env.COOKIE_ENCRYPTION_KEY),
      variant: variantFromResource(oauthReqInfo.resource),
    });
  } catch (error: unknown) {
    if (error instanceof OAuthError) return error.toResponse();
    const msg = error instanceof Error ? error.message : "Unknown error";
    console.error("authorize (GET) failed:", msg);
    return c.text(`Internal server error: ${msg}`, 500);
  }
});

app.post("/authorize", async (c) => {
  try {
    const formData = await c.req.raw.formData();
    validateCSRFToken(formData, c.req.raw);

    const encodedState = formData.get("state");
    if (!encodedState || typeof encodedState !== "string") {
      return c.text("Missing state in form data", 400);
    }

    const oauthReqInfo = await verifyFormState(encodedState, c.env.COOKIE_ENCRYPTION_KEY);
    if (!oauthReqInfo) {
      return c.text("Invalid state data", 400);
    }
    if (oauthReqInfo.responseType !== "code") {
      return c.text("Unsupported response_type: only \"code\" is allowed", 400);
    }

    const selectedSkills = formData.getAll("skills").map(String);
    const computedScopes = scopesForSkills(selectedSkills, variantFromResource(oauthReqInfo.resource));

    const approvedCookie = await addApprovedClient(
      c.req.raw,
      oauthReqInfo.clientId,
      c.env.COOKIE_ENCRYPTION_KEY
    );

    const pending = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
    const { setCookie: sessionCookie } = await bindStateToSession(pending.stateToken);

    // Keep as Headers: a plain object would collapse the two Set-Cookie entries.
    const headers = new Headers();
    headers.append("Set-Cookie", approvedCookie);
    headers.append("Set-Cookie", sessionCookie);

    return redirectToSendSeven(c.req.raw, pending, c.env, headers, computedScopes);
  } catch (error: unknown) {
    if (error instanceof OAuthError) return error.toResponse();
    const msg = error instanceof Error ? error.message : "Unknown error";
    return c.text(`Internal server error: ${msg}`, 500);
  }
});

// ─── Consent-page client info ───────────────────────────────────
// Lets the SendSeven consent page show which MCP client a pending state
// belongs to. Read-only: the state is not consumed.

const CLIENT_INFO_MAX_NAME = 100;
const STATE_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function consentOrigins(env: Env): Set<string> {
  const origins = new Set<string>();
  try {
    origins.add(new URL(env.SENDSEVEN_CONSENT_URL).origin);
  } catch {
  }
  return origins;
}

function clientInfoHeaders(request: Request, env: Env): Headers {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Vary: "Origin",
  });
  const origin = request.headers.get("Origin");
  if (origin && consentOrigins(env).has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET");
    headers.set("Access-Control-Max-Age", "600");
  }
  return headers;
}

function truncateClientName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > CLIENT_INFO_MAX_NAME ? chars.slice(0, CLIENT_INFO_MAX_NAME - 1).join("") + "\u2026" : clean;
}

app.options("/authorize/client-info", (c) => {
  return new Response(null, { status: 204, headers: clientInfoHeaders(c.req.raw, c.env) });
});

app.get("/authorize/client-info", async (c) => {
  const headers = clientInfoHeaders(c.req.raw, c.env);
  const notFound = () =>
    new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });

  try {
    const state = c.req.query("state") || "";
    if (!STATE_TOKEN_RE.test(state)) return notFound();

    const oauthReqInfo = await peekOAuthState(state, c.env.OAUTH_KV);
    if (!oauthReqInfo?.clientId || !oauthReqInfo.redirectUri) return notFound();

    const client = (await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId)) as
      | (Record<string, unknown> & { redirectUris?: string[] })
      | null;
    if (!client) return notFound();

    // State comes from the POST /authorize form, so only trust registered redirect URIs.
    if (!Array.isArray(client.redirectUris) || !client.redirectUris.includes(oauthReqInfo.redirectUri)) {
      return notFound();
    }

    const clientName = truncateClientName(String(client.clientName ?? client.name ?? "AI Assistant")) || "AI Assistant";
    const destination = describeRedirectDestination(oauthReqInfo.redirectUri);

    return new Response(
      JSON.stringify({
        client_name: clientName,
        redirect_host: destination.host,
        verified: destination.known,
      }),
      { status: 200, headers }
    );
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    console.error("authorize/client-info failed:", msg);
    return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers });
  }
});

// ─── OAuth Callback ─────────────────────────────────────────────

app.get("/callback", async (c) => {
  let oauthReqInfo: AuthRequest;
  let clearCookie: string;
  let codeVerifier: string;

  try {
    const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
    oauthReqInfo = result.oauthReqInfo;
    clearCookie = result.clearCookie;
    codeVerifier = result.codeVerifier;
  } catch (error: unknown) {
    if (error instanceof OAuthError) return error.toResponse();
    return c.text("Internal server error", 500);
  }

  if (!oauthReqInfo.clientId) {
    return c.text("Invalid OAuth request data", 400);
  }

  const errorParam = c.req.query("error");
  if (errorParam) {
    const errorDesc = c.req.query("error_description") || errorParam;
    return c.text(`Authorization denied: ${errorDesc}`, 400);
  }

  const code = c.req.query("code");
  if (!code) {
    return c.text("Missing authorization code", 400);
  }

  const authUrl = c.env.SENDSEVEN_AUTH_URL.replace(/\/+$/, "");
  const callbackUrl = new URL("/callback", c.req.url).href;

  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: c.env.SENDSEVEN_OAUTH_CLIENT_ID,
    client_secret: c.env.SENDSEVEN_OAUTH_CLIENT_SECRET,
    redirect_uri: callbackUrl,
    code_verifier: codeVerifier,
  });

  const tokenResponse = await fetch(`${authUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenBody.toString(),
  });

  if (!tokenResponse.ok) {
    const errText = await tokenResponse.text();
    console.error("Token exchange failed:", tokenResponse.status, errText);
    return c.text("Authentication failed: token exchange error", 500);
  }

  const tokens = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope: string;
    id_token?: string;
  };

  const claims = decodeJwtPayload(tokens.access_token);
  const userId = (claims.sub as string) || "";
  const tenantId = (claims.tenant_id as string) || "";
  const email = (claims.email as string) || "";
  const scopes = (tokens.scope || "").split(" ").filter(Boolean);

  const tokenExpiresAt = typeof claims.exp === "number"
    ? claims.exp
    : Math.floor(Date.now() / 1000) + (tokens.expires_in || 3600);

  // Client completed a real flow: drop the registration-spam TTL.
  await persistApprovedClient(oauthReqInfo.clientId, c.env.OAUTH_KV);

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId,
    metadata: {
      label: email || userId,
    },
    scope: oauthReqInfo.scope,
    props: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiresAt,
      tenantId,
      userId,
      email,
      scopes,
    } as Props,
  });

  const headers = new Headers({ Location: redirectTo });
  if (clearCookie) {
    headers.set("Set-Cookie", clearCookie);
  }

  return new Response(null, { status: 302, headers });
});

// ─── Helpers ────────────────────────────────────────────────────

/** Redirect to SendSeven's frontend consent page (SENDSEVEN_CONSENT_URL). */
function redirectToSendSeven(
  request: Request,
  pending: { stateToken: string; codeChallenge: string },
  workerEnv: Env,
  headers: Headers = new Headers(),
  scopes?: string[]
): Response {
  const consentUrl = workerEnv.SENDSEVEN_CONSENT_URL.replace(/\/+$/, "");
  const callbackUrl = new URL("/callback", request.url).href;

  const url = new URL(consentUrl);
  url.searchParams.set("client_id", workerEnv.SENDSEVEN_OAUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", (scopes || scopesForSkills(SKILL_GROUPS.filter(g => g.default).map(g => g.id))).join(" "));
  url.searchParams.set("state", pending.stateToken);
  url.searchParams.set("code_challenge", pending.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  const out = new Headers(headers);
  out.set("Location", url.toString());
  return new Response(null, { status: 302, headers: out });
}

/**
 * Decode JWT payload without verification (server-side only).
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return {};
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * SVG icons matching Lucide icon set (same as the consent screen uses).
 * Each returns a 20x20 SVG string.
 */
const SVG_ICONS: Record<string, string> = {
  "message-square": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  "send": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
  "mail": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
  "users": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  "megaphone": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 11 18-5v12L3 13v-2z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg>',
  "book-open": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>',
  "bar-chart-2": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
  "bot": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>',
  "database": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>',
  "workflow": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/></svg>',
  "webhook": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2"/><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06"/><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8"/></svg>',
};

/**
 * Render an interactive skill picker for first-time connections.
 * Visual style matches the SendSeven OAuth consent screen (OAuthConsent.tsx).
 */
function renderApprovalPage(
  _request: Request,
  opts: {
    csrfToken: string;
    clientName: string;
    redirectDestination: { host: string; known: boolean };
    setCookie: string;
    encodedState: string;
    variant: McpVariant;
  }
): Response {

  const skillCheckboxes = skillGroupsFor(opts.variant).map((group) => `
    <label class="skill-row${group.default ? " checked" : ""}">
      <input type="checkbox" name="skills" value="${group.id}" ${group.default ? "checked" : ""}>
      <span class="skill-icon">${SVG_ICONS[group.icon] || ""}</span>
      <div class="skill-info">
        <span class="skill-label">${sanitize(group.label)}</span>
        <span class="skill-desc">${sanitize(group.description)}</span>
      </div>
      <span class="checkbox"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>
    </label>
  `).join("\n");

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect to SendSeven</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; margin: 0; padding: 1rem;
      background: linear-gradient(135deg, #eff6ff 0%, #e0e7ff 100%);
    }
    .card {
      background: white; border-radius: 12px;
      max-width: 460px; width: 100%;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1), 0 4px 20px rgba(0,0,0,0.06);
      overflow: hidden;
    }
    .card-header {
      padding: 1.5rem 1.5rem 0;
      text-align: center;
    }
    .logo {
      width: 48px; height: 48px; margin: 0 auto 1rem;
      background: #E63946; border-radius: 10px;
      display: flex; align-items: center; justify-content: center;
    }
    .logo svg { color: white; }
    .card-title {
      font-size: 1.125rem; font-weight: 600; color: #0f172a;
      margin: 0 0 0.375rem;
    }
    .card-subtitle {
      font-size: 0.875rem; color: #64748b; line-height: 1.4;
      margin: 0 0 1.25rem;
    }
    .card-subtitle strong { color: #0f172a; }
    .badge {
      display: inline-block; font-size: 0.625rem; font-weight: 700;
      padding: 0.125rem 0.4375rem; border-radius: 999px; margin-left: 0.375rem;
      vertical-align: middle; text-transform: uppercase; letter-spacing: 0.03em;
    }
    .badge-verified { background: #dcfce7; color: #15803d; }
    .badge-unverified { background: #fef3c7; color: #92400e; }
    .redirect-note {
      font-size: 0.75rem; color: #64748b; line-height: 1.4;
      margin: 0 0 1.25rem;
    }
    .redirect-note strong { color: #0f172a; }
    .warning-box {
      display: flex; gap: 0.5rem; align-items: flex-start; text-align: left;
      background: #fef2f2; border: 1px solid #fecaca; color: #991b1b;
      border-radius: 8px; padding: 0.625rem 0.75rem; font-size: 0.75rem;
      line-height: 1.4; margin: 0 0 1.25rem;
    }
    .warning-box svg { flex-shrink: 0; margin-top: 0.0625rem; }
    .card-body { padding: 0 1.5rem 1.5rem; }
    .separator {
      height: 1px; background: #e2e8f0; margin: 0 0 1rem;
    }
    .section-label {
      font-size: 0.75rem; font-weight: 500; color: #64748b;
      text-transform: uppercase; letter-spacing: 0.05em;
      margin: 0 0 0.625rem;
    }
    .skills { display: flex; flex-direction: column; gap: 0.375rem; margin-bottom: 1rem; }
    .skill-row {
      display: flex; align-items: center; gap: 0.625rem;
      padding: 0.625rem 0.75rem; border: 1px solid #e2e8f0;
      border-radius: 8px; cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
      user-select: none;
    }
    .skill-row:hover { border-color: #94a3b8; }
    .skill-row.checked { border-color: #3B82F6; background: #f8fafc; }
    .skill-row input { display: none; }
    .skill-icon {
      flex-shrink: 0; width: 2rem; height: 2rem;
      display: flex; align-items: center; justify-content: center;
      color: #64748b; border-radius: 6px; background: #f1f5f9;
    }
    .skill-row.checked .skill-icon { color: #3B82F6; background: #eff6ff; }
    .skill-info { flex: 1; min-width: 0; }
    .skill-label {
      display: block; font-size: 0.8125rem; font-weight: 500; color: #0f172a;
    }
    .skill-desc {
      display: block; font-size: 0.6875rem; color: #94a3b8;
      line-height: 1.3; margin-top: 0.0625rem;
    }
    .checkbox {
      width: 1.125rem; height: 1.125rem; flex-shrink: 0;
      border: 1.5px solid #cbd5e1; border-radius: 4px;
      display: flex; align-items: center; justify-content: center;
      transition: all 0.15s; color: transparent;
    }
    .skill-row.checked .checkbox {
      background: #3B82F6; border-color: #3B82F6; color: white;
    }
    .error-msg {
      color: #dc2626; font-size: 0.75rem; margin: 0.375rem 0 0;
      display: none;
    }
    .btn-primary {
      display: flex; align-items: center; justify-content: center; gap: 0.375rem;
      background: #3B82F6; color: white; border: none;
      padding: 0.625rem 1.5rem; border-radius: 8px;
      font-size: 0.875rem; font-weight: 500;
      cursor: pointer; width: 100%; transition: background 0.15s;
    }
    .btn-primary:hover { background: #2563eb; }
    .btn-primary:disabled { background: #93c5fd; cursor: not-allowed; }
    .btn-outline {
      display: flex; align-items: center; justify-content: center; gap: 0.375rem;
      background: transparent; color: #64748b;
      border: 1px solid #e2e8f0;
      padding: 0.5rem 1.5rem; border-radius: 8px;
      font-size: 0.8125rem; cursor: pointer;
      width: 100%; margin-top: 0.5rem; transition: background 0.15s;
    }
    .btn-outline:hover { background: #f8fafc; }
    .footer-note {
      text-align: center; margin-top: 0.75rem;
      font-size: 0.6875rem; color: #94a3b8; line-height: 1.4;
    }
    .footer-note a { color: #64748b; text-decoration: none; }
    .footer-note a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <div class="card-header">
      <div class="logo">
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>
      </div>
      <h1 class="card-title">Connect to SendSeven</h1>
      <p class="card-subtitle">
        <strong>${sanitize(opts.clientName)}</strong><span class="badge ${opts.redirectDestination.known ? "badge-verified" : "badge-unverified"}">${opts.redirectDestination.known ? "Verified" : "Unverified"}</span>
        is requesting access to your SendSeven account.
      </p>
    </div>
    <div class="card-body">
      <p class="redirect-note">After approval you'll be redirected to <strong>${sanitize(opts.redirectDestination.host)}</strong>.</p>
      ${opts.redirectDestination.known ? "" : `<div class="warning-box">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
        <span>This app is not a recognized SendSeven client. Only approve if you started this connection yourself and trust this destination.</span>
      </div>`}
      <div class="separator"></div>
      <div class="section-label">Select capabilities</div>
      <form method="POST" action="/authorize" id="approveForm">
        <input type="hidden" name="csrf_token" value="${opts.csrfToken}">
        <input type="hidden" name="state" value="${sanitize(opts.encodedState)}">
        <div class="skills">${skillCheckboxes}</div>
        <p class="error-msg" id="errorMsg">Please select at least one capability.</p>
        <button type="submit" class="btn-primary" id="connectBtn">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          <span id="connectText">Authorize</span>
        </button>
      </form>
      <button class="btn-outline" onclick="window.close()">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        Deny
      </button>
      <p class="footer-note">
        You can revoke access at any time from your <a href="https://app.sendseven.com/settings" target="_blank">account settings</a>.
      </p>
    </div>
  </div>
  <script>
    document.querySelectorAll('.skill-row').forEach(function(row) {
      row.addEventListener('click', function(e) {
        if (e.target.tagName === 'A') return;
        var cb = row.querySelector('input[type=checkbox]');
        cb.checked = !cb.checked;
        row.classList.toggle('checked', cb.checked);
        updateBtn();
      });
    });
    function updateBtn() {
      var n = document.querySelectorAll('input[name=skills]:checked').length;
      document.getElementById('connectBtn').disabled = n === 0;
      document.getElementById('errorMsg').style.display = n === 0 ? 'block' : 'none';
      document.getElementById('connectText').textContent = n > 0 ? 'Authorize (' + n + ')' : 'Authorize';
    }
    document.getElementById('approveForm').addEventListener('submit', function(e) {
      if (document.querySelectorAll('input[name=skills]:checked').length === 0) {
        e.preventDefault(); updateBtn();
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html",
      "Set-Cookie": opts.setCookie,
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}

function sanitize(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export { app as SendSevenHandler };
