import { badRequest } from "../errors.ts";
import {
    actor,
    audit,
    type Ctx,
    ids,
    iso,
    line,
    owned,
    type P,
    projectBySlug,
    text,
    type Viewer,
} from "./context.ts";
import { type HighlightRow, highlightJson } from "./highlights.ts";

// An insight is a finding in a researcher's words, and it always shows its evidence: it can't
// be saved without at least one highlight of what a customer said.

export interface InsightRow {
    id: number;
    project_id: number;
    title: string;
    body: string;
    status: "draft" | "published";
    source: string;
    created_at: number;
    updated_at: number;
}

const INSIGHT_SQL = "SELECT * FROM insights WHERE id = $id";

/** Checks the cited highlights: at least one, all from this project. */
export function evidence(ctx: Ctx, projectId: number, value: unknown): number[] {
    const list = ids(value, "highlights", 100);
    if (list.length === 0) throw badRequest("an insight needs at least one highlight as evidence");
    const found = ctx.db.all<{ id: number }>(
        "SELECT id FROM highlights WHERE project_id = $p AND id IN (SELECT value FROM json_each($ids))",
        { p: projectId, ids: JSON.stringify(list) },
    );
    const missing = list.filter((id) => !found.some((f) => f.id === id));
    if (missing.length > 0)
        throw badRequest(`highlight ${missing.join(", ")} is not in this project`);
    return list;
}

function cite(ctx: Ctx, insightId: number, highlights: number[]): void {
    ctx.db.run("DELETE FROM citations WHERE insight_id = $i", { i: insightId });
    for (const [position, h] of highlights.entries())
        ctx.db.run(
            "INSERT INTO citations (insight_id, highlight_id, position) VALUES ($i, $h, $pos)",
            { i: insightId, h, pos: position },
        );
}

export function citationsOf(ctx: Ctx, insightId: number) {
    return ctx.db
        .all<HighlightRow>(
            "SELECT h.* FROM citations c JOIN highlights h ON h.id = c.highlight_id WHERE c.insight_id = $i ORDER BY c.position",
            { i: insightId },
        )
        .map((h) => highlightJson(ctx, h));
}

export function insightJson(ctx: Ctx, i: InsightRow) {
    const slug = (
        ctx.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id = $id", {
            id: i.project_id,
        }) as { slug: string }
    ).slug;
    return {
        id: i.id,
        project: slug,
        title: i.title,
        body: i.body,
        status: i.status,
        evidence: citationsOf(ctx, i.id),
        link: `${ctx.baseUrl}/p/${slug}/insights/${i.id}`,
        source: i.source,
        createdAt: iso(i.created_at),
        updatedAt: iso(i.updated_at),
    };
}

/** Saves an insight with its evidence; used by people and by accepting a drafted suggestion. */
export function saveInsight(
    ctx: Ctx,
    v: Viewer,
    projectId: number,
    fields: { title: string; body: string; status: string; highlights: number[] },
): number {
    const now = ctx.now();
    const { id } = ctx.db.run(
        `INSERT INTO insights (project_id, title, body, status, created_by, created_at, updated_at)
         VALUES ($p, $t, $b, $s, $by, $now, $now)`,
        {
            p: projectId,
            t: fields.title,
            b: fields.body,
            s: fields.status,
            by: v.user?.id ?? null,
            now,
        },
    );
    cite(ctx, id, fields.highlights);
    audit(ctx, actor(v), "insight.create", id, { evidence: fields.highlights.length });
    return id;
}

export function createInsight(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const id = saveInsight(ctx, v, project.id, {
        title: line(p.title, "title", 1, 200),
        body: text(p.body, "body", 20_000),
        status: (p.status as string | undefined) ?? "draft",
        highlights: evidence(ctx, project.id, p.highlights),
    });
    return { insight: insightJson(ctx, ctx.db.get<InsightRow>(INSIGHT_SQL, { id }) as InsightRow) };
}

export function getInsight(ctx: Ctx, v: Viewer, p: P) {
    return {
        insight: insightJson(
            ctx,
            owned<InsightRow>(ctx, v, INSIGHT_SQL, p.insight, "viewer", "insight"),
        ),
    };
}

export function updateInsight(ctx: Ctx, v: Viewer, p: P) {
    const i = owned<InsightRow>(ctx, v, INSIGHT_SQL, p.insight, "editor", "insight");
    ctx.db.run(
        "UPDATE insights SET title = $t, body = $b, status = $s, updated_at = $now WHERE id = $id",
        {
            t: p.title === undefined ? i.title : line(p.title, "title", 1, 200),
            b: p.body === undefined ? i.body : text(p.body, "body", 20_000),
            s: (p.status as string | undefined) ?? i.status,
            now: ctx.now(),
            id: i.id,
        },
    );
    if (p.highlights !== undefined) cite(ctx, i.id, evidence(ctx, i.project_id, p.highlights));
    audit(ctx, actor(v), "insight.update", i.id);
    return {
        insight: insightJson(ctx, ctx.db.get<InsightRow>(INSIGHT_SQL, { id: i.id }) as InsightRow),
    };
}

export function deleteInsight(ctx: Ctx, v: Viewer, p: P) {
    const i = owned<InsightRow>(ctx, v, INSIGHT_SQL, p.insight, "editor", "insight");
    ctx.db.run("DELETE FROM insights WHERE id = $id", { id: i.id });
    audit(ctx, actor(v), "insight.delete", i.id);
    return { removed: i.id };
}

export function listInsights(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    const rows = ctx.db.all<InsightRow>(
        "SELECT * FROM insights WHERE project_id = $p AND ($status IS NULL OR status = $status) ORDER BY updated_at DESC",
        { p: project.id, status: (p.status as string | undefined) ?? null },
    );
    return { insights: rows.map((i) => insightJson(ctx, i)) };
}
