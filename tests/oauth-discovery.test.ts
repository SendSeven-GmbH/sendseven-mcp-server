import { describe, expect, it } from "vitest";
import { resourceMetadataResponse, withResourceMetadata } from "../src/config.js";

const ORIGIN = "https://mcp.sendseven.com";
const PREFIX = `${ORIGIN}/.well-known/oauth-protected-resource`;
const CAMPAIGN_SEND = ["campaigns:create", "campaigns:send"];
const unauthorized = () =>
  new Response("{}", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="OAuth", error="invalid_token"' } });

async function metadata(path: string) {
  const res = resourceMetadataResponse("GET", new URL(PREFIX + path))!;
  expect(res.status).toBe(200);
  return (await res.json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
}

describe("OAuth protected resource metadata", () => {
  it.each(["/mcp", "/mcp/muse"])("names %s as the resource and points at our authorization server", async (path) => {
    const body = await metadata(path);
    expect(body.resource).toBe(ORIGIN + path);
    expect(body.authorization_servers).toEqual([ORIGIN]);
    expect(body.scopes_supported).toContain("conversations:read");
  });

  it("lists campaign sending scopes for /mcp but not for /mcp/muse", async () => {
    expect((await metadata("/mcp")).scopes_supported).toEqual(expect.arrayContaining(CAMPAIGN_SEND));
    const muse = (await metadata("/mcp/muse")).scopes_supported;
    for (const scope of CAMPAIGN_SEND) expect(muse).not.toContain(scope);
  });

  it("is a 404 candidate for the host root and unknown paths", () => {
    for (const p of ["", "/", "/mcp/other", "/constructor"]) {
      expect(resourceMetadataResponse("GET", new URL(PREFIX + p))).toBeNull();
    }
  });

  it.each(["/mcp", "/mcp/muse"])("links each 401 of %s to its own metadata", (path) => {
    const res = withResourceMetadata(new URL(ORIGIN + path), unauthorized());
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${PREFIX}${path}"`);
  });

  it("leaves successful and non-MCP responses untouched", () => {
    const ok = new Response("ok");
    expect(withResourceMetadata(new URL(`${ORIGIN}/mcp`), ok)).toBe(ok);
    const token = unauthorized();
    expect(withResourceMetadata(new URL(`${ORIGIN}/token`), token)).toBe(token);
  });
});
