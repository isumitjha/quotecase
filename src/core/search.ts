import { badRequest } from "../errors.ts";
import {
    type Ctx,
    date,
    iso,
    type P,
    projectBySlug,
    readableProjects,
    type Viewer,
} from "./context.ts";
import { type HighlightRow, highlightJson, momentLink } from "./highlights.ts";

// Search across every project the caller is a member of, and nothing else: the project filter
// is part of the query itself, so rows from other projects never leave the database.

const KINDS = { transcript: 1, highlight: 2, note: 3, insight: 4, recording: 5 } as const;
export type ResultKind = keyof typeof KINDS;
const KIND_NAME = Object.fromEntries(Object.entries(KINDS).map(([k, n]) => [n, k])) as Record<
    number,
    ResultKind
>;
const OPEN = "";
const CLOSE = "";

const STOP = new Set(
    "a an and are as at be but by did do does for from had has have how i in is it its me my of on or our said say says so that the their them they this to was we were what when where which who why with you your customers customer users user people about think thought".split(
        " ",
    ),
);

/**
 * A safe full-text query from what someone typed: words and "quoted phrases", each matched as
 * literal text (a trailing * matches word beginnings). FTS syntax in the input is never parsed.
 */
export function ftsQuery(
    input: string,
    mode: "all" | "any" = "all",
    dropStopWords = false,
): string | null {
    const terms: string[] = [];
    for (const m of input.matchAll(/"([^"]*)"|([^\s"]+)/g)) {
        if (m[1] !== undefined) {
            const phrase = m[1].replace(/[^\p{L}\p{N}'’ -]+/gu, " ").trim();
            if (phrase !== "") terms.push(`"${phrase}"`);
            continue;
        }
        const raw = m[2] as string;
        const prefix = raw.endsWith("*");
        const word = raw.replace(/[^\p{L}\p{N}'’-]+/gu, " ").trim();
        if (word === "" || (dropStopWords && STOP.has(word.toLowerCase()))) continue;
        terms.push(`"${word}"${prefix && word.length >= 2 ? "*" : ""}`);
        if (terms.length >= 20) break;
    }
    if (terms.length === 0) return null;
    return terms.join(mode === "all" ? " " : " OR ");
}

/** A snippet without markers, and where the matched words are in it. */
function marked(snip: string): { snippet: string; marks: [number, number][] } {
    let snippet = "";
    const marks: [number, number][] = [];
    let start = -1;
    for (const c of snip) {
        if (c === OPEN) start = snippet.length;
        else if (c === CLOSE) {
            if (start >= 0) marks.push([start, snippet.length]);
            start = -1;
        } else snippet += c;
    }
    return { snippet, marks };
}

interface Hit {
    kind: number;
    item: number;
    project: number;
    snip: string;
    score: number;
}

export interface Filters {
    projects: number[];
    kind: number | null;
    tag: string | null;
    participant: number | null;
    from: number | null;
    to: number | null;
}

export function runSearch(ctx: Ctx, query: string, f: Filters, max: number, offset: number): Hit[] {
    return ctx.db.all<Hit>(
        `WITH hits AS (
            SELECT rowid % 8 AS kind, rowid / 8 AS item, project, bm25(search) AS score,
                   snippet(search, 0, char(57344), char(57345), '…', 24) AS snip
            FROM search WHERE search MATCH $q AND project IN (SELECT value FROM json_each($projects))
         ), r AS (
            SELECT h.*,
                CASE h.kind WHEN 1 THEN s.media_id WHEN 2 THEN hl.media_id WHEN 3 THEN n.media_id WHEN 5 THEN h.item END AS media_id,
                COALESCE(i.created_at, n.created_at) AS own_at
            FROM hits h
            LEFT JOIN segments s ON h.kind = 1 AND s.id = h.item
            LEFT JOIN highlights hl ON h.kind = 2 AND hl.id = h.item
            LEFT JOIN notes n ON h.kind = 3 AND n.id = h.item
            LEFT JOIN insights i ON h.kind = 4 AND i.id = h.item
         )
         SELECT r.kind, r.item, r.project, r.snip, r.score FROM r LEFT JOIN media m ON m.id = r.media_id
         WHERE ($kind IS NULL OR r.kind = $kind)
           AND ($tag IS NULL
                OR (r.kind = 2 AND EXISTS (SELECT 1 FROM highlight_tags ht JOIN tags t ON t.id = ht.tag_id
                                           WHERE ht.highlight_id = r.item AND t.name = $tag))
                OR (r.kind = 4 AND EXISTS (SELECT 1 FROM citations c JOIN highlight_tags ht ON ht.highlight_id = c.highlight_id
                                           JOIN tags t ON t.id = ht.tag_id WHERE c.insight_id = r.item AND t.name = $tag)))
           AND ($participant IS NULL OR m.participant_id = $participant
                OR (r.kind = 4 AND EXISTS (SELECT 1 FROM citations c JOIN highlights h2 ON h2.id = c.highlight_id
                                           JOIN media m2 ON m2.id = h2.media_id
                                           WHERE c.insight_id = r.item AND m2.participant_id = $participant)))
           AND ($from IS NULL OR COALESCE(m.recorded_at, m.created_at, r.own_at) >= $from)
           AND ($to IS NULL OR COALESCE(m.recorded_at, m.created_at, r.own_at) < $to)
         ORDER BY r.score, r.kind, r.item LIMIT $limit OFFSET $offset`,
        {
            q: query,
            projects: JSON.stringify(f.projects),
            kind: f.kind,
            tag: f.tag,
            participant: f.participant,
            from: f.from,
            to: f.to,
            limit: max,
            offset,
        },
    );
}

interface SegmentDetail {
    id: number;
    media_id: number;
    start_ms: number | null;
    speaker: string;
    text: string;
    title: string;
    slug: string;
    participant_id: number | null;
    participant: string | null;
}

function segmentDetail(ctx: Ctx, id: number): SegmentDetail {
    return ctx.db.get<SegmentDetail>(
        `SELECT s.id, s.media_id, s.start_ms, s.speaker, s.text, m.title, p.slug, m.participant_id, pa.name AS participant
         FROM segments s JOIN media m ON m.id = s.media_id JOIN projects p ON p.id = m.project_id
         LEFT JOIN participants pa ON pa.id = m.participant_id WHERE s.id = $id`,
        { id },
    ) as SegmentDetail;
}

function resultJson(ctx: Ctx, h: Hit) {
    const kind = KIND_NAME[h.kind] as ResultKind;
    const base = { kind, id: h.item, ...marked(h.snip) };
    const slug = (
        ctx.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id = $id", {
            id: h.project,
        }) as { slug: string }
    ).slug;
    switch (kind) {
        case "transcript": {
            const s = segmentDetail(ctx, h.item);
            return {
                ...base,
                project: slug,
                media: { id: s.media_id, title: s.title },
                participant:
                    s.participant_id === null
                        ? null
                        : { id: s.participant_id, name: s.participant },
                speaker: s.speaker,
                startMs: s.start_ms,
                link: momentLink(ctx, slug, s.media_id, s.start_ms),
            };
        }
        case "highlight": {
            const row = ctx.db.get<HighlightRow>("SELECT * FROM highlights WHERE id = $id", {
                id: h.item,
            }) as HighlightRow;
            return { ...base, ...highlightJson(ctx, row), kind };
        }
        case "insight": {
            const i = ctx.db.get<{ title: string }>("SELECT title FROM insights WHERE id = $id", {
                id: h.item,
            }) as { title: string };
            return {
                ...base,
                project: slug,
                title: i.title,
                link: `${ctx.baseUrl}/p/${slug}/insights/${h.item}`,
            };
        }
        case "note": {
            const n = ctx.db.get<{ title: string }>("SELECT title FROM notes WHERE id = $id", {
                id: h.item,
            }) as { title: string };
            return {
                ...base,
                project: slug,
                title: n.title,
                link: `${ctx.baseUrl}/p/${slug}/notes#n${h.item}`,
            };
        }
        default: {
            const m = ctx.db.get<{ title: string }>("SELECT title FROM media WHERE id = $id", {
                id: h.item,
            }) as { title: string };
            return {
                ...base,
                project: slug,
                title: m.title,
                link: `${ctx.baseUrl}/p/${slug}/media/${h.item}`,
            };
        }
    }
}

function scope(ctx: Ctx, v: Viewer, p: P): number[] {
    if (p.project !== undefined) return [projectBySlug(ctx, v, p.project, "viewer").id];
    return readableProjects(ctx, v);
}

export function search(ctx: Ctx, v: Viewer, p: P) {
    const q = ftsQuery(String(p.q ?? ""));
    if (q === null) throw badRequest("q needs at least one word to search for");
    const filters: Filters = {
        projects: scope(ctx, v, p),
        kind: p.kind === undefined ? null : KINDS[p.kind as ResultKind],
        tag: (p.tag as string | undefined) ?? null,
        participant: (p.participant as number | undefined) ?? null,
        from: p.from === undefined ? null : date(p.from, "from"),
        to:
            p.to === undefined
                ? null
                : date(p.to, "to") + (/T/.test(String(p.to)) ? 0 : 86_400_000),
    };
    const max = (p.limit as number | undefined) ?? 50;
    const rows = runSearch(ctx, q, filters, max, (p.offset as number | undefined) ?? 0);
    return { query: String(p.q), results: rows.map((h) => resultJson(ctx, h)) };
}

// --- "what did customers say about X" ---------------------------------------------------------------

/** Speakers whose words are questions, not answers. */
const ASKER = /^(interviewer|moderator|researcher|facilitator|host|me)\b/i;

export interface Quote {
    n: number;
    quote: string;
    speaker: string;
    participant: string | null;
    recording: string;
    project: string;
    startMs: number | null;
    recordedAt: string | null;
    highlightId: number | null;
    tags: string[];
    link: string;
}

/**
 * Verbatim quotes about a topic, with links to the second each was said. Highlights (chosen by
 * a researcher) come first, then other transcript passages. Nothing here is paraphrased.
 */
export function findQuotes(ctx: Ctx, v: Viewer, p: P): { topic: string; quotes: Quote[] } {
    const topic = String(p.q ?? "");
    const max = (p.limit as number | undefined) ?? 10;
    const projects = scope(ctx, v, p);
    const filters: Filters = {
        projects,
        kind: null,
        tag: null,
        participant: null,
        from: null,
        to: null,
    };
    const quotes: Quote[] = [];
    const seen = new Set<number>();
    for (const mode of ["all", "any"] as const) {
        const q = ftsQuery(topic, mode, true);
        if (q === null) throw badRequest("q needs at least one word that isn't a common word");
        for (const kind of [KINDS.highlight, KINDS.transcript]) {
            for (const h of runSearch(ctx, q, { ...filters, kind }, max * 3, 0)) {
                if (quotes.length >= max) break;
                if (kind === KINDS.highlight) {
                    const row = ctx.db.get<HighlightRow>(
                        "SELECT * FROM highlights WHERE id = $id",
                        { id: h.item },
                    ) as HighlightRow;
                    // A highlight already covers the passage it was made from.
                    if (seen.has(row.start_segment)) continue;
                    seen.add(row.start_segment);
                    const j = highlightJson(ctx, row);
                    quotes.push({
                        n: quotes.length + 1,
                        quote: j.quote,
                        speaker: j.speaker,
                        participant: j.participant?.name ?? null,
                        recording: j.media.title,
                        project: j.project,
                        startMs: j.startMs,
                        recordedAt: j.recordedAt,
                        highlightId: j.id,
                        tags: j.tags,
                        link: j.link,
                    });
                } else {
                    if (seen.has(h.item)) continue;
                    const s = segmentDetail(ctx, h.item);
                    if (ASKER.test(s.speaker)) continue;
                    seen.add(h.item);
                    const recorded = ctx.db.get<{ at: number | null }>(
                        "SELECT recorded_at AS at FROM media WHERE id = $id",
                        { id: s.media_id },
                    );
                    quotes.push({
                        n: quotes.length + 1,
                        quote: s.text,
                        speaker: s.speaker,
                        participant: s.participant,
                        recording: s.title,
                        project: s.slug,
                        startMs: s.start_ms,
                        recordedAt: iso(recorded?.at),
                        highlightId: null,
                        tags: [],
                        link: momentLink(ctx, s.slug, s.media_id, s.start_ms),
                    });
                }
            }
        }
        if (quotes.length > 0) break;
    }
    return { topic, quotes };
}
