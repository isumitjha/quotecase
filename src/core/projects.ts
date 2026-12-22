import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { SLUG, slugify } from "../text.ts";
import {
    actor,
    audit,
    type Ctx,
    email,
    isAdmin,
    iso,
    line,
    need,
    owned,
    type P,
    type ProjectRow,
    projectBySlug,
    type Role,
    readableProjects,
    text,
    type Viewer,
} from "./context.ts";
import { inviteUser } from "./users.ts";

export function projectJson(ctx: Ctx, v: Viewer, p: ProjectRow) {
    const count = (sql: string) => (ctx.db.get<{ n: number }>(sql, { p: p.id }) as { n: number }).n;
    return {
        slug: p.slug,
        name: p.name,
        description: p.description,
        role: need(ctx, v, p.id, "viewer"),
        recordings: count("SELECT COUNT(*) AS n FROM media WHERE project_id = $p"),
        highlights: count("SELECT COUNT(*) AS n FROM highlights WHERE project_id = $p"),
        insights: count("SELECT COUNT(*) AS n FROM insights WHERE project_id = $p"),
        createdAt: iso(p.created_at),
    };
}

export function listProjects(ctx: Ctx, v: Viewer, _p: P) {
    const allowed = readableProjects(ctx, v);
    const rows = ctx.db.all<ProjectRow>(
        "SELECT * FROM projects WHERE id IN (SELECT value FROM json_each($ids)) ORDER BY name COLLATE NOCASE",
        { ids: JSON.stringify(allowed) },
    );
    return { projects: rows.map((r) => projectJson(ctx, v, r)) };
}

export function getProject(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    return {
        project: projectJson(ctx, v, project),
        studies: studiesOf(ctx, project.id),
        participants: participantsOf(ctx, project.id),
    };
}

/** Admins create projects and become their first owner. */
export function createProject(ctx: Ctx, v: Viewer, p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can create projects");
    const name = line(p.name, "name", 1, 120);
    const slug = p.slug === undefined || p.slug === "" ? slugify(name) : String(p.slug);
    if (!SLUG.test(slug)) throw badRequest("slug must be lower-case letters, digits and hyphens");
    if (ctx.db.get("SELECT 1 FROM projects WHERE slug = $s", { s: slug }))
        throw conflict(`a project called ${slug} exists already`);
    const now = ctx.now();
    const { id } = ctx.db.run(
        "INSERT INTO projects (slug, name, description, created_at) VALUES ($s, $n, $d, $now)",
        { s: slug, n: name, d: text(p.description, "description", 5000), now },
    );
    if (v.user)
        ctx.db.run(
            "INSERT INTO members (project_id, user_id, role, created_at) VALUES ($p, $u, 'owner', $now)",
            {
                p: id,
                u: v.user.id,
                now,
            },
        );
    // Every project starts with one study, so recordings have somewhere to go.
    ctx.db.run("INSERT INTO studies (project_id, name, created_at) VALUES ($p, 'General', $now)", {
        p: id,
        now,
    });
    audit(ctx, actor(v), "project.create", slug);
    return getProject(ctx, v, { project: slug });
}

export function updateProject(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "owner");
    ctx.db.run("UPDATE projects SET name = $n, description = $d WHERE id = $id", {
        n: p.name === undefined ? project.name : line(p.name, "name", 1, 120),
        d:
            p.description === undefined
                ? project.description
                : text(p.description, "description", 5000),
        id: project.id,
    });
    audit(ctx, actor(v), "project.update", project.slug);
    return getProject(ctx, v, { project: project.slug });
}

// --- members -----------------------------------------------------------------------------------

export function listMembers(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    const rows = ctx.db.all<{
        id: number;
        email: string;
        name: string;
        role: Role;
        created_at: number;
        linkOnly: number;
    }>(
        `SELECT u.id, u.email, u.name, m.role, m.created_at, (u.password_hash IS NULL) AS linkOnly
         FROM members m JOIN users u ON u.id = m.user_id WHERE m.project_id = $p ORDER BY u.email`,
        { p: project.id },
    );
    return {
        members: rows.map((r) => ({
            userId: r.id,
            email: r.email,
            name: r.name,
            role: r.role,
            signIn: r.linkOnly ? "email link" : "password and code",
            since: iso(r.created_at),
        })),
    };
}

/**
 * Adds someone to a project or changes their role. Owners can invite people who have no
 * account yet: the account is made and they get a one-time sign-in link by email.
 */
export function setMember(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "owner");
    const address = email(p.email);
    const role = String(p.role) as Role;
    let user = ctx.db.get<{ id: number }>("SELECT id FROM users WHERE email = $e", { e: address });
    const invited = user === undefined;
    if (user === undefined)
        user = {
            id: inviteUser(ctx, v, address, line(p.name ?? "", "name", 0, 120), project.name),
        };
    const current = ctx.db.get<{ role: Role }>(
        "SELECT role FROM members WHERE project_id = $p AND user_id = $u",
        {
            p: project.id,
            u: user.id,
        },
    );
    if (current?.role === "owner" && role !== "owner") lastOwnerGuard(ctx, project.id);
    ctx.db.run(
        `INSERT INTO members (project_id, user_id, role, created_at) VALUES ($p, $u, $r, $now)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role`,
        { p: project.id, u: user.id, r: role, now: ctx.now() },
    );
    audit(ctx, actor(v), "member.set", project.slug, { user: user.id, role, invited });
    return { ...listMembers(ctx, v, { project: project.slug }), invited };
}

function lastOwnerGuard(ctx: Ctx, projectId: number): void {
    const owners = (
        ctx.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM members WHERE project_id = $p AND role = 'owner'",
            { p: projectId },
        ) as {
            n: number;
        }
    ).n;
    if (owners <= 1)
        throw conflict("a project needs at least one owner; make someone else an owner first");
}

export function removeMember(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "owner");
    const row = ctx.db.get<{ role: Role }>(
        "SELECT role FROM members WHERE project_id = $p AND user_id = $u",
        {
            p: project.id,
            u: Number(p.user),
        },
    );
    if (row === undefined) throw notFound("no such member");
    if (row.role === "owner") lastOwnerGuard(ctx, project.id);
    ctx.db.run("DELETE FROM members WHERE project_id = $p AND user_id = $u", {
        p: project.id,
        u: Number(p.user),
    });
    audit(ctx, actor(v), "member.remove", project.slug, { user: Number(p.user) });
    return { removed: Number(p.user) };
}

// --- studies and participants ----------------------------------------------------------------

export function studiesOf(ctx: Ctx, projectId: number) {
    return ctx.db
        .all<{
            id: number;
            name: string;
            description: string;
            created_at: number;
            recordings: number;
        }>(
            `SELECT s.*, (SELECT COUNT(*) FROM media m WHERE m.study_id = s.id) AS recordings
             FROM studies s WHERE s.project_id = $p ORDER BY s.id`,
            { p: projectId },
        )
        .map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            recordings: s.recordings,
            createdAt: iso(s.created_at),
        }));
}

export function createStudy(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const { id } = ctx.db.run(
        "INSERT INTO studies (project_id, name, description, created_at) VALUES ($p, $n, $d, $now)",
        {
            p: project.id,
            n: line(p.name, "name", 1, 120),
            d: text(p.description, "description", 5000),
            now: ctx.now(),
        },
    );
    audit(ctx, actor(v), "study.create", id);
    return { study: studiesOf(ctx, project.id).find((s) => s.id === id) };
}

export function updateStudy(ctx: Ctx, v: Viewer, p: P) {
    const study = owned<{ id: number; project_id: number; name: string; description: string }>(
        ctx,
        v,
        "SELECT * FROM studies WHERE id = $id",
        p.study,
        "editor",
        "study",
    );
    ctx.db.run("UPDATE studies SET name = $n, description = $d WHERE id = $id", {
        n: p.name === undefined ? study.name : line(p.name, "name", 1, 120),
        d:
            p.description === undefined
                ? study.description
                : text(p.description, "description", 5000),
        id: study.id,
    });
    audit(ctx, actor(v), "study.update", study.id);
    return { study: studiesOf(ctx, study.project_id).find((s) => s.id === study.id) };
}

export interface ParticipantRow {
    id: number;
    project_id: number;
    name: string;
    email: string | null;
    notes: string;
    created_at: number;
}

export function participantsOf(ctx: Ctx, projectId: number) {
    return ctx.db
        .all<ParticipantRow & { recordings: number }>(
            `SELECT p.*, (SELECT COUNT(*) FROM media m WHERE m.participant_id = p.id) AS recordings
             FROM participants p WHERE p.project_id = $p ORDER BY p.name COLLATE NOCASE`,
            { p: projectId },
        )
        .map((r) => ({
            id: r.id,
            name: r.name,
            email: r.email,
            notes: r.notes,
            recordings: r.recordings,
        }));
}

/** A participant of this project, or a 400 (IDs from other projects are not accepted). */
export function participantIn(ctx: Ctx, projectId: number, id: unknown): number {
    const row = ctx.db.get<{ id: number }>(
        "SELECT id FROM participants WHERE id = $id AND project_id = $p",
        {
            id: Number(id),
            p: projectId,
        },
    );
    if (row === undefined)
        throw badRequest("participant is not one of this project's participants");
    return row.id;
}

export function createParticipant(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const { id } = ctx.db.run(
        "INSERT INTO participants (project_id, name, email, notes, created_at) VALUES ($p, $n, $e, $notes, $now)",
        {
            p: project.id,
            n: line(p.name, "name", 1, 120),
            e: p.email === undefined || p.email === "" ? null : email(p.email),
            notes: text(p.notes, "notes", 5000),
            now: ctx.now(),
        },
    );
    audit(ctx, actor(v), "participant.create", id);
    return { participant: participantsOf(ctx, project.id).find((x) => x.id === id) };
}

export function updateParticipant(ctx: Ctx, v: Viewer, p: P) {
    const row = owned<ParticipantRow>(
        ctx,
        v,
        "SELECT * FROM participants WHERE id = $id",
        p.participant,
        "editor",
        "participant",
    );
    ctx.db.run("UPDATE participants SET name = $n, email = $e, notes = $notes WHERE id = $id", {
        n: p.name === undefined ? row.name : line(p.name, "name", 1, 120),
        e: p.email === undefined ? row.email : p.email === "" ? null : email(p.email),
        notes: p.notes === undefined ? row.notes : text(p.notes, "notes", 5000),
        id: row.id,
    });
    audit(ctx, actor(v), "participant.update", row.id);
    return { participant: participantsOf(ctx, row.project_id).find((x) => x.id === row.id) };
}
