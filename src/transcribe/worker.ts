import type { Ctx, Jobs } from "../core/context.ts";
import { localCopy, type StorageKind } from "../core/storage.ts";
import { replaceSegments } from "../core/transcripts.ts";
import { clip, printable } from "../text.ts";
import type { Engine } from "./engines.ts";

// The transcription queue: jobs in the database, run one at a time (transcription uses every
// core it gets). A job that was running when the server stopped runs again on the next start.
// Deleting a recording stops its job, and a job whose recording is gone saves nothing.

interface Claimed {
    id: number;
    media_id: number;
}

interface MediaRow {
    id: number;
    kind: "audio" | "video" | "document";
    mime: string;
    storage: StorageKind;
    location: string;
}

export class Worker implements Jobs {
    private readonly ctx: () => Ctx;
    private readonly engine: Engine | null;
    private readonly running = new Map<number, AbortController>();
    private busy: Promise<void> | null = null;

    constructor(ctx: () => Ctx, engine: Engine | null) {
        this.ctx = ctx;
        this.engine = engine;
    }

    /** Puts jobs that were running when the server stopped back in the queue. */
    recover(): number {
        const ctx = this.ctx();
        const r = ctx.db.run("UPDATE jobs SET status = 'queued' WHERE status = 'running'");
        ctx.db.run("UPDATE media SET status = 'queued' WHERE status = 'transcribing'");
        return r.changes;
    }

    wake(): void {
        if (this.engine === null || this.busy !== null) return;
        this.busy = this.drain().finally(() => {
            this.busy = null;
        });
    }

    /** Resolves once the queue is empty (tests and shutdown). */
    async idle(): Promise<void> {
        while (this.busy !== null) await this.busy;
    }

    cancel(mediaId: number): void {
        this.running.get(mediaId)?.abort();
    }

    private async drain(): Promise<void> {
        while (await this.runOnce()) {}
    }

    /** Runs the oldest queued job; false when there is none. */
    async runOnce(): Promise<boolean> {
        const ctx = this.ctx();
        if (this.engine === null) return false;
        const now = ctx.now();
        const job = ctx.db.get<Claimed>(
            `UPDATE jobs SET status = 'running', started_at = $now, attempts = attempts + 1
             WHERE id = (SELECT id FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1)
             RETURNING id, media_id`,
            { now },
        );
        if (job === undefined) return false;
        const media = ctx.db.get<MediaRow>(
            "SELECT id, kind, mime, storage, location FROM media WHERE id = $id",
            {
                id: job.media_id,
            },
        );
        if (media === undefined || media.kind === "document" || media.location === null) {
            this.finish(job, "failed", "this item has no recording to transcribe");
            return true;
        }
        ctx.db.run("UPDATE media SET status = 'transcribing', error = NULL WHERE id = $id", {
            id: media.id,
        });
        const abort = new AbortController();
        this.running.set(media.id, abort);
        try {
            const local = await localCopy(ctx, media.storage, media.location);
            try {
                const result = await this.engine.transcribe(
                    { path: local.path, mime: media.mime, kind: media.kind },
                    abort.signal,
                );
                if (result.segments.length === 0)
                    throw new Error("no speech was found in this recording");
                ctx.db.tx(() => {
                    // The recording may have been deleted, or the job cancelled, while it ran.
                    if (!this.finish(job, "done", null)) return;
                    replaceSegments(ctx, media.id, result.segments);
                    ctx.db.run(
                        "UPDATE media SET status = 'transcribed', error = NULL, language = $l, duration_ms = COALESCE($d, duration_ms) WHERE id = $id",
                        { l: result.language, d: result.durationMs, id: media.id },
                    );
                });
            } finally {
                await local.cleanup();
            }
        } catch (err) {
            const message = clip(printable(err instanceof Error ? err.message : String(err)), 300);
            if (this.finish(job, "failed", message)) {
                ctx.db.run("UPDATE media SET status = 'failed', error = $e WHERE id = $id", {
                    e: message,
                    id: media.id,
                });
                ctx.log(`transcription of recording ${media.id} failed: ${message}`);
            }
        } finally {
            this.running.delete(media.id);
        }
        return true;
    }

    /** Ends a running job; false if it is no longer running (deleted or cancelled). */
    private finish(job: Claimed, status: "done" | "failed", error: string | null): boolean {
        const ctx = this.ctx();
        return (
            ctx.db.run(
                "UPDATE jobs SET status = $s, error = $e, finished_at = $now WHERE id = $id AND status = 'running'",
                { s: status, e: error, now: ctx.now(), id: job.id },
            ).changes === 1
        );
    }
}
