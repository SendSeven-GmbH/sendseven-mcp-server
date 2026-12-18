/** send_email -> POST /emails (mailbox-based, no channel_id). Real tool + SDK client, fetch mocked. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerEmailTools } from "../../src/tools/email.js";
import type { ToolContext } from "../../src/types.js";

const ctx: ToolContext = {
  accessToken: "t", tenantId: "tenant", userId: "u",
  apiUrl: "https://api.sendseven.com/api/v1", scopes: ["messages:create"],
};
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);
const calls: Array<{ method: string; path: string; body?: any }> = [];

const result = {
  message_id: "m1", email_message_id: "e1", conversation_id: "c1", conversation_status: "closed",
  conversation_created: true, contact_id: "ct1", contact_created: false, to: "jane@example.com",
  cc: [], bcc: [], cc_contact_ids: [], bcc_contact_ids: [], mailbox_id: "mb1",
  from_email: "sales@acme.com", from_name: "Acme", status: "queued",
};

function routes(handler: (path: string, body: any) => { status?: number; body: unknown }) {
  mockFetch.mockImplementation(async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", path, body });
    const r = handler(path, body);
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  });
}

async function connect(scopes = ctx.scopes) {
  const server = new McpServer({ name: "t", version: "0" });
  registerEmailTools(server, { ...ctx, scopes });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  return client;
}
const parse = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]).text);

beforeEach(() => { mockFetch.mockReset(); calls.length = 0; });

describe("send_email", () => {
  it("is not registered without messages:create", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const spy = vi.spyOn(server, "tool");
    registerEmailTools(server, { ...ctx, scopes: ["contacts:read"] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("description states mailbox, not channel", async () => {
    const client = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "send_email")!;
    expect(tool.description).toContain("MAILBOX");
    expect(tool.description).toContain("NO email channel_id");
    expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("channel_id");
  });

  it("posts to /emails with the full field set and resolves URL attachments", async () => {
    routes((path) => path === "/attachments/from-url" ? { status: 201, body: { id: "att-2" } } : { status: 201, body: result });
    const client = await connect();
    const res = await client.callTool({ name: "send_email", arguments: {
      to: "jane@example.com", cc: ["a@x.com"], bcc: ["b@x.com"], reply_to: "r@x.com", mailbox_id: "mb1",
      from_name: "Acme", subject: "Hi", body_text: "t", body_html: "<p>t</p>",
      attachments: [{ id: "att-1" }, { url: "https://x.com/a.pdf", filename: "a.pdf" }],
      open_conversation: true, external_id: "o-1", metadata: { k: 1 }, scheduled_at: "2026-12-24T09:00:00Z",
    } }) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    const post = calls.find((c) => c.path === "/emails")!;
    expect(post.method).toBe("POST");
    expect(post.body).toMatchObject({
      to: "jane@example.com", cc: ["a@x.com"], bcc: ["b@x.com"], reply_to: "r@x.com", mailbox_id: "mb1",
      from_name: "Acme", subject: "Hi", body_text: "t", body_html: "<p>t</p>", attachments: ["att-1", "att-2"],
      open_conversation: true, external_id: "o-1", metadata: { k: 1 }, scheduled_at: "2026-12-24T09:00:00Z",
    });
    expect(post.body).not.toHaveProperty("channel_id");
    expect(post.body).not.toHaveProperty("contact_id");
    const out = parse(res);
    expect(out.message_id).toBe("m1");
    expect(out.status).toBe("queued");
  });

  it("template send omits body and keeps variables", async () => {
    routes(() => ({ status: 201, body: result }));
    const client = await connect();
    await client.callTool({ name: "send_email", arguments: { contact_id: "ct1", email_content_id: "tpl1", variables: { name: "J" } } });
    expect(calls[0].body).toEqual({ contact_id: "ct1", email_content_id: "tpl1", variables: { name: "J" } });
  });

  it("maps legacy body to body_html / body_text", async () => {
    routes(() => ({ status: 201, body: result }));
    const client = await connect();
    await client.callTool({ name: "send_email", arguments: { to: "a@b.com", subject: "s", body: "<p>x</p>" } });
    await client.callTool({ name: "send_email", arguments: { to: "a@b.com", subject: "s", body: "plain" } });
    expect(calls[0].body.body_html).toBe("<p>x</p>");
    expect(calls[1].body.body_text).toBe("plain");
  });

  it("rejects missing and multiple recipients before calling the API", async () => {
    routes(() => ({ status: 201, body: result }));
    const client = await connect();
    const none = parse(await client.callTool({ name: "send_email", arguments: { subject: "s", body_text: "x" } }));
    expect(none.error.code).toBe("recipient_required");
    const two = parse(await client.callTool({ name: "send_email", arguments: { contact_id: "c", to: "a@b.com", subject: "s", body_text: "x" } }));
    expect(two.error.code).toBe("multiple_recipients");
    expect(calls).toHaveLength(0);
  });

  it("recipient is optional with conversation_id", async () => {
    routes(() => ({ status: 201, body: result }));
    const client = await connect();
    const res = await client.callTool({ name: "send_email", arguments: { conversation_id: "c1", subject: "s", body_text: "x" } }) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(calls[0].body.conversation_id).toBe("c1");
  });

  it("surfaces a backend 403 as an error", async () => {
    routes(() => ({ status: 403, body: { detail: "You have no access to this contact" } }));
    const client = await connect();
    const res = await client.callTool({ name: "send_email", arguments: { contact_id: "c", subject: "s", body_text: "x" } }) as { isError?: boolean };
    expect(res.isError).toBe(true);
  });

  it("reads a scheduled result (null ids, scheduled_send_id)", async () => {
    routes(() => ({ status: 201, body: { ...result, status: "scheduled", message_id: null, email_message_id: null, conversation_id: null, conversation_status: null, scheduled_at: "2026-12-24T09:00:00Z", scheduled_send_id: "ss1" } }));
    const client = await connect();
    const res = await client.callTool({ name: "send_email", arguments: { to: "a@b.com", subject: "s", body_text: "x", scheduled_at: "2026-12-24T09:00:00Z" } }) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    const out = parse(res);
    expect(out.status).toBe("scheduled");
    expect(out.message_id).toBeNull();
    expect(out.scheduled_send_id).toBe("ss1");
    expect(out.hint).toContain("scheduled");
    expect(out.hint).toContain("/scheduler/sends/ss1");
  });

  it("description names the new error codes and scheduler endpoints", async () => {
    const client = await connect();
    const d = (await client.listTools()).tools.find((t) => t.name === "send_email")!.description!;
    for (const k of ["contact_access_denied", "contacts_create_scope_required", "from_name_invalid_characters", "/scheduler/sends"]) expect(d).toContain(k);
  });
});
