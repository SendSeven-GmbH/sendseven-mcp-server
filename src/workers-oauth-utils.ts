/**
 * OAuth 2.1 Security Utilities for Cloudflare Workers
 *
 * Handles CSRF protection, state management, and session binding
 * for the OAuth authorization flow.
 *
 * Adapted from Cloudflare's MCP OAuth demo.
 */

import type { AuthRequest } from "@cloudflare/workers-oauth-provider";

export class OAuthError extends Error {
  constructor(
    public code: string,
    public description: string,
    public status: number = 400
  ) {
    super(description);
    this.name = "OAuthError";
  }

  toResponse(): Response {
    return new Response(
      JSON.stringify({ error: this.code, error_description: this.description }),
      { status: this.status, headers: { "Content-Type": "application/json" } }
    );
  }
}

/**
 * Generate a CSRF token and a Set-Cookie header.
 */
export function generateCSRFProtection(): {
  token: string;
  setCookie: string;
} {
  const token = crypto.randomUUID();
  const setCookie = `__Host-CSRF_TOKEN=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
  return { token, setCookie };
}

/**
 * Validate CSRF token from form data against cookie.
 */
export function validateCSRFToken(formData: FormData, request: Request): string {
  const formToken = formData.get("csrf_token");
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookieToken = parseCookie(cookieHeader, "__Host-CSRF_TOKEN");

  if (!formToken || !cookieToken || formToken !== cookieToken) {
    throw new OAuthError("invalid_request", "CSRF validation failed", 403);
  }

  return `__Host-CSRF_TOKEN=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

const STATE_TTL_SECONDS = 600;
const CONSENTED_STATE_PREFIX = "__Host-CONSENTED_STATE_";

interface StoredOAuthState {
  oauthReqInfo: AuthRequest;
  codeVerifier: string;
}

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC 7636 S256 challenge for a code_verifier. */
export async function pkceChallenge(codeVerifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  return base64Url(new Uint8Array(hash));
}

/**
 * Store OAuth request info plus an upstream PKCE verifier in KV. Returns the
 * state token and the S256 challenge to send to SendSeven.
 */
export async function createOAuthState(
  oauthReqInfo: AuthRequest,
  kv: KVNamespace
): Promise<{ stateToken: string; codeChallenge: string }> {
  const stateToken = crypto.randomUUID();
  const codeVerifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const record: StoredOAuthState = { oauthReqInfo, codeVerifier };
  await kv.put(`oauth_state:${stateToken}`, JSON.stringify(record), {
    expirationTtl: STATE_TTL_SECONDS,
  });
  return { stateToken, codeChallenge: await pkceChallenge(codeVerifier) };
}

/** SHA-256 hex digest of a state token. */
async function stateDigest(stateToken: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stateToken));
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** One cookie per state, so parallel flows in one browser don't clobber each other. */
function consentedStateCookieName(digest: string): string {
  return `${CONSENTED_STATE_PREFIX}${digest.slice(0, 16)}`;
}

/** Constant-time string comparison. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Bind state token to the browser that started the flow. Required at
 * /callback, so every redirect to the consent page must set this cookie.
 */
export async function bindStateToSession(
  stateToken: string
): Promise<{ setCookie: string }> {
  const digest = await stateDigest(stateToken);
  const setCookie = `${consentedStateCookieName(digest)}=${digest}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${STATE_TTL_SECONDS}`;
  return { setCookie };
}

/**
 * Validate OAuth state from callback: KV entry plus the required session
 * cookie. A failed binding check also deletes the state so it can't be
 * replayed from the browser that does hold the cookie.
 */
export async function validateOAuthState(
  request: Request,
  kv: KVNamespace
): Promise<{ oauthReqInfo: AuthRequest; codeVerifier: string; clearCookie: string }> {
  const url = new URL(request.url);
  const stateToken = url.searchParams.get("state");

  if (!stateToken) {
    throw new OAuthError("invalid_request", "Missing state parameter");
  }

  const stateKey = `oauth_state:${stateToken}`;
  const stored = await kv.get(stateKey);
  if (!stored) {
    throw new OAuthError("invalid_request", "Invalid or expired state");
  }

  const expectedDigest = await stateDigest(stateToken);
  const cookieName = consentedStateCookieName(expectedDigest);
  const sessionDigest = parseCookie(request.headers.get("Cookie") || "", cookieName);

  if (!sessionDigest) {
    await kv.delete(stateKey);
    throw new OAuthError("invalid_request", "Missing session binding");
  }

  if (!timingSafeEqualStr(sessionDigest, expectedDigest)) {
    await kv.delete(stateKey);
    throw new OAuthError("invalid_request", "State/session mismatch - possible CSRF");
  }

  await kv.delete(stateKey); // one-time use

  const record = parseStoredState(stored);
  if (!record) {
    throw new OAuthError("invalid_request", "Invalid or expired state");
  }
  const clearCookie = `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

  return { oauthReqInfo: record.oauthReqInfo, codeVerifier: record.codeVerifier, clearCookie };
}

function parseStoredState(stored: string): StoredOAuthState | null {
  try {
    const record = JSON.parse(stored) as Partial<StoredOAuthState>;
    if (!record?.oauthReqInfo || typeof record.codeVerifier !== "string") return null;
    return record as StoredOAuthState;
  } catch {
    return null;
  }
}

/** Read a pending OAuth state without consuming it; null if unknown or expired. */
export async function peekOAuthState(
  stateToken: string,
  kv: KVNamespace
): Promise<AuthRequest | null> {
  const stored = await kv.get(`oauth_state:${stateToken}`);
  return stored ? parseStoredState(stored)?.oauthReqInfo ?? null : null;
}

// ─── Signed approval-form state ──────────────────────────────────

const FORM_STATE_PURPOSE = "authorize_form";

/** HMAC-sign the approval form's oauthReqInfo so POST /authorize can trust it. */
export async function signFormState(oauthReqInfo: AuthRequest, key: string): Promise<string> {
  const payload = { p: FORM_STATE_PURPOSE, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS, oauthReqInfo };
  return signCookie(JSON.stringify(payload), key);
}

/** Verify a signed form state; null if unsigned, tampered, expired or malformed. */
export async function verifyFormState(encoded: string, key: string): Promise<AuthRequest | null> {
  try {
    const payload = JSON.parse(await verifySignedCookie(encoded, key)) as {
      p?: string;
      exp?: number;
      oauthReqInfo?: AuthRequest;
    };
    if (payload.p !== FORM_STATE_PURPOSE) return null;
    if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload.oauthReqInfo?.clientId ? payload.oauthReqInfo : null;
  } catch {
    return null;
  }
}

/**
 * Check if a client is already approved (skip approval dialog).
 */
export async function isClientApproved(
  request: Request,
  clientId: string,
  encryptionKey: string
): Promise<boolean> {
  const cookieHeader = request.headers.get("Cookie") || "";
  const approvedCookie = parseCookie(cookieHeader, "__Host-APPROVED_CLIENTS");
  if (!approvedCookie) return false;

  try {
    const data = await verifySignedCookie(approvedCookie, encryptionKey);
    const clients = JSON.parse(data) as string[];
    return clients.includes(clientId);
  } catch {
    return false;
  }
}

// ─── Known Redirect Hosts ────────────────────────────────────────
// Display-only ("Verified" badge vs. warning). Not a security boundary:
// never gate functionality on membership in this set.
const KNOWN_REDIRECT_HOSTS = new Set([
  "claude.ai",
  "claude.com",
  "chatgpt.com",
  "chat.openai.com",
  "muse.ai",
  "platform.muse.ai",
]);

// Local CLI/desktop clients use an ephemeral loopback port; any port counts as known.
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function isKnownRedirectHost(hostname: string): boolean {
  return isLoopbackHost(hostname) || KNOWN_REDIRECT_HOSTS.has(hostname.toLowerCase());
}

/**
 * Describe a redirect_uri for display: hostname (plus port for loopback) and
 * whether it is a known host. Falls back to the raw string if unparsable.
 */
export function describeRedirectDestination(redirectUri: string): { host: string; known: boolean } {
  try {
    const url = new URL(redirectUri);
    const loopback = isLoopbackHost(url.hostname);
    const host = loopback && url.port ? `${url.hostname}:${url.port}` : url.hostname;
    return { host, known: isKnownRedirectHost(url.hostname) };
  } catch {
    return { host: redirectUri, known: false };
  }
}

// ─── Registered-Client TTL (DCR spam control) ────────────────────

/**
 * Clear the registration-time TTL on a client once it completes the OAuth
 * flow (a `put` without `expirationTtl` replaces the TTL). Idempotent.
 */
export async function persistApprovedClient(clientId: string, kv: KVNamespace): Promise<void> {
  const key = `client:${clientId}`;
  const raw = await kv.get(key);
  if (!raw) return;
  await kv.put(key, raw);
}

/**
 * Add a client to the approved list.
 */
export async function addApprovedClient(
  request: Request,
  clientId: string,
  encryptionKey: string
): Promise<string> {
  let clients: string[] = [];

  const cookieHeader = request.headers.get("Cookie") || "";
  const approvedCookie = parseCookie(cookieHeader, "__Host-APPROVED_CLIENTS");

  if (approvedCookie) {
    try {
      const data = await verifySignedCookie(approvedCookie, encryptionKey);
      clients = JSON.parse(data) as string[];
    } catch {
      clients = [];
    }
  }

  if (!clients.includes(clientId)) {
    clients.push(clientId);
  }

  const signed = await signCookie(JSON.stringify(clients), encryptionKey);
  return `__Host-APPROVED_CLIENTS=${signed}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`;
}

// ─── Cookie Helpers ──────────────────────────────────────────────

function parseCookie(header: string, name: string): string | null {
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

async function signCookie(data: string, key: string): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  const sigHex = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return btoa(JSON.stringify({ d: data, s: sigHex }));
}

async function verifySignedCookie(cookie: string, key: string): Promise<string> {
  const { d: data, s: sigHex } = JSON.parse(atob(cookie)) as {
    d: string;
    s: string;
  };

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signature = new Uint8Array(
    sigHex.match(/.{2}/g)!.map((byte) => parseInt(byte, 16))
  );

  const valid = await crypto.subtle.verify(
    "HMAC",
    cryptoKey,
    signature,
    encoder.encode(data)
  );

  if (!valid) throw new Error("Invalid cookie signature");
  return data;
}
