# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Fixed a path traversal through ID arguments. IDs passed to tools were placed into API request paths unencoded, so a value such as `../flows/<id>/publish?` could turn a call like `tag_contact` into a different API request (for example publishing an agent or flow without its `confirm=true` step), within the permissions of the connection. Every path segment is now validated and URL-encoded, IDs that are empty, `.`, `..` or contain `/` or `\` are rejected with an `invalid_id` tool error, and unsafe paths are refused before any request is made. Reported by kta1kri (https://github.com/kta1kri). Thank you!

## [1.11.0] - 2026-12-18

### Changed

- `send_email` now sends through the new `POST /emails` endpoint. Email is sent from a mailbox, never a channel: the tool has no email `channel_id`. New fields: exactly one recipient of `contact_id`, `contact_method_id` or `to` (a plain address; the contact is found or created), `reply_to`, `body_text` and `body_html`, a saved template via `email_content_id` and `variables`, `conversation_id`, `open_conversation` (new conversations are created closed by default), `external_id`, `metadata` and `scheduled_at`. The result is the API's `EmailSendResult` (queued, with `message_id`, `conversation_id`, `contact_id`, cc/bcc contact ids and the sender). A contact name is no longer accepted in `to`: use `search_contacts` and pass `contact_id`. The old `body` parameter still works as an alias. `from_email` and `create_if_not_exists` were removed (the sender is the mailbox). An unknown `to` address needs the `contacts:create` right (403 `contacts_create_scope_required`), an inaccessible contact returns 403 `contact_access_denied`, and `from_name` rejects `@ < >` (422 `from_name_invalid_characters`). With `scheduled_at` (1 minute to 365 days ahead, needs the scheduler plan feature) the result is `status: "scheduled"` with `scheduled_send_id` and no message or conversation ids; list it with `GET /scheduler/sends?channel_type=email` and cancel it with `DELETE /scheduler/sends/{id}`.

### Added

- Second endpoint `https://mcp.sendseven.com/mcp/muse` for the Muse connector platform. Same server and OAuth flow as `/mcp`, but `create_and_send_campaign` is not registered (Muse policy: no bulk messaging); the read-only campaign tools and `list_contact_lists` stay. When the OAuth `resource` parameter is `/mcp/muse`, the consent screen shows the Campaigns card as read-only and the `campaigns:create` / `campaigns:send` scopes are not requested. `/mcp` is unchanged.
- OAuth protected resource metadata (RFC 9728) for `/mcp` and `/mcp/muse`, so clients can discover the authorization server and register themselves.
- Muse (`muse.ai`, `platform.muse.ai`) is shown as a verified app on the consent screen.
- Public Muse host verification file under `/.well-known/muse-challenge/`.
- The Muse variant runs in its own Durable Object class (`SendSevenMuseMCP`, binding `MCP_OBJECT_MUSE`, migration `v2`), so a session created on one path cannot be resumed on the other.

## [1.10.0] - 2026-12-09

### Security

- Fixed an OAuth authorization-code injection in the `/callback` handler. The `__Host-CONSENTED_STATE` session-binding cookie was only checked when present, so a pending authorization started in one browser could be completed by a different, signed-in browser. An attacker could send a victim a SendSeven consent link for the attacker's own registered MCP client and receive an MCP grant for the victim's account. `/callback` now rejects any request without the cookie (`400 invalid_request`, "Missing session binding"), compares the digest in constant time, and discards the pending state after any failed check so it cannot be replayed. Reported by kta1kri (https://github.com/kta1kri). Thank you!
- The consent redirect from `POST /authorize` now keeps both the approved-clients cookie and the session-binding cookie. Before, one of them was silently dropped.
- The session binding is now one `__Host-CONSENTED_STATE_<id>` cookie per pending authorization, so several connections can be authorized in parallel from the same browser. Only the completed one is cleared. A malformed binding cookie is treated as missing (rejected), not as a server error.
- The upstream leg to SendSeven now uses PKCE (S256). A fresh `code_verifier` is stored with each pending authorization and sent on the token exchange, so an intercepted SendSeven authorization code cannot be redeemed.
- The approval form's request data is HMAC-signed and expires after 10 minutes. `POST /authorize` rejects unsigned, tampered or expired form state with 400. Only `response_type=code` is accepted.
- The approval page sends `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` to prevent clickjacking.

### Added

- `test_agent` returns `handoff` when a test turn hands off to the team: `reason`, `source` (`model`, `rule`, `goal`, `grounding`), `trigger` (for example `keyword:refund`), `tag_id` + `tag_name` (the department tag the live agent would add) and `internal_note` (the note text the team would see; `null` when none is written). `null` when there is no hand-off. A test never tags or writes notes.
- `GET /authorize/client-info?state=<state>` returns `{ client_name, redirect_host, verified }` for a pending authorization. It does not consume the state. The SendSeven consent page uses it to show which MCP client and destination the user is actually authorizing. CORS is limited to the consent page origin, and responses send `Cache-Control: no-store`.

## [1.7.0] - Release

- Version aligned with the other SendSeven integrations (n8n, Zapier, Make.com); 1.2.0 was never released.
- Listed in the MCP Registry as `com.sendseven/whatsapp-instagram-telegram-sms-messenger-email` (title "SendSeven"); replaces `com.sendseven/messaging`.
- Added a Gemini CLI extension (`gemini-extension.json`) and a Cursor plugin (`.cursor-plugin/`, `cursor-plugin/`).

- `create_webhook` accepts the tag events `conversation.tag_added`, `conversation.tag_removed`, `contact.tag_added` and `contact.tag_removed` (one event per tag). The event list in the tool description is updated.

- Verified for the API change where `POST /agents` defaults to `publish: false`: `create_agent` already sends `publish: false` explicitly, so nothing changes. Regenerated the bundled guides (`generated-guides.ts`) from the updated developer docs (agents now default to unpublished drafts).

## [1.1.0] - Release

Same code as 0.4.0, released as 1.1.0 so it supersedes the earlier 1.0.0 registry listing.

## [0.4.0] - Agent Builder

- Added the **Agent Builder**: 24 new tools (69 total) in four new capability groups, all on by default:
  Agent Builder (`list_agents`, `get_agent`, `create_agent`, `update_agent_draft`, `set_agent_skills`,
  `set_agent_knowledge_sources`, `test_agent`, `get_agent_readiness`, `publish_agent`,
  `attach_agent_to_channel`, `upsert_skill`, `manage_skill_versions`), Knowledge Base Authoring
  (`list_knowledge_base_documents`, `create_knowledge_base_folder`, `upsert_knowledge_base_document`,
  `crawl_website`, `upsert_faq_entries`), Contact Data Model (`manage_custom_fields`, `manage_lists`) and
  Flows (`validate_flow`, `save_flow_draft`, `publish_flow`, `test_flow`). All existing tools are unchanged.
- Safety: agents are always created unpublished and inactive; `publish_agent` and `publish_flow` need
  `confirm=true` and carry the destructive annotation; edits go to the draft (with `base_revision` and one
  automatic retry on conflict); creates are idempotent by name/slug/key.
- Added MCP prompts `build_conversational_agent`, `write_skill`, `design_agent_flow` and MCP resources
  `sendseven://guides/{flow-format-spec,skills-and-goals,agent-fields,run-assistant-node}`, generated from
  developer_docs by `npm run generate:guides` (a test checks they are fresh).
- Permission errors: a 403 for a scope this connection was not granted is now `permission_missing`
  (names the scope and capability, tells the user to reconnect and approve it); a 403 caused by the user's role
  stays `forbidden` ("ask a tenant admin"). New always-available `check_permissions` tool lists granted and
  missing capabilities.
- 14 new OAuth scopes (41 total): `automation:read/create/update/publish`, `flows:read/write/publish`,
  `knowledge_base:create/update`, `custom_fields:read/create/update`, `lists:create/update`. Connected users
  must reconnect once to use the new tools.

- Fixed tool errors seen in production usage: `list_conversations`, `get_conversation`
  and `query_knowledge_base` no longer fail the whole call when the backend returns
  null fields (e.g. a conversation whose channel was removed); `send_reply` no longer
  needs `contacts:read` just to label the reply; `send_message_to_contact` normalises
  phone numbers, reuses an existing contact on a duplicate-contact 409, never creates
  a contact from a bare name, never auto-picks email, and reports a closed WhatsApp
  24-hour window as `whatsapp_window_expired`. `page_size` is clamped to 1..100.
  WhatsApp template send failures now carry the Meta error code.
- Added privacy-preserving tool-usage analytics (Workers Analytics Engine, metadata
  only, never arguments or results; see `docs/DEPLOYMENT.md`) and
  `scripts/usage-report.mjs`. The User-Agent and server info derive from
  `src/version.ts`.

- 0.3.5: contact owner support. `search_contacts` filters by `owner_user_id`
  (user id, `me`, `none`) and returns `owner_user_id` / `owner`;
  `create_contact` and `update_contact` accept `owner_user_id` (`null` removes).
- Added `set_out_of_office` and `end_out_of_office` tools (the connected
  user's own absence and substitute), bringing the total to 45 tools.

- Added `get_attachment_summary` tool (read the AI summary of an inbound
  image/PDF; scope `messages:read`), bringing the total to 43 tools.
- `get_conversation` attachments now include `ai_summary`,
  `ai_summary_available` and `ai_summary_credits`.
- `create_webhook` accepts the new `attachment.summarized` event.

Initial public release of the SendSeven MCP server — a hosted, remote Model
Context Protocol server for the SendSeven unified messaging platform.

- **42 tools across 8 OAuth capability groups**: Conversations, Messaging,
  Email, Contacts, Campaigns, Knowledge Base, Webhooks, and Team Chat Bots.
- **27 granular OAuth scopes**, grouped for consent.
- OAuth 2.0 + PKCE with Dynamic Client Registration (DCR); API-token
  authentication for developer/CI use.
- Streamable-HTTP transport at `https://mcp.sendseven.com/mcp`, deployed on
  Cloudflare Workers with Durable Objects and KV-backed OAuth state.

See [docs/TOOLS.md](docs/TOOLS.md) for the full tool reference.
