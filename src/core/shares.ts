import { newSecret, sha256 } from "../auth.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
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
    type Viewer,
} from "./context.ts";
import type { HighlightRow } from "./highlights.ts";
import { type FileTarget, type MediaRow, sharedTarget } from "./media.ts";

// Read-only links for people outside the team: one insight with its evidence, or a reel of
// highlights. Each link expires, can be turned off at once, and can hide participants' names.
// Recordings play through a link only if its creator allowed it.

interface ShareRow {
    id: number;
    project_id: number;
    kind: "insight" | "reel";
    insight_id: number | null;
    title: string;
    redact: number;
    playback: number;
    expires_at: number;
    revoked_at: number | null;
    views: number;
    last_viewed_at: number | null;
    created_at: number;
}

function shareJson(ctx: Ctx, s: ShareRow) {
    const items = (
        ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM share_items WHERE share_id = $s", {
            s: s.id,
        }) as { n: number }
    ).n;
    return {
        id: s.id,
        kind: s.kind,
        insight: s.insight_id,
        highlights: items,
        title: s.title,
        redact: s.redact === 1,
        playback: s.playback === 1,
        expiresAt: iso(s.expires_at),
        active: s.revoked_at === null && s.expires_at > ctx.now(),
        revokedAt: iso(s.revoked_at),
        views: s.views,
        lastViewedAt: iso(s.last_viewed_at),
        createdAt: iso(s.created_at),
    };
}

export function listShares(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    const rows = ctx.db.all<ShareRow>(
        "SELECT * FROM shares WHERE project_id = $p ORDER BY id DESC",
        { p: project.id },
    );
    return { shares: rows.map((s) => shareJson(ctx, s)) };
}

/** Makes a link. Its address is shown once: only a hash of it is stored. */
export function createShare(ctx: Ctx, v: Viewer, p: P) {
    const project = projectBySlug(ctx, v, p.project, "editor");
    if ((p.insight === undefined) === (p.highlights === undefined))
        throw badRequest("share either an insight or a list of highlights");
    let insight: { id: number; title: string } | null = null;
    let highlights: number[] = [];
    if (p.insight !== undefined) {
        insight =
            ctx.db.get<{ id: number; title: string }>(
                "SELECT id, title FROM insights WHERE id = $id AND project_id = $p",
                {
                    id: Number(p.insight),
                    p: project.id,
                },
            ) ?? null;
        if (insight === null) throw notFound("no such insight in this project");
    } else {
        highlights = ids(p.highlights, "highlights", 100);
        if (highlights.length === 0) throw badRequest("a reel needs at least one highlight");
        const found = ctx.db.all<{ id: number }>(
            "SELECT id FROM highlights WHERE project_id = $p AND id IN (SELECT value FROM json_each($ids))",
            {
                p: project.id,
                ids: JSON.stringify(highlights),
            },
        );
        if (found.length !== highlights.length)
            throw badRequest("every highlight must be in this project");
    }
    const days = (p.days as number | undefined) ?? 14;
    const token = newSecret();
    const now = ctx.now();
    const { id } = ctx.db.run(
        `INSERT INTO shares (token_hash, project_id, kind, insight_id, title, redact, playback, expires_at, created_by, created_at)
         VALUES ($h, $p, $k, $i, $t, $r, $pb, $exp, $by, $now)`,
        {
            h: sha256(token),
            p: project.id,
            k: insight ? "insight" : "reel",
            i: insight?.id ?? null,
            t:
                p.title === undefined || p.title === ""
                    ? (insight?.title ?? "Highlights")
                    : line(p.title, "title", 1, 200),
            r: p.redact === true ? 1 : 0,
            pb: p.playback === true ? 1 : 0,
            exp: now + days * 86_400_000,
            by: v.user?.id ?? null,
            now,
        },
    );
    for (const [position, h] of highlights.entries())
        ctx.db.run(
            "INSERT INTO share_items (share_id, highlight_id, position) VALUES ($s, $h, $pos)",
            { s: id, h, pos: position },
        );
    audit(ctx, actor(v), "share.create", id, {
        kind: insight ? "insight" : "reel",
        days,
        redact: p.redact === true,
        playback: p.playback === true,
    });
    const row = ctx.db.get<ShareRow>("SELECT * FROM shares WHERE id = $id", { id }) as ShareRow;
    return { share: shareJson(ctx, row), url: `${ctx.baseUrl}/s/${token}` };
}

export function revokeShare(ctx: Ctx, v: Viewer, p: P) {
    const s = owned<ShareRow>(
        ctx,
        v,
        "SELECT * FROM shares WHERE id = $id",
        p.share,
        "editor",
        "share link",
    );
    ctx.db.run("UPDATE shares SET revoked_at = COALESCE(revoked_at, $now) WHERE id = $id", {
        now: ctx.now(),
        id: s.id,
    });
    audit(ctx, actor(v), "share.revoke", s.id);
    return {
        share: shareJson(
            ctx,
            ctx.db.get<ShareRow>("SELECT * FROM shares WHERE id = $id", { id: s.id }) as ShareRow,
        ),
    };
}

// --- what a link shows ------------------------------------------------------------------------------

/** The share a token opens, if it is still on: not revoked, not expired. */
function activeShare(ctx: Ctx, token: string, ip: string): ShareRow {
    ctx.limiter.take("shareIp", ipKey(ip));
    const gone = new ApiError(
        410,
        "This link has expired or was turned off. Ask the person who sent it for a new one.",
    );
    if (!/^[\w-]{20,100}$/.test(token)) throw gone;
    const s = ctx.db.get<ShareRow>("SELECT * FROM shares WHERE token_hash = $h", {
        h: sha256(token),
    });
    if (s === undefined || s.revoked_at !== null || s.expires_at <= ctx.now()) throw gone;
    return s;
}

const NOT_WORD = "(?<![\\p{L}\\p{N}])";
const END_WORD = "(?![\\p{L}\\p{N}])";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const GENERIC_SPEAKER =
    /^(speaker\s*\d+|interviewer|moderator|researcher|facilitator|participant(\s*\d+)?)?$/i;

/**
 * Replaces people's names with stand-ins: participants (full names, each part of a name, and
 * email addresses) become "Participant 1", other named speakers "Speaker A".
 */
export class Redactor {
    private readonly rules: { re: RegExp; to: string }[] = [];
    private readonly speakers = new Map<string, string>();

    constructor(participants: { name: string; email: string | null }[], speakers: string[]) {
        const pairs: [string, string][] = [];
        participants.forEach((p, i) => {
            const to = `Participant ${i + 1}`;
            if (p.email) pairs.push([p.email, to]);
            pairs.push([p.name, to]);
            for (const part of p.name.split(/[\s.,]+/))
                if (part.length >= 2) pairs.push([part, to]);
        });
        let n = 0;
        for (const s of speakers) {
            if (GENERIC_SPEAKER.test(s.trim()) || this.speakers.has(s)) continue;
            const known = pairs.find(([from]) => from.toLowerCase() === s.toLowerCase());
            const to = known ? known[1] : `Speaker ${String.fromCharCode(65 + (n++ % 26))}`;
            this.speakers.set(s, to);
            pairs.push([s, to]);
            for (const part of s.split(/[\s.,]+/)) if (part.length >= 2) pairs.push([part, to]);
        }
        // Longest first, so "Ana Lima" is replaced before "Ana".
        pairs.sort((a, b) => b[0].length - a[0].length);
        for (const [from, to] of pairs) {
            const trimmed = from.trim();
            if (trimmed !== "")
                this.rules.push({
                    re: new RegExp(`${NOT_WORD}${escapeRe(trimmed)}${END_WORD}`, "giu"),
                    to,
                });
        }
    }

    text(s: string): string {
        let out = s;
        for (const r of this.rules) out = out.replace(r.re, r.to);
        return out;
    }

    speaker(s: string): string {
        return this.speakers.get(s) ?? (GENERIC_SPEAKER.test(s.trim()) ? s : this.text(s));
    }
}

export interface SharedHighlight {
    id: number;
    quote: string;
    speaker: string;
    participant: string | null;
    recording: string;
    startMs: number | null;
    endMs: number | null;
    tags: string[];
    mediaUrl: string | null;
    kind: string;
}

export interface SharedView {
    title: string;
    kind: "insight" | "reel";
    redacted: boolean;
    expiresAt: string;
    insight: { title: string; body: string } | null;
    highlights: SharedHighlight[];
}

/** Everything a share link shows, redacted if it was made that way. Counts the view. */
export function viewShare(ctx: Ctx, token: string, ip: string): SharedView {
    const s = activeShare(ctx, token, ip);
    const rows = ctx.db.all<HighlightRow>(
        s.kind === "insight"
            ? "SELECT h.* FROM citations c JOIN highlights h ON h.id = c.highlight_id WHERE c.insight_id = $i ORDER BY c.position"
            : "SELECT h.* FROM share_items si JOIN highlights h ON h.id = si.highlight_id WHERE si.share_id = $s ORDER BY si.position",
        { i: s.insight_id, s: s.id },
    );
    const mediaIds = JSON.stringify([...new Set(rows.map((r) => r.media_id))]);
    const media = ctx.db.all<{
        id: number;
        title: string;
        kind: string;
        participant: string | null;
        email: string | null;
        location: string | null;
    }>(
        `SELECT m.id, m.title, m.kind, pa.name AS participant, pa.email, m.location FROM media m
         LEFT JOIN participants pa ON pa.id = m.participant_id WHERE m.id IN (SELECT value FROM json_each($ids)) ORDER BY m.id`,
        { ids: mediaIds },
    );
    const speakerOf = (segment: number) =>
        ctx.db.get<{ speaker: string }>("SELECT speaker FROM segments WHERE id = $id", {
            id: segment,
        })?.speaker ?? "";
    const participants = media
        .filter((m) => m.participant !== null)
        .map((m) => ({ name: m.participant as string, email: m.email }));
    const redact =
        s.redact === 1
            ? new Redactor(
                  participants,
                  // Every speaker of the recordings, not only of the quoted lines: a quote can
                  // name someone who speaks later.
                  ctx.db
                      .all<{ speaker: string }>(
                          "SELECT DISTINCT speaker FROM segments WHERE media_id IN (SELECT value FROM json_each($ids)) ORDER BY speaker",
                          { ids: mediaIds },
                      )
                      .map((r) => r.speaker),
              )
            : null;
    const t = (x: string) => (redact ? redact.text(x) : x);
    const insight =
        s.insight_id === null
            ? null
            : (ctx.db.get<{ title: string; body: string }>(
                  "SELECT title, body FROM insights WHERE id = $id",
                  { id: s.insight_id },
              ) ?? null);
    const exp = Math.floor((ctx.now() + ctx.settings.mediaUrlMinutes * 60_000) / 1000);
    const highlights = rows.map((h): SharedHighlight => {
        const m = media.find((x) => x.id === h.media_id) as (typeof media)[number];
        const speaker = speakerOf(h.start_segment);
        const n = media.indexOf(m) + 1;
        return {
            id: h.id,
            quote: t(h.quote),
            speaker: redact ? redact.speaker(speaker) : speaker,
            participant:
                m.participant === null
                    ? null
                    : redact
                      ? `Participant ${participants.findIndex((p) => p.name === m.participant) + 1}`
                      : m.participant,
            recording: redact ? `Recording ${n}` : m.title,
            startMs: h.start_ms,
            endMs: h.end_ms,
            tags: ctx.db
                .all<{ name: string }>(
                    "SELECT t.name FROM highlight_tags ht JOIN tags t ON t.id = ht.tag_id WHERE ht.highlight_id = $h ORDER BY t.name",
                    { h: h.id },
                )
                .map((x) => t(x.name)),
            mediaUrl:
                s.playback === 1 && m.location !== null && m.kind !== "document"
                    ? `/s/${token}/media/${m.id}?e=${exp}&s=${ctx.auth.sign("share-media", `${s.id}\u0000${m.id}\u0000${exp}`)}`
                    : null,
            kind: m.kind,
        };
    });
    ctx.db.run("UPDATE shares SET views = views + 1, last_viewed_at = $now WHERE id = $id", {
        now: ctx.now(),
        id: s.id,
    });
    return {
        title: t(s.title),
        kind: s.kind,
        redacted: redact !== null,
        expiresAt: iso(s.expires_at) as string,
        insight: insight ? { title: t(insight.title), body: t(insight.body) } : null,
        highlights,
    };
}

/** A recording behind a share link: only one the link shows, only if playback is on. */
export function authorizeSharedMedia(
    ctx: Ctx,
    token: string,
    mediaId: string,
    e: string | null,
    sig: string | null,
    ip: string,
): FileTarget {
    const s = activeShare(ctx, token, ip);
    const invalid = new ApiError(403, "this link is not valid; reload the page for a new one");
    if (!/^\d{1,15}$/.test(mediaId) || !/^\d{1,12}$/.test(e ?? "")) throw invalid;
    if (!ctx.auth.checkSigned("share-media", `${s.id}\u0000${mediaId}\u0000${e}`, sig))
        throw invalid;
    if (Number(e) * 1000 <= ctx.now())
        throw new ApiError(410, "this link has expired; reload the page for a new one");
    if (s.playback !== 1) throw new ApiError(403, "this link doesn't include recordings");
    const inScope = ctx.db.get(
        s.kind === "insight"
            ? "SELECT 1 FROM citations c JOIN highlights h ON h.id = c.highlight_id WHERE c.insight_id = $i AND h.media_id = $m"
            : "SELECT 1 FROM share_items si JOIN highlights h ON h.id = si.highlight_id WHERE si.share_id = $s AND h.media_id = $m",
        { i: s.insight_id, s: s.id, m: Number(mediaId) },
    );
    if (inScope === undefined) throw notFound("no such recording");
    const m = ctx.db.get<MediaRow>("SELECT * FROM media WHERE id = $id", { id: Number(mediaId) });
    if (m === undefined || m.kind === "document") throw notFound("no such recording");
    return sharedTarget(ctx, m);
}
