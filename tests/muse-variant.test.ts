/**
 * Muse variant (/mcp/muse): same server as /mcp minus campaign sending.
 * Muse policy 2.2 prohibits bulk messaging, so create_and_send_campaign must
 * never be exposed there, and nothing served there may point at it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { registerAll } from "../src/register-all.js";
import { registerCampaignTools } from "../src/tools/campaigns.js";
import {
  MUSE_EXCLUDED_TOOLS,
  MUSE_WITHHELD_SCOPES,
  SKILL_GROUPS,
  scopesForSkills,
  skillGroupsFor,
  variantFromResource,
} from "../src/config.js";
import { buildPermissionReport } from "../src/permissions.js";
import type { ToolContext } from "../src/types.js";

const allScopes = Array.from(new Set(SKILL_GROUPS.flatMap((g) => g.scopes)));

function makeCtx(variant?: "standard" | "muse", scopes: string[] = allScopes): ToolContext {
  return { accessToken: "t", tenantId: "tenant", userId: "u", apiUrl: "https://api.sendseven.com/api/v1", scopes, variant };
}

async function connect(ctx: ToolContext) {
  const server = new McpServer({ name: "probe", version: "0.0.0" });
  registerAll(server, ctx);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0.0.0" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, server };
}

async function listTools(ctx: ToolContext) {
  const { client, server } = await connect(ctx);
  const res = await client.request({ method: "tools/list" }, ListToolsResultSchema);
  await Promise.all([client.close(), server.close()]);
  return res.tools;
}

describe("tool lists per variant", () => {
  it("/mcp (standard, and unset variant) still has create_and_send_campaign: 70 tools", async () => {
    for (const v of [undefined, "standard"] as const) {
      const tools = await listTools(makeCtx(v));
      expect(tools.map((t) => t.name)).toContain("create_and_send_campaign");
      expect(tools).toHaveLength(70);
    }
  });

  it("/mcp/muse has exactly the standard list minus the excluded tools", async () => {
    const std = (await listTools(makeCtx("standard"))).map((t) => t.name);
    const muse = (await listTools(makeCtx("muse"))).map((t) => t.name);
    expect(muse).toHaveLength(69);
    expect(muse.sort()).toEqual(std.filter((n) => !(MUSE_EXCLUDED_TOOLS as readonly string[]).includes(n)).sort());
    expect(muse).not.toContain("create_and_send_campaign");
  });

  it("/mcp/muse keeps the read-only campaign and list tools", async () => {
    const muse = (await listTools(makeCtx("muse"))).map((t) => t.name);
    for (const n of ["list_campaigns", "get_campaign_status", "list_contact_lists", "list_email_campaigns", "get_email_campaign_analytics", "check_permissions"]) {
      expect(muse).toContain(n);
    }
  });

  it("muse never exposes the tool even with wildcard scopes", async () => {
    const tools = await listTools(makeCtx("muse", ["*:*"]));
    expect(tools.map((t) => t.name)).not.toContain("create_and_send_campaign");
  });

  it("the campaign registrar itself refuses to register the send tool for muse", () => {
    const server = new McpServer({ name: "p", version: "0" });
    registerCampaignTools(server, makeCtx("muse"));
    const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    expect(names.sort()).toEqual(["get_campaign_status", "list_campaigns", "list_contact_lists"]);
  });
});

describe("nothing served on muse points at the missing tool", () => {
  it("tool names, descriptions and schemas never mention it", async () => {
    const tools = await listTools(makeCtx("muse"));
    expect(JSON.stringify(tools)).not.toContain("create_and_send_campaign");
  });

  it("list_contact_lists description no longer talks about creating campaigns on muse", async () => {
    const tools = await listTools(makeCtx("muse"));
    const d = tools.find((t) => t.name === "list_contact_lists")?.description ?? "";
    expect(d).not.toMatch(/creating campaigns|target specific audiences/i);
  });

  it("prompts and resources contain no reference to it", async () => {
    const { client, server } = await connect(makeCtx("muse"));
    const prompts = await client.listPrompts();
    const texts: string[] = [];
    for (const p of prompts.prompts) {
      const r = await client.getPrompt({ name: p.name, arguments: {} });
      texts.push(JSON.stringify(r));
    }
    const resources = await client.listResources();
    for (const r of resources.resources) {
      texts.push(JSON.stringify(await client.readResource({ uri: r.uri })));
    }
    await Promise.all([client.close(), server.close()]);
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.join("\n")).not.toContain("create_and_send_campaign");
  });

  it("check_permissions on muse never offers campaign sending", async () => {
    const { client, server } = await connect(makeCtx("muse", ["lists:read", "campaigns:read", "channels:read"]));
    const res = await client.callTool({ name: "check_permissions", arguments: {} });
    await Promise.all([client.close(), server.close()]);
    const text = JSON.stringify(res);
    expect(text).not.toMatch(/campaigns:(create|send)/);
    expect(text).not.toMatch(/Create and send/i);
    const camp = (JSON.parse((res.content as Array<{ text: string }>)[0].text).capabilities as Array<{ id: string; status: string }>).find((c) => c.id === "campaigns");
    expect(camp?.status).toBe("granted");
  });

  it("buildPermissionReport: standard still reports campaign scopes as missing", () => {
    const r = buildPermissionReport(["campaigns:read", "lists:read", "channels:read"]);
    expect(r.capabilities.find((c) => c.id === "campaigns")?.missing_scopes).toEqual(["campaigns:create", "campaigns:send"]);
  });
});

describe("consent scopes", () => {
  it("variantFromResource recognises only /mcp/muse", () => {
    expect(variantFromResource("https://mcp.sendseven.com/mcp/muse")).toBe("muse");
    expect(variantFromResource("https://mcp.sendseven.com/mcp/muse/")).toBe("muse");
    expect(variantFromResource(["https://mcp.sendseven.com/mcp/muse"])).toBe("muse");
    expect(variantFromResource("https://mcp.sendseven.com/mcp")).toBe("standard");
    expect(variantFromResource(undefined)).toBe("standard");
    expect(variantFromResource("not a url")).toBe("standard");
    expect(variantFromResource("https://mcp.sendseven.com/mcp/muse-evil")).toBe("standard");
    expect(variantFromResource(["https://mcp.sendseven.com/mcp/muse", "https://mcp.sendseven.com/mcp"])).toBe("standard");
  });

  it("muse flow never requests campaign create/send scopes, even if every group is selected", () => {
    const all = SKILL_GROUPS.map((g) => g.id);
    const muse = scopesForSkills(all, "muse");
    for (const s of MUSE_WITHHELD_SCOPES) expect(muse).not.toContain(s);
    expect(muse).toContain("campaigns:read");
    expect(muse).toContain("lists:read");
    const std = scopesForSkills(all);
    for (const s of MUSE_WITHHELD_SCOPES) expect(std).toContain(s);
  });

  it("muse consent card is read-only wording; standard group is untouched", () => {
    const g = skillGroupsFor("muse").find((x) => x.id === "campaigns")!;
    expect(g.description).not.toMatch(/^Create and send/);
    expect(skillGroupsFor("standard")).toBe(SKILL_GROUPS);
    expect(SKILL_GROUPS.find((x) => x.id === "campaigns")!.description).toMatch(/Create and send/);
  });
});

describe("deployment wiring (session isolation)", () => {
  const wrangler = readFileSync(new URL("../wrangler.jsonc.example", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

  it("muse has its own Durable Object namespace and migration", () => {
    expect(wrangler).toMatch(/"name": "MCP_OBJECT_MUSE",\s*"class_name": "SendSevenMuseMCP"/);
    expect(wrangler).toMatch(/"tag": "v2",\s*"new_sqlite_classes": \[\s*"SendSevenMuseMCP"/);
    expect(wrangler).toMatch(/"name": "MCP_OBJECT",\s*"class_name": "SendSevenMCP"/);
  });

  it("/mcp/muse is routed first and only to the muse namespace", () => {
    expect(index).toMatch(/\[MUSE_PATH\]: SendSevenMuseMCP\.serve\(MUSE_PATH, \{ binding: "MCP_OBJECT_MUSE" \}\)/);
    expect(index.indexOf("[MUSE_PATH]")).toBeLessThan(index.indexOf('"/mcp": SendSevenMCP.serve("/mcp")'));
    expect(index).toMatch(/class SendSevenMuseMCP extends SendSevenMCP[\s\S]*variant: McpVariant = "muse"/);
  });
});
