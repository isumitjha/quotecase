import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { type App, openApp } from "../src/app.ts";
import { base32Decode, hashPassword, hotp, newTotpSecret, totpStep } from "../src/auth.ts";
import type { ChatMessage, ChatModel } from "../src/core/ai.ts";
import type { FetchLike, Principal } from "../src/core/context.ts";
import type { SegmentInput } from "../src/core/transcripts.ts";
import type { Engine, EngineInput, Transcript } from "../src/transcribe/engines.ts";

export const BASE = "https://research.example.com";
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };
export const PASSWORD = "correct horse battery staple";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
export type Answer = any;

/** A transcription engine that answers what a test tells it to, and can be held mid-run. */
export class FakeEngine implements Engine {
    readonly name = "fake";
    readonly inputs: EngineInput[] = [];
    segments: SegmentInput[] = [
        {
            startMs: 0,
            endMs: 4000,
            speaker: "Interviewer",
            text: "How do you export your data today?",
        },
        {
            startMs: 4000,
            endMs: 12000,
            speaker: "Ana",
            text: "Honestly the CSV export is so slow that I gave up on it.",
        },
        {
            startMs: 12000,
            endMs: 20000,
            speaker: "Ana",
            text: "Now I copy tables by hand into a spreadsheet every Friday.",
        },
    ];
    fail: string | null = null;
    /** Set to hold the next run until `release` is called. */
    hold = false;
    private waiting: (() => void) | null = null;
    signals: AbortSignal[] = [];

    async transcribe(input: EngineInput, signal: AbortSignal): Promise<Transcript> {
        this.inputs.push(input);
        this.signals.push(signal);
        if (this.hold) {
            await new Promise<void>((resolve, reject) => {
                this.waiting = resolve;
                signal.addEventListener("abort", () => reject(new Error("stopped")));
            });
        }
        if (this.fail) throw new Error(this.fail);
        return {
            segments: this.segments,
            language: "en",
            durationMs: this.segments.at(-1)?.endMs ?? null,
        };
    }

    release(): void {
        this.waiting?.();
        this.waiting = null;
    }
}

/** A model that returns a set answer and remembers what it was sent. */
export class FakeModel implements ChatModel {
    readonly name = "fake-model";
    answer = "{}";
    readonly sent: ChatMessage[][] = [];

    async complete(messages: ChatMessage[]): Promise<string> {
        this.sent.push(messages);
        return this.answer;
    }
}

export interface World {
    app: App;
    dir: string;
    clock: { t: number };
    engine: FakeEngine;
    model: FakeModel;
    /** Calls one API operation; throws on an unexpected status unless `status` is given. */
    call(
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        status?: number,
    ): Promise<Answer>;
    user(
        email: string,
        o?: { admin?: boolean; password?: boolean },
    ): { id: number; p: Principal; totp: string | null };
    code(totp: string): string;
    upload(
        who: Principal,
        study: number,
        bytes: Buffer,
        name: string,
        extra?: Record<string, unknown>,
    ): Promise<{ status: number; data: Answer }>;
    /** A project with an owner, an editor, a viewer and an outsider. */
    project(slug: string): Promise<Team>;
}

export interface Team {
    slug: string;
    study: number;
    owner: Principal;
    editor: Principal;
    viewer: Principal;
    outsider: Principal;
    ids: { owner: number; editor: number; viewer: number; outsider: number };
}

export function world(
    o: {
        s3?: boolean;
        fetch?: FetchLike;
        engine?: boolean;
        ai?: boolean;
        maxUploadBytes?: number;
    } = {},
): World {
    const dir = mkdtempSync(join(tmpdir(), "quotecase-test-"));
    mkdirSync(join(dir, "tmp"));
    const clock = { t: Date.UTC(2026, 11, 1, 12, 0, 0) };
    const engine = new FakeEngine();
    const model = new FakeModel();
    const app = openApp({
        dbPath: join(dir, "quotecase.db"),
        baseUrl: BASE,
        settings: {
            name: "Research",
            filesDir: join(dir, "files"),
            tmpDir: join(dir, "tmp"),
            maxUploadBytes: o.maxUploadBytes ?? 1024 * 1024,
            erasureLog: join(dir, "erasures.jsonl"),
            s3: o.s3
                ? {
                      endpoint: "https://s3.example.com",
                      region: "eu-west-1",
                      bucket: "rec",
                      accessKeyId: "AKIDEXAMPLE",
                      secretAccessKey: "secret-for-tests",
                      pathStyle: true,
                  }
                : null,
        },
        engine: o.engine === false ? null : engine,
        ai: o.ai ? model : null,
        ...(o.fetch ? { fetch: o.fetch } : {}),
        now: () => clock.t,
    });
    const w: World = {
        app,
        dir,
        clock,
        engine,
        model,
        async call(who, op, params = {}, status) {
            const r = await app.api.call(who, "203.0.113.5", op, params);
            if (status !== undefined ? r.status !== status : r.status >= 400)
                throw new Error(
                    `${op} answered ${r.status} (wanted ${status ?? "success"}): ${JSON.stringify(r.data)}`,
                );
            return r.data;
        },
        user(email, opts = {}) {
            const totp = opts.password === false ? null : newTotpSecret();
            const { id } = app.db.run(
                "INSERT INTO users (email, name, admin, password_hash, totp_secret, created_at) VALUES ($e, $n, $a, $h, $t, $now)",
                {
                    e: email,
                    n: email.split("@")[0] as string,
                    a: opts.admin ? 1 : 0,
                    h: totp ? hashPassword(PASSWORD) : null,
                    t: totp,
                    now: clock.t,
                },
            );
            return { id, p: { kind: "user", userId: id, via: "token" }, totp };
        },
        code(totp) {
            return hotp(base32Decode(totp), totpStep(clock.t));
        },
        async upload(who, study, bytes, name, extra = {}) {
            const chunks = (async function* () {
                for (let i = 0; i < bytes.length; i += 1000) yield bytes.subarray(i, i + 1000);
            })();
            return app.api.upload(
                who,
                "203.0.113.5",
                { study: String(study), name, ...extra },
                chunks,
                bytes.length,
            );
        },
        async project(slug) {
            const owner = w.user(`owner-${slug}@example.com`, { admin: true });
            const editor = w.user(`editor-${slug}@example.com`);
            const viewer = w.user(`viewer-${slug}@example.com`);
            const outsider = w.user(`outsider-${slug}@example.com`);
            const created = await w.call(owner.p, "createProject", {
                name: `Project ${slug}`,
                slug,
            });
            await w.call(owner.p, "setMember", {
                project: slug,
                email: `editor-${slug}@example.com`,
                role: "editor",
            });
            await w.call(owner.p, "setMember", {
                project: slug,
                email: `viewer-${slug}@example.com`,
                role: "viewer",
            });
            return {
                slug,
                study: created.studies[0].id,
                owner: owner.p,
                editor: editor.p,
                viewer: viewer.p,
                outsider: outsider.p,
                ids: {
                    owner: owner.id,
                    editor: editor.id,
                    viewer: viewer.id,
                    outsider: outsider.id,
                },
            };
        },
    };
    return w;
}

/** A tiny WAV file: the header the server recognises, then silence. */
export function wav(bytes = 2000): Buffer {
    const b = Buffer.alloc(bytes);
    b.write("RIFF", 0, "ascii");
    b.writeUInt32LE(bytes - 8, 4);
    b.write("WAVEfmt ", 8, "ascii");
    return b;
}

/** Uploads a recording and runs its transcription with the fake engine. */
export async function transcribed(
    w: World,
    who: Principal,
    study: number,
    extra: Record<string, unknown> = {},
): Promise<Answer> {
    const r = await w.upload(who, study, wav(), "interview.wav", extra);
    if (r.status !== 201) throw new Error(`upload answered ${r.status}: ${JSON.stringify(r.data)}`);
    await w.app.worker.idle();
    return w.call(who, "getMedia", { media: r.data.media.id });
}

/** A .zip of text files, written the way common tools write them (deflate, CRC). */
export function zip(files: Record<string, string | Buffer>): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
        const packed = deflateRawSync(data);
        const nameBuf = Buffer.from(name);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x800, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc32(data), 14);
        local.writeUInt32LE(packed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const dir = Buffer.alloc(46);
        dir.writeUInt32LE(0x02014b50, 0);
        dir.writeUInt16LE(20, 4);
        dir.writeUInt16LE(20, 6);
        dir.writeUInt16LE(0x800, 8);
        dir.writeUInt16LE(8, 10);
        dir.writeUInt32LE(crc32(data), 16);
        dir.writeUInt32LE(packed.length, 20);
        dir.writeUInt32LE(data.length, 24);
        dir.writeUInt16LE(nameBuf.length, 28);
        dir.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, packed);
        central.push(dir, nameBuf);
        offset += 30 + nameBuf.length + packed.length;
    }
    const dirBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Object.keys(files).length, 8);
    end.writeUInt16LE(Object.keys(files).length, 10);
    end.writeUInt32LE(dirBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, dirBuf, end]);
}

/** A signed-in browser: session and CSRF cookies, and the token the pages would carry. */
export function browser(w: World, userId: number | null) {
    const seed = "csrf-seed-for-tests-0123456789";
    const session = userId === null ? null : w.app.ctx.auth.createSession(userId);
    const cookie = `__Host-qc_csrf=${seed}${session ? `; __Host-qc_session=${session}` : ""}`;
    const csrf = w.app.ctx.auth.sign("csrf", `${seed}\u0000${session ?? ""}`);
    const send = (path: string, init: RequestInit = {}) =>
        w.app.web.handle(
            new Request(BASE + path, {
                ...init,
                headers: { cookie, ...(init.headers as Record<string, string>) },
            }),
            "203.0.113.9",
        );
    return {
        csrf,
        session,
        get: (path: string, headers: Record<string, string> = {}) => send(path, { headers }),
        post: (
            path: string,
            form: Record<string, string | string[]>,
            headers: Record<string, string> = {},
        ) => {
            const body = new URLSearchParams();
            for (const [k, v] of Object.entries({ _csrf: csrf, ...form }))
                for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
            return send(path, {
                method: "POST",
                body: body.toString(),
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    origin: BASE,
                    ...headers,
                },
            });
        },
        send,
    };
}
