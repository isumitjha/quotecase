import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, readFile, unlink } from "node:fs/promises";
import { KIND_CODE, type SearchKind } from "../db.ts";
import { ApiError, badRequest, conflict, notFound, tooLarge } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { cleanLine } from "../text.ts";
import {
    actor,
    audit,
    type Ctx,
    date,
    iso,
    limit,
    line,
    need,
    owned,
    type P,
    type Role,
    roleIn,
    type Viewer,
} from "./context.ts";
import { docxText } from "./docx.ts";
import { participantIn } from "./projects.ts";
import { ftsQuery } from "./search.ts";
import { sniff } from "./sniff.ts";
import {
    bucketLink,
    diskPath,
    newLocation,
    removePending,
    removeStored,
    type StorageKind,
    store,
    tempPath,
} from "./storage.ts";
import {
    parseCaptions,
    parsePlain,
    replaceSegments,
    type SegmentInput,
    segmentJson,
    segmentsOf,
} from "./transcripts.ts";

export interface MediaRow {
    id: number;
    project_id: number;
    study_id: number;
    participant_id: number | null;
    title: string;
    kind: "audio" | "video" | "document";
    mime: string | null;
    original_name: string | null;
    storage: StorageKind | null;
    location: string | null;
    size: number | null;
    sha256: string | null;
    duration_ms: number | null;
    language: string | null;
    status: string;
    error: string | null;
    recorded_at: number | null;
    source: string;
    created_at: number;
}

const MEDIA_SQL = "SELECT * FROM media WHERE id = $id";

// --- signed playback links ------------------------------------------------------------------------

/**
 * A link to a recording for one member, valid for a few minutes. It works only for the same
 * person, signed in (session or API token), while they are still a member of the project.
 */
export function playbackUrl(ctx: Ctx, mediaId: number, userId: number): string {
    const e = Math.floor((ctx.now() + ctx.settings.mediaUrlMinutes * 60_000) / 1000);
    const s = ctx.auth.sign("media", `${mediaId}\u0000${userId}\u0000${e}`);
    return `${ctx.baseUrl}/media/${mediaId}/file?u=${userId}&e=${e}&s=${s}`;
}

export type FileTarget =
    | {
          kind: "disk";
          path: string;
          mime: string;
          size: number | null;
          inline: boolean;
          name: string;
      }
    | { kind: "redirect"; url: string };

function target(ctx: Ctx, m: MediaRow): FileTarget {
    if (m.storage === null || m.location === null || m.mime === null)
        throw notFound("this item has no file");
    const inline = m.kind !== "document";
    if (m.storage === "s3")
        return { kind: "redirect", url: bucketLink(ctx, m.location, m.mime, inline) };
    const ext =
        {
            "application/pdf": ".pdf",
            "text/vtt": ".vtt",
            "application/x-subrip": ".srt",
            "text/plain": ".txt",
        }[m.mime] ?? "";
    return {
        kind: "disk",
        path: diskPath(ctx.settings.filesDir, m.location),
        mime: m.mime,
        size: m.size,
        inline,
        name: (m.original_name ?? `recording-${m.id}${ext}`).replace(/[\r\n"]/g, "_"),
    };
}

/** Checks a member's playback link and finds the file. */
export function authorizePlayback(
    ctx: Ctx,
    requester: number | null,
    mediaId: string,
    q: { u: string | null; e: string | null; s: string | null },
    ip: string,
): FileTarget {
    ctx.limiter.take("mediaIp", ipKey(ip));
    const invalid = new ApiError(403, "this link is not valid; reload the page for a new one");
    if (
        !/^\d{1,15}$/.test(mediaId) ||
        !/^\d{1,15}$/.test(q.u ?? "") ||
        !/^\d{1,12}$/.test(q.e ?? "")
    )
        throw invalid;
    if (!ctx.auth.checkSigned("media", `${mediaId}\u0000${q.u}\u0000${q.e}`, q.s)) throw invalid;
    if (Number(q.e) * 1000 <= ctx.now())
        throw new ApiError(410, "this link has expired; reload the page for a new one");
    if (requester === null) throw new ApiError(401, "sign in first");
    if (requester !== Number(q.u)) throw invalid;
    const m = ctx.db.get<MediaRow>(MEDIA_SQL, { id: Number(mediaId) });
    // Membership is checked now, not when the link was made: removed members lose access.
    const role =
        m &&
        ctx.db.get<{ role: Role }>(
            "SELECT role FROM members WHERE project_id = $p AND user_id = $u",
            { p: m.project_id, u: requester },
        );
    if (m === undefined || role === undefined) throw notFound("no such recording");
    return target(ctx, m);
}

/** The file of one highlight's recording, for a share link that allows playback. */
export function sharedTarget(ctx: Ctx, m: MediaRow): FileTarget {
    const t = target(ctx, m);
    // The uploader's file name often names the participant; viewers of a link don't get it.
    return t.kind === "disk" ? { ...t, name: `recording-${m.id}` } : t;
}

// --- reading -------------------------------------------------------------------------------------------

export function mediaJson(ctx: Ctx, v: Viewer, m: MediaRow) {
    const study = ctx.db.get<{ id: number; name: string }>(
        "SELECT id, name FROM studies WHERE id = $id",
        { id: m.study_id },
    );
    const participant =
        m.participant_id === null
            ? null
            : (ctx.db.get<{ id: number; name: string }>(
                  "SELECT id, name FROM participants WHERE id = $id",
                  { id: m.participant_id },
              ) ?? null);
    const project = ctx.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id = $id", {
        id: m.project_id,
    }) as { slug: string };
    const job = ctx.db.get<{
        status: string;
        error: string | null;
        attempts: number;
        engine: string;
    }>(
        "SELECT status, error, attempts, engine FROM jobs WHERE media_id = $m ORDER BY id DESC LIMIT 1",
        { m: m.id },
    );
    return {
        id: m.id,
        project: project.slug,
        study,
        participant,
        title: m.title,
        kind: m.kind,
        mime: m.mime,
        originalName: m.original_name,
        size: m.size,
        sha256: m.sha256,
        durationMs: m.duration_ms,
        language: m.language,
        status: m.status,
        error: m.error,
        recordedAt: iso(m.recorded_at),
        source: m.source,
        createdAt: iso(m.created_at),
        link: `${ctx.baseUrl}/p/${project.slug}/media/${m.id}`,
        job: job ?? null,
        hasFile: m.location !== null,
        playbackUrl: m.location !== null && v.user ? playbackUrl(ctx, m.id, v.user.id) : null,
    };
}

export function listMedia(ctx: Ctx, v: Viewer, p: P) {
    const project = ctx.db.get<{ id: number }>("SELECT id FROM projects WHERE slug = $s", {
        s: String(p.project),
    });
    if (project === undefined) throw notFound("no such project");
    need(ctx, v, project.id, "viewer", "no such project");
    const rows = ctx.db.all<MediaRow>(
        `SELECT * FROM media WHERE project_id = $p AND ($study IS NULL OR study_id = $study)
           AND ($participant IS NULL OR participant_id = $participant)
         ORDER BY COALESCE(recorded_at, created_at) DESC, id DESC`,
        {
            p: project.id,
            study: (p.study as number | undefined) ?? null,
            participant: (p.participant as number | undefined) ?? null,
        },
    );
    return { media: rows.map((m) => mediaJson(ctx, v, m)) };
}

export function getMedia(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<MediaRow>(ctx, v, MEDIA_SQL, p.media, "viewer", "recording");
    const highlights = ctx.db.all<{
        id: number;
        start_segment: number;
        start_offset: number;
        end_segment: number;
        end_offset: number;
        quote: string;
        start_ms: number | null;
        end_ms: number | null;
        note: string;
    }>("SELECT * FROM highlights WHERE media_id = $m ORDER BY start_ms, id", { m: m.id });
    const tags = (h: number) =>
        ctx.db
            .all<{ name: string }>(
                "SELECT t.name FROM highlight_tags ht JOIN tags t ON t.id = ht.tag_id WHERE ht.highlight_id = $h ORDER BY t.name",
                { h },
            )
            .map((t) => t.name);
    return {
        media: mediaJson(ctx, v, m),
        role: roleIn(ctx, v, m.project_id),
        segments: segmentsOf(ctx, m.id).map(segmentJson),
        highlights: highlights.map((h) => ({
            id: h.id,
            quote: h.quote,
            note: h.note,
            startMs: h.start_ms,
            endMs: h.end_ms,
            startSegment: h.start_segment,
            startOffset: h.start_offset,
            endSegment: h.end_segment,
            endOffset: h.end_offset,
            tags: tags(h.id),
        })),
    };
}

export function updateMedia(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<MediaRow>(ctx, v, MEDIA_SQL, p.media, "editor", "recording");
    ctx.db.run(
        "UPDATE media SET title = $t, participant_id = $pa, recorded_at = $r WHERE id = $id",
        {
            t: p.title === undefined ? m.title : line(p.title, "title", 1, 200),
            pa:
                p.participant === undefined
                    ? m.participant_id
                    : p.participant === 0
                      ? null
                      : participantIn(ctx, m.project_id, p.participant),
            r:
                p.recordedAt === undefined
                    ? m.recorded_at
                    : p.recordedAt === ""
                      ? null
                      : date(p.recordedAt, "recordedAt"),
            id: m.id,
        },
    );
    audit(ctx, actor(v), "media.update", m.id);
    return { media: mediaJson(ctx, v, ctx.db.get<MediaRow>(MEDIA_SQL, { id: m.id }) as MediaRow) };
}

// --- uploading -------------------------------------------------------------------------------------------

/** Queues a transcription job; the worker picks it up once the change is committed. */
export function queueJob(ctx: Ctx, v: Viewer, mediaId: number): void {
    const engine = ctx.settings.engine;
    if (engine === null)
        throw conflict("transcription is off on this server; set QUOTECASE_TRANSCRIBE");
    if (
        ctx.db.get("SELECT 1 FROM jobs WHERE media_id = $m AND status IN ('queued', 'running')", {
            m: mediaId,
        })
    )
        throw conflict("this recording is being transcribed already");
    ctx.db.run(
        "INSERT INTO jobs (media_id, status, engine, created_at) VALUES ($m, 'queued', $e, $now)",
        {
            m: mediaId,
            e: engine,
            now: ctx.now(),
        },
    );
    ctx.db.run("UPDATE media SET status = 'queued', error = NULL WHERE id = $id", { id: mediaId });
    v.after.push(async () => ctx.jobs.wake());
}

export function transcribeMedia(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<MediaRow>(ctx, v, MEDIA_SQL, p.media, "editor", "recording");
    if (m.kind !== "document" && m.location === null)
        throw conflict("this recording's file was deleted; only its transcript is left");
    if (m.kind === "document" || m.location === null)
        throw badRequest("only audio and video recordings can be transcribed");
    if (ctx.db.get("SELECT 1 FROM highlights WHERE media_id = $m", { m: m.id }))
        throw conflict("this transcript has highlights; delete them before transcribing again");
    queueJob(ctx, v, m.id);
    audit(ctx, actor(v), "media.transcribe", m.id);
    return { media: mediaJson(ctx, v, ctx.db.get<MediaRow>(MEDIA_SQL, { id: m.id }) as MediaRow) };
}

const TEXT_PARSE_LIMIT = 10 * 1024 * 1024;

/**
 * Stores an upload: streamed to a temp file (never held in memory), refused as soon as it
 * passes the size limit, identified by its first bytes, then moved into storage under a
 * generated name. Text, WebVTT and SubRip files become a transcript at once; audio and video
 * are queued for transcription when an engine is configured.
 */
export async function uploadMedia(
    ctx: Ctx,
    v: Viewer,
    p: P,
    body: AsyncIterable<Uint8Array>,
    declared: number | null,
    dryRun: boolean,
) {
    const study = owned<{ id: number; project_id: number }>(
        ctx,
        v,
        "SELECT id, project_id FROM studies WHERE id = $id",
        p.study,
        "editor",
        "study",
    );
    const participant =
        p.participant === undefined ? null : participantIn(ctx, study.project_id, p.participant);
    const recordedAt = p.recordedAt === undefined ? null : date(p.recordedAt, "recordedAt");
    const name = cleanLine(String(p.name ?? "")).slice(0, 200) || "upload";
    const title =
        p.title === undefined
            ? name.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "Recording"
            : line(p.title, "title", 1, 200);
    const max = ctx.settings.maxUploadBytes;
    const tooBig = () =>
        tooLarge(`files may be at most ${Math.floor(max / 1048576)} MB (QUOTECASE_MAX_UPLOAD_MB)`);
    if (declared !== null && declared > max) throw tooBig();
    if (dryRun)
        return {
            dryRun: true,
            result: { study: study.id, title, participant, recordedAt: iso(recordedAt), name },
        };
    limit(ctx, v, "uploadUser");

    await mkdir(ctx.settings.tmpDir, { recursive: true, mode: 0o700 });
    const temp = tempPath(ctx, "upload");
    const hash = createHash("sha256");
    const head: Buffer[] = [];
    let headBytes = 0;
    let size = 0;
    const out = createWriteStream(temp, { mode: 0o600, flags: "wx" });
    // Opened before anything else happens, so a refusal can't race the file into existence.
    await once(out, "open");
    try {
        for await (const chunk of body) {
            size += chunk.length;
            if (size > max) throw tooBig();
            hash.update(chunk);
            if (headBytes < 4096) {
                const part = Buffer.from(chunk.subarray(0, 4096 - headBytes));
                head.push(part);
                headBytes += part.length;
            }
            if (!out.write(chunk)) await once(out, "drain");
        }
        out.end();
        await once(out, "close");
    } catch (err) {
        // Writes still queued fail once the stream is destroyed; only its closing matters here.
        out.on("error", () => {});
        const closed = new Promise<void>((resolve) => out.once("close", () => resolve()));
        out.destroy();
        await closed;
        await unlink(temp).catch(() => {});
        throw err;
    }
    const kind = sniff(Buffer.concat(head), name);
    let segments: SegmentInput[] | null = null;
    try {
        if (size === 0) throw badRequest("the file is empty");
        if (kind === null)
            throw new ApiError(
                415,
                "only audio, video, PDF, Word, WebVTT, SubRip and plain-text files can be uploaded",
            );
        if (kind.text === "docx") {
            try {
                segments = parsePlain(docxText(temp));
            } catch (err) {
                if (err instanceof ApiError) throw err;
                throw badRequest(`this Word document can't be read: ${(err as Error).message}`);
            }
        } else if (kind.text !== null && size <= TEXT_PARSE_LIMIT) {
            const content = await readFile(temp, "utf8");
            segments = kind.text === "plain" ? parsePlain(content) : parseCaptions(content);
        }
    } catch (err) {
        await unlink(temp).catch(() => {});
        throw err;
    }
    const sniffed = kind as NonNullable<typeof kind>;
    const location = newLocation(study.project_id);
    const storage = await store(ctx, temp, location);
    const transcribe =
        p.transcribe !== false && sniffed.kind !== "document" && ctx.settings.engine !== null;
    let id: number;
    try {
        id = ctx.db.tx(() => {
            const row = ctx.db.run(
                `INSERT INTO media (project_id, study_id, participant_id, title, kind, mime, original_name, storage,
                     location, size, sha256, status, recorded_at, created_by, created_at)
                 VALUES ($p, $s, $pa, $t, $k, $mime, $n, $st, $loc, $size, $sha, $status, $r, $by, $now)`,
                {
                    p: study.project_id,
                    s: study.id,
                    pa: participant,
                    t: title,
                    k: sniffed.kind,
                    mime: sniffed.mime,
                    n: name,
                    st: storage,
                    loc: location,
                    size,
                    sha: hash.digest("hex"),
                    status: segments && segments.length > 0 ? "transcribed" : "stored",
                    r: recordedAt,
                    by: v.user?.id ?? null,
                    now: ctx.now(),
                },
            );
            if (segments && segments.length > 0) {
                replaceSegments(ctx, row.id, segments);
                const last = segments.at(-1);
                if (last?.endMs != null)
                    ctx.db.run("UPDATE media SET duration_ms = $d WHERE id = $id", {
                        d: last.endMs,
                        id: row.id,
                    });
            }
            if (transcribe) queueJob(ctx, v, row.id);
            audit(ctx, actor(v), "media.upload", row.id, { bytes: size, kind: sniffed.kind });
            return row.id;
        });
    } catch (err) {
        await removeStored(ctx, storage, location).catch((e: Error) =>
            ctx.log(`could not remove an unsaved upload: ${e.message}`),
        );
        throw err;
    }
    return { media: mediaJson(ctx, v, ctx.db.get<MediaRow>(MEDIA_SQL, { id }) as MediaRow) };
}

// --- deleting --------------------------------------------------------------------------------------------

const IN = "(SELECT value FROM json_each($ids))";

/**
 * Everything that goes when recordings are deleted: their files, transcripts, highlights,
 * notes, transcription jobs and search entries; insights left with no evidence; share links
 * left with nothing to show; and model suggestions that quoted them.
 */
export function erasePlan(ctx: Ctx, mediaIds: number[]) {
    const ids = JSON.stringify(mediaIds);
    const highlights = ctx.db
        .all<{ id: number }>(`SELECT id FROM highlights WHERE media_id IN ${IN}`, { ids })
        .map((r) => r.id);
    const hs = JSON.stringify(highlights);
    const cited = ctx.db.all<{ id: number; title: string; total: number; lost: number }>(
        `SELECT i.id, i.title, COUNT(*) AS total,
                SUM(c.highlight_id IN (SELECT value FROM json_each($hs))) AS lost
         FROM insights i JOIN citations c ON c.insight_id = i.id
         WHERE i.id IN (SELECT insight_id FROM citations WHERE highlight_id IN (SELECT value FROM json_each($hs)))
         GROUP BY i.id`,
        { hs },
    );
    const count = (sql: string) =>
        (
            ctx.db.get<{ n: number }>(sql, {
                ...(sql.includes("$ids") ? { ids } : {}),
                ...(sql.includes("$hs") ? { hs } : {}),
            }) as { n: number }
        ).n;
    return {
        recordings: mediaIds.length,
        files: count(`SELECT COUNT(*) AS n FROM media WHERE id IN ${IN} AND location IS NOT NULL`),
        segments: count(`SELECT COUNT(*) AS n FROM segments WHERE media_id IN ${IN}`),
        highlights: highlights.length,
        notes: count(`SELECT COUNT(*) AS n FROM notes WHERE media_id IN ${IN}`),
        insightsDeleted: cited
            .filter((i) => i.lost === i.total)
            .map((i) => ({ id: i.id, title: i.title })),
        insightsLosingEvidence: cited
            .filter((i) => i.lost < i.total)
            .map((i) => ({ id: i.id, title: i.title, citationsLeft: i.total - i.lost })),
        shareLinksDeleted: count(
            `SELECT COUNT(*) AS n FROM shares s WHERE s.kind = 'reel' AND EXISTS (SELECT 1 FROM share_items si WHERE si.share_id = s.id)
               AND NOT EXISTS (SELECT 1 FROM share_items si WHERE si.share_id = s.id AND si.highlight_id NOT IN (SELECT value FROM json_each($hs)))`,
        ),
        suggestionsDeleted: count(
            "SELECT COUNT(DISTINCT suggestion_id) AS n FROM suggestion_highlights WHERE highlight_id IN (SELECT value FROM json_each($hs))",
        ),
    };
}

interface Erased {
    kind: "media" | "participant" | "project" | "file";
    id: number;
    /** With the ID, tells this row from a later one that reused the ID. */
    created: number;
}

/** Adds erased rows to the erasure log once the change is committed. */
function logErasure(ctx: Ctx, v: Viewer, rows: Erased[]): void {
    const log = ctx.settings.erasureLog;
    if (!log || rows.length === 0) return;
    v.after.push(async () => {
        const at = ctx.now();
        await appendFile(log, rows.map((r) => `${JSON.stringify({ at, ...r })}\n`).join(""), {
            mode: 0o600,
        });
    });
}

/** Deletes recordings and everything in erasePlan, inside the caller's transaction. */
export function erase(ctx: Ctx, v: Viewer, mediaIds: number[], why: string, record = true) {
    const plan = erasePlan(ctx, mediaIds);
    const ids = JSON.stringify(mediaIds);
    const erased = ctx.db.all<{ id: number; created_at: number }>(
        `SELECT id, created_at FROM media WHERE id IN ${IN}`,
        { ids },
    );
    const hs = JSON.stringify(
        ctx.db
            .all<{ id: number }>(`SELECT id FROM highlights WHERE media_id IN ${IN}`, { ids })
            .map((r) => r.id),
    );
    ctx.db.run(
        "DELETE FROM suggestions WHERE id IN (SELECT suggestion_id FROM suggestion_highlights WHERE highlight_id IN (SELECT value FROM json_each($hs)))",
        { hs },
    );
    for (const i of plan.insightsDeleted)
        ctx.db.run("DELETE FROM insights WHERE id = $id", { id: i.id });
    ctx.db.run(
        `DELETE FROM shares WHERE kind = 'reel' AND id IN (SELECT share_id FROM share_items WHERE highlight_id IN (SELECT value FROM json_each($hs)))
           AND NOT EXISTS (SELECT 1 FROM share_items si WHERE si.share_id = shares.id AND si.highlight_id NOT IN (SELECT value FROM json_each($hs)))`,
        { hs },
    );
    ctx.db.run(
        `INSERT INTO file_removals (storage, location, created_at)
         SELECT storage, location, $now FROM media WHERE id IN ${IN} AND location IS NOT NULL`,
        { ids, now: ctx.now() },
    );
    ctx.db.run(`DELETE FROM media WHERE id IN ${IN}`, { ids });
    audit(ctx, actor(v), why, mediaIds.join(","), {
        files: plan.files,
        highlights: plan.highlights,
        insightsDeleted: plan.insightsDeleted.length,
    });
    if (record)
        logErasure(
            ctx,
            v,
            erased.map((m) => ({ kind: "media", id: m.id, created: m.created_at })),
        );
    v.after.push(async () => {
        for (const id of mediaIds) ctx.jobs.cancel(id);
        await removePending(ctx);
        // Moves the deletion out of the write-ahead log into the (securely overwritten) file.
        ctx.db.checkpoint();
    });
    return plan;
}

/** Deletes one recording and everything made from it. */
export function deleteMedia(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<MediaRow>(ctx, v, MEDIA_SQL, p.media, "editor", "recording");
    return { deleted: erase(ctx, v, [m.id], "media.delete") };
}

/** Queues a recording's stored file for removal and forgets where it was. */
function forgetFile(ctx: Ctx, mediaId: number): void {
    ctx.db.run(
        `INSERT INTO file_removals (storage, location, created_at)
         SELECT storage, location, $now FROM media WHERE id = $id AND location IS NOT NULL`,
        { id: mediaId, now: ctx.now() },
    );
    ctx.db.run(
        "UPDATE media SET storage = NULL, location = NULL, size = NULL, sha256 = NULL WHERE id = $id",
        { id: mediaId },
    );
}

/**
 * Deletes a recording's stored file and keeps its transcript, highlights, notes and insights:
 * a voice or a face identifies someone, and the words are often all the research needs.
 */
export function deleteMediaFile(ctx: Ctx, v: Viewer, p: P) {
    const m = owned<MediaRow>(ctx, v, MEDIA_SQL, p.media, "editor", "recording");
    if (m.location === null) throw conflict("this recording has no stored file");
    if (
        ctx.db.get("SELECT 1 FROM jobs WHERE media_id = $m AND status IN ('queued', 'running')", {
            m: m.id,
        })
    )
        throw conflict("this recording is being transcribed; wait until it has finished");
    if (!ctx.db.get("SELECT 1 FROM segments WHERE media_id = $m", { m: m.id }))
        throw conflict("there is no transcript to keep; delete the recording instead");
    forgetFile(ctx, m.id);
    audit(ctx, actor(v), "media.delete_file", m.id);
    logErasure(ctx, v, [{ kind: "file", id: m.id, created: m.created_at }]);
    v.after.push(async () => {
        await removePending(ctx);
    });
    return { media: mediaJson(ctx, v, ctx.db.get<MediaRow>(MEDIA_SQL, { id: m.id }) as MediaRow) };
}

/**
 * Erases a participant: every recording of theirs with everything made from it, then the
 * participant. For consent withdrawals and GDPR erasure requests.
 */
export function deleteParticipant(ctx: Ctx, v: Viewer, p: P) {
    const row = owned<{
        id: number;
        project_id: number;
        name: string;
        email: string | null;
        created_at: number;
    }>(
        ctx,
        v,
        "SELECT id, project_id, name, email, created_at FROM participants WHERE id = $id",
        p.participant,
        "owner",
        "participant",
    );
    const plan = eraseParticipant(ctx, v, row, true);
    return {
        deleted: {
            ...plan,
            participant: row.id,
            stillMentioned: mentions(ctx, row.project_id, row),
        },
    };
}

/**
 * What the erasure keeps that still names the participant: recordings whose title, transcript,
 * speaker labels or highlights mention their full name, a part of it of three letters or more,
 * or their email, and notes and insights that do. Run after the erasure, so the erased rows are
 * gone; the owner decides what to edit.
 */
function mentions(ctx: Ctx, projectId: number, who: { name: string; email: string | null }) {
    const names = [who.name, ...who.name.split(/[\s.,]+/).filter((part) => part.length >= 3)].map(
        (n) => n.trim().toLowerCase(),
    );
    const terms = [...new Set([...names, ...(who.email ? [who.email] : [])])];
    const q = ftsQuery(terms.map((t) => `"${t.replace(/"/g, " ")}"`).join(" "), "any");
    const hits =
        q === null
            ? []
            : ctx.db.all<{ kind: number; item: number }>(
                  "SELECT rowid % 8 AS kind, rowid / 8 AS item FROM search WHERE search MATCH $q AND project = $p",
                  { q, p: projectId },
              );
    const of = (kind: SearchKind) =>
        JSON.stringify(hits.filter((h) => h.kind === KIND_CODE[kind]).map((h) => h.item));
    const slug = (
        ctx.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id = $id", {
            id: projectId,
        }) as { slug: string }
    ).slug;
    const base = `${ctx.baseUrl}/p/${slug}`;
    // Speaker labels aren't in the search index; compared here, as SQLite lowercases only ASCII.
    const speaking = ctx.db
        .all<{ media_id: number; speaker: string }>(
            "SELECT DISTINCT s.media_id, s.speaker FROM segments s JOIN media m ON m.id = s.media_id WHERE m.project_id = $p",
            { p: projectId },
        )
        .filter((s) => names.includes(s.speaker.trim().toLowerCase()))
        .map((s) => s.media_id);
    const recordings = ctx.db.all<{ id: number; title: string }>(
        `SELECT id, title FROM media WHERE project_id = $p AND (
            id IN (SELECT value FROM json_each($media))
            OR id IN (SELECT media_id FROM segments WHERE id IN (SELECT value FROM json_each($segments)))
            OR id IN (SELECT media_id FROM highlights WHERE id IN (SELECT value FROM json_each($highlights))))
         ORDER BY id`,
        {
            p: projectId,
            media: JSON.stringify([
                ...hits.filter((h) => h.kind === KIND_CODE.media).map((h) => h.item),
                ...speaking,
            ]),
            segments: of("segment"),
            highlights: of("highlight"),
        },
    );
    const titled = (table: "notes" | "insights", kind: SearchKind) =>
        ctx.db.all<{ id: number; title: string }>(
            `SELECT id, title FROM ${table} WHERE id IN (SELECT value FROM json_each($ids)) ORDER BY id`,
            { ids: of(kind) },
        );
    return {
        recordings: recordings.map((r) => ({ ...r, link: `${base}/media/${r.id}` })),
        notes: titled("notes", "note").map((n) => ({ ...n, link: `${base}/notes#n${n.id}` })),
        insights: titled("insights", "insight").map((i) => ({
            ...i,
            link: `${base}/insights/${i.id}`,
        })),
    };
}

function eraseParticipant(
    ctx: Ctx,
    v: Viewer,
    row: { id: number; created_at: number },
    record: boolean,
) {
    const media = ctx.db
        .all<{ id: number }>("SELECT id FROM media WHERE participant_id = $p", { p: row.id })
        .map((r) => r.id);
    const plan = erase(ctx, v, media, "participant.erase", record);
    ctx.db.run("DELETE FROM participants WHERE id = $id", { id: row.id });
    if (record) logErasure(ctx, v, [{ kind: "participant", id: row.id, created: row.created_at }]);
    return plan;
}

/** Deletes a whole project, its recordings' files included. */
export function deleteProject(ctx: Ctx, v: Viewer, p: P) {
    const project = ctx.db.get<{ id: number; slug: string; created_at: number }>(
        "SELECT id, slug, created_at FROM projects WHERE slug = $s",
        { s: String(p.project) },
    );
    if (project === undefined) throw notFound("no such project");
    need(ctx, v, project.id, "owner", "no such project");
    return { deleted: { ...eraseProject(ctx, v, project, true), project: project.slug } };
}

function eraseProject(
    ctx: Ctx,
    v: Viewer,
    project: { id: number; created_at: number },
    record: boolean,
) {
    const media = ctx.db
        .all<{ id: number }>("SELECT id FROM media WHERE project_id = $p", { p: project.id })
        .map((r) => r.id);
    const plan = erase(ctx, v, media, "project.delete", record);
    ctx.db.run("DELETE FROM projects WHERE id = $id", { id: project.id });
    if (record)
        logErasure(ctx, v, [{ kind: "project", id: project.id, created: project.created_at }]);
    return plan;
}

/**
 * After a restore: erases again every project, participant and recording the erasure log says
 * was erased, and deletes again the recording files deleted on their own, if the restored
 * database still has them (same ID and creation time).
 */
export async function reapplyErasures(
    ctx: Ctx,
): Promise<{ projects: number; participants: number; recordings: number; files: number }> {
    const none = { projects: 0, participants: 0, recordings: 0, files: 0 };
    const log = ctx.settings.erasureLog;
    if (!log) return none;
    let text: string;
    try {
        text = await readFile(log, "utf8");
    } catch {
        return none;
    }
    const TABLE = {
        project: "projects",
        participant: "participants",
        media: "media",
        file: "media",
    } as const;
    const found = {
        project: new Map<number, number>(),
        participant: new Map<number, number>(),
        media: new Map<number, number>(),
        file: new Map<number, number>(),
    };
    for (const l of text.split("\n")) {
        if (l.trim() === "") continue;
        try {
            const e = JSON.parse(l) as Partial<Erased>;
            const kind = e.kind as Erased["kind"];
            if (!(kind in TABLE)) continue;
            const row = ctx.db.get<{ id: number; created_at: number }>(
                `SELECT id, created_at FROM ${TABLE[kind]} WHERE id = $id AND created_at = $c`,
                { id: Number(e.id), c: Number(e.created) },
            );
            if (row) found[kind].set(row.id, row.created_at);
        } catch {}
    }
    const v: Viewer = { principal: { kind: "operator" }, user: null, ip: "local", after: [] };
    const counts = {
        projects: found.project.size,
        participants: found.participant.size,
        recordings: 0,
        files: 0,
    };
    ctx.db.tx(() => {
        const before = (
            ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM media") as { n: number }
        ).n;
        for (const [id, created] of found.project)
            eraseProject(ctx, v, { id, created_at: created }, false);
        for (const [id, created] of found.participant)
            if (ctx.db.get("SELECT 1 FROM participants WHERE id = $id", { id }))
                eraseParticipant(ctx, v, { id, created_at: created }, false);
        const media = [...found.media.keys()].filter((id) =>
            ctx.db.get("SELECT 1 FROM media WHERE id = $id", { id }),
        );
        if (media.length > 0) erase(ctx, v, media, "media.erase_again", false);
        counts.recordings =
            before -
            (ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM media") as { n: number }).n;
        for (const id of found.file.keys())
            if (ctx.db.get("SELECT 1 FROM media WHERE id = $id AND location IS NOT NULL", { id })) {
                forgetFile(ctx, id);
                counts.files++;
            }
    });
    for (const f of v.after) await f();
    if (counts.files > 0) await removePending(ctx);
    return counts;
}
