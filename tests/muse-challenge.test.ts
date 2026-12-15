import { describe, expect, it } from "vitest";
import { MUSE_CHALLENGE_TOKEN, museChallengeResponse } from "../src/config.js";

const path = `/.well-known/muse-challenge/${MUSE_CHALLENGE_TOKEN}`;

describe("Muse host verification", () => {
  it("serves exactly the expected plain text", async () => {
    const res = museChallengeResponse("GET", path)!;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(`muse-challenge=${MUSE_CHALLENGE_TOKEN}`);
  });

  it("ignores other tokens, paths and methods", () => {
    expect(museChallengeResponse("GET", "/.well-known/muse-challenge/other")).toBeNull();
    expect(museChallengeResponse("GET", "/mcp/muse")).toBeNull();
    expect(museChallengeResponse("POST", path)).toBeNull();
  });
});
