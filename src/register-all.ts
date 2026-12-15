/**
 * Registers every tool, resource and prompt on an McpServer. Shared by the
 * Durable Object (index.ts) and the tests, so the tests see exactly the tool
 * list production serves. ctx.variant decides what the Muse endpoint omits.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerConversationTools } from "./tools/conversations.js";
import { registerMessagingTools } from "./tools/messaging.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerCampaignTools } from "./tools/campaigns.js";
import { registerKnowledgeTools } from "./tools/knowledge.js";
import { registerChannelTools } from "./tools/channels.js";
import { registerEmailTools } from "./tools/email.js";
import { registerEmailCampaignTools } from "./tools/email-campaigns.js";
import { registerTagTools } from "./tools/tags.js";
import { registerTeamTools } from "./tools/team.js";
import { registerTeamChatTools } from "./tools/team-chat.js";
import { registerWebhookTools } from "./tools/webhooks.js";
import { registerAttachmentTools } from "./tools/attachments.js";
import { registerKnowledgeAuthoringTools } from "./tools/kb-authoring.js";
import { registerContactDataTools } from "./tools/contact-data.js";
import { registerAgentBuilderTools } from "./tools/agent-builder.js";
import { registerFlowTools } from "./tools/flow-builder.js";
import { registerPermissionTools } from "./tools/permissions.js";
import { registerGuideResources } from "./resources/guides.js";
import { registerAgentBuilderPrompts } from "./prompts/templates.js";
import type { ToolContext } from "./types.js";
import { MUSE_EXCLUDED_TOOLS } from "./config.js";

export function registerAll(server: McpServer, ctx: ToolContext): void {
  // Register tools based on user's scopes
  registerConversationTools(server, ctx);
  registerMessagingTools(server, ctx);
  registerContactTools(server, ctx);
  registerCampaignTools(server, ctx);
  registerKnowledgeTools(server, ctx);
  registerChannelTools(server, ctx);
  registerEmailTools(server, ctx);
  registerEmailCampaignTools(server, ctx);
  registerTagTools(server, ctx);
  registerTeamTools(server, ctx);
  registerTeamChatTools(server, ctx);
  registerWebhookTools(server, ctx);
  registerAttachmentTools(server, ctx);
  // Agent Builder (v0.4.0)
  registerKnowledgeAuthoringTools(server, ctx);
  registerContactDataTools(server, ctx);
  registerAgentBuilderTools(server, ctx);
  registerFlowTools(server, ctx);
  // Always available: explains missing capabilities (tools of ungranted scopes are not registered).
  registerPermissionTools(server, ctx);
  registerGuideResources(server);
  registerAgentBuilderPrompts(server);

  // Fail closed: if the Muse variant somehow ended up with an excluded tool
  // (a future refactor), refuse to start the session rather than expose it.
  if (ctx.variant === "muse") {
    const registered = (server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {};
    for (const name of MUSE_EXCLUDED_TOOLS) {
      if (name in registered) throw new Error(`Tool ${name} must not be registered on the Muse endpoint`);
    }
  }
}
