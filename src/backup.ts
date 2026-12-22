import { copyFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { APP_ID, type Db } from "./db.ts";

const LEASE_MS = 90_000;

export class BackupError extends Error {}

/** One server per database: a lease renewed while it runs, which restore also respects. */
export function takeLease(db: Db, owner: string, now: number): boolean {
    return db.tx(() => {
        const held = db.get<{ owner: string; expires_at: number }>(
            "SELECT owner, expires_at FROM lease WHERE id = 1",
        );
        if (held && held.owner !== owner && held.expires_at > now) return false;
        db.run(
            "INSERT INTO lease (id, owner, expires_at) VALUES (1, $o, $e) ON CONFLICT (id) DO UPDATE SET owner = $o, expires_at = $e",
            { o: owner, e: now + LEASE_MS },
        );
        return true;
    });
}

export function releaseLease(db: Db, owner: string): void {
    db.run("DELETE FROM lease WHERE id = 1 AND owner = $o", { o: owner });
}

export function leaseHeld(db: Db, now: number): boolean {
    return db.get("SELECT 1 FROM lease WHERE id = 1 AND expires_at > $now", { now }) !== undefined;
}

/**
 * A consistent copy of the database, safe to take while the server runs, never overwriting:
 * VACUUM INTO a new file that only its owner can read, since a copy holds transcripts,
 * participants' names and the signing key. The empty file is created first (0600, never overwriting), and
 * SQLite fills it in place.
 */
function copyInto(db: Db, file: string): void {
    try {
        writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            throw new BackupError(`${file} already exists; choose a new file name`);
        }
        throw err;
    }
    db.sql.prepare("VACUUM INTO ?").run(file);
}

export function backup(db: Db, file: string): { file: string; bytes: number } {
    copyInto(db, file);
    inspect(file);
    return { file, bytes: statSync(file).size };
}

export interface BackupSummary {
    projects: number;
    recordings: number;
    highlights: number;
    insights: number;
    users: number;
}

/** Checks that a file is an intact quotecase database and counts what is in it. */
export function inspect(file: string): BackupSummary {
    if (!existsSync(file)) throw new BackupError(`${file} does not exist`);
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(file, { readOnly: true });
    } catch {
        throw new BackupError(`${file} is not a SQLite database`);
    }
    try {
        const integrity = db.prepare("PRAGMA integrity_check").get() as
            | { integrity_check: string }
            | undefined;
        if (integrity?.integrity_check !== "ok") throw new BackupError(`${file} is damaged`);
        let app: { value: string } | undefined;
        try {
            app = db.prepare("SELECT value FROM meta WHERE key = 'app'").get() as
                | { value: string }
                | undefined;
        } catch {
            app = undefined;
        }
        if (app?.value !== APP_ID) throw new BackupError(`${file} is not a quotecase database`);
        const count = (table: string) =>
            (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        return {
            projects: count("projects"),
            recordings: count("media"),
            highlights: count("highlights"),
            insights: count("insights"),
            users: count("users"),
        };
    } catch (err) {
        if (err instanceof BackupError) throw err;
        throw new BackupError(`${file} could not be read: ${(err as Error).message}`);
    } finally {
        db.close();
    }
}

export interface RestoreResult {
    saved: string | null;
    summary: BackupSummary;
    apiTokens: { kept: number; dropped: number };
    /** Accounts whose password, authenticator and disabled state came from the replaced database. */
    carried: number;
    /** What is back to how it was in the backup, for the operator to check. */
    reverted: string[];
    /** Enabled admins in the restored database. */
    admins: string[];
}

interface Security {
    email: string;
    admin: number;
    disabled: number;
    password_hash: string | null;
    totp_secret: string | null;
    totp_last_step: number;
}

interface Membership {
    slug: string;
    email: string;
    role: string;
}

const MEMBERS = `SELECT p.slug, u.email, m.role FROM members m JOIN projects p ON p.id = m.project_id
                 JOIN users u ON u.id = m.user_id`;

/**
 * Replaces the database with a backup. Refuses while a server holds the lease. The current
 * database is first saved next to it as quotecase.db.before-restore-<time>.
 *
 * Security decisions made after the backup are not undone: each account keeps the password,
 * authenticator secret and disabled state it has in the database being replaced; sessions and
 * sign-in links are dropped; API tokens are dropped too, unless `keepApiTokens`, which keeps
 * only tokens that still worked in the database being replaced.
 */
export function restore(
    dbPath: string,
    file: string,
    now: number,
    open: (path: string) => Db,
    o: { keepApiTokens?: boolean } = {},
): RestoreResult {
    const summary = inspect(file);
    let saved: string | null = null;
    let current: { users: Security[]; tokens: string[]; members: Membership[] } | null = null;
    if (existsSync(dbPath)) {
        const db = open(dbPath);
        try {
            if (leaseHeld(db, now))
                throw new BackupError("a quotecase server is using this database; stop it first");
            current = {
                users: db.all<Security>(
                    "SELECT email, admin, disabled, password_hash, totp_secret, totp_last_step FROM users",
                ),
                tokens: db
                    .all<{ token_hash: string }>(
                        "SELECT t.token_hash FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE u.disabled = 0",
                    )
                    .map((r) => r.token_hash),
                members: db.all<Membership>(MEMBERS),
            };
            saved = `${dbPath}.before-restore-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
            copyInto(db, saved);
        } finally {
            db.close();
        }
    }
    const temp = `${dbPath}.restoring`;
    copyFileSync(file, temp);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    renameSync(temp, dbPath);
    const restored = open(dbPath);
    try {
        return restored.tx(() => {
            // A backup taken while the server ran carries its lease; the restored copy has no server yet.
            restored.run("DELETE FROM lease");
            restored.run("DELETE FROM sessions");
            restored.run("DELETE FROM magic_links");
            const reverted: string[] = [];
            let carried = 0;
            for (const u of current?.users ?? []) {
                const before = restored.get<{ admin: number }>(
                    "SELECT admin FROM users WHERE email = $e",
                    { e: u.email },
                );
                if (before === undefined) {
                    reverted.push(
                        `${u.email}: the account was made after the backup and is gone; create it again`,
                    );
                    continue;
                }
                restored.run(
                    "UPDATE users SET disabled = $d, password_hash = $h, totp_secret = $t, totp_last_step = $s WHERE email = $e",
                    {
                        d: u.disabled,
                        h: u.password_hash,
                        t: u.totp_secret,
                        s: u.totp_last_step,
                        e: u.email,
                    },
                );
                carried++;
                if (before.admin !== u.admin)
                    reverted.push(
                        `${u.email}: ${before.admin ? "is an admin again" : "is no longer an admin"}, as in the backup`,
                    );
            }
            if (current !== null) {
                const key = (m: Membership) => `${m.slug}\u0000${m.email}`;
                const back = new Map(restored.all<Membership>(MEMBERS).map((m) => [key(m), m]));
                const now = new Map(current.members.map((m) => [key(m), m]));
                for (const [k, m] of now) {
                    const b = back.get(k);
                    if (b === undefined)
                        reverted.push(
                            `${m.email}: no longer a member of ${m.slug} (was ${m.role})`,
                        );
                    else if (b.role !== m.role)
                        reverted.push(`${m.email}: ${b.role} of ${m.slug} again (was ${m.role})`);
                }
                for (const [k, b] of back)
                    if (!now.has(k)) reverted.push(`${b.email}: ${b.role} of ${b.slug} again`);
            }
            const count = () =>
                (
                    restored.get<{ n: number }>("SELECT COUNT(*) AS n FROM api_tokens") as {
                        n: number;
                    }
                ).n;
            const tokens = count();
            if (o.keepApiTokens && current !== null)
                restored.run(
                    `DELETE FROM api_tokens WHERE token_hash NOT IN (SELECT value FROM json_each($keep))
                       OR user_id IN (SELECT id FROM users WHERE disabled = 1)`,
                    { keep: JSON.stringify(current.tokens) },
                );
            else restored.run("DELETE FROM api_tokens");
            const kept = count();
            const admins = restored
                .all<{ email: string }>(
                    "SELECT email FROM users WHERE admin = 1 AND disabled = 0 ORDER BY email",
                )
                .map((r) => r.email);
            return {
                saved,
                summary,
                apiTokens: { kept, dropped: tokens - kept },
                carried,
                reverted,
                admins,
            };
        });
    } finally {
        restored.close();
    }
}
