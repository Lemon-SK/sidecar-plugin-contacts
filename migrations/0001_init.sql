-- Contacts plugin schema. Applied by the host inside this plugin's own schema: never qualify a table name here.
CREATE TABLE IF NOT EXISTS contact_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'Company',
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    group_id TEXT REFERENCES contact_groups(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    mobile TEXT,
    role TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contacts_group_name_idx ON contacts (group_id, name ASC);

CREATE INDEX IF NOT EXISTS contacts_lower_name_idx ON contacts (lower(name));

CREATE INDEX IF NOT EXISTS contact_groups_name_idx ON contact_groups (name ASC);
