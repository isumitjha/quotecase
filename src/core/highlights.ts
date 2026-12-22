import { badRequest, conflict } from "../errors.ts";
import { cleanLine } from "../text.ts";
import {
    actor,
    audit,
    type Ctx,
    iso,
    line,
    owned,
    type P,
    projectBySlug,
    text,
    type Viewer,
} from "./context.ts";
import { locate, type Point, quoteBetween, segmentsOf, timeAt } from "./transcripts.ts";

export interface HighlightRow {
    id: number;
    project_id: number;
    media_id: number;
    start_segment: number;
    start_offset: number;
    end_segment: number;
    end_offset: number;
    quote: string;
    start_ms: number | null;
    end_ms: number | null;
    note: string;
    source: string;
    created_at: number;
}

const HIGHLIGHT_SQL = "SELECT * FROM highlights WHERE id = $id";
const MAX_QUOTE = 5_000;

/** A link to the second a highlight starts at: the recording's page, playing from there. */
export function momentLink(
    ctx: Ctx,
    slug: string,
    mediaId: number,
    startMs: number | null,
    highlightId?: number,
): string {
    const t = startMs === null ? "" : `?t=${Math.floor(startMs / 1000)}`;
    return `${ctx.baseUrl}/p/${slug}/media/${mediaId}${t}${highlightId ? `#h${highlightId}` : ""}`;
}

export function tagsOf(ctx: Ctx, highlightId: number): string[] {
    return ctx.db
        .all<{ name: string }>(
            "SELECT t.name FROM highlight_tags ht JOIN tags t ON t.id = ht.tag_id WHERE ht.highlight_id = $h ORDER BY t.name",
            { h: highlightId },
        )
        .map((t) => t.name);
}

export function highlightJson(ctx: Ctx, h: HighlightRow) {
    const m = ctx.db.get<{
        title: string;
        slug: string;
        participant_id: number | null;
        participant: string | null;
        recorded_at: number | null;
        kind: string;
    }>(
        `SELECT m.title, p.slug, m.participant_id, pa.name AS participant, m.recorded_at, m.kind
         FROM media m JOIN projects p ON p.id = m.project_id LEFT JOIN participants pa ON pa.id = m.participant_id
         WHERE m.id = $id`,
        { id: h.media_id },
    ) as {
        title: string;
        slug: string;
        participant_id: number | null;
        participant: string | null;
        recorded_at: number | null;
        kind: string;
    };
    const speaker =
        ctx.db.get<{ speaker: string }>("SELECT speaker FROM segments WHERE id = $id", {
            id: h.start_segment,
        })?.speaker ?? "";
    return {
        id: h.id,
        project: m.slug,
        media: { id: h.media_id, title: m.title, kind: m.kind },
        participant:
            m.participant_id === null ? null : { id: m.participant_id, name: m.participant },
        speaker,
        quote: h.quote,
        note: h.note,
        startMs: h.start_ms,
        endMs: h.end_ms,
        tags: tagsOf(ctx, h.id),
        link: momentLink(ctx, m.slug, h.media_id, h.start_ms, h.id),
        recordedAt: iso(m.recorded_at),
        source: h.source,
        createdAt: iso(h.created_at),
    };
}

/** Tag names from "pricing, onboarding": cleaned, without repeats. */
export function tagNames(value: unknown): string[] {
    const out: string[] = [];
    for (const raw of String(value ?? "").split(",")) {
        const name = cleanLine(raw);
        if (name === "") continue;
        if (name.length > 40) throw badRequest("tag names must be at most 40 characters");
        if (!out.some((t) => t.toLowerCase() === name.toLowerCase())) out.push(name);
    }
    if (out.length > 50) throw badRequest("at most 50 tags at a time");
    return out;
}

/** The tag called `name` in a project, made if it doesn't exist yet. */
export function tagId(ctx: Ctx, projectId: number, name: string): number {
    const found = ctx.db.get<{ id: number }>(
        "SELECT id FROM tags WHERE project_id = $p AND name = $n",
        { p: projectId, n: name },
    );
    if (found) return found.id;
    return ctx.db.run("INSERT INTO tags (project_id, name, created_at) VALUES ($p, $n, $now)", {
        p: projectId,
        n: name,
        now: ctx.now(),
    }).id;
}

export function setTags(ctx: Ctx, projectId: number, highlightId: number, names: string[]): void {
    ctx.db.run("DELETE FROM highlight_tags WHERE highlight_id = $h", { h: highlightId });
    for (const name of names)
        ctx.db.run("INSERT OR IGNORE INTO highlight_tags (highlight_id, tag_id) VALUES ($h, $t)", {
            h: highlightId,
            t: tagId(ctx, projectId, name),
        });
}

/**
 * Highlights a stretch of a transcript. Either give exact positions (start and end segment and
 * character, as the page sends from a text selection), or a start segment and the words to
 * find from there (as people type them, and as the API and CLI take them).
 */
export function createHighlight(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT id, project_id FROM media WHERE id = $id",
        p.media,
        "editor",
        "recording",
    );
    const segments = segmentsOf(ctx, m.id);
    const start = segments.find((s) => s.id === p.startSegment);
    if (start === undefined) throw badRequest("startSegment is not part of this transcript");
    const startOffset = (p.startOffset as number | undefined) ?? 0;
    if (startOffset > start.text.length)
        throw badRequest("startOffset is past the end of the segment");
    let from: Point;
    let to: Point;
    if (p.endOffset !== undefined) {
        const end =
            p.endSegment === undefined ? start : segments.find((s) => s.id === p.endSegment);
        if (end === undefined) throw badRequest("endSegment is not part of this transcript");
        const endOffset = p.endOffset as number;
        if (endOffset > end.text.length)
            throw badRequest("endOffset is past the end of the segment");
        if (end.idx < start.idx || (end.id === start.id && endOffset <= startOffset))
            throw badRequest("the end must come after the start");
        from = { seg: start, offset: startOffset };
        to = { seg: end, offset: endOffset };
        if (
            p.quote !== undefined &&
            cleanLine(String(p.quote)) !== quoteBetween(segments, from, to)
        )
            throw conflict("the transcript changed since the page loaded; reload and select again");
    } else {
        if (p.quote === undefined) throw badRequest("give the quote, or endSegment and endOffset");
        const found = locate(segments, start.id, startOffset, String(p.quote));
        if (found === null)
            throw badRequest("those words are not in the transcript from that segment on");
        ({ from, to } = found);
    }
    const quote = quoteBetween(segments, from, to);
    if (quote === "") throw badRequest("the highlight has no words");
    if (quote.length > MAX_QUOTE)
        throw badRequest(`a highlight may quote at most ${MAX_QUOTE} characters`);
    const { id } = ctx.db.run(
        `INSERT INTO highlights (project_id, media_id, start_segment, start_offset, end_segment, end_offset, quote,
             start_ms, end_ms, note, created_by, created_at)
         VALUES ($p, $m, $ss, $so, $es, $eo, $q, $sms, $ems, $note, $by, $now)`,
        {
            p: m.project_id,
            m: m.id,
            ss: from.seg.id,
            so: from.offset,
            es: to.seg.id,
            eo: to.offset,
            q: quote,
            sms: timeAt(from),
            ems: timeAt(to),
            note: text(p.note, "note", 5000),
            by: v.user?.id ?? null,
            now: ctx.now(),
        },
    );
    if (p.tags !== undefined) setTags(ctx, m.project_id, id, tagNames(p.tags));
    audit(ctx, actor(v), "highlight.create", id, { media: m.id });
    return {
        highlight: highlightJson(
            ctx,
            ctx.db.get<HighlightRow>(HIGHLIGHT_SQL, { id }) as HighlightRow,
        ),
    };
}

export function getHighlight(ctx: Ctx, v: Viewer, p: P) {
    return {
        highlight: highlightJson(
            ctx,
            owned<HighlightRow>(ctx, v, HIGHLIGHT_SQL, p.highlight, "viewer", "highlight"),
        ),
    };
}

export function updateHighlight(ctx: Ctx, v: Viewer, p: P) {
    const h = owned<HighlightRow>(ctx, v, HIGHLIGHT_SQL, p.highlight, "editor", "highlight");
    if (p.note !== undefined)
        ctx.db.run("UPDATE highlights SET note = $n WHERE id = $id", {
            n: text(p.note, "note", 5000),
            id: h.id,
        });
    if (p.tags !== undefined) setTags(ctx, h.project_id, h.id, tagNames(p.tags));
    audit(ctx, actor(v), "highlight.update", h.id);
    return {
        highlight: highlightJson(
            ctx,
            ctx.db.get<HighlightRow>(HIGHLIGHT_SQL, { id: h.id }) as HighlightRow,
        ),
    };
}

/** Deletes a highlight, unless it is the only evidence an insight has. */
export function deleteHighlight(ctx: Ctx, v: Viewer, p: P) {
    const h = owned<HighlightRow>(ctx, v, HIGHLIGHT_SQL, p.highlight, "editor", "highlight");
    const sole = ctx.db.all<{ id: number }>(
        `SELECT c.insight_id AS id FROM citations c WHERE c.highlight_id = $h
           AND (SELECT COUNT(*) FROM citations c2 WHERE c2.insight_id = c.insight_id) = 1`,
        { h: h.id },
    );
    if (sole.length > 0)
        throw conflict(
            `this highlight is the only evidence for insight ${sole.map((s) => s.id).join(", ")}; cite something else there first`,
        );
    ctx.db.run(
        "DELETE FROM suggestions WHERE id IN (SELECT suggestion_id FROM suggestion_highlights WHERE highlight_id = $h)",
        { h: h.id },
    );
    ctx.db.run("DELETE FROM highlights WHERE id = $id", { id: h.id });
    audit(ctx, actor(v), "highlight.delete", h.id);
    return { removed: h.id };
}

export function listHighlights(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    const rows = ctx.db.all<HighlightRow>(
        `SELECT h.* FROM highlights h JOIN media m ON m.id = h.media_id
         WHERE h.project_id = $p
           AND ($media IS NULL OR h.media_id = $media)
           AND ($participant IS NULL OR m.participant_id = $participant)
           AND ($tag IS NULL OR EXISTS (SELECT 1 FROM highlight_tags ht JOIN tags t ON t.id = ht.tag_id
                                        WHERE ht.highlight_id = h.id AND t.name = $tag))
         ORDER BY h.id DESC LIMIT $limit OFFSET $offset`,
        {
            p: project.id,
            media: (p.media as number | undefined) ?? null,
            participant: (p.participant as number | undefined) ?? null,
            tag: (p.tag as string | undefined) ?? null,
            limit: (p.limit as number | undefined) ?? 100,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return { highlights: rows.map((h) => highlightJson(ctx, h)) };
}

// --- tags and tag groups -----------------------------------------------------------------------

export function listTags(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    const groups = ctx.db.all<{ id: number; name: string }>(
        "SELECT id, name FROM tag_groups WHERE project_id = $p ORDER BY name",
        { p: project.id },
    );
    const tags = ctx.db.all<{ id: number; name: string; group_id: number | null; uses: number }>(
        `SELECT t.id, t.name, t.group_id, (SELECT COUNT(*) FROM highlight_tags ht WHERE ht.tag_id = t.id) AS uses
         FROM tags t WHERE t.project_id = $p ORDER BY t.name`,
        { p: project.id },
    );
    const json = (t: (typeof tags)[number]) => ({ id: t.id, name: t.name, highlights: t.uses });
    return {
        groups: groups.map((g) => ({
            id: g.id,
            name: g.name,
            tags: tags.filter((t) => t.group_id === g.id).map(json),
        })),
        ungrouped: tags.filter((t) => t.group_id === null).map(json),
    };
}

function groupIn(ctx: Ctx, projectId: number, name: unknown): number | null {
    const n = cleanLine(String(name ?? ""));
    if (n === "") return null;
    const found = ctx.db.get<{ id: number }>(
        "SELECT id FROM tag_groups WHERE project_id = $p AND name = $n",
        { p: projectId, n },
    );
    if (found === undefined) throw badRequest(`there is no tag group called ${n}`);
    return found.id;
}

export function createTag(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const name = line(p.name, "name", 1, 40);
    if (
        ctx.db.get("SELECT 1 FROM tags WHERE project_id = $p AND name = $n", {
            p: project.id,
            n: name,
        })
    )
        throw conflict("that tag exists already");
    const id = tagId(ctx, project.id, name);
    ctx.db.run("UPDATE tags SET group_id = $g WHERE id = $id", {
        g: groupIn(ctx, project.id, p.group),
        id,
    });
    audit(ctx, actor(v), "tag.create", id);
    return listTags(ctx, v, { project: project.slug });
}

export function updateTag(ctx: Ctx, v: Viewer, p: P) {
    const tag = owned<{ id: number; project_id: number; name: string; group_id: number | null }>(
        ctx,
        v,
        "SELECT * FROM tags WHERE id = $id",
        p.tag,
        "editor",
        "tag",
    );
    const name = p.name === undefined ? tag.name : line(p.name, "name", 1, 40);
    if (
        name.toLowerCase() !== tag.name.toLowerCase() &&
        ctx.db.get("SELECT 1 FROM tags WHERE project_id = $p AND name = $n", {
            p: tag.project_id,
            n: name,
        })
    )
        throw conflict("another tag has that name");
    ctx.db.run("UPDATE tags SET name = $n, group_id = $g WHERE id = $id", {
        n: name,
        g: p.group === undefined ? tag.group_id : groupIn(ctx, tag.project_id, p.group),
        id: tag.id,
    });
    audit(ctx, actor(v), "tag.update", tag.id);
    const slug = (
        ctx.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id = $id", {
            id: tag.project_id,
        }) as { slug: string }
    ).slug;
    return listTags(ctx, v, { project: slug });
}

export function deleteTag(ctx: Ctx, v: Viewer, p: P) {
    const tag = owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT * FROM tags WHERE id = $id",
        p.tag,
        "editor",
        "tag",
    );
    ctx.db.run("DELETE FROM tags WHERE id = $id", { id: tag.id });
    audit(ctx, actor(v), "tag.delete", tag.id);
    return { removed: tag.id };
}

export function createTagGroup(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const name = line(p.name, "name", 1, 60);
    if (
        ctx.db.get("SELECT 1 FROM tag_groups WHERE project_id = $p AND name = $n", {
            p: project.id,
            n: name,
        })
    )
        throw conflict("that group exists already");
    const { id } = ctx.db.run(
        "INSERT INTO tag_groups (project_id, name, created_at) VALUES ($p, $n, $now)",
        { p: project.id, n: name, now: ctx.now() },
    );
    audit(ctx, actor(v), "tag_group.create", id);
    return listTags(ctx, v, { project: project.slug });
}

/** Deletes a group; its tags stay, without a group. */
export function deleteTagGroup(ctx: Ctx, v: Viewer, p: P) {
    const g = owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT * FROM tag_groups WHERE id = $id",
        p.group,
        "editor",
        "tag group",
    );
    ctx.db.run("DELETE FROM tag_groups WHERE id = $id", { id: g.id });
    audit(ctx, actor(v), "tag_group.delete", g.id);
    return { removed: g.id };
}

// --- notes -----------------------------------------------------------------------------------------

interface NoteRow {
    id: number;
    project_id: number;
    study_id: number | null;
    media_id: number | null;
    title: string;
    body: string;
    source: string;
    created_at: number;
    updated_at: number;
}

function noteJson(n: NoteRow) {
    return {
        id: n.id,
        title: n.title,
        body: n.body,
        study: n.study_id,
        media: n.media_id,
        source: n.source,
        createdAt: iso(n.created_at),
        updatedAt: iso(n.updated_at),
    };
}

export function listNotes(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "viewer");
    const rows = ctx.db.all<NoteRow>(
        `SELECT * FROM notes WHERE project_id = $p AND ($study IS NULL OR study_id = $study) AND ($media IS NULL OR media_id = $media)
         ORDER BY updated_at DESC`,
        {
            p: project.id,
            study: (p.study as number | undefined) ?? null,
            media: (p.media as number | undefined) ?? null,
        },
    );
    return { notes: rows.map(noteJson) };
}

function inProject(
    ctx: Ctx,
    table: "studies" | "media",
    projectId: number,
    id: unknown,
    field: string,
): number | null {
    if (id === undefined) return null;
    const row = ctx.db.get<{ id: number }>(
        `SELECT id FROM ${table} WHERE id = $id AND project_id = $p`,
        { id: Number(id), p: projectId },
    );
    if (row === undefined) throw badRequest(`${field} is not part of this project`);
    return row.id;
}

export function createNote(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const now = ctx.now();
    const { id } = ctx.db.run(
        `INSERT INTO notes (project_id, study_id, media_id, title, body, created_by, created_at, updated_at)
         VALUES ($p, $s, $m, $t, $b, $by, $now, $now)`,
        {
            p: project.id,
            s: inProject(ctx, "studies", project.id, p.study, "study"),
            m: inProject(ctx, "media", project.id, p.media, "media"),
            t: line(p.title, "title", 1, 200),
            b: text(p.body, "body", 100_000),
            by: v.user?.id ?? null,
            now,
        },
    );
    audit(ctx, actor(v), "note.create", id);
    return {
        note: noteJson(
            ctx.db.get<NoteRow>("SELECT * FROM notes WHERE id = $id", { id }) as NoteRow,
        ),
    };
}

export function updateNote(ctx: Ctx, v: Viewer, p: P) {
    const n = owned<NoteRow>(
        ctx,
        v,
        "SELECT * FROM notes WHERE id = $id",
        p.note,
        "editor",
        "note",
    );
    ctx.db.run("UPDATE notes SET title = $t, body = $b, updated_at = $now WHERE id = $id", {
        t: p.title === undefined ? n.title : line(p.title, "title", 1, 200),
        b: p.body === undefined ? n.body : text(p.body, "body", 100_000),
        now: ctx.now(),
        id: n.id,
    });
    audit(ctx, actor(v), "note.update", n.id);
    return {
        note: noteJson(
            ctx.db.get<NoteRow>("SELECT * FROM notes WHERE id = $id", { id: n.id }) as NoteRow,
        ),
    };
}

export function deleteNote(ctx: Ctx, v: Viewer, p: P) {
    const n = owned<NoteRow>(
        ctx,
        v,
        "SELECT * FROM notes WHERE id = $id",
        p.note,
        "editor",
        "note",
    );
    ctx.db.run("DELETE FROM notes WHERE id = $id", { id: n.id });
    audit(ctx, actor(v), "note.delete", n.id);
    return { removed: n.id };
}
