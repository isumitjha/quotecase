import { type Ctx, line, type ProjectRow } from "../core/context.ts";
import { tagId } from "../core/highlights.ts";
import { evidence, saveInsight } from "../core/insights.ts";
import {
    locate,
    parsePlain,
    parseTimestamp,
    quoteBetween,
    replaceSegments,
    type SegmentRow,
    segmentsOf,
    timeAt,
} from "../core/transcripts.ts";
import { cleanLine, cleanText, clip } from "../text.ts";
import { parseCsv } from "./csv.ts";
import { ZipError, type ZipReader } from "./zip.ts";

// Dovetail's project export: a .zip with JSONL files of notes, highlights, tags and insights,
// plus CSV versions (and PDFs, which are skipped). JSONL is read where present, the CSV of the
// same name otherwise. Field names are matched loosely (snake_case or camelCase, several
// spellings), because the export's exact columns are not documented field by field.
//
// Dovetail notes become text documents whose paragraphs are the transcript, so imported
// highlights point at the words they quote. Insights keep their evidence; one whose evidence
// can't be found becomes a note, since an insight here must cite at least one highlight.
// Running the import again skips what it imported before.

type Rec = Record<string, unknown>;

export interface DovetailReport {
    project: string;
    files: { read: string[]; ignored: number };
    participants: number;
    notes: { created: number; skipped: number };
    highlights: { created: number; skipped: number; notFoundInNote: number };
    tagGroups: number;
    tags: number;
    insights: { created: number; skipped: number; asNotes: number };
    warnings: string[];
}

const snake = (k: string) =>
    k
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");

function normal(rec: unknown): Rec {
    if (typeof rec !== "object" || rec === null || Array.isArray(rec)) return {};
    return Object.fromEntries(Object.entries(rec).map(([k, v]) => [snake(k), v]));
}

const pick = (r: Rec, ...keys: string[]) => {
    for (const k of keys) {
        const v = r[k];
        if (v !== undefined && v !== null && v !== "") return v;
    }
    return undefined;
};

/** Text from a string, or from an object holding it as text, markdown or HTML. */
function textOf(v: unknown): string {
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join("\n\n");
    if (typeof v === "object" && v !== null) {
        const r = normal(v);
        const html = pick(r, "html");
        if (typeof html === "string" && pick(r, "text", "markdown", "plain") === undefined)
            return html
                .replace(/<\/(p|div|h\d|li)>|<br\s*\/?>/gi, "\n\n")
                .replace(/<[^>]*>/g, "")
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&nbsp;/g, " ");
        return textOf(
            pick(r, "text", "markdown", "plain", "content", "body", "value", "title", "name"),
        );
    }
    return v === undefined || v === null ? "" : String(v);
}

/** Markdown marks that mean nothing in a transcript: headings, emphasis, list bullets, quotes. */
const unmark = (s: string) =>
    s
        .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
        .replace(/(\*\*|__|\*|_|`)(?=\S)([^\n]*?\S)\1/g, "$2");

const idOf = (v: unknown): string | null => {
    if (typeof v === "string" || typeof v === "number") return String(v).trim() || null;
    if (typeof v === "object" && v !== null) return idOf(normal(v).id);
    return null;
};

const listOf = (v: unknown): unknown[] => {
    if (Array.isArray(v)) return v;
    if (typeof v === "string" && v.trim() !== "")
        return v
            .split(/[;,|]/)
            .map((s) => s.trim())
            .filter(Boolean);
    return [];
};

/** Seconds as a number, "75.5", "1:15" or "00:01:15.500", as milliseconds. */
function msOf(v: unknown): number | null {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.round(v * 1000);
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
    if (/^\d{1,3}(:\d{2}){1,2}$/.test(s)) return parseTimestamp(`${s}.000`);
    return parseTimestamp(s);
}

function dateOf(v: unknown): number | null {
    if (typeof v !== "string" && typeof v !== "number") return null;
    const ms = typeof v === "number" ? (v > 1e12 ? v : v * 1000) : Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
}

/** Records of one kind: the JSONL file if the export has it, else the CSV. */
function records(zip: ZipReader, kind: string, report: DovetailReport): Rec[] {
    const jsonl = zip.find(`${kind}.jsonl`);
    if (jsonl) {
        report.files.read.push(jsonl.name);
        const out: Rec[] = [];
        zip.extract(jsonl)
            .toString("utf8")
            .split(/\r?\n/)
            .forEach((l, i) => {
                if (l.trim() === "") return;
                try {
                    out.push(normal(JSON.parse(l)));
                } catch {
                    report.warnings.push(`${jsonl.name} line ${i + 1} is not JSON; skipped`);
                }
            });
        return out;
    }
    const csv = zip.find(`${kind}.csv`);
    if (!csv) return [];
    report.files.read.push(csv.name);
    const [header, ...rows] = parseCsv(zip.extract(csv).toString("utf8"));
    if (!header) return [];
    const keys = header.map(snake);
    return rows.map((row) => Object.fromEntries(keys.map((k, i) => [k, row[i] ?? ""])));
}

function existing(ctx: Ctx, table: string, projectId: number, externalId: string): number | null {
    return (
        ctx.db.get<{ id: number }>(
            `SELECT id FROM ${table} WHERE project_id = $p AND source = 'dovetail' AND external_id = $e`,
            { p: projectId, e: externalId },
        )?.id ?? null
    );
}

/** Imports an export into a project. The caller runs it in a transaction, or a rollback for a dry run. */
export function importDovetail(ctx: Ctx, project: ProjectRow, zip: ZipReader): DovetailReport {
    const report: DovetailReport = {
        project: project.slug,
        files: { read: [], ignored: 0 },
        participants: 0,
        notes: { created: 0, skipped: 0 },
        highlights: { created: 0, skipped: 0, notFoundInNote: 0 },
        tagGroups: 0,
        tags: 0,
        insights: { created: 0, skipped: 0, asNotes: 0 },
        warnings: [],
    };
    const notes = records(zip, "notes", report);
    const highlights = records(zip, "highlights", report);
    const tags = records(zip, "tags", report);
    const insights = records(zip, "insights", report);
    if (report.files.read.length === 0)
        throw new ZipError(
            "this doesn't look like a Dovetail project export: no notes, highlights, tags or insights files",
        );
    report.files.ignored = zip.entries.length - report.files.read.length;
    const now = ctx.now();
    const warn = (w: string) => report.warnings.length < 200 && report.warnings.push(w);

    // One study holds everything imported.
    let study = existing(ctx, "studies", project.id, "export");
    if (study === null)
        study = ctx.db.run(
            "INSERT INTO studies (project_id, name, source, external_id, created_at) VALUES ($p, 'Imported from Dovetail', 'dovetail', 'export', $now)",
            {
                p: project.id,
                now,
            },
        ).id;

    // Tags and their groups.
    const tagNames = new Map<string, string>();
    for (const t of tags) {
        const id = idOf(pick(t, "id", "tag_id"));
        const name = clip(cleanLine(textOf(pick(t, "title", "name", "tag"))), 40);
        if (name === "") continue;
        if (id) tagNames.set(id, name);
        const groupName = clip(
            cleanLine(
                textOf(
                    pick(t, "group", "tag_group", "board", "group_title", "group_name", "theme"),
                ),
            ),
            60,
        );
        let group: number | null = null;
        if (groupName !== "") {
            group =
                ctx.db.get<{ id: number }>(
                    "SELECT id FROM tag_groups WHERE project_id = $p AND name = $n",
                    { p: project.id, n: groupName },
                )?.id ?? null;
            if (group === null) {
                group = ctx.db.run(
                    "INSERT INTO tag_groups (project_id, name, source, created_at) VALUES ($p, $n, 'dovetail', $now)",
                    { p: project.id, n: groupName, now },
                ).id;
                report.tagGroups++;
            }
        }
        const known = ctx.db.get("SELECT 1 FROM tags WHERE project_id = $p AND name = $n", {
            p: project.id,
            n: name,
        });
        const tag = tagId(ctx, project.id, name);
        if (!known) {
            ctx.db.run(
                "UPDATE tags SET group_id = $g, source = 'dovetail', external_id = $e WHERE id = $id",
                { g: group, e: id, id: tag },
            );
            report.tags++;
        }
    }
    const tagsOf = (r: Rec): string[] =>
        listOf(pick(r, "tags", "tag_ids", "tag_names"))
            .map((t) =>
                typeof t === "object" && t !== null
                    ? clip(cleanLine(textOf(pick(normal(t), "title", "name"))), 40) ||
                      tagNames.get(idOf(t) ?? "") ||
                      ""
                    : (tagNames.get(String(t)) ?? clip(cleanLine(String(t)), 40)),
            )
            .filter(Boolean);

    // Notes become text documents; their paragraphs are the transcript.
    const noteMedia = new Map<string, number>();
    const participant = (r: Rec): number | null => {
        let name = textOf(
            pick(r, "participant", "participant_name", "person", "customer", "interviewee"),
        );
        for (const f of Array.isArray(r.fields) ? r.fields : []) {
            const nf = normal(f);
            if (
                name === "" &&
                /participant|person|customer|interviewee/i.test(
                    textOf(pick(nf, "label", "name", "title")),
                )
            )
                name = textOf(pick(nf, "value", "text"));
        }
        name = clip(cleanLine(name), 120);
        if (name === "") return null;
        const ext = `name:${name.toLowerCase()}`;
        const found = existing(ctx, "participants", project.id, ext);
        if (found !== null) return found;
        report.participants++;
        return ctx.db.run(
            "INSERT INTO participants (project_id, name, source, external_id, created_at) VALUES ($p, $n, 'dovetail', $e, $now)",
            {
                p: project.id,
                n: name,
                e: ext,
                now,
            },
        ).id;
    };
    const makeDocument = (ext: string, title: string, body: string, r: Rec): number => {
        const created = dateOf(pick(r, "created_at", "date", "created"));
        const id = ctx.db.run(
            `INSERT INTO media (project_id, study_id, participant_id, title, kind, status, recorded_at, source, external_id, created_at)
             VALUES ($p, $s, $pa, $t, 'document', 'transcribed', $r, 'dovetail', $e, $now)`,
            { p: project.id, s: study, pa: participant(r), t: title, r: created, e: ext, now },
        ).id;
        replaceSegments(ctx, id, parsePlain(unmark(body)));
        return id;
    };
    for (const n of notes) {
        const ext = idOf(pick(n, "id", "note_id"));
        if (ext === null) {
            warn("a note without an id was skipped");
            continue;
        }
        const found = existing(ctx, "media", project.id, ext);
        if (found !== null) {
            noteMedia.set(ext, found);
            report.notes.skipped++;
            continue;
        }
        const title = clip(cleanLine(textOf(pick(n, "title", "name"))), 200) || "Untitled note";
        noteMedia.set(
            ext,
            makeDocument(
                ext,
                title,
                textOf(pick(n, "content", "text", "body", "transcript", "description")),
                n,
            ),
        );
        report.notes.created++;
    }

    // Highlights point at the words they quote in their note.
    const highlightIds = new Map<string, number>();
    let loose: number | null = null;
    for (const h of highlights) {
        const ext = idOf(pick(h, "id", "highlight_id"));
        const quote = clip(
            cleanText(textOf(pick(h, "text", "content", "quote", "highlight", "title"))).replace(
                /\s+/g,
                " ",
            ),
            5000,
        );
        if (ext === null || quote === "") {
            warn("a highlight without an id or text was skipped");
            continue;
        }
        const found = existing(ctx, "highlights", project.id, ext);
        if (found !== null) {
            highlightIds.set(ext, found);
            report.highlights.skipped++;
            continue;
        }
        const noteId = idOf(pick(h, "note_id", "note", "data_id", "source_id", "source"));
        let media = noteId === null ? undefined : noteMedia.get(noteId);
        if (media === undefined) {
            loose ??=
                existing(ctx, "media", project.id, "loose-highlights") ??
                makeDocument("loose-highlights", "Dovetail highlights without a note", "", {});
            media = loose;
        }
        let segments = segmentsOf(ctx, media);
        let where =
            segments.length > 0 ? locate(segments, (segments[0] as SegmentRow).id, 0, quote) : null;
        if (where === null) {
            // Not in the note's text (or no note): the quote becomes a paragraph of its own.
            if (noteId !== null && noteMedia.has(noteId)) report.highlights.notFoundInNote++;
            const idx = segments.length;
            ctx.db.run(
                "INSERT INTO segments (media_id, idx, start_ms, end_ms, speaker, text) VALUES ($m, $i, NULL, NULL, '', $t)",
                { m: media, i: idx, t: quote },
            );
            segments = segmentsOf(ctx, media);
            const seg = segments.at(-1) as SegmentRow;
            where = { from: { seg, offset: 0 }, to: { seg, offset: seg.text.length } };
        }
        const start = msOf(pick(h, "start_time", "start", "timestamp", "time", "start_seconds"));
        const end = msOf(pick(h, "end_time", "end", "end_seconds"));
        const id = ctx.db.run(
            `INSERT INTO highlights (project_id, media_id, start_segment, start_offset, end_segment, end_offset, quote, start_ms, end_ms, note, source, external_id, created_at)
             VALUES ($p, $m, $ss, $so, $es, $eo, $q, $sms, $ems, $note, 'dovetail', $e, $now)`,
            {
                p: project.id,
                m: media,
                ss: where.from.seg.id,
                so: where.from.offset,
                es: where.to.seg.id,
                eo: where.to.offset,
                q: quoteBetween(segments, where.from, where.to),
                sms: start ?? timeAt(where.from),
                ems: end ?? (start === null ? timeAt(where.to) : start),
                note: clip(cleanText(textOf(pick(h, "note_text", "comment", "description"))), 5000),
                e: ext,
                now: dateOf(pick(h, "created_at", "created")) ?? now,
            },
        ).id;
        for (const t of tagsOf(h))
            ctx.db.run(
                "INSERT OR IGNORE INTO highlight_tags (highlight_id, tag_id) VALUES ($h, $t)",
                { h: id, t: tagId(ctx, project.id, t) },
            );
        highlightIds.set(ext, id);
        report.highlights.created++;
    }

    // Insights keep their evidence, or become notes.
    const operator = {
        principal: { kind: "operator" as const },
        user: null,
        ip: "local",
        after: [],
    };
    for (const i of insights) {
        const ext = idOf(pick(i, "id", "insight_id"));
        const title = clip(cleanLine(textOf(pick(i, "title", "name", "headline"))), 200);
        if (ext === null || title === "") {
            warn("an insight without an id or title was skipped");
            continue;
        }
        if (
            existing(ctx, "insights", project.id, ext) !== null ||
            existing(ctx, "notes", project.id, ext) !== null
        ) {
            report.insights.skipped++;
            continue;
        }
        const body = clip(
            cleanText(unmark(textOf(pick(i, "content", "body", "summary", "text", "description")))),
            20_000,
        );
        const cited = listOf(
            pick(i, "highlight_ids", "highlights", "evidence", "linked_highlights"),
        )
            .map((x) => highlightIds.get(idOf(x) ?? ""))
            .filter((x): x is number => x !== undefined);
        const created = dateOf(pick(i, "created_at", "created")) ?? now;
        if (cited.length === 0) {
            ctx.db.run(
                "INSERT INTO notes (project_id, title, body, source, external_id, created_at, updated_at) VALUES ($p, $t, $b, 'dovetail', $e, $c, $c)",
                {
                    p: project.id,
                    t: line(`Insight: ${title}`, "title", 1, 200),
                    b: body,
                    e: ext,
                    c: created,
                },
            );
            report.insights.asNotes++;
            warn(
                `insight "${clip(title, 60)}" had no highlights that could be found, so it was imported as a note`,
            );
            continue;
        }
        const published = pick(i, "published", "status");
        const id = saveInsight(ctx, operator, project.id, {
            title,
            body,
            status:
                published === true || published === "published" || published === "true"
                    ? "published"
                    : "draft",
            highlights: evidence(ctx, project.id, [...new Set(cited)].join(",")),
        });
        ctx.db.run(
            "UPDATE insights SET source = 'dovetail', external_id = $e, created_at = $c WHERE id = $id",
            { e: ext, c: created, id },
        );
        report.insights.created++;
    }
    return report;
}
