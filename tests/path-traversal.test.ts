import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiClientError, SendSevenApiClient, assertSafeEndpoint, pathParam } from "../src/api-client.js";
import { registerAll } from "../src/register-all.js";

const UUID = "3f2b1c9e-8a7d-4e1b-9c4a-1d2e3f4a5b6c";
const BASE = "https://api.sendseven.com/api/v1";

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const BAD_IDS = [
  "../automation/agents/AG1/publish?",
  "../flows/F1/publish?",
  "../../flows/F1/publish#",
  "X/close?",
  "X/close",
  "..",
  ".",
  "",
  "..\\automation\\agents\\AG1\\publish?",
];

describe("pathParam", () => {
  it.each(BAD_IDS)("rejects %j", (id) => {
    expect(() => pathParam(id)).toThrow(ApiClientError);
  });

  it("keeps plain IDs, template names and channel names working", () => {
    expect(pathParam(UUID)).toBe(UUID);
    expect(pathParam("order_update_v2")).toBe("order_update_v2");
    expect(pathParam("#general")).toBe("%23general");
    expect(pathParam("Support Team?")).toBe("Support%20Team%3F");
  });

  it("encodes percent sequences so they cannot act as dot segments or separators", () => {
    for (const id of ["%2e%2e", "%2E.", "..%2Fx", "%5c"]) {
      const encoded = pathParam(id);
      expect(encoded).toContain("%25");
      expect(new URL(`${BASE}/contacts/${encoded}/tags/T`).pathname).toBe(`/api/v1/contacts/${encoded}/tags/T`);
    }
  });
});

describe("assertSafeEndpoint", () => {
  it.each([
    "/contacts/../automation/agents/AG1/publish",
    "/contacts/..",
    "/contacts/./tags",
    "/contacts/%2e%2e/flows",
    "/contacts/.%2E/flows",
    "/contacts/%2E/flows",
    "/contacts/..\\flows\\F1\\publish",
    "/contacts\\..\\flows",
    "/contacts/.\t./flows",
    "/contacts/.\n./flows",
    "/contacts/.\r./flows",
    "/contacts/.. ",
    "/contacts/X%2Fclose",
    "/contacts/X%5cclose",
    "/contacts/X/close?/tags/T",
    "/contacts/X#/tags/T",
    "contacts",
  ])("rejects %j", (path) => {
    expect(() => assertSafeEndpoint(path)).toThrow(ApiClientError);
  });

  it("accepts normal paths", () => {
    for (const path of [`/contacts/${UUID}/tags/${UUID}`, "/team-chat/bot/channels/%23general/messages", "/contacts/a..b"]) {
      expect(() => assertSafeEndpoint(path)).not.toThrow();
    }
  });

  it("is applied by the generic call() before any request", async () => {
    const client = new SendSevenApiClient(BASE, "t");
    await expect(client.call("POST", "/contacts/../flows/F1/publish")).rejects.toMatchObject({ apiErrorCode: "invalid_id" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("tools", () => {
  async function connect() {
    const server = new McpServer({ name: "t", version: "0" });
    registerAll(server, { accessToken: "t", apiUrl: BASE, scopes: ["*:*"] } as never);
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;

  it.each(["../automation/agents/AG1/publish?", "../flows/F1/publish?"])(
    "tag_contact cannot be redirected with contact_id %j",
    async (contactId) => {
      const client = await connect();
      const result = await client.callTool({ name: "tag_contact", arguments: { contact_id: contactId, tag_id: UUID } });
      expect(text(result)).toContain("invalid_id");
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("tag_contact still works with normal IDs", async () => {
    const client = await connect();
    await client.callTool({ name: "tag_contact", arguments: { contact_id: UUID, tag_id: UUID } });
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/contacts/${UUID}/tags/${UUID}`);
  });

  it.each([
    ["publish_agent", { agent_id: "..", confirm: false }],
    ["publish_flow", { flow_id: "..", confirm: false }],
  ])("%s rejects a dot segment ID with a tool error", async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("invalid_id");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * Guard against new raw interpolation: in every file that calls the API, each
 * `${...}` of an API path must be pathParam(...) or a value built from it.
 */
describe("source guard", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const files = ts.sys
    .readDirectory(root, [".ts"])
    .filter((f) => /[\\/](tools|resources)[\\/]|api-client\.ts$/.test(f));
  const program = ts.createProgram(files, { noLib: true, noResolve: true });
  const checker = program.getTypeChecker();

  const isPathParamCall = (e: ts.Expression) =>
    ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "pathParam";

  function isSafe(e: ts.Expression): boolean {
    if (ts.isStringLiteralLike(e) || isPathParamCall(e)) return true;
    if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => isSafe(s.expression));
    if (!ts.isIdentifier(e)) return false;
    const decl = checker.getSymbolAtLocation(e)?.valueDeclaration;
    return !!decl && ts.isVariableDeclaration(decl) && !!decl.initializer && isSafe(decl.initializer);
  }

  /** The path argument of an API call, if this node is one. */
  function pathArg(node: ts.CallExpression): ts.Expression | undefined {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text === "getTeamChatJson" ? node.arguments[1] : undefined;
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const method = callee.name.text;
    if (method === "call") return node.arguments[1];
    const own = callee.expression.kind === ts.SyntaxKind.ThisKeyword;
    return own && ["get", "post", "patch", "delete"].includes(method) ? node.arguments[0] : undefined;
  }

  it("interpolates API path segments only through pathParam", () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const file of files) {
      const source = program.getSourceFile(file)!;
      const report = (n: ts.Node) =>
        offenders.push(`${file.slice(root.length)}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.getText()}`);
      const visit = (node: ts.Node) => {
        // Any "/..." template, wherever it is built.
        if (ts.isTemplateExpression(node) && node.head.text.startsWith("/") && !isSafe(node)) report(node);
        // Path arguments of API calls (catches concatenation and raw variables).
        if (ts.isCallExpression(node)) {
          const arg = pathArg(node);
          if (arg) {
            checked++;
            if (!isSafe(arg)) report(arg);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(offenders).toEqual([]);
    expect(checked).toBeGreaterThan(60);
  });
});
