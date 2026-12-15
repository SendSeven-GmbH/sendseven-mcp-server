import { describe, expect, it } from "vitest";
import { describeRedirectDestination } from "../src/workers-oauth-utils.js";

describe("verified badge for Muse", () => {
  it.each(["https://platform.muse.ai/oauth/callback", "https://muse.ai/callback"])("recognizes %s", (uri) => {
    expect(describeRedirectDestination(uri).known).toBe(true);
  });

  it.each(["https://muse.ai.evil.example/cb", "https://evil-muse.ai/cb", "https://other.muse.ai/cb", "https://evil.example/platform.muse.ai"])(
    "does not recognize %s",
    (uri) => {
      expect(describeRedirectDestination(uri).known).toBe(false);
    }
  );
});
