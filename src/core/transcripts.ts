import { badRequest, conflict } from "../errors.ts";
import { cleanLine, cleanText } from "../text.ts";
import { actor, audit, type Ctx, line, owned, type P, type Viewer } from "./context.ts";

// Transcripts are lists of segments: a stretch of speech with a start, an end, a speaker and
// its words. Highlights point into them by segment and character, so the words a highlight
// quotes, and the seconds they were said at, survive corrections to the transcript.

export interface SegmentInput {
    startMs: number | null;
    endMs: number | null;
    speaker: string;
    text: string;
}

export interface SegmentRow {
    id: number;
    media_id: number;
    idx: number;
    start_ms: number | null;
    end_ms: number | null;
    speaker: string;
    text: string;
    edited: number;
}

export const MAX_SEGMENTS = 20_000;
const MAX_SEGMENT_TEXT = 5_000;
const SPEAKER = /^([\p{L}\p{N}][\p{L}\p{N} .'’_-]{0,38}):\s+(\S[\s\S]*)$/u;

/** Splits "Ana: I gave up on the export" into a speaker and the words, when it looks like that. */
function speakerAndText(raw: string): { speaker: string; text: string } {
    const m = SPEAKER.exec(raw);
    return m
        ? { speaker: cleanLine(m[1] as string), text: m[2] as string }
        : { speaker: "", text: raw };
}

function pushSplit(out: SegmentInput[], seg: SegmentInput): void {
    let text = cleanText(seg.text).replace(/\s+/g, " ");
    if (text === "") return;
    // Very long paragraphs become several segments so an edit or a highlight stays small.
    while (text.length > MAX_SEGMENT_TEXT) {
        const cut = text.lastIndexOf(" ", MAX_SEGMENT_TEXT);
        const at = cut > MAX_SEGMENT_TEXT / 2 ? cut : MAX_SEGMENT_TEXT;
        out.push({ ...seg, text: text.slice(0, at).trim() });
        text = text.slice(at).trim();
    }
    out.push({ ...seg, speaker: cleanLine(seg.speaker).slice(0, 60), text });
}

/** "01:02:03.450", "02:03,450" or "2:03.4" as milliseconds. */
export function parseTimestamp(s: string): number | null {
    const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(s.trim());
    if (!m) return null;
    const [, h = "0", min, sec, frac] = m;
    return (
        ((Number(h) * 60 + Number(min)) * 60 + Number(sec)) * 1000 +
        Number((frac as string).padEnd(3, "0"))
    );
}

const ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    nbsp: " ",
    quot: '"',
    apos: "'",
};

/** WebVTT (Zoom, Teams, Meet and most recorders) or SubRip captions as segments. */
export function parseCaptions(source: string): SegmentInput[] {
    const out: SegmentInput[] = [];
    const blocks = source
        .replace(/^﻿/, "")
        .replace(/\r\n?/g, "\n")
        .split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split("\n");
        const at = lines.findIndex((l) => l.includes("-->"));
        if (at < 0) continue;
        const [from = "", rest = ""] = (lines[at] as string).split("-->");
        const startMs = parseTimestamp(from);
        const endMs = parseTimestamp(rest.trim().split(/\s+/)[0] ?? "");
        if (startMs === null || endMs === null) continue;
        let raw = lines.slice(at + 1).join(" ");
        const voice = /^<v(?:\.[\w.-]+)?\s+([^>]{1,60})>/.exec(raw);
        raw = raw
            .replace(/<[^>]*>/g, "")
            .replace(/&(amp|lt|gt|nbsp|quot|apos);/g, (_m, e: string) => ENTITIES[e] as string);
        const { speaker, text } = voice
            ? { speaker: voice[1] as string, text: raw }
            : speakerAndText(raw.trim());
        pushSplit(out, { startMs, endMs: Math.max(startMs, endMs), speaker, text });
        if (out.length > MAX_SEGMENTS)
            throw badRequest(`a transcript may have at most ${MAX_SEGMENTS} segments`);
    }
    return out;
}

/** Plain text as segments without times: one per paragraph, "Name: words" naming the speaker. */
export function parsePlain(source: string): SegmentInput[] {
    const out: SegmentInput[] = [];
    for (const para of cleanText(source).split(/\n\s*\n|\n(?=[\p{L}\p{N}][^\n:]{0,38}:\s)/u)) {
        const { speaker, text } = speakerAndText(para.trim());
        pushSplit(out, { startMs: null, endMs: null, speaker, text });
        if (out.length > MAX_SEGMENTS)
            throw badRequest(`a transcript may have at most ${MAX_SEGMENTS} segments`);
    }
    return out;
}

export function segmentsOf(ctx: Ctx, mediaId: number): SegmentRow[] {
    return ctx.db.all<SegmentRow>("SELECT * FROM segments WHERE media_id = $m ORDER BY idx", {
        m: mediaId,
    });
}

/**
 * Replaces a recording's transcript. Refused once highlights point into it: re-transcribing
 * would move the words they quote.
 */
export function replaceSegments(ctx: Ctx, mediaId: number, segments: SegmentInput[]): number {
    if (ctx.db.get("SELECT 1 FROM highlights WHERE media_id = $m", { m: mediaId }))
        throw conflict("this transcript has highlights; delete them before replacing it");
    ctx.db.run("DELETE FROM segments WHERE media_id = $m", { m: mediaId });
    segments.forEach((s, idx) => {
        ctx.db.run(
            `INSERT INTO segments (media_id, idx, start_ms, end_ms, speaker, text)
             VALUES ($m, $idx, $start, $end, $speaker, $text)`,
            { m: mediaId, idx, start: s.startMs, end: s.endMs, speaker: s.speaker, text: s.text },
        );
    });
    return segments.length;
}

// --- anchors -----------------------------------------------------------------------------------

export interface Point {
    seg: SegmentRow;
    offset: number;
}

/** The time at a character, estimated within its segment from the share of characters before it. */
export function timeAt(p: Point): number | null {
    const { start_ms: start, end_ms: end, text } = p.seg;
    if (start === null || end === null) return null;
    return start + Math.round(((end - start) * p.offset) / Math.max(1, text.length));
}

/** The words between two points, one space between segments. */
export function quoteBetween(segments: SegmentRow[], from: Point, to: Point): string {
    const parts: string[] = [];
    let inside = false;
    for (const s of segments) {
        if (s.id === from.seg.id) inside = true;
        if (!inside) continue;
        const a = s.id === from.seg.id ? from.offset : 0;
        const b = s.id === to.seg.id ? to.offset : s.text.length;
        parts.push(s.text.slice(a, b));
        if (s.id === to.seg.id) break;
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Lower-case per character where that keeps the length, so positions still line up. */
const fold = (s: string) =>
    Array.from(s, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join("");

/**
 * Finds a quote in the transcript, starting at a character of one segment and possibly running
 * on into the next ones. Whitespace and letter case don't need to match exactly.
 */
export function locate(
    segments: SegmentRow[],
    startSeg: number,
    startOffset: number,
    quote: string,
): { from: Point; to: Point } | null {
    const first = segments.findIndex((s) => s.id === startSeg);
    if (first < 0) return null;
    // The transcript from the start segment on, joined by spaces, with a map back to segments.
    let joined = "";
    const owners: { seg: SegmentRow; at: number }[] = [];
    for (const seg of segments.slice(first, first + 200)) {
        if (joined !== "") joined += " ";
        owners.push({ seg, at: joined.length });
        joined += seg.text;
    }
    // Collapse whitespace in both, remembering where each kept character was.
    const keep: number[] = [];
    let norm = "";
    for (let i = 0; i < joined.length; i++) {
        const c = joined[i] as string;
        if (/\s/.test(c)) {
            if (norm.endsWith(" ") || norm === "") continue;
            norm += " ";
        } else norm += c;
        keep.push(i);
    }
    const needle = fold(quote.replace(/\s+/g, " ").trim());
    if (needle === "") return null;
    const from = keep.findIndex(
        (i) => i >= Math.min(startOffset, (segments[first] as SegmentRow).text.length),
    );
    const hit = fold(norm).indexOf(needle, Math.max(0, from));
    if (hit < 0) return null;
    const point = (pos: number, end: boolean): Point => {
        let owner = owners[0] as { seg: SegmentRow; at: number };
        for (const o of owners) if (o.at < pos || (!end && o.at === pos)) owner = o;
        return { seg: owner.seg, offset: Math.min(pos - owner.at, owner.seg.text.length) };
    };
    const startPos = keep[hit] as number;
    const endPos = (keep[hit + needle.length - 1] as number) + 1;
    return { from: point(startPos, false), to: point(endPos, true) };
}

/**
 * Where a character offset moves to when a segment's text changes from `before` to `after`.
 * Text outside the changed stretch keeps its place; a start inside it moves to the start of the
 * new text and an end to its end, so a highlight that covered corrected words covers the
 * correction.
 */
export function moveOffset(
    before: string,
    after: string,
    offset: number,
    side: "start" | "end",
): number {
    let prefix = 0;
    const max = Math.min(before.length, after.length);
    while (prefix < max && before[prefix] === after[prefix]) prefix++;
    let suffix = 0;
    while (
        suffix < max - prefix &&
        before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
    )
        suffix++;
    if (offset <= prefix) return offset;
    if (offset >= before.length - suffix) return offset + after.length - before.length;
    return side === "start" ? prefix : after.length - suffix;
}

// --- editing -------------------------------------------------------------------------------------

interface HighlightAnchor {
    id: number;
    start_segment: number;
    start_offset: number;
    end_segment: number;
    end_offset: number;
}

interface SegmentWithProject extends SegmentRow {
    project_id: number;
}

/** Re-reads a highlight's quote and times from the current transcript. */
export function refreshHighlight(
    ctx: Ctx,
    h: HighlightAnchor,
    segments: SegmentRow[],
    keepTimes: boolean,
): void {
    const start = segments.find((s) => s.id === h.start_segment);
    const end = segments.find((s) => s.id === h.end_segment);
    if (!start || !end) return;
    const from = { seg: start, offset: h.start_offset };
    const to = { seg: end, offset: h.end_offset };
    const quote = quoteBetween(segments, from, to);
    if (keepTimes) {
        ctx.db.run("UPDATE highlights SET quote = $q WHERE id = $id", { q: quote, id: h.id });
    } else {
        ctx.db.run("UPDATE highlights SET quote = $q, start_ms = $s, end_ms = $e WHERE id = $id", {
            q: quote,
            s: timeAt(from),
            e: timeAt(to),
            id: h.id,
        });
    }
}

/**
 * Corrects one segment: its words, speaker or times. Highlights in it keep quoting the same
 * words (with the correction) and keep their seconds; changing a segment's times moves the
 * seconds of highlights in it.
 */
export function updateSegment(ctx: Ctx, v: Viewer, p: P) {
    const seg = owned<SegmentWithProject>(
        ctx,
        v,
        "SELECT s.*, m.project_id FROM segments s JOIN media m ON m.id = s.media_id WHERE s.id = $id",
        p.segment,
        "editor",
        "segment",
    );
    const text = p.text === undefined ? seg.text : cleanText(String(p.text)).replace(/\s+/g, " ");
    if (text === "") throw badRequest("text can't be empty");
    if (text.length > MAX_SEGMENT_TEXT)
        throw badRequest(`text must be at most ${MAX_SEGMENT_TEXT} characters`);
    const speaker = p.speaker === undefined ? seg.speaker : line(p.speaker, "speaker", 0, 60);
    const startMs = p.startMs === undefined ? seg.start_ms : (p.startMs as number);
    const endMs = p.endMs === undefined ? seg.end_ms : (p.endMs as number);
    if (
        (startMs === null) !== (endMs === null) ||
        (startMs !== null && endMs !== null && endMs < startMs)
    )
        throw badRequest("endMs must not be before startMs");
    // Every highlight whose words include this segment: starting, ending or passing through it.
    const anchors = ctx.db.all<HighlightAnchor>(
        `SELECT h.id, h.start_segment, h.start_offset, h.end_segment, h.end_offset FROM highlights h
         JOIN segments a ON a.id = h.start_segment JOIN segments b ON b.id = h.end_segment
         WHERE h.media_id = $m AND a.idx <= $idx AND b.idx >= $idx`,
        { m: seg.media_id, idx: seg.idx },
    );
    const moved = anchors.map((h) => ({
        ...h,
        start_offset:
            h.start_segment === seg.id
                ? moveOffset(seg.text, text, h.start_offset, "start")
                : h.start_offset,
        end_offset:
            h.end_segment === seg.id
                ? moveOffset(seg.text, text, h.end_offset, "end")
                : h.end_offset,
    }));
    for (const h of moved) {
        if (h.start_segment === h.end_segment && h.end_offset <= h.start_offset)
            throw conflict(
                `this change removes every word of highlight ${h.id}; delete the highlight first`,
            );
    }
    ctx.db.run(
        `UPDATE segments SET text = $t, speaker = $sp, start_ms = $st, end_ms = $en,
             edited = CASE WHEN $t = text THEN edited ELSE 1 END WHERE id = $id`,
        { t: text, sp: speaker, st: startMs, en: endMs, id: seg.id },
    );
    for (const h of moved)
        ctx.db.run("UPDATE highlights SET start_offset = $so, end_offset = $eo WHERE id = $id", {
            so: h.start_offset,
            eo: h.end_offset,
            id: h.id,
        });
    const timesChanged = startMs !== seg.start_ms || endMs !== seg.end_ms;
    const segments = segmentsOf(ctx, seg.media_id);
    for (const h of moved) refreshHighlight(ctx, h, segments, !timesChanged);
    audit(ctx, actor(v), "segment.update", seg.id, {
        media: seg.media_id,
        highlights: moved.length,
    });
    const now = segments.find((s) => s.id === seg.id) as SegmentRow;
    return { segment: segmentJson(now), highlightsMoved: moved.length };
}

/** Renames a speaker throughout one transcript, such as "Speaker 1" to "Interviewer". */
export function renameSpeaker(ctx: Ctx, v: Viewer, p: P) {
    const media = owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT id, project_id FROM media WHERE id = $id",
        p.media,
        "editor",
        "recording",
    );
    const from = line(p.from, "from", 0, 60);
    const to = line(p.to, "to", 0, 60);
    const r = ctx.db.run(
        "UPDATE segments SET speaker = $to WHERE media_id = $m AND speaker = $from",
        {
            m: media.id,
            from,
            to,
        },
    );
    audit(ctx, actor(v), "segment.speaker", media.id, { segments: r.changes });
    return { renamed: r.changes };
}

export function segmentJson(s: SegmentRow) {
    return {
        id: s.id,
        index: s.idx,
        startMs: s.start_ms,
        endMs: s.end_ms,
        speaker: s.speaker,
        text: s.text,
        edited: s.edited === 1,
    };
}

/** Checks the caller can read a recording's project; used by handlers that only need the ID. */
export function readableMedia(ctx: Ctx, v: Viewer, mediaId: unknown) {
    return owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT id, project_id FROM media WHERE id = $id",
        mediaId,
        "viewer",
        "recording",
    );
}
