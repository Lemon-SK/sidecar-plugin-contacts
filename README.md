# Sidecar plugin — "Contacts" (`plugin.contacts`)

A standalone **Sidecar SDK v1.1 runtime plugin**: a private database schema, a server half behind
`/api/p/plugin.contacts/...`, a full-screen contacts directory at `/p/plugin.contacts`, a dashboard summary widget and an
AI context provider. Nothing in this folder depends on the host app's source: it is installed as a folder, bundled by the
host, and uninstalled the same way — no rebuild, no restart, no registry entry.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id `plugin.contacts`, version `1.0.0`, `sidecarCompat: ^1.1.0`, permissions (`read`, `write`), storage (`schema`, no `kv`), the `contacts-home` page, ten `apiRoutes`, and the declarative `nav` + `dashboardWidgets` extensions plus the `contacts-context` AI provider declaration. |
| `migrations/0001_init.sql` | The plugin's schema: `contact_groups`, `contacts` and their indexes. Unqualified SQL only — the host applies it inside `plg_contacts_<hash>`. |
| `server.ts` | The SERVER half, bundled to `dist/server.mjs`: all ten route handlers (`ctx.db`, `ctx.actor`, `ctx.host.legacy.readContacts`) and the `contacts-context` AI context provider. Imports only `zod`. |
| `index.tsx` | The CLIENT half, bundled to `dist/client.mjs`: `ContactsPage` (group sidebar filters, searchable directory, organization and contact editors, read-only viewer mode, admin legacy import) and `ContactsSummaryWidget`. Imports only `react`; icons are inline SVG. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, and point it at this folder. The manifest `id` identifies the plugin; the installed
   directory is named `plugin.contacts`.
3. The install compiles both halves, validates `migrations/*.sql`, and seeds the plugin **disabled**.
4. Enable it in the lifecycle card. The tables are created the first time the plugin's database is opened.
5. Open **Contacts** in the navigation, or go to `/p/plugin.contacts`.

## Table contract

The host's contacts bridge (AI tools, ticket ingestion, plugin host API) reads `contacts` in the plugin's schema and
expects these exact column names: `id`, `group_id`, `name`, `email`, `phone`, `mobile`, `role`, `notes`, `created_at`,
`updated_at`. Organizations live in `contact_groups` (`id`, `name`, `type`, `description`, `created_at`, `updated_at`);
a group delete sets its contacts' `group_id` to `NULL`, keeping the contacts.

## API

All routes are same-origin, session-authorised, and gated by `requiresPermission` before the handler runs.

| Method | Path | Permission | Behaviour |
| --- | --- | --- | --- |
| `GET` | `groups` | `read` | Every group with its live `contact_count`, the ungrouped total and the actor's security level. |
| `POST` | `groups` | `write` | Create an organization. `type` is `Company` (default) \| `Department` \| `Other`. |
| `PATCH` | `groups/:id` | `write` | Rename, retype or re-describe one organization. |
| `DELETE` | `groups/:id` | `write` | Delete one organization; its contacts stay, ungrouped. |
| `GET` | `contacts` | `read` | The directory, filtered by `?groupId=` (`all` \| `ungrouped` \| a group id) and searched with `?q=` across name, e-mail, phone, mobile and role. Returns `{ contacts, groups, ungrouped, securityLevel }`. |
| `POST` | `contacts` | `write` | Create one contact, optionally inside an existing group. |
| `PATCH` | `contacts/:id` | `write` | Update any editable field. A `null`/empty value clears that field explicitly. |
| `DELETE` | `contacts/:id` | `write` | Delete one contact. |
| `GET` | `stats` | `read` | `{ totalContacts, totalGroups, recent: [five most recently updated contacts] }` for the dashboard widget. |
| `POST` | `import-legacy` | `manage_settings` | One-time copy of the legacy platform contacts. Administrators only. |

Errors are fixed codes (`invalid_request`, `invalid_group`, `not_found`, `forbidden`, `unavailable`), never driver text.
Writes are validated with strict `zod` schemas: group type enum, e-mail format, trimmed length caps.

## Import legacy contacts

`POST /api/p/plugin.contacts/import-legacy` accepts an optional `{ afterContactId }` cursor and calls the host's read-only
export `ctx.host.legacy.readContacts(cursor ? { afterContactId: cursor } : undefined)` (which itself requires an
administrator and an enabled legacy contacts module). Each request consumes up to 40 pages:

- the legacy **groups** are inserted first with `ON CONFLICT (id) DO NOTHING`;
- the legacy **contacts** then use the same conflict rule, and a `group_id` that does not exist here is dropped to
  `NULL` instead of failing the page;
- legacy ids and timestamps are preserved, unreadable rows are skipped, and an invalid legacy e-mail becomes `NULL`.

The response is `{ importedGroups, importedContacts, truncated, nextAfterContactId }`, so running the import twice is safe.
The page exposes the same operation as **Import legacy contacts** to administrators only, and loops over
`nextAfterContactId` until `truncated === false`.

## AI context

`contacts-context` (declared in `extensionPoints.aiContextProviders`, implemented in `server.ts`) returns a bounded,
metadata-only summary: the contact total and the group total. Names, e-mail addresses, phone numbers and notes never leave
the plugin. It authorises against the host-established actor and degrades to a fixed reason (`unauthenticated`,
`unavailable`) instead of throwing.

## Storage

- **Schema** (`ctx.db`): `contact_groups`, `contacts`. Every statement is parameterized and targets unqualified table
  names. The host sets `search_path` for the plugin's own schema and denies writes while disabled.
- **KV** (`ctx.store`): not used by this version.

## Remove

**Remove from disk** in **Settings → Modules** disables the plugin and deletes the folder, keeping plugin data by
default. To also drop the schema, check the purge option and type `plugin.contacts` or `Contacts` exactly — that is
irreversible.

## Honest limits

- A plugin is trusted code: `permissions` is review metadata, not a sandbox.
- Import is a copy, not a sync: later edits in the legacy contacts module are not reflected here.
- The host-supplied page props are `{ subpath, apiBase }`; the read-only UI for viewers is driven by the actor security
  level the plugin's own API reports (and an optional `actor` prop when hand-mounted), never by client-side claims.
- Phone links use a `tel:` URI built from the stored digits; no number is validated or reformatted server-side.
