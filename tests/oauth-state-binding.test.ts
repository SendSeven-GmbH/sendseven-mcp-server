/**
 * OAuth flow hardening: per-state browser binding, upstream PKCE, signed
 * approval-form state, anti-framing, and the consent-page client-info endpoint.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendSevenHandler } from "../src/auth-handler.js";
import {
  bindStateToSession,
  pkceChallenge,
  signFormState,
  timingSafeEqualStr,
} from "../src/workers-oauth-utils.js";

const BASE = "https://mcp.sendseven.com";
const STATE = "11111111-2222-4333-8444-555555555555";
const STATE_B = "99999999-2222-4333-8444-555555555555";
const CLIENT_ID = "client-abc";
const ATTACKER_REDIRECT = "https://evil.example/cb";
const VERIFIER = "v".repeat(43);
const KEY = "k".repeat(64);

function makeKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    delete: vi.fn(async (k: string) => {
      store.delete(k);
    }),
  };
}

function reqInfo(redirectUri = ATTACKER_REDIRECT, responseType = "code") {
  return { responseType, clientId: CLIENT_ID, redirectUri, scope: ["mcp"], state: "client-state" };
}

function makeEnv(opts: { redirectUri?: string; clientName?: string; registered?: string[]; responseType?: string } = {}) {
  const redirectUri = opts.redirectUri ?? ATTACKER_REDIRECT;
  const info = reqInfo(redirectUri, opts.responseType);
  const record = (r: unknown) => JSON.stringify({ oauthReqInfo: r, codeVerifier: VERIFIER });
  const kv = makeKv({
    [`oauth_state:${STATE}`]: record(info),
    [`oauth_state:${STATE_B}`]: record(info),
  });
  const completeAuthorization = vi.fn(async () => ({ redirectTo: `${redirectUri}?code=mcp-code` }));
  const lookupClient = vi.fn(async (id: string) =>
    id === CLIENT_ID
      ? { clientId: CLIENT_ID, clientName: opts.clientName ?? "Evil Client", redirectUris: opts.registered ?? [redirectUri] }
      : null
  );
  const parseAuthRequest = vi.fn(async () => info);
  const env = {
    SENDSEVEN_API_URL: "https://api.sendseven.com/api/v1",
    SENDSEVEN_AUTH_URL: "https://api.sendseven.com/api/v1/oauth-apps",
    SENDSEVEN_CONSENT_URL: "https://app.sendseven.com/oauth/consent",
    SENDSEVEN_OAUTH_CLIENT_ID: "s7-mcp",
    SENDSEVEN_OAUTH_CLIENT_SECRET: "secret",
    COOKIE_ENCRYPTION_KEY: KEY,
    OAUTH_KV: kv,
    OAUTH_PROVIDER: { completeAuthorization, lookupClient, parseAuthRequest },
  };
  return { env, kv, completeAuthorization };
}

async function bindingCookie(state: string): Promise<{ name: string; pair: string }> {
  const { setCookie } = await bindStateToSession(state);
  const pair = setCookie.split(";")[0];
  return { name: pair.split("=")[0], pair };
}

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

async function callback(env: unknown, cookie?: string, state = STATE) {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  return SendSevenHandler.fetch(
    new Request(`${BASE}/callback?code=victim-code&state=${state}`, { headers }),
    env as never
  );
}

async function postAuthorize(env: unknown, state: string) {
  const form = new URLSearchParams({ csrf_token: "csrf1", state });
  form.append("skills", "conversations");
  return SendSevenHandler.fetch(
    new Request(`${BASE}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: "__Host-CSRF_TOKEN=csrf1" },
      body: form.toString(),
    }),
    env as never
  );
}

describe("/callback session binding", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          access_token: fakeJwt({ sub: "u1", tenant_id: "t1", email: "a@b.c", exp: 9999999999 }),
          refresh_token: "r",
          expires_in: 3600,
          scope: "conversations:read",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  async function expectRejected(res: Response, kv: ReturnType<typeof makeKv>, description: RegExp, completeAuthorization: unknown) {
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; error_description: string };
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toMatch(description);
    expect(completeAuthorization).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(kv.store.has(`oauth_state:${STATE}`)).toBe(false);
  }

  it("rejects a callback with no binding cookie and burns the state", async () => {
    const { env, kv, completeAuthorization } = makeEnv();
    await expectRejected(await callback(env), kv, /^Missing session binding$/, completeAuthorization);
  });

  it("rejects a callback that only carries another state's binding", async () => {
    const { env, kv, completeAuthorization } = makeEnv();
    const other = await bindingCookie(STATE_B);
    await expectRejected(await callback(env, other.pair), kv, /^Missing session binding$/, completeAuthorization);
  });

  it("rejects a binding cookie with the right name but wrong value", async () => {
    const { env, kv, completeAuthorization } = makeEnv();
    const { name } = await bindingCookie(STATE);
    await expectRejected(await callback(env, `${name}=${"0".repeat(64)}`), kv, /mismatch/, completeAuthorization);
  });

  it("treats a malformed (undecodable) cookie as missing, not a 500", async () => {
    const { env, kv, completeAuthorization } = makeEnv();
    const { name } = await bindingCookie(STATE);
    await expectRejected(await callback(env, `${name}=%E0%A4%A`), kv, /^Missing session binding$/, completeAuthorization);
  });

  it("completes with a matching cookie, sends the PKCE verifier and clears only that state's cookie", async () => {
    const { env, kv, completeAuthorization } = makeEnv();
    const a = await bindingCookie(STATE);
    const b = await bindingCookie(STATE_B);
    expect(a.name).not.toBe(b.name);

    const res = await callback(env, `other=1; ${b.pair}; ${a.pair}`);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${ATTACKER_REDIRECT}?code=mcp-code`);
    expect(res.headers.get("Set-Cookie")).toBe(`${a.name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    expect(completeAuthorization).toHaveBeenCalledTimes(1);
    expect(kv.store.has(`oauth_state:${STATE}`)).toBe(false);
    expect(kv.store.has(`oauth_state:${STATE_B}`)).toBe(true); // parallel flow untouched

    const tokenBody = new URLSearchParams(String((fetchSpy.mock.calls[0][1] as RequestInit).body));
    expect(tokenBody.get("code_verifier")).toBe(VERIFIER);
  });
});

describe("GET /authorize", () => {
  it("sends anti-framing headers on the approval page and signs the form state", async () => {
    const { env } = makeEnv();
    const res = await SendSevenHandler.fetch(new Request(`${BASE}/authorize?client_id=${CLIENT_ID}`), env as never);

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    const html = await res.text();
    const state = html.match(/name="state" value="([^"]+)"/)![1];
    const outer = JSON.parse(atob(state)) as { d: string; s: string };
    expect(outer.s).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a non-code response_type", async () => {
    const { env } = makeEnv({ responseType: "token" });
    const res = await SendSevenHandler.fetch(new Request(`${BASE}/authorize?client_id=${CLIENT_ID}`), env as never);
    expect(res.status).toBe(400);
  });
});

describe("POST /authorize", () => {
  it("redirects with both cookies and an S256 challenge matching the stored verifier", async () => {
    const { env, kv } = makeEnv();
    const res = await postAuthorize(env, await signFormState(reqInfo() as never, KEY));

    expect(res.status).toBe(302);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("__Host-APPROVED_CLIENTS="))).toBe(true);
    expect(cookies.some((c) => /^__Host-CONSENTED_STATE_[0-9a-f]{16}=[0-9a-f]{64};.*Max-Age=600/.test(c))).toBe(true);

    const location = new URL(res.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe("https://app.sendseven.com/oauth/consent");
    const state = location.searchParams.get("state")!;
    const stored = JSON.parse(kv.store.get(`oauth_state:${state}`)!) as { codeVerifier: string };
    expect(stored.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("code_challenge")).toBe(await pkceChallenge(stored.codeVerifier));
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("rejects unsigned form state", async () => {
    const { env } = makeEnv();
    const res = await postAuthorize(env, btoa(JSON.stringify({ oauthReqInfo: reqInfo() })));
    expect(res.status).toBe(400);
  });

  it("rejects tampered form state", async () => {
    const { env } = makeEnv();
    const signed = JSON.parse(atob(await signFormState(reqInfo() as never, KEY))) as { d: string; s: string };
    const tampered = btoa(JSON.stringify({ d: signed.d.replace(ATTACKER_REDIRECT, "https://claude.ai/cb"), s: signed.s }));
    const res = await postAuthorize(env, tampered);
    expect(res.status).toBe(400);
  });

  it("rejects form state signed with another key", async () => {
    const { env } = makeEnv();
    const res = await postAuthorize(env, await signFormState(reqInfo() as never, "other-key"));
    expect(res.status).toBe(400);
  });

  it("rejects a signed non-code response_type", async () => {
    const { env } = makeEnv();
    const res = await postAuthorize(env, await signFormState(reqInfo(ATTACKER_REDIRECT, "token") as never, KEY));
    expect(res.status).toBe(400);
  });
});

describe("GET /authorize/client-info", () => {
  async function clientInfo(env: unknown, state: string, origin?: string) {
    const headers: Record<string, string> = {};
    if (origin) headers.Origin = origin;
    return SendSevenHandler.fetch(
      new Request(`${BASE}/authorize/client-info?state=${encodeURIComponent(state)}`, { headers }),
      env as never
    );
  }

  it("returns client name, redirect host and verified=false for an unknown host, without consuming state", async () => {
    const { env, kv } = makeEnv();
    const res = await clientInfo(env, STATE, "https://app.sendseven.com");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ client_name: "Evil Client", redirect_host: "evil.example", verified: false });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.sendseven.com");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(kv.delete).not.toHaveBeenCalled();
    expect(kv.store.has(`oauth_state:${STATE}`)).toBe(true);
  });

  it("marks known hosts as verified", async () => {
    const { env } = makeEnv({ redirectUri: "https://claude.ai/api/mcp/auth_callback", clientName: "Claude" });
    const res = await clientInfo(env, STATE);
    expect(await res.json()).toEqual({ client_name: "Claude", redirect_host: "claude.ai", verified: true });
  });

  it("shows loopback port and marks loopback verified", async () => {
    const { env } = makeEnv({ redirectUri: "http://localhost:33418/callback", clientName: "Claude Code" });
    const res = await clientInfo(env, STATE);
    expect(await res.json()).toEqual({ client_name: "Claude Code", redirect_host: "localhost:33418", verified: true });
  });

  it("truncates long client names to 100 characters", async () => {
    const { env } = makeEnv({ clientName: "A".repeat(500) });
    const res = await clientInfo(env, STATE);
    const body = (await res.json()) as { client_name: string };
    expect(Array.from(body.client_name).length).toBe(100);
  });

  it("does not grant CORS to other origins", async () => {
    const { env } = makeEnv();
    const res = await clientInfo(env, STATE, "https://evil.example");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("404s for unknown, expired or malformed state", async () => {
    const { env } = makeEnv();
    for (const s of ["22222222-2222-4333-8444-555555555555", "not-a-uuid", ""]) {
      const res = await clientInfo(env, s);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("404s when the state's redirect_uri is not registered for the client", async () => {
    const { env } = makeEnv({ redirectUri: "https://claude.ai/api/mcp/auth_callback", registered: [ATTACKER_REDIRECT] });
    const res = await clientInfo(env, STATE);
    expect(res.status).toBe(404);
  });

  it("answers CORS preflight for the consent origin", async () => {
    const { env } = makeEnv();
    const res = await SendSevenHandler.fetch(
      new Request(`${BASE}/authorize/client-info?state=${STATE}`, {
        method: "OPTIONS",
        headers: { Origin: "https://app.sendseven.com", "Access-Control-Request-Method": "GET" },
      }),
      env as never
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.sendseven.com");
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET");
  });
});

describe("helpers", () => {
  it("timingSafeEqualStr compares strings", () => {
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
    expect(timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
    expect(timingSafeEqualStr("", "")).toBe(true);
  });

  it("pkceChallenge is unpadded base64url(sha256(verifier)), as the backend verifies it", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mJ0kPB2-6HPyqq-ksjZ5FwiyWs3IWY")).toBe(
      "s7u-nUftF5QFDaQp3uZI482Hzvg7W-NWdhJiBixOuNU"
    );
  });
});
