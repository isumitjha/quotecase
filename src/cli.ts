import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { newSecret } from "./auth.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { type Config, ConfigError, dbPath, loadConfig } from "./config.ts";
import { OpenAiChat } from "./core/ai.ts";
import type { FetchLike } from "./core/context.ts";
import { reapplyErasures } from "./core/media.ts";
import { removePending } from "./core/storage.ts";
import { Db } from "./db.ts";
import { importDovetail } from "./importer/dovetail.ts";
import { ZipError, ZipReader } from "./importer/zip.ts";
import { deliver, LogMailer, type Mailer, SmtpMailer } from "./mail.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { ApiEngine, type Engine, WhisperEngine } from "./transcribe/engines.ts";
import { findProgram, runProgram } from "./transcribe/programs.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
    /** Lets tests replace the network (S3, transcription and model endpoints). */
    fetch?: FetchLike;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(
    OPERATIONS.filter((op) => !op.upload).map((op) => [kebab(op.name), op]),
);

const HELP = `quotecase ${VERSION}: customer interviews, transcripts, highlights and insights on your own server

Server:
  quotecase serve                      run the web server (settings come from the environment)
  quotecase create-user --email you@example.com --admin true --yes
                                       make an account; prints its password and TOTP secret once
  quotecase upload --study ID FILE [--title T] [--participant ID] [--recorded-at DATE] [--yes]
                                       upload a recording or document into a study
  quotecase import dovetail FILE --project SLUG [--yes]
                                       import a Dovetail project export (.zip)
  quotecase backup FILE                copy the database to FILE (safe while the server runs)
  quotecase restore FILE [--yes] [--keep-api-tokens]
                                       replace the database with a backup (server stopped); what
                                       was erased since is erased again, and passwords,
                                       authenticators and disabled accounts stay current
  quotecase mcp [--allow-changes]      an MCP server on stdin and stdout, read-only by default
  quotecase openapi                    print the OpenAPI document

API (every operation of the JSON API; run "quotecase ops" for the list):
  quotecase create-project --name "Onboarding research" --yes
  quotecase search --q "export" --tag pricing
  quotecase ask-customers --q "CSV export"

Changes are dry runs unless --yes is given. Commands work on the local database
(QUOTECASE_DATA_DIR) as the operator, or on a server when QUOTECASE_URL and QUOTECASE_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). Flags are kebab-case; params camelCase. */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(camel(a.slice(2, eq)), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(camel(a.slice(2)), args[++i] as string);
        else flags.set(camel(a.slice(2)), "true");
    }
    return { positional, flags };
}

function engineFor(config: Config, tmpDir: string, fetchFn: FetchLike): Engine | null {
    const t = config.transcribe;
    if (t === null) return null;
    const tools = {
        ffmpeg: config.ffmpeg,
        temp: () => join(tmpDir, `transcribe-${newSecret(12)}`),
        run: runProgram,
    };
    if (t.engine === "whisper") {
        const binary = findProgram(t.binary);
        if (binary === null)
            throw new ConfigError(
                `QUOTECASE_WHISPER_BIN: ${t.binary} was not found (only absolute paths and absolute PATH entries are searched)`,
            );
        if (!existsSync(t.model))
            throw new ConfigError(`QUOTECASE_WHISPER_MODEL: ${t.model} does not exist`);
        return new WhisperEngine({
            ...tools,
            binary,
            model: t.model,
            language: t.language,
            threads: t.threads,
            timeoutMs: t.timeoutMs,
        });
    }
    return new ApiEngine({
        ...tools,
        url: t.url,
        apiKey: t.apiKey,
        model: t.model,
        language: t.language,
        maxBytes: t.maxBytes,
        timeoutMs: t.timeoutMs,
        fetch: fetchFn,
    });
}

function appFor(config: Config, io: Io, log?: (m: string) => void): App {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const tmpDir = join(config.dataDir, "tmp");
    const fetchFn = io.fetch ?? fetch;
    return openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        settings: {
            name: config.name,
            filesDir: config.filesDir,
            tmpDir,
            s3: config.s3,
            maxUploadBytes: config.maxUploadBytes,
            mediaUrlMinutes: config.mediaUrlMinutes,
            erasureLog: join(config.dataDir, "erasures.jsonl"),
        },
        engine: engineFor(config, tmpDir, fetchFn),
        ai: config.ai ? new OpenAiChat(config.ai, fetchFn) : null,
        fetch: fetchFn,
        ...(log ? { log } : {}),
    });
}

const config = (io: Io) => loadConfig(io.env, (name) => findProgram(name, io.env.PATH));

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.QUOTECASE_URL;
    if (url) {
        const file = io.env.QUOTECASE_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.QUOTECASE_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "QUOTECASE_URL is set, so QUOTECASE_TOKEN (or QUOTECASE_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token, io.fetch ?? fetch), close: () => {} };
    }
    const app = appFor(config(io), io);
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

function report(io: Io, status: number, data: unknown): number {
    if (status >= 400) {
        io.err(`error ${status}: ${(data as { error?: string }).error ?? JSON.stringify(data)}\n`);
        return 1;
    }
    io.out(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const params: Record<string, unknown> = Object.fromEntries(flags);
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (report(io, r.status, r.data) !== 0) return 1;
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        if (
            (op.name === "createUser" || op.name === "resetUser") &&
            yes &&
            (r.data as { password?: string }).password
        )
            io.err(
                "Save the password and add the TOTP secret (or the otpauth link) to your authenticator app now: they are not shown again.\n",
            );
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const cfg = config(io);
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    const app = appFor(cfg, io, log);
    mkdirSync(cfg.filesDir, { recursive: true, mode: 0o700 });
    mkdirSync(app.ctx.settings.tmpDir, { recursive: true, mode: 0o700 });
    // Nothing runs yet, so anything here was left by a stop mid-upload or mid-transcription.
    for (const name of readdirSync(app.ctx.settings.tmpDir))
        rmSync(join(app.ctx.settings.tmpDir, name), { force: true, recursive: true });
    const owner = `${process.pid}-${newSecret(6)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another quotecase server is using this database\n");
        return 1;
    }
    let mailer: Mailer;
    if (cfg.smtpUrl) mailer = new SmtpMailer(cfg.smtpUrl, cfg.mailFrom);
    else {
        log(
            "QUOTECASE_SMTP_URL is not set: emails (sign-in links, invitations) are written to this log instead of being sent",
        );
        mailer = new LogMailer(log);
    }
    log(
        cfg.transcribe === null
            ? "QUOTECASE_TRANSCRIBE is not set: recordings are stored but not transcribed (caption and text files still become transcripts)"
            : `transcribing with ${cfg.transcribe.engine === "whisper" ? "whisper.cpp" : `the endpoint at ${new URL(cfg.transcribe.url).host}`}${cfg.ffmpeg ? "" : "; ffmpeg was not found, so only formats the engine reads itself can be transcribed"}`,
    );
    if (cfg.ai) log(`AI help uses ${cfg.ai.model} at ${new URL(cfg.ai.url).host}`);
    const requeued = app.worker.recover();
    if (requeued > 0)
        log(`${requeued} transcription job(s) interrupted by the last stop will run again`);
    let sending = false;
    const send = () => {
        if (sending || !app.db.get("SELECT 1 FROM outbox WHERE sent_at IS NULL LIMIT 1")) return;
        sending = true;
        deliver(app.db, mailer, Date.now, log)
            .catch((err: unknown) => log(`sending email failed: ${(err as Error).message}`))
            .finally(() => {
                sending = false;
            });
    };
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: cfg.host,
            port: cfg.port,
            baseUrl: cfg.baseUrl,
            trustProxy: cfg.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    const timers = [
        setInterval(send, 3_000),
        // Jobs queued by the CLI (another process) are picked up here.
        setInterval(() => app.worker.wake(), 5_000),
        setInterval(() => {
            removePending(app.ctx).catch((err: unknown) =>
                log(`removing deleted files failed: ${(err as Error).message}`),
            );
        }, 60_000),
        setInterval(() => {
            if (!takeLease(app.db, owner, Date.now()))
                log("lost the database lease to another server");
        }, 30_000),
    ];
    log(`quotecase ${VERSION} listening on ${cfg.host}:${cfg.port}, served as ${cfg.baseUrl}`);
    app.worker.wake();
    await new Promise<void>((resolve) => {
        const stop = () => {
            for (const t of timers) clearInterval(t);
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

async function importer(
    source: string | undefined,
    file: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    const slug = flags.get("project");
    if (source !== "dovetail" || !file || !slug)
        throw new ConfigError("usage: quotecase import dovetail FILE --project SLUG [--yes]");
    const yes = flags.get("yes") === "true";
    const app = appFor(config(io), io);
    const zip = new ZipReader(file);
    try {
        const project = app.db.get<{
            id: number;
            slug: string;
            name: string;
            description: string;
            created_at: number;
        }>("SELECT * FROM projects WHERE slug = $s", { s: slug });
        if (project === undefined)
            throw new ConfigError(`no project called ${slug}; create it first`);
        const run = () => importDovetail(app.ctx, project, zip);
        const result = yes ? app.db.tx(run) : app.db.rollback(run);
        if (yes)
            app.db.run(
                "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, 'operator', 'import.dovetail', $s, $d)",
                {
                    at: Date.now(),
                    s: slug,
                    d: JSON.stringify({
                        notes: result.notes.created,
                        highlights: result.highlights.created,
                        insights: result.insights.created,
                    }),
                },
            );
        io.out(`${JSON.stringify(result, null, 2)}\n`);
        io.err(yes ? "Imported.\n" : "Dry run: nothing was changed. Rerun with --yes to import.\n");
        return 0;
    } finally {
        zip.close();
        app.db.close();
    }
}

async function upload(
    file: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    const study = flags.get("study");
    if (!file || !study)
        throw new ConfigError(
            "usage: quotecase upload --study ID FILE [--title T] [--participant ID] [--recorded-at DATE] [--yes]",
        );
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new ConfigError(`${file} is not a regular file`);
    const params: Record<string, unknown> = { name: basename(file), ...Object.fromEntries(flags) };
    delete params.yes;
    if (flags.get("yes") !== "true") {
        io.out(`${JSON.stringify({ upload: file, bytes: stat.size, params }, null, 2)}\n`);
        io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    }
    const { client: c, close } = client(io);
    try {
        const r = await c.upload(params, file);
        return report(io, r.status, r.data);
    } finally {
        close();
    }
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(22)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, { allowChanges: flags.get("allowChanges") === "true" }),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: quotecase backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(
                        `Backed up to ${r.file} (${r.bytes} bytes). Recordings on disk or in the bucket are not in it: back them up separately.\n`,
                    );
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file)
                    throw new ConfigError(
                        "usage: quotecase restore FILE [--yes] [--keep-api-tokens]",
                    );
                io.out(`${file} holds ${JSON.stringify(inspect(file))}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                const cfg = config(io);
                mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
                const keep = flags.get("keepApiTokens") === "true";
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path), {
                    keepApiTokens: keep,
                });
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                io.out(
                    "Everyone is signed out: sessions and sign-in links from the backup were removed.\n",
                );
                if (keep)
                    io.out(
                        `Kept ${r.apiTokens.kept} API token(s) that still worked before the restore; removed ${r.apiTokens.dropped}.\n`,
                    );
                else if (r.apiTokens.dropped > 0)
                    io.out(
                        `Removed ${r.apiTokens.dropped} API token(s). Issue new ones on the Account page or with create-api-token, or restore with --keep-api-tokens.\n`,
                    );
                io.out(
                    `Kept the current password, authenticator and disabled state of ${r.carried} account(s).\n`,
                );
                io.out(
                    `Enabled admins: ${r.admins.length > 0 ? r.admins.join(", ") : "none; create one with create-user --admin true"}\n`,
                );
                for (const line of r.reverted) io.err(`warning: ${line}\n`);
                const app = appFor(cfg, io);
                try {
                    const again = await reapplyErasures(app.ctx);
                    if (again.projects + again.participants + again.recordings + again.files > 0)
                        io.out(
                            `Erased again, as they were after this backup was made: ${again.projects} project(s), ${again.participants} participant(s), ${again.recordings} recording(s), ${again.files} recording file(s) whose transcript was kept.\n`,
                        );
                } finally {
                    app.db.close();
                }
                return 0;
            }
            case "import":
                return await importer(positional[0], positional[1], flags, io);
            case "upload":
                return await upload(positional[0], flags, io);
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see quotecase help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (err instanceof ConfigError || err instanceof BackupError || err instanceof ZipError) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
