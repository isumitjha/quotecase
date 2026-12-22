import type { Auth } from "../auth.ts";
import type { S3Config } from "../config.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { ipKey, type Limiter, type LimitName } from "../limits.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";
import type { ChatModel } from "./ai.ts";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface Settings {
    /** Shown on every page and email. */
    name: string;
    filesDir: string;
    /** Uploads are written here first; it must be on the same disk as filesDir to move quickly. */
    tmpDir: string;
    s3: S3Config | null;
    maxUploadBytes: number;
    mediaUrlMinutes: number;
    /**
     * A file outside the database listing deleted recordings by ID and creation time (nothing
     * personal), so a restore from an older backup can delete them again. Null to keep none.
     */
    erasureLog?: string | null;
    /** The engine new recordings are transcribed with, or null if transcription is off. */
    engine: string | null;
}

/** The transcription worker, as the rest of the app sees it. */
export interface Jobs {
    /** A job was queued: start it if the worker is idle. */
    wake(): void;
    /** A recording was deleted: stop its running job, if any. */
    cancel(mediaId: number): void;
}

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links in emails and answers. */
    baseUrl: string;
    now: () => number;
    settings: Settings;
    jobs: Jobs;
    /** The model for suggestions, or null when AI help is off. */
    ai: ChatModel | null;
    fetch: FetchLike;
    log: (message: string) => void;
}

/** Who is calling. The local CLI is the operator and may do anything. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; via: "session" | "token" };

export interface UserRow {
    id: number;
    email: string;
    name: string;
    admin: number;
    password_hash: string | null;
    totp_secret: string | null;
    totp_pending: string | null;
    totp_last_step: number;
    disabled: number;
    created_at: number;
}

export interface Viewer {
    principal: Principal;
    user: UserRow | null;
    ip: string;
    /** Work to do once the change is committed (removing files, for example). */
    after: (() => Promise<void>)[];
}

export type P = Record<string, unknown>;

export const isOperator = (v: Viewer) => v.principal.kind === "operator";
export const isAdmin = (v: Viewer) => isOperator(v) || v.user?.admin === 1;

export function userId(v: Viewer): number | null {
    return v.user?.id ?? null;
}

/** Who did it, for the audit log. */
export function actor(v: Viewer): string {
    if (v.principal.kind === "operator") return "operator";
    if (v.user) return `user:${v.user.email}`;
    return `ip:${v.ip}`;
}

/**
 * One line in the audit log. Subjects and details hold IDs and counts, never transcript text,
 * names or titles, so deleting a participant's data leaves nothing personal behind here.
 */
export function audit(
    ctx: Ctx,
    who: string,
    action: string,
    subject: unknown = "",
    detail: unknown = "",
) {
    ctx.db.run(
        "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $actor, $action, $subject, $detail)",
        {
            at: ctx.now(),
            actor: who,
            action,
            subject: String(subject),
            detail: typeof detail === "string" ? detail : JSON.stringify(detail),
        },
    );
}

/** Rate limits apply to everyone except the local CLI. */
export function limit(ctx: Ctx, v: Viewer, name: LimitName, key?: string): void {
    if (isOperator(v)) return;
    ctx.limiter.take(name, key ?? (v.user ? `user:${v.user.id}` : ipKey(v.ip)));
}

export const iso = (ms: number | null | undefined) =>
    ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number): string {
    const s = cleanText(String(value ?? ""));
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

/** A date such as 2026-03-01 (or a full ISO time) as milliseconds. */
export function date(value: unknown, field: string): number {
    const s = String(value ?? "").trim();
    const ms = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(s)
        ? Date.parse(s)
        : Number.NaN;
    if (!Number.isFinite(ms)) throw badRequest(`${field} must be a date such as 2026-03-01`);
    return ms;
}

/** A comma-separated list of positive IDs, such as "4,9,12", without repeats. */
export function ids(value: unknown, field: string, max = 200): number[] {
    const parts = String(value ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (parts.length > max) throw badRequest(`${field} may list at most ${max} IDs`);
    const out: number[] = [];
    for (const s of parts) {
        if (!/^\d{1,15}$/.test(s) || Number(s) < 1)
            throw badRequest(`${field} must be a list of IDs such as 4,9,12`);
        if (!out.includes(Number(s))) out.push(Number(s));
    }
    return out;
}

// --- projects and roles ----------------------------------------------------------------------

export type Role = "viewer" | "editor" | "owner";
export const ROLES = ["owner", "editor", "viewer"] as const;
const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export interface ProjectRow {
    id: number;
    slug: string;
    name: string;
    description: string;
    created_at: number;
}

/** The caller's role in a project: the operator owns everything; non-members have none. */
export function roleIn(ctx: Ctx, v: Viewer, projectId: number): Role | null {
    if (isOperator(v)) return "owner";
    if (v.user === null) return null;
    return (
        ctx.db.get<{ role: Role }>(
            "SELECT role FROM members WHERE project_id = $p AND user_id = $u",
            {
                p: projectId,
                u: v.user.id,
            },
        )?.role ?? null
    );
}

/**
 * Checks the caller's role in a project. Non-members get "not found", the same answer as for
 * a project that doesn't exist, so IDs and names reveal nothing.
 */
export function need(ctx: Ctx, v: Viewer, projectId: number, role: Role, what = "not found"): Role {
    const have = roleIn(ctx, v, projectId);
    if (have === null) throw notFound(what);
    if (RANK[have] < RANK[role]) throw forbidden(`this needs the ${role} role in the project`);
    return have;
}

export function projectBySlug(ctx: Ctx, v: Viewer, slug: unknown, role: Role): ProjectRow {
    const row = ctx.db.get<ProjectRow>("SELECT * FROM projects WHERE slug = $s", {
        s: String(slug ?? ""),
    });
    if (row === undefined) throw notFound("no such project");
    need(ctx, v, row.id, role, "no such project");
    return row;
}

/** The project IDs the caller can read: their memberships, or every project for the operator. */
export function readableProjects(ctx: Ctx, v: Viewer): number[] {
    if (isOperator(v))
        return ctx.db.all<{ id: number }>("SELECT id FROM projects").map((r) => r.id);
    if (v.user === null) return [];
    return ctx.db
        .all<{ project_id: number }>("SELECT project_id FROM members WHERE user_id = $u", {
            u: v.user.id,
        })
        .map((r) => r.project_id);
}

/** Loads a row that belongs to a project and checks the caller's role there. */
export function owned<T extends { project_id: number }>(
    ctx: Ctx,
    v: Viewer,
    sql: string,
    id: unknown,
    role: Role,
    what: string,
): T {
    const row = ctx.db.get<T>(sql, { id: Number(id) });
    if (row === undefined) throw notFound(`no such ${what}`);
    need(ctx, v, row.project_id, role, `no such ${what}`);
    return row;
}

export function requireUser(v: Viewer): number {
    if (v.user === null) throw new ApiError(401, "sign in first");
    return v.user.id;
}
