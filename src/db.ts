import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it. Recordings themselves live in the files directory or a bucket; the database
// holds transcripts, highlights and everything else, and is the only copy of the signing key.

export const APP_ID = "quotecase";

// Search rows are keyed by rowid = item id * 8 + kind, so a row can be found and deleted
// without scanning the index.
export const KIND_CODE = { segment: 1, highlight: 2, note: 3, insight: 4, media: 5 } as const;
export type SearchKind = keyof typeof KIND_CODE;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    admin INTEGER NOT NULL DEFAULT 0,
    -- NULL until the user sets a password and an authenticator; until then they sign in with
    -- one-time links sent by email.
    password_hash TEXT,
    totp_secret TEXT,
    -- A secret shown to the user while they add it to their authenticator, not yet confirmed.
    totp_pending TEXT,
    -- The last 30-second step a code was accepted for, so a code works only once.
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS magic_links (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members (user_id);
CREATE TABLE IF NOT EXISTS studies (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS participants (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT,
    notes TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    study_id INTEGER NOT NULL REFERENCES studies (id) ON DELETE CASCADE,
    participant_id INTEGER REFERENCES participants (id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('audio', 'video', 'document')),
    -- Worked out from the file's first bytes, never from the name or the uploader's claim.
    mime TEXT,
    -- Shown to members; never used as a path or passed to a program.
    original_name TEXT,
    -- NULL for text without a file (imported from another tool).
    storage TEXT CHECK (storage IN ('disk', 's3')),
    location TEXT,
    size INTEGER,
    sha256 TEXT,
    duration_ms INTEGER,
    language TEXT,
    status TEXT NOT NULL CHECK (status IN ('stored', 'queued', 'transcribing', 'transcribed', 'failed')),
    error TEXT,
    recorded_at INTEGER,
    source TEXT NOT NULL DEFAULT 'upload',
    external_id TEXT,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_project ON media (project_id, study_id);
CREATE INDEX IF NOT EXISTS media_participant ON media (participant_id);
CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    -- NULL for text documents, which have no timeline.
    start_ms INTEGER,
    end_ms INTEGER,
    speaker TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    edited INTEGER NOT NULL DEFAULT 0,
    UNIQUE (media_id, idx)
);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    engine TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, id);
CREATE TABLE IF NOT EXISTS tag_groups (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    group_id INTEGER REFERENCES tag_groups (id) ON DELETE SET NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS highlights (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    -- Where the quote is: from a character in one segment to a character in the same or a
    -- later segment. Transcript edits move these so the quote stays on the same words.
    start_segment INTEGER NOT NULL REFERENCES segments (id) ON DELETE CASCADE,
    start_offset INTEGER NOT NULL,
    end_segment INTEGER NOT NULL REFERENCES segments (id) ON DELETE CASCADE,
    end_offset INTEGER NOT NULL,
    quote TEXT NOT NULL,
    start_ms INTEGER,
    end_ms INTEGER,
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS highlights_media ON highlights (media_id);
CREATE INDEX IF NOT EXISTS highlights_segments ON highlights (start_segment, end_segment);
CREATE TABLE IF NOT EXISTS highlight_tags (
    highlight_id INTEGER NOT NULL REFERENCES highlights (id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
    PRIMARY KEY (highlight_id, tag_id)
);
CREATE INDEX IF NOT EXISTS highlight_tags_tag ON highlight_tags (tag_id);
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    study_id INTEGER REFERENCES studies (id) ON DELETE CASCADE,
    media_id INTEGER REFERENCES media (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS insights (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    source TEXT NOT NULL DEFAULT 'quotecase',
    external_id TEXT,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
-- The evidence of an insight. Every insight has at least one.
CREATE TABLE IF NOT EXISTS citations (
    insight_id INTEGER NOT NULL REFERENCES insights (id) ON DELETE CASCADE,
    highlight_id INTEGER NOT NULL REFERENCES highlights (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (insight_id, highlight_id)
);
CREATE INDEX IF NOT EXISTS citations_highlight ON citations (highlight_id);
CREATE TABLE IF NOT EXISTS shares (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('insight', 'reel')),
    insight_id INTEGER REFERENCES insights (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    redact INTEGER NOT NULL DEFAULT 0,
    playback INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    views INTEGER NOT NULL DEFAULT 0,
    last_viewed_at INTEGER,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    CHECK (kind = 'reel' OR insight_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS share_items (
    share_id INTEGER NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
    highlight_id INTEGER NOT NULL REFERENCES highlights (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (share_id, highlight_id)
);
CREATE INDEX IF NOT EXISTS share_items_highlight ON share_items (highlight_id);
-- Model output waiting for a person: nothing in it is applied until someone accepts it.
CREATE TABLE IF NOT EXISTS suggestions (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('tags', 'insight')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
    payload TEXT NOT NULL,
    model TEXT NOT NULL,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    decided_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS suggestion_highlights (
    suggestion_id INTEGER NOT NULL REFERENCES suggestions (id) ON DELETE CASCADE,
    highlight_id INTEGER NOT NULL REFERENCES highlights (id) ON DELETE CASCADE,
    PRIMARY KEY (suggestion_id, highlight_id)
);
CREATE INDEX IF NOT EXISTS suggestion_highlights_highlight ON suggestion_highlights (highlight_id);
-- Files of deleted recordings still to be removed from disk or the bucket (retried until done).
CREATE TABLE IF NOT EXISTS file_removals (
    id INTEGER PRIMARY KEY,
    storage TEXT NOT NULL CHECK (storage IN ('disk', 's3')),
    location TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    send_after INTEGER NOT NULL,
    sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS studies_external ON studies (project_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS participants_external ON participants (project_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_external ON media (project_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS highlights_external ON highlights (project_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notes_external ON notes (project_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS insights_external ON insights (project_id, source, external_id) WHERE external_id IS NOT NULL;

-- Full-text search over everything people write or say. Kept in step by triggers, so a row
-- removed in any way (including cascades) leaves the index too.
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
    body,
    project UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS segments_ai AFTER INSERT ON segments BEGIN
    INSERT INTO search (rowid, body, project)
        SELECT new.id * 8 + 1, new.text, m.project_id FROM media m WHERE m.id = new.media_id;
END;
CREATE TRIGGER IF NOT EXISTS segments_au AFTER UPDATE OF text ON segments BEGIN
    UPDATE search SET body = new.text WHERE rowid = new.id * 8 + 1;
END;
CREATE TRIGGER IF NOT EXISTS segments_ad AFTER DELETE ON segments BEGIN
    DELETE FROM search WHERE rowid = old.id * 8 + 1;
END;
CREATE TRIGGER IF NOT EXISTS highlights_ai AFTER INSERT ON highlights BEGIN
    INSERT INTO search (rowid, body, project)
        VALUES (new.id * 8 + 2, new.quote || char(10) || new.note, new.project_id);
END;
CREATE TRIGGER IF NOT EXISTS highlights_au AFTER UPDATE OF quote, note ON highlights BEGIN
    UPDATE search SET body = new.quote || char(10) || new.note WHERE rowid = new.id * 8 + 2;
END;
CREATE TRIGGER IF NOT EXISTS highlights_ad AFTER DELETE ON highlights BEGIN
    DELETE FROM search WHERE rowid = old.id * 8 + 2;
END;
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO search (rowid, body, project)
        VALUES (new.id * 8 + 3, new.title || char(10) || new.body, new.project_id);
END;
CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE OF title, body ON notes BEGIN
    UPDATE search SET body = new.title || char(10) || new.body WHERE rowid = new.id * 8 + 3;
END;
CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
    DELETE FROM search WHERE rowid = old.id * 8 + 3;
END;
CREATE TRIGGER IF NOT EXISTS insights_ai AFTER INSERT ON insights BEGIN
    INSERT INTO search (rowid, body, project)
        VALUES (new.id * 8 + 4, new.title || char(10) || new.body, new.project_id);
END;
CREATE TRIGGER IF NOT EXISTS insights_au AFTER UPDATE OF title, body ON insights BEGIN
    UPDATE search SET body = new.title || char(10) || new.body WHERE rowid = new.id * 8 + 4;
END;
CREATE TRIGGER IF NOT EXISTS insights_ad AFTER DELETE ON insights BEGIN
    DELETE FROM search WHERE rowid = old.id * 8 + 4;
END;
CREATE TRIGGER IF NOT EXISTS media_ai AFTER INSERT ON media BEGIN
    INSERT INTO search (rowid, body, project) VALUES (new.id * 8 + 5, new.title, new.project_id);
END;
CREATE TRIGGER IF NOT EXISTS media_au AFTER UPDATE OF title ON media BEGIN
    UPDATE search SET body = new.title WHERE rowid = new.id * 8 + 5;
END;
CREATE TRIGGER IF NOT EXISTS media_ad AFTER DELETE ON media BEGIN
    DELETE FROM search WHERE rowid = old.id * 8 + 5;
END;
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        // secure_delete overwrites deleted content instead of leaving it in free pages, so a
        // deleted transcript can't be read back from the file.
        this.sql.exec(
            "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;",
        );
        if (path !== ":memory:") {
            // It holds transcripts, participants' names and the signing key: owner only. SQLite
            // gives its WAL and shared-memory files the same permissions.
            chmodSync(path, 0o600);
            this.sql.exec("PRAGMA journal_mode = WAL;");
        }
        this.sql.exec(SCHEMA);
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
            // Deleted search rows leave the index at once, not at the next merge.
            this.sql.exec("INSERT INTO search (search, rank) VALUES ('secure-delete', 1)");
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        if (this.meta("secret") === null) this.setMeta("secret", randomBytes(32).toString("hex"));
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            // Queries with optional filters share one parameter object; unused names are fine.
            stmt.setAllowUnknownNamedParameters(true);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    setMeta(key: string, value: string): void {
        this.run(
            "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            { key, value },
        );
    }

    /** Writes the WAL back into the database file and empties it, so deleted data leaves it too. */
    checkpoint(): void {
        this.sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }

    get inTransaction(): boolean {
        return this.depth > 0;
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        let result: T;
        try {
            result = fn();
            if (result instanceof Promise) throw new Error("a transaction can't wait for I/O");
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
        this.depth--;
        if (undo) {
            this.abort(name);
            return result;
        }
        try {
            this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        } catch (err) {
            if (this.sql.isTransaction) this.abort(name);
            throw err;
        }
        return result;
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
