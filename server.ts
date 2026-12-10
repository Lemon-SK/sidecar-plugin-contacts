/**
 * Sidecar SDK v1.1 runtime plugin "Contacts" (`plugin.contacts`) — SERVER half (`server.ts`).
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while this
 * plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar process with the application's own privileges — it
 * is trusted code, not a sandbox.
 *
 * What the host gives this file (SDK 1.1 runtime server contract):
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema. The host sets `search_path` to
 *    `plg_<slug>_<hash>` for every statement, so every table name is UNQUALIFIED (`contacts`, never `public.contacts`).
 *    Writes are denied while the plugin is disabled, and a statement must contain exactly one SQL statement.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the host — never by request input),
 *    `ctx.params` (`contacts/:id`), `ctx.query` (the query string, as strings), `ctx.body` (the parsed JSON body, write
 *    methods only), `ctx.method`, `ctx.path` and `ctx.host` (read-only tickets/contacts/kb plus `legacy.*` exports).
 *  - the `contacts-context` AI context provider is called as `read(actor, input, { db, store, host })`, also after migrations.
 *
 * A handler returns plain JSON (sent as `200`), or `{ status, body }` when the status matters. The host owns
 * authentication, the permission check (`apiRoutes[].requiresPermission`), the 15 s timeout, the CSRF/origin rules and the
 * migration run that happens BEFORE the first handler call — so the tables already exist here.
 *
 * Import rules of the runtime server bundler are strict on purpose: only RELATIVE files and `zod`. No `node:*`, no npm
 * packages, no dynamic `import()`, no `require`. Failures return a fixed `{ error: '<code>' }`, never driver text.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

/** The read-only legacy export used by `POST import-legacy` (administrators only, enforced by the host). */
type LegacyHostApi = {
    readonly legacy?: {
        readonly readContacts?: (options?: { afterContactId?: string }) => Promise<unknown>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly host?: LegacyHostApi | null;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** Stable, opaque ids. Imported legacy ids are UUIDs, which this pattern also accepts. */
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const asRowId = (value: unknown): string | null =>
    typeof value === 'string' && ROW_ID.test(value) ? value : null;

/** Fixed, non-secret failure classification for a raw driver error (driver text never escapes). */
const sqlErrorCode = (error: unknown): string => {
    if (!isRecord(error)) return '';
    return typeof error.code === 'string' ? error.code : '';
};

const actorLevel = (actor: Actor): string =>
    typeof actor?.securityLevel === 'string' && actor.securityLevel.length > 0 ? actor.securityLevel : 'viewer';

/** A bounded read of one query-string value (case preserved: `ILIKE` is already case-insensitive). */
const queryValue = (ctx: RouteContext, key: string, max: number): string => {
    const raw = ctx.query?.[key];
    return typeof raw === 'string' ? raw.trim().slice(0, max) : '';
};

const newId = (): string => {
    const source = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    return source.toLowerCase();
};

/* -------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* -------------------------------------------------------------------------- */

const GROUP_TYPES = ['Company', 'Department', 'Other'] as const;
type GroupType = (typeof GROUP_TYPES)[number];

const MAX_GROUP_NAME = 120;
const MAX_GROUP_DESCRIPTION = 500;
const MAX_NAME = 160;
const MAX_EMAIL = 200;
const MAX_PHONE = 40;
const MAX_ROLE = 120;
const MAX_NOTES = 2_000;
const MAX_LIST = 500;
const MAX_IMPORT_GROUPS = 5_000;
const MAX_IMPORT_CONTACTS = 20_000;
const IMPORT_CHUNK = 50;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ISO = (column: string): string =>
    `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** The `contacts` projection. The host's contacts bridge reads the bare column names, so they stay identical here. */
const CONTACT_COLUMNS = `c.id, c.group_id, c.name, c.email, c.emails, c.phone, c.mobile, c.role, c.notes, c.socials, c.avatar,
    g.name AS group_name,
    ${ISO('c.created_at')} AS created_at,
    ${ISO('c.updated_at')} AS updated_at`;

const GROUP_COLUMNS = `g.id, g.name, g.type, g.description,
    ${ISO('g.created_at')} AS created_at,
    ${ISO('g.updated_at')} AS updated_at`;

const GROUP_COLUMNS_WITH_COUNT = `${GROUP_COLUMNS}, count(c.id)::int AS contact_count`;

const asGroupType = (value: unknown): GroupType =>
    typeof value === 'string' && (GROUP_TYPES as readonly string[]).includes(value) ? (value as GroupType) : 'Company';

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

const optionalText = (value: unknown, max: number): string | null => {
    const trimmed = text(value, max).trim();
    return trimmed.length > 0 ? trimmed : null;
};

/** Timestamps are never guessed: an unreadable value falls back to `now()` only for imports. */
const timestamp = (value: unknown): string | null => {
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    return null;
};

const asInt = (value: unknown): number => {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
};

/** A syntactically valid e-mail survives; anything else becomes `null` so one bad legacy row cannot poison a contact. */
const normaliseEmail = (value: unknown): string | null => {
    const candidate = optionalText(value, MAX_EMAIL);
    return candidate !== null && EMAIL.test(candidate) ? candidate : null;
};

const emailSchema = z.string().trim().max(MAX_EMAIL).refine(
    value => value.length === 0 || EMAIL.test(value),
    'Expected an e-mail address.',
);

const optionalEmailSchema = z.union([emailSchema, z.literal(''), z.null()]).optional();

const groupTypeSchema = z.enum(GROUP_TYPES);

const groupCreateSchema = z.object({
    name: z.string().trim().min(1).max(MAX_GROUP_NAME),
    type: groupTypeSchema.optional(),
    description: z.string().trim().max(MAX_GROUP_DESCRIPTION).nullable().optional(),
}).strict();

const groupUpdateSchema = z.object({
    name: z.string().trim().min(1).max(MAX_GROUP_NAME).optional(),
    type: groupTypeSchema.optional(),
    description: z.string().trim().max(MAX_GROUP_DESCRIPTION).nullable().optional(),
}).strict();

const contactCreateSchema = z.object({
    groupId: z.string().trim().max(64).nullable().optional(),
    name: z.string().trim().min(1).max(MAX_NAME),
    email: optionalEmailSchema,
    phone: z.string().trim().max(MAX_PHONE).nullable().optional(),
    mobile: z.string().trim().max(MAX_PHONE).nullable().optional(),
    role: z.string().trim().max(MAX_ROLE).nullable().optional(),
    notes: z.string().trim().max(MAX_NOTES).nullable().optional(),
}).strict();

const contactUpdateSchema = z.object({
    groupId: z.string().trim().max(64).nullable().optional(),
    name: z.string().trim().min(1).max(MAX_NAME).optional(),
    email: optionalEmailSchema,
    phone: z.string().trim().max(MAX_PHONE).nullable().optional(),
    mobile: z.string().trim().max(MAX_PHONE).nullable().optional(),
    role: z.string().trim().max(MAX_ROLE).nullable().optional(),
    notes: z.string().trim().max(MAX_NOTES).nullable().optional(),
}).strict();

const importSchema = z.object({
    afterGroupId: z.string().trim().max(64).optional(),
    afterContactId: z.string().trim().max(64).optional(),
}).strict();

const emptyToNull = (value: string | null | undefined): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
};

/* -------------------------------------------------------------------------- */
/* Reads                                                                     */
/* -------------------------------------------------------------------------- */

/** All groups with their live contact count, ordered by name. */
const readGroups = async (database: SqlDatabase): Promise<Record<string, unknown>[]> => database.query(
    `SELECT ${GROUP_COLUMNS_WITH_COUNT}
       FROM contact_groups g
       LEFT JOIN contacts c ON c.group_id = g.id
      GROUP BY g.id, g.name, g.type, g.description, g.created_at, g.updated_at
      ORDER BY g.name ASC, g.id ASC`,
);

const readUngrouped = async (database: SqlDatabase): Promise<number> => {
    const rows = await database.query(`SELECT count(*)::int AS total FROM contacts WHERE group_id IS NULL`);
    return asInt(rows[0]?.total);
};

/** One contact with its group name, after a write. */
const readContact = async (database: SqlDatabase, id: string): Promise<Record<string, unknown> | null> => {
    const rows = await database.query(
        `SELECT ${CONTACT_COLUMNS}
           FROM contacts c
           LEFT JOIN contact_groups g ON g.id = c.group_id
          WHERE c.id = $1
          LIMIT 1`,
        [id],
    );
    return rows[0] ?? null;
};

/** One group with its contact count, after a write. */
const readGroup = async (database: SqlDatabase, id: string): Promise<Record<string, unknown> | null> => {
    const rows = await database.query(
        `SELECT ${GROUP_COLUMNS_WITH_COUNT}
           FROM contact_groups g
           LEFT JOIN contacts c ON c.group_id = g.id
          WHERE g.id = $1
          GROUP BY g.id, g.name, g.type, g.description, g.created_at, g.updated_at
          LIMIT 1`,
        [id],
    );
    return rows[0] ?? null;
};

const groupExists = async (database: SqlDatabase, id: string): Promise<boolean> => {
    const rows = await database.query(`SELECT id FROM contact_groups WHERE id = $1 LIMIT 1`, [id]);
    return rows.length > 0;
};

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/** GET groups — every group with its contact count, the ungrouped total and the actor's security level. */
const listGroups = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    try {
        const groups = await readGroups(database);
        const ungrouped = await readUngrouped(database);
        return ok({ groups, ungrouped, securityLevel: actorLevel(ctx.actor) });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST groups — create one organization/department/other group. */
const createGroup = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const parsed = groupCreateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;

    try {
        const id = newId();
        const rows = await database.query(
            `INSERT INTO contact_groups (id, name, type, description)
             VALUES ($1, $2, $3, $4::text)
             RETURNING id`,
            [id, input.name, input.type ?? 'Company', emptyToNull(input.description)],
        );
        if (!rows[0]) return fail(503, 'unavailable');
        return ok({ item: await readGroup(database, id) }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PATCH groups/:id — rename, retype or re-describe one group. */
const updateGroup = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');
    const parsed = groupUpdateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;
    if (Object.keys(input).length === 0) return fail(400, 'invalid_request');

    const hasDescription = input.description !== undefined;

    try {
        const rows = await database.query(
            `UPDATE contact_groups SET
                name = COALESCE($2::text, name),
                type = COALESCE($3::text, type),
                description = CASE WHEN $4::boolean THEN $5::text ELSE description END,
                updated_at = now()
              WHERE id = $1
              RETURNING id`,
            [
                id,
                input.name ?? null,
                input.type ?? null,
                hasDescription,
                hasDescription ? emptyToNull(input.description) : null,
            ],
        );
        if (!rows[0]) return fail(404, 'not_found');
        return ok({ item: await readGroup(database, id) });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE groups/:id — remove one group; its contacts stay, ungrouped (`ON DELETE SET NULL`). */
const deleteGroup = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query('DELETE FROM contact_groups WHERE id = $1 RETURNING id', [id]);
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/**
 * GET contacts — the directory, optionally filtered by `?groupId=` (`all` | `ungrouped` | a group id) and searched with
 * `?q=` across name, e-mail, phone, mobile and role. Returns the filtered contacts plus every group (with counts) and the
 * ungrouped total so the page can render its sidebar without a second call.
 */
const listContacts = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const groupFilter = queryValue(ctx, 'groupId', 64);
    const search = queryValue(ctx, 'q', 120);

    const where: string[] = [];
    const params: unknown[] = [];
    if (groupFilter === 'ungrouped' || groupFilter === 'none' || groupFilter === 'null') {
        where.push('c.group_id IS NULL');
    } else if (groupFilter.length > 0 && groupFilter !== 'all') {
        const groupId = asRowId(groupFilter);
        if (!groupId) return fail(400, 'invalid_request');
        params.push(groupId);
        where.push(`c.group_id = $${params.length}`);
    }
    const offsetRaw = Number(queryValue(ctx, 'offset', 12));
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.min(100_000, Math.trunc(offsetRaw))) : 0;
    const limitRaw = Number(queryValue(ctx, 'limit', 12));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MAX_LIST, Math.max(1, Math.trunc(limitRaw))) : 200;

    if (search.length > 0) {
        params.push(`%${search}%`);
        const index = params.length;
        where.push(`(c.name ILIKE $${index}
            OR coalesce(c.email, '') ILIKE $${index}
            OR coalesce(c.emails, '') ILIKE $${index}
            OR coalesce(c.socials, '') ILIKE $${index}
            OR coalesce(c.phone, '') ILIKE $${index}
            OR coalesce(c.mobile, '') ILIKE $${index}
            OR coalesce(c.role, '') ILIKE $${index})`);
    }
    params.push(limit + 1);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    try {
        const rows = await database.query(
            `SELECT ${CONTACT_COLUMNS}
               FROM contacts c
               LEFT JOIN contact_groups g ON g.id = c.group_id
              ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY c.name ASC, c.id ASC
              LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
            params,
        );
        const hasMore = rows.length > limit;
        const contacts = hasMore ? rows.slice(0, limit) : rows;
        const groups = await readGroups(database);
        const ungrouped = await readUngrouped(database);
        return ok({
            contacts,
            groups,
            ungrouped,
            hasMore,
            nextOffset: hasMore ? offset + contacts.length : null,
            securityLevel: actorLevel(ctx.actor),
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** Resolves and validates a requested `groupId` for a contact write (`null` clears it). */
const resolveGroupId = async (
    database: SqlDatabase,
    value: string | null | undefined,
): Promise<{ ok: true; groupId: string | null } | { ok: false; code: string }> => {
    const candidate = emptyToNull(value);
    if (candidate === null) return { ok: true, groupId: null };
    const groupId = asRowId(candidate);
    if (!groupId) return { ok: false, code: 'invalid_request' };
    if (!(await groupExists(database, groupId))) return { ok: false, code: 'invalid_group' };
    return { ok: true, groupId };
};

/** POST contacts — create one contact, optionally inside a group. */
const createContact = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const parsed = contactCreateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;

    try {
        const group = await resolveGroupId(database, input.groupId);
        if (!group.ok) return fail(400, group.code);
        const id = newId();
        const rows = await database.query(
            `INSERT INTO contacts (id, group_id, name, email, phone, mobile, role, notes)
             VALUES ($1, $2::text, $3, $4::text, $5::text, $6::text, $7::text, $8::text)
             RETURNING id`,
            [
                id,
                group.groupId,
                input.name,
                emptyToNull(input.email),
                emptyToNull(input.phone),
                emptyToNull(input.mobile),
                emptyToNull(input.role),
                emptyToNull(input.notes),
            ],
        );
        if (!rows[0]) return fail(503, 'unavailable');
        return ok({ item: await readContact(database, id) }, 201);
    } catch (error) {
        return sqlErrorCode(error) === '23503' ? fail(400, 'invalid_group') : fail(503, 'unavailable');
    }
};

/** PATCH contacts/:id — update any editable contact field; a `null`/empty field is cleared explicitly. */
const updateContact = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');
    const parsed = contactUpdateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;
    if (Object.keys(input).length === 0) return fail(400, 'invalid_request');

    const hasGroup = input.groupId !== undefined;
    const hasEmail = input.email !== undefined;
    const hasPhone = input.phone !== undefined;
    const hasMobile = input.mobile !== undefined;
    const hasRole = input.role !== undefined;
    const hasNotes = input.notes !== undefined;

    try {
        let groupId: string | null = null;
        if (hasGroup) {
            const group = await resolveGroupId(database, input.groupId);
            if (!group.ok) return fail(400, group.code);
            groupId = group.groupId;
        }
        const rows = await database.query(
            `UPDATE contacts SET
                group_id = CASE WHEN $2::boolean THEN $3::text ELSE group_id END,
                name = COALESCE($4::text, name),
                email = CASE WHEN $5::boolean THEN $6::text ELSE email END,
                phone = CASE WHEN $7::boolean THEN $8::text ELSE phone END,
                mobile = CASE WHEN $9::boolean THEN $10::text ELSE mobile END,
                role = CASE WHEN $11::boolean THEN $12::text ELSE role END,
                notes = CASE WHEN $13::boolean THEN $14::text ELSE notes END,
                updated_at = now()
              WHERE id = $1
              RETURNING id`,
            [
                id,
                hasGroup,
                groupId,
                input.name ?? null,
                hasEmail,
                hasEmail ? emptyToNull(input.email) : null,
                hasPhone,
                hasPhone ? emptyToNull(input.phone) : null,
                hasMobile,
                hasMobile ? emptyToNull(input.mobile) : null,
                hasRole,
                hasRole ? emptyToNull(input.role) : null,
                hasNotes,
                hasNotes ? emptyToNull(input.notes) : null,
            ],
        );
        if (!rows[0]) return fail(404, 'not_found');
        return ok({ item: await readContact(database, id) });
    } catch (error) {
        const code = sqlErrorCode(error);
        if (code === '23503') return fail(400, 'invalid_group');
        return fail(503, 'unavailable');
    }
};

/** DELETE contacts/:id — remove one contact. */
const deleteContact = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query('DELETE FROM contacts WHERE id = $1 RETURNING id', [id]);
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** GET stats — directory totals and the five most recently updated contacts for the dashboard widget. */
const contactsStats = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    try {
        const totals = await database.query(
            `SELECT (SELECT count(*)::int FROM contacts) AS total_contacts,
                    (SELECT count(*)::int FROM contact_groups) AS total_groups`,
        );
        const recent = await database.query(
            `SELECT ${CONTACT_COLUMNS}
               FROM contacts c
               LEFT JOIN contact_groups g ON g.id = c.group_id
              ORDER BY c.updated_at DESC, c.id ASC
              LIMIT 5`,
        );
        return ok({
            totalContacts: asInt(totals[0]?.total_contacts),
            totalGroups: asInt(totals[0]?.total_groups),
            recent,
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* One-time legacy import (administrators only)                                */
/* -------------------------------------------------------------------------- */

type NormalisedGroup = {
    id: string;
    name: string;
    type: GroupType;
    description: string | null;
    createdAt: string | null;
    updatedAt: string | null;
};

type NormalisedContact = {
    id: string;
    groupId: string | null;
    name: string;
    email: string | null;
    emails: string;
    phone: string | null;
    mobile: string | null;
    role: string | null;
    notes: string | null;
    socials: string;
    avatar: string | null;
    createdAt: string | null;
    updatedAt: string | null;
};

/** Maps one legacy group row; unreadable rows are skipped, never guessed. */
const normaliseLegacyGroup = (value: unknown): NormalisedGroup | null => {
    if (!isRecord(value)) return null;
    const id = asRowId(value.id);
    const name = text(value.name, MAX_GROUP_NAME).trim();
    if (!id || name.length === 0) return null;
    return {
        id,
        name,
        type: asGroupType(value.type),
        description: optionalText(value.description, MAX_GROUP_DESCRIPTION),
        createdAt: timestamp(value.createdAt ?? value.created_at),
        updatedAt: timestamp(value.updatedAt ?? value.updated_at),
    };
};

/** Maps one legacy contact row, preserving primary + additional e-mails, social links, and avatar URL. */
const normaliseLegacyContact = (value: unknown): NormalisedContact | null => {
    if (!isRecord(value)) return null;
    const id = asRowId(value.id);
    const name = text(value.name, MAX_NAME).trim();
    if (!id || name.length === 0) return null;
    const legacyEmails = Array.isArray(value.emails)
        ? value.emails.map(normaliseEmail).filter((e): e is string => e !== null)
        : [];
    const primaryEmail = normaliseEmail(value.email) ?? legacyEmails[0] ?? null;
    const allEmails = Array.from(new Set(primaryEmail ? [primaryEmail, ...legacyEmails] : legacyEmails)).slice(0, 12);
    const rawSocials = Array.isArray(value.socials) ? value.socials : [];
    const socials = rawSocials
        .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.type === 'string' && typeof s.value === 'string')
        .map(s => ({ type: s.type.trim().slice(0, 40), value: s.value.trim().slice(0, 300) }))
        .filter(s => s.type.length > 0 && s.value.length > 0)
        .slice(0, 16);
    const avatarRaw = optionalText(value.avatar, 500);
    const avatar = avatarRaw && (/^https?:\/\//i.test(avatarRaw) || avatarRaw.startsWith('/')) ? avatarRaw : null;
    const parentGroup = asRowId(value.groupId ?? value.group_id);
    return {
        id,
        groupId: parentGroup,
        name,
        email: primaryEmail,
        emails: JSON.stringify(allEmails),
        phone: optionalText(value.phone, MAX_PHONE),
        mobile: optionalText(value.mobile, MAX_PHONE),
        role: optionalText(value.role, MAX_ROLE),
        notes: optionalText(value.notes, MAX_NOTES),
        socials: JSON.stringify(socials),
        avatar,
        createdAt: timestamp(value.createdAt ?? value.created_at),
        updatedAt: timestamp(value.updatedAt ?? value.updated_at),
    };
};

const chunked = <T,>(rows: readonly T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let start = 0; start < rows.length; start += size) chunks.push(rows.slice(start, start + size));
    return chunks;
};

/** Inserts one chunk of groups; `ON CONFLICT (id) DO NOTHING` keeps a repeated import idempotent. */
const insertGroupChunk = async (database: SqlDatabase, chunk: readonly NormalisedGroup[]): Promise<number> => {
    const values = chunk.map((_, index) => {
        const base = index * 6;
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::text,
            COALESCE($${base + 5}::timestamptz, now()), COALESCE($${base + 6}::timestamptz, now()))`;
    }).join(', ');
    const params = chunk.flatMap(group => [
        group.id, group.name, group.type, group.description, group.createdAt, group.updatedAt,
    ]);
    const rows = await database.query(
        `INSERT INTO contact_groups (id, name, type, description, created_at, updated_at)
         VALUES ${values}
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        params,
    );
    return rows.length;
};

/** Inserts one chunk of contacts; a `group_id` that is not present in this plugin is dropped, never guessed. */
const insertContactChunk = async (database: SqlDatabase, chunk: readonly NormalisedContact[]): Promise<number> => {
    const values = chunk.map((_, index) => {
        const base = index * 13;
        return `($${base + 1}, $${base + 2}::text, $${base + 3}, $${base + 4}::text, $${base + 5}::text, $${base + 6}::text,
            $${base + 7}::text, $${base + 8}::text, $${base + 9}::text, $${base + 10}::text, $${base + 11}::text,
            COALESCE($${base + 12}::timestamptz, now()), COALESCE($${base + 13}::timestamptz, now()))`;
    }).join(', ');
    const params = chunk.flatMap(contact => [
        contact.id, contact.groupId, contact.name, contact.email, contact.emails, contact.phone, contact.mobile,
        contact.role, contact.notes, contact.socials, contact.avatar, contact.createdAt, contact.updatedAt,
    ]);
    const rows = await database.query(
        `INSERT INTO contacts (id, group_id, name, email, emails, phone, mobile, role, notes, socials, avatar, created_at, updated_at)
         VALUES ${values}
         ON CONFLICT (id) DO UPDATE SET
             emails = CASE WHEN contacts.emails = '[]' THEN EXCLUDED.emails ELSE contacts.emails END,
             socials = CASE WHEN contacts.socials = '[]' THEN EXCLUDED.socials ELSE contacts.socials END,
             avatar = COALESCE(contacts.avatar, EXCLUDED.avatar)
         WHERE (contacts.emails = '[]' AND EXCLUDED.emails <> '[]')
            OR (contacts.socials = '[]' AND EXCLUDED.socials <> '[]')
            OR (contacts.avatar IS NULL AND EXCLUDED.avatar IS NOT NULL)
         RETURNING id`,
        params,
    );
    return rows.length;
};

/**
 * POST import-legacy — copies the legacy platform Contacts module into this plugin once, page by page. Groups are
 * inserted first with `ON CONFLICT (id) DO NOTHING`; contacts then use the same conflict rule and only keep a `group_id`
 * that exists here. Up to 40 pages of 500 contacts are consumed per request, and the response carries the cursor for the
 * next page (`nextAfterContactId`) plus `truncated`, so running it again — or continuing — inserts nothing twice.
 */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    if (ctx.actor?.securityLevel !== 'administrator') return fail(403, 'forbidden');
    const reader = ctx.host?.legacy?.readContacts;
    if (typeof reader !== 'function') return fail(503, 'unavailable');

    const parsed = importSchema.safeParse(isRecord(ctx.body) ? ctx.body : {});
    if (!parsed.success) return fail(400, 'invalid_request');
    let groupCursor: string | null = asRowId(parsed.data.afterGroupId);
    if (parsed.data.afterGroupId !== undefined && groupCursor === null && parsed.data.afterGroupId.length > 0) {
        return fail(400, 'invalid_request');
    }
    let contactCursor: string | null = asRowId(parsed.data.afterContactId);
    if (parsed.data.afterContactId !== undefined && contactCursor === null && parsed.data.afterContactId.length > 0) {
        return fail(400, 'invalid_request');
    }

    let importedGroups = 0;
    let importedContacts = 0;
    let stillTruncated = false;

    try {
        for (let pageIndex = 0; pageIndex < 40; pageIndex++) {
            let exported: unknown;
            try {
                const req: { afterGroupId?: string; afterContactId?: string } = {};
                if (groupCursor) req.afterGroupId = groupCursor;
                if (contactCursor) req.afterContactId = contactCursor;
                exported = await (reader as (opts?: { afterGroupId?: string; afterContactId?: string }) => Promise<unknown>)(
                    groupCursor || contactCursor ? req : undefined,
                );
            } catch (error) {
                const code = isRecord(error) ? error.code : undefined;
                return code === 'forbidden' ? fail(403, 'forbidden') : fail(503, 'unavailable');
            }
            const source = isRecord(exported) ? exported : {};
            const rawGroups = Array.isArray(source.groups) ? source.groups : [];
            const rawContacts = Array.isArray(source.contacts) ? source.contacts : [];

            const groups: NormalisedGroup[] = [];
            const seenGroups = new Set<string>();
            for (const entry of rawGroups) {
                const group = normaliseLegacyGroup(entry);
                if (!group || seenGroups.has(group.id)) continue;
                seenGroups.add(group.id);
                groups.push(group);
            }
            for (const chunk of chunked(groups, IMPORT_CHUNK)) importedGroups += await insertGroupChunk(database, chunk);

            const contacts: NormalisedContact[] = [];
            const seenContacts = new Set<string>();
            for (const entry of rawContacts) {
                const contact = normaliseLegacyContact(entry);
                if (!contact || seenContacts.has(contact.id)) continue;
                seenContacts.add(contact.id);
                contacts.push(contact);
            }

            // Only link to groups that really exist here; a dangling legacy group id becomes an ungrouped contact.
            const requestedGroups = [...new Set(
                contacts.map(contact => contact.groupId).filter((id): id is string => id !== null),
            )];
            const presentGroups = new Set<string>();
            if (requestedGroups.length > 0) {
                const rows = await database.query(
                    `SELECT id FROM contact_groups WHERE id = ANY($1::text[])`,
                    [requestedGroups],
                );
                for (const row of rows) if (typeof row.id === 'string') presentGroups.add(row.id);
            }
            const linked = contacts.map(contact => ({
                ...contact,
                groupId: contact.groupId !== null && presentGroups.has(contact.groupId) ? contact.groupId : null,
            }));
            for (const chunk of chunked(linked, IMPORT_CHUNK)) importedContacts += await insertContactChunk(database, chunk);

            const nextGroupCursor = typeof source.nextAfterGroupId === 'string' && source.nextAfterGroupId.length > 0
                ? source.nextAfterGroupId : null;
            const nextContactCursor = typeof source.nextAfterContactId === 'string' && source.nextAfterContactId.length > 0
                ? source.nextAfterContactId : null;
            const progressed = nextGroupCursor !== groupCursor || nextContactCursor !== contactCursor;
            if (source.truncated !== true || (!nextGroupCursor && !nextContactCursor) || !progressed) {
                groupCursor = null;
                contactCursor = null;
                stillTruncated = false;
                break;
            }
            groupCursor = nextGroupCursor;
            contactCursor = nextContactCursor;
            stillTruncated = true;
        }

        return ok({
            importedGroups,
            importedContacts,
            truncated: stillTruncated,
            nextAfterGroupId: groupCursor,
            nextAfterContactId: contactCursor,
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const contactsContextProvider = {
    id: 'contacts-context',
    label: 'Contacts',
    scope: 'custom' as const,
    description: 'Metadata-only summary of the client organization and contact totals.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Bounded, non-secret projection: only the two totals leave the plugin. Names, e-mail addresses, phone numbers and
     * notes never do. Authorisation is decided from the host-established actor, and any failure degrades to a fixed reason
     * instead of leaking driver text.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        const id = actor?.userId ?? actor?.id;
        if (typeof id !== 'string' || id.length === 0) {
            return { data: { available: false, reason: 'unauthenticated' } };
        }
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const totals = await database.query(
                `SELECT (SELECT count(*)::int FROM contacts) AS total_contacts,
                        (SELECT count(*)::int FROM contact_groups) AS total_groups`,
            );
            return {
                data: {
                    available: true,
                    totalContacts: asInt(totals[0]?.total_contacts),
                    totalGroups: asInt(totals[0]?.total_groups),
                },
                sources: [{ type: 'plugin', label: 'Contacts', ref: 'plugin.contacts' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-groups', handler: listGroups },
    { id: 'create-group', handler: createGroup },
    { id: 'update-group', handler: updateGroup },
    { id: 'delete-group', handler: deleteGroup },
    { id: 'list-contacts', handler: listContacts },
    { id: 'create-contact', handler: createContact },
    { id: 'update-contact', handler: updateContact },
    { id: 'delete-contact', handler: deleteContact },
    { id: 'contacts-stats', handler: contactsStats },
    { id: 'import-legacy', handler: importLegacy },
];

export const aiContextProviders = [contactsContextProvider];

export default { routes, aiContextProviders };
