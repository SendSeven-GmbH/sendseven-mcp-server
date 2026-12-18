/**
 * Email Tools
 *
 * Dedicated tool for sending emails via POST /emails. Email is sent from a
 * MAILBOX (never a channel), and needs different fields than regular messages
 * (subject, HTML body, CC/BCC, Reply-To, templates).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SendSevenApiClient, ApiClientError } from "../api-client.js";
import type { ToolContext } from "../types.js";
import { hasAnyScope, wrapResult, wrapError } from "./helpers.js";

/**
 * Dual attachment input: EITHER a pre-uploaded attachment `{id}`, OR a public
 * `{url, filename?}` that SendSeven fetches server-side. URLs are resolved to
 * attachment IDs before the send.
 */
const attachmentInputSchema = z.union([
  z.object({ id: z.string().describe("A previously-uploaded attachment ID") }),
  z.object({
    url: z.string().describe("Public URL of the file to attach - SendSeven downloads it server-side"),
    filename: z.string().optional().describe("Optional filename for the attachment (include the correct extension, e.g. invoice.pdf)"),
  }),
]);

type AttachmentInput = { id: string } | { url: string; filename?: string };

async function resolveAttachmentIds(
  client: SendSevenApiClient,
  attachments: AttachmentInput[] | undefined
): Promise<string[]> {
  if (!attachments || attachments.length === 0) return [];
  const ids: string[] = [];
  for (const att of attachments) {
    if ("id" in att) {
      ids.push(att.id);
    } else {
      const created = await client.createAttachmentFromUrl(att.url, att.filename);
      ids.push(created.id);
    }
  }
  return ids;
}

export function registerEmailTools(server: McpServer, ctx: ToolContext): void {
  if (!hasAnyScope(ctx.scopes, ["messages:create"])) return;

  server.tool(
    "send_email",
    `Send ONE email from one of your mailboxes (POST /emails). Email is sent from a MAILBOX, not a channel: there is NO email channel_id, so never pass a channel_id here. Use list_email_mailboxes to find a mailbox_id; if you omit it, the workspace's default mailbox is used.

This is the ONLY tool for sending emails. Do NOT use send_message_to_contact for email: it has no subject line and no email fields.

RECIPIENT: give exactly ONE of contact_id (the contact's primary email address), contact_method_id (a specific email contact method, to pick a non-primary address) or to (a plain email address; the contact is found by that address or created). With conversation_id the recipient may be omitted (the conversation's contact is used). A contact name is NOT accepted: use search_contacts first and pass contact_id.
Contact rules: an existing contact you may not access fails with 403 contact_access_denied. An unknown "to" address needs the contacts:create right to create its contact, else 403 contacts_create_scope_required (then use an existing contact_id).

CONTENT: subject plus body_text, body_html or both (with only body_html, the text part is derived). Or send a saved template with email_content_id (+ variables) instead of a body; then the template's subject is used when subject is omitted. Cannot combine a template with body_text/body_html.
Other recipients: cc, bcc (arrays of addresses; each is found or created as a contact and the mail shows in its history), reply_to. from_name defaults to the mailbox's display name; "@", "<" and ">" are rejected in it (422 from_name_invalid_characters).
attachments: each entry is EITHER {"id": "<attachment-id>"} (already uploaded) OR {"url": "https://...", "filename": "invoice.pdf"} (public URL SendSeven downloads server-side). Max 20 attachments, 20 MB in total.
include_signature appends the sender's signature; only meaningful for a team member's session, API tokens have none.

CONVERSATION: without conversation_id a new conversation is created. open_conversation=false (default) creates it CLOSED: it does not show in the open inbox or notify anyone, but the email is in the contact's history and a reply reopens it. open_conversation=true creates it open. With conversation_id the mail is sent threaded inside that email conversation (open_conversation must then be false/omitted). To reply to an existing email thread, prefer send_reply.

YOUR REFERENCES: external_id (your own id, max 255 chars) and metadata (key/value object, max 4 KB) are stored on the message and returned in message webhooks.
scheduled_at (ISO 8601 datetime, optional) sends later instead of now: it must be 1 minute to 365 days ahead and needs the scheduler plan feature. The result then has status "scheduled" with scheduled_at and scheduled_send_id, and message_id, email_message_id and conversation_id are null (nothing exists until it is sent). A scheduled email can be listed with GET /scheduler/sends?channel_type=email and cancelled with DELETE /scheduler/sends/{id} (scopes scheduler:read / scheduler:write).

Without scheduled_at the email is QUEUED (status "queued"); delivery is reported later via the message status / email.sent / message.failed webhooks. It is billed like any outbound message. There is NO duplicate-send suppression: retrying a call sends again.

Examples:
- "Email john@example.com: Meeting tomorrow" -> to="john@example.com", subject="Meeting tomorrow", body_text="Hi John, ..."
- "Send the invoice PDF to this contact" -> contact_id="...", subject="Invoice #123", body_html="<p>...</p>", attachments=[{"url": "https://.../invoice-123.pdf"}]
- "Send from our sales mailbox, cc sarah@acme.com" -> mailbox_id="...", cc=["sarah@acme.com"]`,
    {
      contact_id: z.string().optional().describe("Send to this contact's primary email address. Use search_contacts to find it. Give only one of contact_id, contact_method_id, to."),
      contact_method_id: z.string().optional().describe("Send to this exact email contact method (pick a non-primary address). Must be an email method."),
      to: z.string().email().optional().describe("Plain recipient email address. The contact is found by it or created (needs contacts:create). Not a name."),
      cc: z.array(z.string().email()).max(50).optional().describe("Cc addresses (max 50)"),
      bcc: z.array(z.string().email()).max(50).optional().describe("Bcc addresses (max 50)"),
      reply_to: z.string().email().optional().describe("Reply-To address. Omitted: replies go to the sending mailbox."),
      mailbox_id: z.string().optional().describe("Mailbox to send from (list_email_mailboxes). Omitted: the default mailbox. NOT a channel_id."),
      from_name: z.string().max(255).optional().describe("Sender display name. Omitted: the mailbox's display name. '@', '<' and '>' are not allowed."),
      subject: z.string().max(998).optional().describe("Subject line. Required unless email_content_id is given."),
      body_text: z.string().optional().describe("Plain-text body"),
      body_html: z.string().optional().describe("HTML body"),
      body: z.string().optional().describe("Deprecated alias kept for older callers: treated as body_html when it contains HTML tags, else as body_text. Prefer body_text / body_html."),
      email_content_id: z.string().optional().describe("Saved email template to send instead of a body"),
      variables: z.record(z.unknown()).optional().describe("Template variable values for email_content_id"),
      attachments: z.array(attachmentInputSchema).max(20).optional().describe('Files to attach. Each entry is EITHER {"id": "<attachment-id>"} (already uploaded) OR {"url": "https://...", "filename?": "..."} (public URL, downloaded server-side).'),
      include_signature: z.boolean().optional().describe("Append the sender's email signature (default false). Only for a team member's session."),
      conversation_id: z.string().optional().describe("Send inside this existing email conversation (threaded). Omitted: a new conversation is created."),
      open_conversation: z.boolean().optional().describe("Only without conversation_id. false (default): the new conversation is created closed. true: created open."),
      external_id: z.string().max(255).optional().describe("Your own reference (e.g. an order id), returned in message webhooks"),
      metadata: z.record(z.unknown()).optional().describe("Your own key/value data (max 4 KB as JSON), returned in message webhooks"),
      scheduled_at: z.string().optional().describe("ISO 8601 datetime to send later (e.g. 2026-12-24T09:00:00Z), 1 minute to 365 days ahead; needs the scheduler plan feature. Omitted: send now."),
    },
    { title: "Send Email", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (params) => {
      const client = new SendSevenApiClient(ctx.apiUrl, ctx.accessToken, ctx.tokenRefresher, ctx.scopes);
      try {
        const recipients = [params.contact_id, params.contact_method_id, params.to].filter(Boolean);
        if (recipients.length > 1) {
          return wrapError({
            error: {
              code: "multiple_recipients",
              message: "Give only one of contact_id, contact_method_id or to.",
              recoverable: true,
              suggestion: "Pick one recipient field and retry.",
            },
          });
        }
        if (recipients.length === 0 && !params.conversation_id) {
          return wrapError({
            error: {
              code: "recipient_required",
              message: "No recipient given.",
              recoverable: true,
              suggestion: "Pass contact_id (use search_contacts to find it), contact_method_id or an email address in 'to' (or a conversation_id).",
            },
          });
        }

        let bodyHtml = params.body_html;
        let bodyText = params.body_text;
        if (params.body && !bodyHtml && !bodyText) {
          if (/<[a-z][\s\S]*>/i.test(params.body)) bodyHtml = params.body;
          else bodyText = params.body;
        }

        const attachmentIds = await resolveAttachmentIds(client, params.attachments);

        const payload: Record<string, unknown> = {
          contact_id: params.contact_id,
          contact_method_id: params.contact_method_id,
          to: params.to,
          cc: params.cc,
          bcc: params.bcc,
          reply_to: params.reply_to,
          mailbox_id: params.mailbox_id,
          from_name: params.from_name,
          subject: params.subject,
          body_text: bodyText,
          body_html: bodyHtml,
          email_content_id: params.email_content_id,
          variables: params.variables,
          attachments: attachmentIds.length > 0 ? attachmentIds : undefined,
          include_signature: params.include_signature,
          conversation_id: params.conversation_id,
          open_conversation: params.open_conversation,
          external_id: params.external_id,
          metadata: params.metadata,
          scheduled_at: params.scheduled_at,
        };
        for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];

        const result = await client.sendEmailV2(payload);

        const scheduled = result.status === "scheduled";
        return wrapResult({
          success: true,
          ...result,
          hint: scheduled
            ? `Email scheduled for ${result.scheduled_at ?? params.scheduled_at} from ${result.from_email ?? "your mailbox"} to ${result.to}. Nothing is sent yet (no message_id). Cancel with DELETE /scheduler/sends/${result.scheduled_send_id}.`
            : `Email queued from ${result.from_email ?? "your mailbox"} to ${result.to}. Delivery is reported asynchronously via the message status.`,
        });
      } catch (err) {
        if (err instanceof ApiClientError) return wrapError(err.toMcpError());
        throw err;
      }
    }
  );
}
