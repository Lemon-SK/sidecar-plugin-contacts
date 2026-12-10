/**
 * Sidecar SDK v1.1 runtime plugin "Contacts" (`plugin.contacts`) — CLIENT half (`index.tsx`).
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from this app's own
 * `/api/plugins/plugin.contacts/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so the
 * components share the host's single React instance — but the bundle may import ONLY `react`: no app modules, no
 * `node:*`, no npm packages. Icons are therefore small inline SVGs instead of `lucide-react`.
 *
 * Two contributions:
 *  - `pages`: the full-screen contacts directory mounted at `/p/plugin.contacts` (it receives `{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact contacts/groups summary card on the dashboard.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.contacts/...`, i.e. this plugin's own `server.ts` behind the
 * host's permission gate (`requiresPermission` in the manifest). The server owns authorisation; the UI renders a read-only
 * variant when the host-established actor is a viewer, and only administrators see the legacy import action.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type GroupType = 'Company' | 'Department' | 'Other';

type Group = {
    id: string;
    name: string;
    type: GroupType;
    description: string;
    contact_count: number;
    created_at: string;
    updated_at: string;
};

type ContactSocial = { type: string; value: string };

type Contact = {
    id: string;
    group_id: string;
    name: string;
    email: string;
    emails: string[];
    phone: string;
    mobile: string;
    role: string;
    notes: string;
    socials: ContactSocial[];
    avatar: string;
    group_name: string;
    created_at: string;
    updated_at: string;
};

type ContactDraft = {
    id: string | null;
    name: string;
    groupId: string;
    email: string;
    phone: string;
    mobile: string;
    role: string;
    notes: string;
};

type GroupDraft = {
    id: string | null;
    name: string;
    type: GroupType;
    description: string;
};

type ImportResult = { groups: number; contacts: number; truncated: boolean };

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string; actor?: { securityLevel?: string } };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.contacts';

const GROUP_TYPE_VALUES: readonly GroupType[] = ['Company', 'Department', 'Other'];
const GROUP_TYPE_LABELS: Record<GroupType, string> = { Company: 'Company', Department: 'Department', Other: 'Other' };
const GROUP_TYPE_BADGES: Record<GroupType, string> = {
    Company: 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400',
    Department: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
    Other: 'border-zinc-300 bg-zinc-100 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
};

const CARD = 'rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#111114]';
const SUB_CARD = 'rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900';
const INPUT = 'app-control w-full px-3 py-2 text-sm';
const LABEL = 'text-xs font-medium text-zinc-700 dark:text-zinc-300';
const PRIMARY_BUTTON = 'app-primary-button text-xs';
const SECONDARY_BUTTON = 'app-secondary-button text-xs';
const DANGER_BUTTON = 'app-danger-button text-xs';

const ERROR_COPY: Record<string, string> = {
    invalid_request: 'That request was not valid. Check the fields and try again.',
    invalid_group: 'That organization no longer exists. Pick another one.',
    not_found: 'That record no longer exists.',
    forbidden: 'You do not have permission to do that.',
    unavailable: 'The contacts service is unavailable right now.',
    conflict: 'That change conflicted with another edit. Reload and try again.',
    route_not_found: 'The contacts service could not be reached.',
    handler_missing: 'The contacts service is not ready yet.',
    plugin_handler_error: 'The contacts service could not complete that request.',
};

const errorCopy = (code: string): string => ERROR_COPY[code] ?? 'Something went wrong. Please try again.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asText = (value: unknown, fallback = '', max = 20_000): string =>
    typeof value === 'string' ? value.slice(0, max) : fallback;

const asCount = (value: unknown): number => {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
};

const asGroupType = (value: unknown): GroupType =>
    typeof value === 'string' && (GROUP_TYPE_VALUES as readonly string[]).includes(value) ? (value as GroupType) : 'Company';

/** Defensive read of the plugin's own API: an unexpected shape yields `null`, never a crash. */
const parseGroup = (value: unknown): Group | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null;
    return {
        id: value.id,
        name: value.name.slice(0, 120),
        type: asGroupType(value.type),
        description: asText(value.description, '', 500),
        contact_count: asCount(value.contact_count),
        created_at: asText(value.created_at, '', 40),
        updated_at: asText(value.updated_at, '', 40),
    };
};

const parseStringArray = (value: unknown): string[] => {
    let raw = value;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(raw)) return [];
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 12);
};

const parseSocials = (value: unknown): ContactSocial[] => {
    let raw = value;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(raw)) return [];
    return raw
        .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.type === 'string' && typeof s.value === 'string')
        .map(s => ({ type: s.type.trim().slice(0, 40), value: s.value.trim().slice(0, 300) }))
        .filter(s => s.type.length > 0 && s.value.length > 0)
        .slice(0, 16);
};

const parseContact = (value: unknown): Contact | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null;
    return {
        id: value.id,
        group_id: asText(value.group_id, '', 64),
        name: value.name.slice(0, 160),
        email: asText(value.email, '', 200),
        emails: parseStringArray(value.emails),
        phone: asText(value.phone, '', 40),
        mobile: asText(value.mobile, '', 40),
        role: asText(value.role, '', 120),
        notes: asText(value.notes, '', 2_000),
        socials: parseSocials(value.socials),
        avatar: asText(value.avatar, '', 500),
        group_name: asText(value.group_name, '', 120),
        created_at: asText(value.created_at, '', 40),
        updated_at: asText(value.updated_at, '', 40),
    };
};

const parseGroups = (value: unknown): Group[] =>
    Array.isArray(value) ? value.map(parseGroup).filter((group): group is Group => group !== null) : [];

const parseContacts = (value: unknown): Contact[] =>
    Array.isArray(value) ? value.map(parseContact).filter((contact): contact is Contact => contact !== null) : [];

/* -------------------------------------------------------------------------- */
/* Fetch + formatting helpers                                                 */
/* -------------------------------------------------------------------------- */

type JsonResult = { ok: true; body: unknown } | { ok: false; error: string };
type FetchOptions = { signal?: AbortSignal; method?: string; body?: unknown };

/** One same-origin JSON call to this plugin's own API. Never throws; a transport failure becomes `unavailable`. */
const requestJson = async (url: string, options: FetchOptions = {}): Promise<JsonResult> => {
    try {
        const headers: Record<string, string> = { accept: 'application/json' };
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        const response = await fetch(url, {
            method: options.method ?? 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers,
            signal: options.signal,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
            return { ok: false, error: isRecord(body) && typeof body.error === 'string' ? body.error : 'unavailable' };
        }
        return { ok: true, body };
    } catch {
        return { ok: false, error: 'unavailable' };
    }
};

const asDate = (value: string): Date | null => {
    if (value.length === 0) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

const formatWhen = (value: string): string => {
    const date = asDate(value);
    if (!date) return '—';
    const delta = Date.now() - date.getTime();
    if (delta < 60_000) return 'just now';
    if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
    if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
    if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d ago`;
    return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    });
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const mailHref = (value: string): string | null => (EMAIL_PATTERN.test(value) ? `mailto:${value}` : null);

const telHref = (value: string): string | null => {
    const cleaned = value.replace(/[^\d+]/g, '');
    return cleaned.replace(/\D/g, '').length >= 3 ? `tel:${cleaned}` : null;
};

const initials = (name: string): string =>
    name.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0).toUpperCase()).join('') || '?';

const contactDraft = (contact: Contact): ContactDraft => ({
    id: contact.id,
    name: contact.name,
    groupId: contact.group_id,
    email: contact.email,
    phone: contact.phone,
    mobile: contact.mobile,
    role: contact.role,
    notes: contact.notes,
});

const emptyContactDraft = (groupId: string): ContactDraft => ({
    id: null,
    name: '',
    groupId,
    email: '',
    phone: '',
    mobile: '',
    role: '',
    notes: '',
});

/* -------------------------------------------------------------------------- */
/* Small presentational pieces                                                */
/* -------------------------------------------------------------------------- */

const Badge = ({ children, className }: { children: ReactNode; className: string }) => (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 ${className}`}>
        {children}
    </span>
);

const GroupTypeBadge = ({ type }: { type: GroupType }) => (
    <Badge className={GROUP_TYPE_BADGES[type]}>{GROUP_TYPE_LABELS[type]}</Badge>
);

const Field = ({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) => (
    <div className="flex flex-col gap-1">
        <label className={LABEL} htmlFor={htmlFor}>{label}</label>
        {children}
    </div>
);

const Icon = ({ path, className = 'h-4 w-4' }: { path: string; className?: string }) => (
    <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
    >
        <path d={path} />
    </svg>
);

const PlusIcon = () => <Icon path="M12 5v14M5 12h14" className="h-3.5 w-3.5" />;
const SearchIcon = () => <Icon path="M21 21l-4.3-4.3M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z" className="h-4 w-4" />;
const TrashIcon = () => <Icon path="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" className="h-3.5 w-3.5" />;
const PencilIcon = () => <Icon path="M4 20h4L20 8a2.8 2.8 0 0 0-4-4L4 16v4ZM14 6l4 4" className="h-3.5 w-3.5" />;
const DownloadIcon = () => <Icon path="M12 3v12M7 10l5 5 5-5M4 21h16" className="h-3.5 w-3.5" />;
const MailIcon = () => <Icon path="M4 6h16v12H4zM4 7l8 6 8-6" className="h-3.5 w-3.5" />;
const PhoneIcon = () => <Icon path="M6 3h3l2 5-2 1a12 12 0 0 0 6 6l1-2 5 2v3a2 2 0 0 1-2 2A17 17 0 0 1 4 5a2 2 0 0 1 2-2Z" className="h-3.5 w-3.5" />;
const MobileIcon = () => <Icon path="M7 3h10v18H7zM11 18h2" className="h-3.5 w-3.5" />;
const BuildingIcon = () => (
    <Icon path="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16M15 9h4a1 1 0 0 1 1 1v11M8 8h3M8 12h3M8 16h3" className="h-4 w-4" />
);
const UsersIcon = () => (
    <Icon path="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" className="h-4 w-4" />
);

/* -------------------------------------------------------------------------- */
/* Contacts page                                                              */
/* -------------------------------------------------------------------------- */

export const ContactsPage = ({ apiBase, actor }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/')
        ? apiBase.replace(/\/+$/, '')
        : DEFAULT_API_BASE;

    const [selectedGroup, setSelectedGroup] = useState<string>('all');
    const [searchInput, setSearchInput] = useState('');
    const [query, setQuery] = useState('');
    const [refreshToken, setRefreshToken] = useState(0);
    const refresh = useCallback(() => setRefreshToken(token => token + 1), []);

    const [contacts, setContacts] = useState<Contact[]>([]);
    const [groups, setGroups] = useState<Group[]>([]);
    const [ungrouped, setUngrouped] = useState(0);
    const [listLoading, setListLoading] = useState(true);
    const [listError, setListError] = useState<string | null>(null);
    const [serverLevel, setServerLevel] = useState<string | null>(null);

    const [contactEditor, setContactEditor] = useState<ContactDraft | null>(null);
    const [contactSaving, setContactSaving] = useState(false);
    const [contactError, setContactError] = useState<string | null>(null);
    const [confirmDeleteContact, setConfirmDeleteContact] = useState(false);

    const [groupEditor, setGroupEditor] = useState<GroupDraft | null>(null);
    const [groupSaving, setGroupSaving] = useState(false);
    const [groupError, setGroupError] = useState<string | null>(null);
    const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);

    const [notice, setNotice] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const [importing, setImporting] = useState(false);
    const [importError, setImportError] = useState<string | null>(null);
    const [importResult, setImportResult] = useState<ImportResult | null>(null);
    const [hasMore, setHasMore] = useState(false);
    const [nextOffset, setNextOffset] = useState<number | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const listGenerationRef = useRef(0);
    const loadMoreControllerRef = useRef<AbortController | null>(null);

    const securityLevel = serverLevel ?? (typeof actor?.securityLevel === 'string' ? actor.securityLevel : 'viewer');
    const canWrite = securityLevel !== 'viewer';
    const isAdmin = securityLevel === 'administrator';

    /* ------------------------------ read ---------------------------------- */

    useEffect(() => {
        const timer = setTimeout(() => setQuery(searchInput.trim()), 250);
        return () => clearTimeout(timer);
    }, [searchInput]);

    useEffect(() => {
        let disposed = false;
        const generation = ++listGenerationRef.current;
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        setLoadingMore(false);
        const controller = new AbortController();
        setListLoading(true);
        setListError(null);

        const params = new URLSearchParams();
        if (selectedGroup !== 'all') params.set('groupId', selectedGroup);
        if (query.length > 0) params.set('q', query);
        const suffix = params.toString();

        void requestJson(`${base}/contacts${suffix.length > 0 ? `?${suffix}` : ''}`, { signal: controller.signal }).then(result => {
            if (disposed || listGenerationRef.current !== generation) return;
            if (!result.ok) {
                setListError(result.error);
                setListLoading(false);
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            setContacts(parseContacts(body.contacts));
            setGroups(parseGroups(body.groups));
            setUngrouped(asCount(body.ungrouped));
            setHasMore(body.hasMore === true);
            setNextOffset(typeof body.nextOffset === 'number' ? body.nextOffset : null);
            setServerLevel(typeof body.securityLevel === 'string' ? body.securityLevel : null);
            setListLoading(false);
        });

        return () => {
            disposed = true;
            controller.abort();
            loadMoreControllerRef.current?.abort();
            loadMoreControllerRef.current = null;
        };
    }, [base, selectedGroup, query, refreshToken]);

    const loadMoreContacts = async () => {
        if (loadingMore || !hasMore || nextOffset === null) return;
        const generation = listGenerationRef.current;
        loadMoreControllerRef.current?.abort();
        const controller = new AbortController();
        loadMoreControllerRef.current = controller;
        setLoadingMore(true);
        const params = new URLSearchParams();
        if (selectedGroup !== 'all') params.set('groupId', selectedGroup);
        if (query.length > 0) params.set('q', query);
        params.set('offset', String(nextOffset));
        const result = await requestJson(`${base}/contacts?${params.toString()}`, { signal: controller.signal });
        if (listGenerationRef.current !== generation || controller.signal.aborted) return;
        loadMoreControllerRef.current = null;
        setLoadingMore(false);
        if (!result.ok) {
            setActionError(result.error);
            return;
        }
        const body = isRecord(result.body) ? result.body : {};
        const more = parseContacts(body.contacts);
        setContacts(prev => {
            const seen = new Set(prev.map(c => c.id));
            return [...prev, ...more.filter(c => !seen.has(c.id))];
        });
        setHasMore(body.hasMore === true);
        setNextOffset(typeof body.nextOffset === 'number' ? body.nextOffset : null);
    };

    const totalContacts = useMemo(
        () => ungrouped + groups.reduce((sum, group) => sum + group.contact_count, 0),
        [groups, ungrouped],
    );

    const selectedGroupName = useMemo(() => {
        if (selectedGroup === 'all') return 'All contacts';
        if (selectedGroup === 'ungrouped') return 'Ungrouped';
        return groups.find(group => group.id === selectedGroup)?.name ?? 'Contacts';
    }, [groups, selectedGroup]);

    /* ------------------------------ writes -------------------------------- */

    const openCreateContact = () => {
        setContactError(null);
        setConfirmDeleteContact(false);
        setContactEditor(emptyContactDraft(selectedGroup !== 'all' && selectedGroup !== 'ungrouped' ? selectedGroup : ''));
    };

    const openEditContact = (contact: Contact) => {
        setContactError(null);
        setConfirmDeleteContact(false);
        setContactEditor(contactDraft(contact));
    };

    const saveContact = async () => {
        if (!contactEditor) return;
        const name = contactEditor.name.trim();
        if (name.length === 0) {
            setContactError('A name is required.');
            return;
        }
        setContactSaving(true);
        setContactError(null);
        setNotice(null);
        setActionError(null);

        const payload = {
            name,
            groupId: contactEditor.groupId.length > 0 ? contactEditor.groupId : null,
            email: contactEditor.email.trim() || null,
            phone: contactEditor.phone.trim() || null,
            mobile: contactEditor.mobile.trim() || null,
            role: contactEditor.role.trim() || null,
            notes: contactEditor.notes.trim() || null,
        };
        const result = contactEditor.id === null
            ? await requestJson(`${base}/contacts`, { method: 'POST', body: payload })
            : await requestJson(`${base}/contacts/${encodeURIComponent(contactEditor.id)}`, { method: 'PATCH', body: payload });
        setContactSaving(false);
        if (!result.ok) {
            setContactError(result.error);
            return;
        }
        setContactEditor(null);
        setConfirmDeleteContact(false);
        setNotice(contactEditor.id === null ? 'Contact added.' : 'Contact saved.');
        refresh();
    };

    const removeContact = async () => {
        if (!contactEditor || contactEditor.id === null) return;
        setContactSaving(true);
        setContactError(null);
        setNotice(null);
        setActionError(null);
        const result = await requestJson(`${base}/contacts/${encodeURIComponent(contactEditor.id)}`, { method: 'DELETE' });
        setContactSaving(false);
        if (!result.ok) {
            setContactError(result.error);
            return;
        }
        setContactEditor(null);
        setConfirmDeleteContact(false);
        setNotice('Contact deleted.');
        refresh();
    };

    const openCreateGroup = () => {
        setGroupError(null);
        setGroupEditor({ id: null, name: '', type: 'Company', description: '' });
    };

    const openEditGroup = (group: Group) => {
        setGroupError(null);
        setConfirmDeleteGroupId(null);
        setGroupEditor({ id: group.id, name: group.name, type: group.type, description: group.description });
    };

    const saveGroup = async () => {
        if (!groupEditor) return;
        const name = groupEditor.name.trim();
        if (name.length === 0) {
            setGroupError('A name is required.');
            return;
        }
        setGroupSaving(true);
        setGroupError(null);
        setNotice(null);
        setActionError(null);

        const payload = { name, type: groupEditor.type, description: groupEditor.description.trim() || null };
        const result = groupEditor.id === null
            ? await requestJson(`${base}/groups`, { method: 'POST', body: payload })
            : await requestJson(`${base}/groups/${encodeURIComponent(groupEditor.id)}`, { method: 'PATCH', body: payload });
        setGroupSaving(false);
        if (!result.ok) {
            setGroupError(result.error);
            return;
        }
        setGroupEditor(null);
        setNotice(groupEditor.id === null ? 'Organization added.' : 'Organization saved.');
        refresh();
    };

    const removeGroup = async (groupId: string) => {
        setGroupSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(`${base}/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
        setGroupSaving(false);
        if (!result.ok) {
            setActionError(result.error);
            return;
        }
        setConfirmDeleteGroupId(null);
        if (selectedGroup === groupId) setSelectedGroup('all');
        setNotice('Organization deleted. Its contacts are now ungrouped.');
        refresh();
    };

    const importLegacy = async () => {
        setImporting(true);
        setImportError(null);
        setImportResult(null);
        let groupCursor: string | null = null;
        let contactCursor: string | null = null;
        let totalGroups = 0;
        let totalContacts = 0;
        while (true) {
            const payload: Record<string, string> = {};
            if (groupCursor) payload.afterGroupId = groupCursor;
            if (contactCursor) payload.afterContactId = contactCursor;
            const result = await requestJson(`${base}/import-legacy`, {
                method: 'POST',
                body: payload,
            });
            if (!result.ok) {
                setImporting(false);
                setImportError(result.error);
                if (totalGroups > 0 || totalContacts > 0) {
                    setImportResult({ groups: totalGroups, contacts: totalContacts, truncated: true });
                    refresh();
                }
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            totalGroups += asCount(body.importedGroups);
            totalContacts += asCount(body.importedContacts);
            const nextGroupCursor = typeof body.nextAfterGroupId === 'string' && body.nextAfterGroupId.length > 0
                ? body.nextAfterGroupId : null;
            const nextContactCursor = typeof body.nextAfterContactId === 'string' && body.nextAfterContactId.length > 0
                ? body.nextAfterContactId : null;
            const progressed = nextGroupCursor !== groupCursor || nextContactCursor !== contactCursor;
            if (body.truncated !== true || (!nextGroupCursor && !nextContactCursor) || !progressed) {
                setImporting(false);
                setImportResult({ groups: totalGroups, contacts: totalContacts, truncated: body.truncated === true });
                refresh();
                return;
            }
            groupCursor = nextGroupCursor;
            contactCursor = nextContactCursor;
        }
    };

    /* ------------------------------ render -------------------------------- */

    const filterRow = (id: string, label: string, count: number) => {
        const active = selectedGroup === id;
        return (
            <button
                key={id}
                type="button"
                onClick={() => setSelectedGroup(id)}
                aria-pressed={active}
                className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                    active
                        ? 'border-blue-500/30 bg-blue-500/5 font-medium text-blue-700 dark:text-blue-300'
                        : 'border-transparent text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900'
                }`}
            >
                <span className="truncate">{label}</span>
                <span className="shrink-0 text-[10px] text-zinc-400">{count}</span>
            </button>
        );
    };

    return (
        <section className="app-panel flex flex-col gap-4 p-4 sm:p-5" data-plugin-page="contacts-home">
            <style>{`
[data-contacts-split]{display:grid;gap:1rem;align-items:start;grid-template-columns:minmax(0,1fr);}
@media (min-width:1024px){[data-contacts-split]{grid-template-columns:minmax(0,17rem) minmax(0,1fr);}}
[data-contacts-scroll]{max-height:calc(100vh - 20rem);overflow-y:auto;}
`}</style>

            <section className={`${CARD} p-4 sm:p-5`}>
                <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 flex-col gap-1">
                        <p className="app-eyebrow flex items-center gap-1.5">
                            <UsersIcon /> Contacts
                        </p>
                        <h1 className="app-title">Client directory</h1>
                        <p className="app-subtitle">
                            Shared organizations and contacts for the whole team, searchable and grouped by company.
                            {!canWrite ? ' Your account has read-only access.' : ''}
                        </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {isAdmin ? (
                            <button
                                type="button"
                                className={SECONDARY_BUTTON}
                                onClick={() => void importLegacy()}
                                disabled={importing}
                            >
                                <DownloadIcon /> {importing ? 'Importing…' : 'Import legacy contacts'}
                            </button>
                        ) : null}
                        {canWrite ? (
                            <button type="button" className={PRIMARY_BUTTON} onClick={openCreateContact}>
                                <PlusIcon /> New Contact
                            </button>
                        ) : null}
                    </div>
                </header>

                {importError ? (
                    <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                        Legacy import failed: {errorCopy(importError)}
                    </p>
                ) : null}
                {importResult ? (
                    <p className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                        Imported {importResult.groups} organization{importResult.groups === 1 ? '' : 's'} and{' '}
                        {importResult.contacts} contact{importResult.contacts === 1 ? '' : 's'}.
                        {importResult.truncated ? ' The legacy export was truncated; run the import again to continue.' : ''}
                    </p>
                ) : null}
                {actionError ? (
                    <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                        {errorCopy(actionError)}
                    </p>
                ) : null}
                {notice ? (
                    <p className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                        {notice}
                    </p>
                ) : null}
            </section>

            <div data-contacts-split>
                <aside className={`${CARD} flex min-w-0 flex-col gap-3 p-3`} data-contacts-groups>
                    <div className="flex items-center justify-between px-1">
                        <p className="app-section-label">Organizations</p>
                        {canWrite ? (
                            <button
                                type="button"
                                className="rounded-md p-1 text-zinc-500 transition hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                onClick={openCreateGroup}
                                aria-label="New organization"
                                title="New organization"
                            >
                                <PlusIcon />
                            </button>
                        ) : null}
                    </div>

                    <div className="flex flex-col gap-0.5">
                        {filterRow('all', 'All contacts', totalContacts)}
                        {filterRow('ungrouped', 'Ungrouped', ungrouped)}
                    </div>

                    <div className="border-t border-zinc-200 dark:border-zinc-800" />

                    {groups.length === 0 ? (
                        <p className="px-1 text-[11px] leading-5 text-zinc-500">
                            No organizations yet.{canWrite ? ' Add the first one above.' : ''}
                        </p>
                    ) : (
                        <ul className="flex flex-col gap-0.5">
                            {groups.map(group => (
                                <li key={group.id} className="group flex items-center gap-1">
                                    <span className="min-w-0 flex-1">
                                        {filterRow(group.id, group.name, group.contact_count)}
                                    </span>
                                    {canWrite ? (
                                        <span className="flex shrink-0 items-center">
                                            <button
                                                type="button"
                                                className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                                                onClick={() => openEditGroup(group)}
                                                aria-label={`Edit ${group.name}`}
                                                title="Edit organization"
                                            >
                                                <PencilIcon />
                                            </button>
                                            <button
                                                type="button"
                                                className="rounded-md p-1 text-zinc-400 transition hover:bg-red-500/10 hover:text-red-600"
                                                onClick={() => setConfirmDeleteGroupId(group.id)}
                                                aria-label={`Delete ${group.name}`}
                                                title="Delete organization"
                                            >
                                                <TrashIcon />
                                            </button>
                                        </span>
                                    ) : null}
                                </li>
                            ))}
                        </ul>
                    )}

                    {confirmDeleteGroupId ? (
                        <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-2">
                            <p className="text-[11px] leading-5 text-red-700 dark:text-red-300">
                                Delete this organization? Its contacts stay, ungrouped.
                            </p>
                            <div className="mt-2 flex gap-2">
                                <button
                                    type="button"
                                    className={DANGER_BUTTON}
                                    onClick={() => void removeGroup(confirmDeleteGroupId)}
                                    disabled={groupSaving}
                                >
                                    Delete
                                </button>
                                <button
                                    type="button"
                                    className={SECONDARY_BUTTON}
                                    onClick={() => setConfirmDeleteGroupId(null)}
                                    disabled={groupSaving}
                                >
                                    Cancel
                                </button>
                            </div>
                        </div>
                    ) : null}
                </aside>

                <section className={`${CARD} flex min-w-0 flex-col gap-3 p-3 sm:p-4`}>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="shrink-0 text-zinc-400"><SearchIcon /></span>
                            <label className="sr-only" htmlFor="contacts-search">Search contacts</label>
                            <input
                                id="contacts-search"
                                type="search"
                                className={INPUT}
                                placeholder="Search name, e-mail, phone or role…"
                                value={searchInput}
                                onChange={event => setSearchInput(event.target.value)}
                            />
                        </div>
                        <p className="shrink-0 text-[11px] text-zinc-500" data-contacts-count>
                            {listLoading
                                ? 'Loading…'
                                : `${contacts.length} ${contacts.length === 1 ? 'contact' : 'contacts'}${query.length > 0 ? ' found' : ''}`}
                        </p>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-b border-zinc-200 pb-2 dark:border-zinc-800">
                        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{selectedGroupName}</h2>
                        {canWrite ? (
                            <button type="button" className={SECONDARY_BUTTON} onClick={openCreateContact}>
                                <PlusIcon /> Add contact
                            </button>
                        ) : null}
                    </div>

                    {listError ? (
                        <p role="alert" className="app-panel-muted px-2.5 py-3 text-xs leading-5 text-red-600 dark:text-red-400">
                            {errorCopy(listError)}
                        </p>
                    ) : listLoading ? (
                        <p className="p-6 text-center text-xs leading-5 text-zinc-500">Loading contacts…</p>
                    ) : contacts.length === 0 ? (
                        <div className="app-panel-muted px-3 py-6 text-center">
                            <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">No contacts here</p>
                            <p className="mt-1 text-[11px] leading-5 text-zinc-500">
                                {query.length > 0
                                    ? 'Nothing matches this search.'
                                    : canWrite ? 'Add the first contact for this organization.' : 'Nothing has been added yet.'}
                            </p>
                        </div>
                    ) : (
                        <ul className="flex flex-col gap-1.5" data-contacts-scroll data-contacts-list>
                            {contacts.map(contact => {
                                const mail = mailHref(contact.email);
                                const phone = telHref(contact.phone);
                                const mobile = telHref(contact.mobile);
                                return (
                                    <li
                                        key={contact.id}
                                        className="rounded-xl border border-zinc-200 px-3 py-2.5 transition hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700"
                                    >
                                        <div className="flex items-start justify-between gap-3">
                                            <div className="flex min-w-0 items-start gap-2.5">
                                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-[11px] font-semibold text-zinc-500 dark:bg-zinc-800 dark:text-zinc-300">
                                                    {initials(contact.name)}
                                                </span>
                                                <div className="min-w-0">
                                                    <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
                                                        {contact.name}
                                                    </p>
                                                    <div className="mt-1 flex flex-wrap items-center gap-1">
                                                        {contact.role.length > 0 ? (
                                                            <Badge className="border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300">
                                                                {contact.role}
                                                            </Badge>
                                                        ) : null}
                                                        {contact.group_name.length > 0 ? (
                                                            <Badge className="border-zinc-300 bg-zinc-100 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                                                                {contact.group_name}
                                                            </Badge>
                                                        ) : (
                                                            <Badge className="border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                                                                Ungrouped
                                                            </Badge>
                                                        )}
                                                    </div>
                                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                                                        {mail ? (
                                                            <a href={mail} className="inline-flex items-center gap-1 text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                                                                <MailIcon /> {contact.email}
                                                            </a>
                                                        ) : contact.email.length > 0 ? (
                                                            <span className="inline-flex items-center gap-1 text-zinc-500"><MailIcon /> {contact.email}</span>
                                                        ) : null}
                                                        {phone ? (
                                                            <a href={phone} className="inline-flex items-center gap-1 text-zinc-600 underline-offset-2 hover:underline dark:text-zinc-300">
                                                                <PhoneIcon /> {contact.phone}
                                                            </a>
                                                        ) : null}
                                                        {mobile ? (
                                                            <a href={mobile} className="inline-flex items-center gap-1 text-zinc-600 underline-offset-2 hover:underline dark:text-zinc-300">
                                                                <MobileIcon /> {contact.mobile}
                                                            </a>
                                                        ) : null}
                                                    </div>
                                                    {contact.notes.length > 0 ? (
                                                        <p className="mt-1 line-clamp-2 text-[11px] leading-5 text-zinc-500">{contact.notes}</p>
                                                    ) : null}
                                                </div>
                                            </div>
                                            {canWrite ? (
                                                <span className="flex shrink-0 items-center gap-1">
                                                    <button
                                                        type="button"
                                                        className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                                                        onClick={() => openEditContact(contact)}
                                                        aria-label={`Edit ${contact.name}`}
                                                    >
                                                        <PencilIcon />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="rounded-md p-1 text-zinc-400 transition hover:bg-red-500/10 hover:text-red-600"
                                                        onClick={() => {
                                                            setContactError(null);
                                                            setConfirmDeleteContact(false);
                                                            setContactEditor(contactDraft(contact));
                                                        }}
                                                        aria-label={`Delete ${contact.name}`}
                                                    >
                                                        <TrashIcon />
                                                    </button>
                                                </span>
                                            ) : null}
                                        </div>
                                        {(contact.emails.filter(e => e !== contact.email).length > 0 || contact.socials.length > 0) ? (
                                            <div className="mt-1.5 flex flex-wrap gap-2 text-[11px] text-zinc-500">
                                                {contact.emails.filter(e => e !== contact.email).map(extra => (
                                                    <a key={extra} href={`mailto:${extra}`} className="underline decoration-zinc-400 underline-offset-2 hover:text-zinc-800 dark:hover:text-zinc-200">
                                                        {extra}
                                                    </a>
                                                ))}
                                                {contact.socials.map((s, idx) => (
                                                    <span key={`${s.type}-${idx}`} className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                                                        {s.type}: {s.value}
                                                    </span>
                                                ))}
                                            </div>
                                        ) : null}
                                        <p className="mt-1.5 text-[10px] text-zinc-400">
                                            Updated {formatWhen(contact.updated_at)}
                                            {contact.group_name.length > 0 ? ` · ${contact.group_name}` : ''}
                                        </p>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {hasMore ? (
                        <div className="flex justify-center pt-1">
                            <button
                                type="button"
                                className={SECONDARY_BUTTON}
                                onClick={() => void loadMoreContacts()}
                                disabled={loadingMore}
                            >
                                {loadingMore ? 'Loading more…' : 'Load more contacts'}
                            </button>
                        </div>
                    ) : null}

                    <p className="text-[10px] text-zinc-400">
                        {totalContacts} contact{totalContacts === 1 ? '' : 's'} · {groups.length} organization{groups.length === 1 ? '' : 's'}
                    </p>
                </section>
            </div>

            {contactEditor ? (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="contacts-editor-title">
                    <button
                        type="button"
                        aria-label="Close contact dialog"
                        className="absolute inset-0"
                        style={{ backgroundColor: 'rgba(9, 9, 11, 0.6)' }}
                        onClick={() => setContactEditor(null)}
                    />
                    <div className={`${CARD} relative my-auto max-h-[90vh] w-full max-w-lg overflow-y-auto p-5 shadow-2xl`}>
                        <h2 id="contacts-editor-title" className="app-title">
                            {contactEditor.id === null ? 'New contact' : 'Edit contact'}
                        </h2>
                        <p className="app-subtitle">
                            {contactEditor.id === null
                                ? 'Add a person to the shared client directory.'
                                : `Update ${contactEditor.name || 'this contact'}.`}
                        </p>

                        {contactError ? (
                            <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                                {errorCopy(contactError)}
                            </p>
                        ) : null}

                        <div className="mt-4 grid gap-3 sm:grid-cols-2">
                            <div className="sm:col-span-2">
                                <Field label="Name" htmlFor="contact-name">
                                    <input
                                        id="contact-name"
                                        className={INPUT}
                                        value={contactEditor.name}
                                        maxLength={160}
                                        autoFocus
                                        placeholder="Full name"
                                        onChange={event => setContactEditor(current => current ? { ...current, name: event.target.value } : current)}
                                    />
                                </Field>
                            </div>
                            <Field label="Organization" htmlFor="contact-group">
                                <select
                                    id="contact-group"
                                    className={INPUT}
                                    value={contactEditor.groupId}
                                    onChange={event => setContactEditor(current => current ? { ...current, groupId: event.target.value } : current)}
                                >
                                    <option value="">Ungrouped</option>
                                    {groups.map(group => (
                                        <option key={group.id} value={group.id}>{group.name}</option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Role" htmlFor="contact-role">
                                <input
                                    id="contact-role"
                                    className={INPUT}
                                    value={contactEditor.role}
                                    maxLength={120}
                                    placeholder="Job title"
                                    onChange={event => setContactEditor(current => current ? { ...current, role: event.target.value } : current)}
                                />
                            </Field>
                            <div className="sm:col-span-2">
                                <Field label="E-mail" htmlFor="contact-email">
                                    <input
                                        id="contact-email"
                                        className={INPUT}
                                        type="email"
                                        value={contactEditor.email}
                                        maxLength={200}
                                        placeholder="name@example.com"
                                        onChange={event => setContactEditor(current => current ? { ...current, email: event.target.value } : current)}
                                    />
                                </Field>
                            </div>
                            <Field label="Phone" htmlFor="contact-phone">
                                <input
                                    id="contact-phone"
                                    className={INPUT}
                                    type="tel"
                                    value={contactEditor.phone}
                                    maxLength={40}
                                    placeholder="Office number"
                                    onChange={event => setContactEditor(current => current ? { ...current, phone: event.target.value } : current)}
                                />
                            </Field>
                            <Field label="Mobile" htmlFor="contact-mobile">
                                <input
                                    id="contact-mobile"
                                    className={INPUT}
                                    type="tel"
                                    value={contactEditor.mobile}
                                    maxLength={40}
                                    placeholder="Mobile number"
                                    onChange={event => setContactEditor(current => current ? { ...current, mobile: event.target.value } : current)}
                                />
                            </Field>
                            <div className="sm:col-span-2">
                                <Field label="Notes" htmlFor="contact-notes">
                                    <textarea
                                        id="contact-notes"
                                        className={INPUT}
                                        rows={3}
                                        value={contactEditor.notes}
                                        maxLength={2_000}
                                        placeholder="Anything the team should know…"
                                        onChange={event => setContactEditor(current => current ? { ...current, notes: event.target.value } : current)}
                                    />
                                </Field>
                            </div>
                        </div>

                        {contactEditor.id !== null ? (
                            confirmDeleteContact ? (
                                <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-2">
                                    <span className="text-xs text-red-700 dark:text-red-300">
                                        Delete {contactEditor.name || 'this contact'}?
                                    </span>
                                    <button type="button" className={DANGER_BUTTON} onClick={() => void removeContact()} disabled={contactSaving}>
                                        Delete contact
                                    </button>
                                    <button type="button" className={SECONDARY_BUTTON} onClick={() => setConfirmDeleteContact(false)} disabled={contactSaving}>
                                        Cancel
                                    </button>
                                </div>
                            ) : (
                                <button
                                    type="button"
                                    className="mt-4 inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-500/10 dark:text-red-300"
                                    onClick={() => setConfirmDeleteContact(true)}
                                >
                                    <TrashIcon /> Delete contact
                                </button>
                            )
                        ) : null}

                        <div className="mt-4 flex justify-end gap-2">
                            <button type="button" className={SECONDARY_BUTTON} onClick={() => setContactEditor(null)} disabled={contactSaving}>
                                Cancel
                            </button>
                            <button type="button" className={PRIMARY_BUTTON} onClick={() => void saveContact()} disabled={contactSaving}>
                                {contactSaving ? 'Saving…' : contactEditor.id === null ? 'Add contact' : 'Save changes'}
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}

            {groupEditor ? (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="contacts-group-title">
                    <button
                        type="button"
                        aria-label="Close organization dialog"
                        className="absolute inset-0"
                        style={{ backgroundColor: 'rgba(9, 9, 11, 0.6)' }}
                        onClick={() => setGroupEditor(null)}
                    />
                    <div className={`${CARD} relative my-auto w-full max-w-md p-5 shadow-2xl`}>
                        <h2 id="contacts-group-title" className="app-title">
                            {groupEditor.id === null ? 'New organization' : 'Edit organization'}
                        </h2>
                        <p className="app-subtitle">Organizations group contacts by company, department or anything else.</p>

                        {groupError ? (
                            <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                                {errorCopy(groupError)}
                            </p>
                        ) : null}

                        <div className="mt-4 flex flex-col gap-3">
                            <Field label="Name" htmlFor="group-name">
                                <input
                                    id="group-name"
                                    className={INPUT}
                                    value={groupEditor.name}
                                    maxLength={120}
                                    autoFocus
                                    placeholder="Acme Corp"
                                    onChange={event => setGroupEditor(current => current ? { ...current, name: event.target.value } : current)}
                                />
                            </Field>
                            <Field label="Type" htmlFor="group-type">
                                <select
                                    id="group-type"
                                    className={INPUT}
                                    value={groupEditor.type}
                                    onChange={event => setGroupEditor(current => current ? { ...current, type: asGroupType(event.target.value) } : current)}
                                >
                                    {GROUP_TYPE_VALUES.map(type => (
                                        <option key={type} value={type}>{GROUP_TYPE_LABELS[type]}</option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Description" htmlFor="group-description">
                                <textarea
                                    id="group-description"
                                    className={INPUT}
                                    rows={3}
                                    value={groupEditor.description}
                                    maxLength={500}
                                    placeholder="What this organization is (optional)"
                                    onChange={event => setGroupEditor(current => current ? { ...current, description: event.target.value } : current)}
                                />
                            </Field>
                            {groupEditor.id !== null ? (
                                <p className="text-[11px] text-zinc-500">
                                    Deleting this organization keeps its contacts and moves them to Ungrouped.
                                </p>
                            ) : null}
                        </div>

                        <div className="mt-4 flex justify-end gap-2">
                            <button type="button" className={SECONDARY_BUTTON} onClick={() => setGroupEditor(null)} disabled={groupSaving}>
                                Cancel
                            </button>
                            <button type="button" className={PRIMARY_BUTTON} onClick={() => void saveGroup()} disabled={groupSaving}>
                                {groupSaving ? 'Saving…' : groupEditor.id === null ? 'Add organization' : 'Save changes'}
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Dashboard widget                                                           */
/* -------------------------------------------------------------------------- */

export const ContactsSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [stats, setStats] = useState<{ totalContacts: number; totalGroups: number; recent: Contact[] } | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let disposed = false;
        const controller = new AbortController();
        void requestJson(`${DEFAULT_API_BASE}/stats`, { signal: controller.signal }).then(result => {
            if (disposed) return;
            if (!result.ok) {
                setFailed(true);
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            setStats({
                totalContacts: asCount(body.totalContacts),
                totalGroups: asCount(body.totalGroups),
                recent: parseContacts(body.recent).slice(0, 5),
            });
        });
        return () => { disposed = true; controller.abort(); };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    return (
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="contacts-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow">Contacts</p>
                <h3 className="app-title">Client directory</h3>
            </header>

            {failed ? (
                <p className="app-subtitle">The contacts directory is unavailable right now.</p>
            ) : !stats ? (
                <p className="app-subtitle" data-contacts-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="app-subtitle" data-contacts-summary-total={stats.totalContacts}>
                        {stats.totalContacts === 1 ? '1 contact' : `${stats.totalContacts} contacts`} across{' '}
                        {stats.totalGroups === 1 ? '1 organization' : `${stats.totalGroups} organizations`} for {who}.
                    </p>
                    <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(4.5rem, 1fr))' }}>
                        <div className="rounded-lg border border-zinc-200 px-2 py-1.5 dark:border-zinc-800">
                            <p className="text-lg font-semibold leading-6 text-blue-600 dark:text-blue-400">{stats.totalContacts}</p>
                            <p className="text-[10px] uppercase tracking-wide text-zinc-400">Contacts</p>
                        </div>
                        <div className="rounded-lg border border-zinc-200 px-2 py-1.5 dark:border-zinc-800">
                            <p className="text-lg font-semibold leading-6 text-emerald-600 dark:text-emerald-300">{stats.totalGroups}</p>
                            <p className="text-[10px] uppercase tracking-wide text-zinc-400">Groups</p>
                        </div>
                    </div>
                    {stats.recent.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-contacts-summary-recent>
                            {stats.recent.map(contact => (
                                <li key={contact.id} className="flex items-center justify-between gap-2">
                                    <a
                                        href="/p/plugin.contacts"
                                        className="truncate text-xs text-zinc-700 hover:text-blue-600 hover:underline dark:text-zinc-300"
                                    >
                                        <span className="font-medium">{contact.name}</span>
                                        {contact.group_name.length > 0 ? (
                                            <span className="ml-1 text-[10px] text-zinc-400">{contact.group_name}</span>
                                        ) : null}
                                    </a>
                                    <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(contact.updated_at)}</span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-xs leading-5 text-zinc-500">No contacts yet.</p>
                    )}
                </>
            )}

            <a href="/p/plugin.contacts" className="mt-2 text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open Contacts
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the
 * matched id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'contacts-home', component: ContactsPage }],
    dashboardWidgets: [{ id: 'contacts-summary', component: ContactsSummaryWidget }],
};

export default { extensions };
