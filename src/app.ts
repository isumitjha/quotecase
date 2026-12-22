import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { ChatModel } from "./core/ai.ts";
import type { Ctx, FetchLike, Settings } from "./core/context.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import type { Engine } from "./transcribe/engines.ts";
import { Worker } from "./transcribe/worker.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
    worker: Worker;
}

export interface AppOptions {
    dbPath: string;
    baseUrl: string;
    settings?: Partial<Settings>;
    engine?: Engine | null;
    ai?: ChatModel | null;
    fetch?: FetchLike;
    now?: () => number;
    log?: (m: string) => void;
}

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const engine = o.engine ?? null;
    const holder: { ctx?: Ctx } = {};
    const worker = new Worker(() => holder.ctx as Ctx, engine);
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
        settings: {
            name: "quotecase",
            filesDir: "./data/files",
            tmpDir: "./data/tmp",
            s3: null,
            maxUploadBytes: 2048 * 1024 * 1024,
            mediaUrlMinutes: 60,
            engine: engine?.name ?? null,
            ...o.settings,
        },
        jobs: worker,
        ai: o.ai ?? null,
        fetch: o.fetch ?? fetch,
        log: o.log ?? (() => {}),
    };
    holder.ctx = ctx;
    const api = new Api(ctx);
    const web = new Web({ api, baseUrl: o.baseUrl, log: ctx.log });
    return { db, ctx, api, web, worker };
}
