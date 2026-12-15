import { describe, expect, it } from "vitest";
import { museResourceMetadataResponse, withMuseResourceMetadata } from "../src/config.js";

const ORIGIN = "https://mcp.sendseven.com";
const META = `${ORIGIN}/.well-known/oauth-protected-resource/mcp/muse`;
const unauthorized = () =>
  new Response("{}", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="OAuth", error="invalid_token"' } });

describe("Muse OAuth discovery", () => {
  it("describes the Muse resource without campaign sending scopes", async () => {
    const res = museResourceMetadataResponse("GET", new URL(META))!;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    expect(body.resource).toBe(`${ORIGIN}/mcp/muse`);
    expect(body.authorization_servers).toEqual([ORIGIN]);
    expect(body.scopes_supported).toContain("conversations:read");
    expect(body.scopes_supported).not.toContain("campaigns:create");
    expect(body.scopes_supported).not.toContain("campaigns:send");
  });

  it("is not served for /mcp or the host root", () => {
    for (const p of ["", "/mcp"]) {
      expect(museResourceMetadataResponse("GET", new URL(`${ORIGIN}/.well-known/oauth-protected-resource${p}`))).toBeNull();
    }
  });

  it("adds resource_metadata to 401s of /mcp/muse only", () => {
    const muse = withMuseResourceMetadata(new URL(`${ORIGIN}/mcp/muse`), unauthorized());
    expect(muse.status).toBe(401);
    expect(muse.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${META}"`);
    const standard = unauthorized();
    expect(withMuseResourceMetadata(new URL(`${ORIGIN}/mcp`), standard)).toBe(standard);
    const ok = new Response("ok");
    expect(withMuseResourceMetadata(new URL(`${ORIGIN}/mcp/muse`), ok)).toBe(ok);
  });
});
