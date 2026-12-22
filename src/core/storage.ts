import { createWriteStream, openAsBlob } from "node:fs";
import { copyFile, lstat, mkdir, rename, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { newSecret } from "../auth.ts";
import { ApiError } from "../errors.ts";
import { presignGet, signRequest } from "../s3.ts";
import type { Ctx } from "./context.ts";

// Where recordings live: the files directory, or an S3-compatible bucket. Object names are
// generated (media/<project>/<random>); the uploader's file name is never part of a path.

export type StorageKind = "disk" | "s3";

const LOCATION = /^media\/\d{1,15}\/[A-Za-z0-9_-]{20,64}$/;

export function newLocation(projectId: number): string {
    return `media/${projectId}/${newSecret(24)}`;
}

/** The absolute path of a stored file, refusing anything that would leave the files directory. */
export function diskPath(filesDir: string, location: string): string {
    if (!LOCATION.test(location)) throw new ApiError(500, "stored file has an unexpected location");
    const root = resolve(filesDir);
    const path = resolve(root, location);
    const rel = relative(root, path);
    if (rel.startsWith("..") || rel.startsWith(sep))
        throw new ApiError(500, "stored file is outside the files directory");
    return path;
}

/** A temporary file name in the server's own temp directory (never the uploader's name). */
export function tempPath(ctx: Ctx, prefix: string): string {
    return join(ctx.settings.tmpDir, `${prefix}-${newSecret(18)}`);
}

async function s3Fetch(
    ctx: Ctx,
    method: "GET" | "PUT" | "DELETE",
    key: string,
    body?: Blob,
): Promise<Response> {
    const s3 = ctx.settings.s3;
    if (s3 === null) throw new ApiError(503, "S3 storage is not configured");
    const { url, headers } = signRequest(s3, method, key, ctx.now());
    return ctx.fetch(url, {
        method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(method === "PUT" ? 3_600_000 : 300_000),
        ...(body ? { body } : {}),
    });
}

/** Moves a finished upload into storage. The temp file is gone afterwards either way. */
export async function store(ctx: Ctx, temp: string, location: string): Promise<StorageKind> {
    try {
        if (ctx.settings.s3 !== null) {
            const res = await s3Fetch(ctx, "PUT", location, await openAsBlob(temp));
            await res.body?.cancel();
            if (!res.ok) throw new ApiError(502, `the bucket refused the file (${res.status})`);
            return "s3";
        }
        const path = diskPath(ctx.settings.filesDir, location);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        try {
            await rename(temp, path);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
            await copyFile(temp, path);
        }
        return "disk";
    } finally {
        await unlink(temp).catch(() => {});
    }
}

/** A local copy of a stored file for a program to read, and how to clean it up. */
export async function localCopy(
    ctx: Ctx,
    storage: StorageKind,
    location: string,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
    if (storage === "disk") {
        const path = diskPath(ctx.settings.filesDir, location);
        const st = await lstat(path);
        if (!st.isFile()) throw new ApiError(500, "stored file is not a regular file");
        return { path, cleanup: async () => {} };
    }
    const path = tempPath(ctx, "fetch");
    const res = await s3Fetch(ctx, "GET", location);
    if (!res.ok || res.body === null) {
        await res.body?.cancel();
        throw new ApiError(502, `the bucket did not return the file (${res.status})`);
    }
    try {
        await pipeline(
            Readable.fromWeb(res.body as never),
            createWriteStream(path, { mode: 0o600 }),
        );
    } catch (err) {
        await unlink(path).catch(() => {});
        throw err;
    }
    return { path, cleanup: () => unlink(path).catch(() => {}) };
}

/** Deletes a stored file; a file that is already gone counts as deleted. */
export async function removeStored(
    ctx: Ctx,
    storage: StorageKind,
    location: string,
): Promise<void> {
    if (storage === "disk") {
        await unlink(diskPath(ctx.settings.filesDir, location)).catch(
            (err: NodeJS.ErrnoException) => {
                if (err.code !== "ENOENT") throw err;
            },
        );
        return;
    }
    const res = await s3Fetch(ctx, "DELETE", location);
    await res.body?.cancel();
    if (!res.ok && res.status !== 404)
        throw new Error(`the bucket refused to delete the file (${res.status})`);
}

/** A short-lived link straight to the bucket, for a member's player. */
export function bucketLink(ctx: Ctx, location: string, mime: string, inline: boolean): string {
    const s3 = ctx.settings.s3;
    if (s3 === null) throw new ApiError(503, "S3 storage is not configured");
    return presignGet(s3, location, {
        now: ctx.now(),
        expiresSeconds: 300,
        contentType: mime,
        disposition: inline ? "inline" : "attachment",
    });
}

/**
 * Removes the files of deleted recordings. Each is listed in file_removals in the same
 * transaction that deleted its row, so a file a failed attempt left behind is retried later.
 */
export async function removePending(ctx: Ctx): Promise<{ removed: number; failed: number }> {
    const due = ctx.db.all<{
        id: number;
        storage: StorageKind;
        location: string;
        attempts: number;
    }>("SELECT * FROM file_removals ORDER BY id LIMIT 100");
    let removed = 0;
    let failed = 0;
    for (const f of due) {
        try {
            await removeStored(ctx, f.storage, f.location);
            ctx.db.run("DELETE FROM file_removals WHERE id = $id", { id: f.id });
            removed++;
        } catch (err) {
            ctx.db.run(
                "UPDATE file_removals SET attempts = attempts + 1, last_error = $e WHERE id = $id",
                {
                    id: f.id,
                    e: String((err as Error).message).slice(0, 300),
                },
            );
            ctx.log(
                `could not remove a deleted recording's file (attempt ${f.attempts + 1}): ${(err as Error).message}`,
            );
            failed++;
        }
    }
    return { removed, failed };
}
