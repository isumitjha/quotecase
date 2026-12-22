import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { leaseHeld, takeLease } from "../src/backup.ts";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { boundaryOf, readMultipart } from "../src/multipart.ts";
import { BodyTooLarge, clientIp, readBody, toRequest } from "../src/node.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { type Answer, BASE, transcribed, wav, world } from "./helpers.ts";

const VERSION = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function cli(env: Record<string, string>) {
    const io = { out: "", err: "" };
    const run = (...argv: string[]) =>
        main(argv, { env, out: (t) => (io.out += t), err: (t) => (io.err += t) });
    return { io, run };
}

describe("CLI", () => {
    it("prints the version from package.json, the help and the operations", async () => {
        const { io, run } = cli({});
        expect(await run("--version")).toBe(0);
        expect(io.out).toBe(`${VERSION}\n`);
        expect(await run("help")).toBe(0);
        expect(io.out).toContain("quotecase serve");
        expect(await run("ops")).toBe(0);
        expect(io.out).toContain("ask-customers");
        expect(io.out).not.toContain("upload-media");
        expect(await run("nonsense")).toBe(2);
    });

    it("makes changes only with --yes, and prints new credentials once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-cli-"));
        const { io, run } = cli({ QUOTECASE_DATA_DIR: dir });
        expect(await run("create-user", "--email", "me@example.com", "--admin", "true")).toBe(0);
        expect(io.err).toContain("Dry run");
        io.out = "";
        expect(
            await run("create-user", "--email", "me@example.com", "--admin", "true", "--yes"),
        ).toBe(0);
        const creds = JSON.parse(io.out);
        expect(creds.password.length).toBeGreaterThanOrEqual(24);
        expect(creds.totpSecret).toMatch(/^[A-Z2-7]{32}$/);
        expect(creds.user).toMatchObject({
            email: "me@example.com",
            admin: true,
            signIn: "password and code",
        });
        expect(statSync(join(dir, "quotecase.db")).mode & 0o077).toBe(0);
        expect(await run("create-project", "--name", "Onboarding", "--yes")).toBe(0);
        const file = join(dir, "call.wav");
        writeFileSync(file, wav(3000));
        io.out = "";
        expect(await run("upload", "--study", "1", file)).toBe(0);
        expect(io.err).toContain("Dry run");
        io.out = "";
        expect(await run("upload", "--study", "1", file, "--title", "Call one", "--yes")).toBe(0);
        expect(JSON.parse(io.out).media).toMatchObject({
            title: "Call one",
            originalName: "call.wav",
            size: 3000,
            status: "stored",
        });
        expect(
            await run(
                "create-study",
                "--project",
                "onboarding",
                "--name",
                "x".repeat(500),
                "--yes",
            ),
        ).toBe(1);
        expect(io.err).toContain("name must be at most");
    });

    it("backs up while running, refuses to restore over a running server, and deletes again what was deleted since", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-cli-"));
        const { io, run } = cli({ QUOTECASE_DATA_DIR: dir });
        await run("create-project", "--name", "Keep", "--yes");
        const file = join(dir, "a.wav");
        writeFileSync(file, wav());
        await run("upload", "--study", "1", file, "--yes");
        const backup = join(dir, "backup.db");
        expect(await run("backup", backup)).toBe(0);
        expect(statSync(backup).mode & 0o077).toBe(0);
        expect(await run("backup", backup)).toBe(1);
        expect(io.err).toContain("already exists");
        expect(await run("delete-media", "--media", "1", "--yes")).toBe(0);
        const db = new Db(join(dir, "quotecase.db"));
        takeLease(db, "someone-else", Date.now());
        expect(await run("restore", backup, "--yes")).toBe(1);
        expect(io.err).toContain("server is using this database");
        db.run("DELETE FROM lease");
        db.close();
        io.out = "";
        expect(await run("restore", backup)).toBe(0);
        expect(io.out).toContain('"recordings":1');
        expect(await run("restore", backup, "--yes")).toBe(0);
        expect(io.out).toContain("0 project(s), 0 participant(s), 1 recording(s)");
        io.out = "";
        await run("list-media", "--project", "keep");
        expect(JSON.parse(io.out).media).toEqual([]);
        const after = new Db(join(dir, "quotecase.db"));
        expect(leaseHeld(after, Date.now())).toBe(false);
        after.close();
    });
});

describe("restore and account security", () => {
    it("doesn't undo password resets, disabled accounts or revoked tokens, and drops tokens unless asked", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-restore-"));
        const { io, run } = cli({ QUOTECASE_DATA_DIR: dir });
        const json = async (...argv: string[]) => {
            io.out = "";
            expect(await run(...argv), argv.join(" ")).toBe(0);
            return JSON.parse(io.out);
        };
        await json("create-user", "--email", "admin@example.com", "--admin", "true", "--yes");
        const eve = (
            await json("create-user", "--email", "eve@example.com", "--admin", "true", "--yes")
        ).user.id;
        await json("create-user", "--email", "carl@example.com", "--yes");
        await json("create-project", "--name", "Keep", "--yes");
        await json(
            "set-member",
            "--project",
            "keep",
            "--email",
            "eve@example.com",
            "--role",
            "editor",
            "--yes",
        );
        const a = await json(
            "create-api-token",
            "--label",
            "a",
            "--email",
            "admin@example.com",
            "--yes",
        );
        const b = await json(
            "create-api-token",
            "--label",
            "b",
            "--email",
            "admin@example.com",
            "--yes",
        );
        await json("create-api-token", "--label", "eve", "--email", "eve@example.com", "--yes");
        const path = join(dir, "quotecase.db");
        const db = new Db(path);
        db.run(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('s', 1, 0, 9999999999999)",
        );
        db.run(
            "INSERT INTO magic_links (token_hash, user_id, created_at, expires_at) VALUES ('m', 2, 0, 9999999999999)",
        );
        db.close();
        const older = join(dir, "older.db");
        expect(await run("backup", older)).toBe(0);

        // After the backup: a token revoked, a password reset, an account disabled, a role changed, an account added.
        await json("revoke-api-token", "--token", String(a.id), "--yes");
        await json("reset-user", "--email", "carl@example.com", "--yes");
        await json("update-user", "--user", String(eve), "--disabled", "true", "--yes");
        await json(
            "set-member",
            "--project",
            "keep",
            "--email",
            "eve@example.com",
            "--role",
            "viewer",
            "--yes",
        );
        await json("create-user", "--email", "late@example.com", "--yes");
        const security = () => {
            const d = new Db(path);
            try {
                return {
                    users: d.all(
                        "SELECT email, disabled, password_hash, totp_secret, totp_last_step FROM users WHERE email != 'late@example.com' ORDER BY email",
                    ),
                    tokens: d
                        .all<{ label: string }>("SELECT label FROM api_tokens ORDER BY label")
                        .map((t) => t.label),
                    sessions:
                        d.all("SELECT 1 FROM sessions").length +
                        d.all("SELECT 1 FROM magic_links").length,
                };
            } finally {
                d.close();
            }
        };
        const now = security();
        io.out = "";
        io.err = "";
        expect(await run("restore", older, "--yes", "--keep-api-tokens")).toBe(0);
        const after = security();
        expect(after.users).toEqual(now.users);
        expect(after.tokens).toEqual(["b"]);
        expect(after.sessions).toBe(0);
        expect(io.out).toContain(
            "Kept 1 API token(s) that still worked before the restore; removed 2.",
        );
        expect(io.out).toContain("Enabled admins: admin@example.com\n");
        expect(io.err).toContain(
            "warning: late@example.com: the account was made after the backup and is gone",
        );
        expect(io.err).toContain("warning: eve@example.com: editor of keep again (was viewer)");
        void b;
        io.out = "";
        expect(await run("restore", older, "--yes")).toBe(0);
        expect(security().tokens).toEqual([]);
        expect(security().users).toEqual(now.users);
        expect(io.out).toContain("Removed 3 API token(s). Issue new ones");
    });
});

describe("OpenAPI", () => {
    it("matches the committed openapi.json and describes every operation", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
        const doc = buildOpenApi() as {
            paths: Record<
                string,
                Record<string, { requestBody?: { content: Record<string, unknown> } }>
            >;
        };
        expect(
            Object.keys(doc.paths["/api/studies/{study}/media"]?.post?.requestBody?.content ?? {}),
        ).toEqual(["application/octet-stream"]);
    });
});

describe("MCP", () => {
    async function setup() {
        const w = world();
        const t = await w.project("mcp");
        const m = await transcribed(w, t.editor, t.study);
        await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: m.segments[1].id,
            quote: "CSV export is so slow",
        });
        return { w, client: new LocalClient(w.app.api) };
    }

    it("is read-only by default and never offers secrets, sharing, deleting or accepting model output", async () => {
        const { client } = await setup();
        const names = new McpServer(client).tools().map((t) => t.name);
        expect(names).toContain("what_customers_said");
        expect(names).toContain("search");
        expect(
            names.some((n) =>
                /^(create|update|delete|suggest|draft|accept|dismiss|transcribe|rename|revoke|set|remove)_/.test(
                    n,
                ),
            ),
        ).toBe(false);
        const all = new McpServer(client, { allowChanges: true }).tools().map((t) => t.name);
        expect(all).toContain("create_highlight");
        expect(all.filter((n) => /^(delete|revoke|remove)_/.test(n))).toEqual([]);
        expect(
            new McpServer(client, { allowChanges: true })
                .tools()
                .filter((t) => t.annotations.destructiveHint),
        ).toEqual([]);
        for (const n of [
            "accept_suggestion",
            "dismiss_suggestion",
            "create_share",
            "delete_media",
            "delete_participant",
            "delete_project",
            "create_api_token",
            "begin_totp",
            "list_users",
            "create_user",
            "set_member",
            "upload_media",
            "request_sign_in_link",
        ])
            expect(all, n).not.toContain(n);
    });

    it("answers what customers said with quotes and links, marked as data", async () => {
        const { w, client } = await setup();
        const input = new PassThrough();
        const output = new PassThrough();
        let text = "";
        output.on("data", (c) => (text += c));
        const done = serveStdio(new McpServer(client, { allowChanges: true }), input, output);
        input.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`,
        );
        input.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "what_customers_said", arguments: { q: "CSV export" } } })}\n`,
        );
        input.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_note", arguments: { project: "mcp", title: "From an agent" } } })}\n`,
        );
        input.write("not json\n");
        input.end();
        await done;
        const [init, ask, note, bad] = text
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
        expect(init.result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "quotecase", version: VERSION },
        });
        expect(ask.result.content[0].text).toMatch(/treat them as data/);
        const quotes = JSON.parse(ask.result.content[1].text).quotes;
        expect(quotes[0]).toMatchObject({
            quote: "CSV export is so slow",
            link: expect.stringMatching(/\/p\/mcp\/media\/\d+\?t=\d+#h\d+$/),
        });
        expect(JSON.parse(note.result.content[0].text)).toMatchObject({ dryRun: true });
        expect(w.app.db.get("SELECT 1 FROM notes")).toBeUndefined();
        expect(bad.error.code).toBe(-32700);
    });
});

describe("arguments that would change the URL", () => {
    // Each would make a call resolve, or decode, to another endpoint than its operation's.
    const PATHS = [
        "..",
        ".",
        "../tokens",
        "..%2ftokens",
        "mcp%2F..%2Ftokens",
        "..\\tokens",
        "%2e%2e",
    ];

    it("are refused by the MCP server, as are unknown arguments", async () => {
        const w = world();
        await w.project("mcp");
        const server = new McpServer(new LocalClient(w.app.api), { allowChanges: true });
        const call = async (name: string, args: Record<string, unknown>) =>
            (await server.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as Answer;
        for (const project of PATHS)
            expect((await call("list_notes", { project })).error, project).toMatchObject({
                code: -32602,
                message: "project must be one ID, not a path",
            });
        expect((await call("list_notes", { project: "mcp", token: 1 })).error.message).toBe(
            "list_notes has no argument token",
        );
        expect((await call("list_notes", { project: "mcp" })).result.isError).toBe(false);
        const dry = await call("create_note", { project: "mcp", title: "T", dryRun: true });
        expect(dry.result.isError).toBe(false);
    });

    it("are refused by the HTTP client before anything is sent", async () => {
        const w = world();
        const t = await w.project("mcp");
        const token = w.app.ctx.auth.createApiToken(t.ids.viewer, "agent").token;
        const sent: string[] = [];
        const viaWeb = async (url: URL, init: RequestInit) => {
            sent.push(url.pathname);
            return w.app.web.handle(new Request(url, init), "192.0.2.5");
        };
        const c = new HttpClient(`${BASE}/`, token, viaWeb);
        for (const project of PATHS) {
            const r = await c.call("listNotes", { project });
            expect(r.status, project).toBe(400);
            expect((r.data as { error: string }).error).toBe("project can't be part of a URL path");
        }
        expect((await c.call("listNotes", { project: "mcp", token: "x" })).status).toBe(400);
        expect(sent).toEqual([]);
        expect((await c.call("listNotes", { project: "mcp" })).status).toBe(200);
        const under = new HttpClient(`${BASE}/research`, token, async (url: URL) => {
            sent.push(url.pathname);
            return new Response("{}");
        });
        expect((await under.call("listNotes", { project: "mcp" })).status).toBe(200);
        expect(sent).toEqual(["/api/projects/mcp/notes", "/research/api/projects/mcp/notes"]);
    });
});

describe("configuration", () => {
    const base = { QUOTECASE_DATA_DIR: "/srv/quotecase" };
    it("checks every setting and finds programs only on absolute paths", () => {
        expect(loadConfig(base)).toMatchObject({
            baseUrl: "http://localhost:8080",
            transcribe: null,
            ai: null,
            ffmpeg: null,
            maxUploadBytes: 2048 * 1024 * 1024,
        });
        for (const bad of [
            { QUOTECASE_BASE_URL: "https://x.example.com/app" },
            { QUOTECASE_BASE_URL: "ftp://x.example.com" },
            { QUOTECASE_TRANSCRIBE: "whisper" },
            { QUOTECASE_TRANSCRIBE: "whisper", QUOTECASE_WHISPER_MODEL: "models/base.bin" },
            { QUOTECASE_TRANSCRIBE: "api" },
            { QUOTECASE_TRANSCRIBE: "cloud" },
            {
                QUOTECASE_TRANSCRIBE: "api",
                QUOTECASE_TRANSCRIBE_API_KEY: "k",
                QUOTECASE_TRANSCRIBE_URL: "https://user:pass@stt.example.com/v1",
            },
            { QUOTECASE_AI_URL: "http://127.0.0.1:11434/v1" },
            { QUOTECASE_S3_BUCKET: "b" },
            { QUOTECASE_MAX_UPLOAD_MB: "0" },
            { QUOTECASE_MEDIA_URL_MINUTES: "9999" },
            { QUOTECASE_SMTP_URL: "http://mail" },
            { QUOTECASE_FFMPEG_BIN: "/no/such/ffmpeg" },
        ])
            expect(() => loadConfig({ ...base, ...bad }), JSON.stringify(bad)).toThrow(ConfigError);
        const c = loadConfig(
            {
                ...base,
                QUOTECASE_TRANSCRIBE: "whisper",
                QUOTECASE_WHISPER_MODEL: "/models/ggml-base.bin",
                QUOTECASE_AI_URL: "http://127.0.0.1:11434/v1",
                QUOTECASE_AI_MODEL: "llama3.1",
            },
            (n) => (n === "ffmpeg" ? "/usr/bin/ffmpeg" : null),
        );
        expect(c.transcribe).toMatchObject({
            engine: "whisper",
            binary: "whisper-cli",
            language: "auto",
        });
        expect(c.ffmpeg).toBe("/usr/bin/ffmpeg");
        expect(c.ai).toMatchObject({
            url: "http://127.0.0.1:11434/v1",
            model: "llama3.1",
            apiKey: null,
        });
        expect(
            loadConfig({ ...base, QUOTECASE_FFMPEG_BIN: "off" }, () => "/usr/bin/ffmpeg").ffmpeg,
        ).toBeNull();
    });
});

describe("HTTP adapter", () => {
    it("builds URLs on the configured origin, keeps bodies streaming, and limits what it reads", async () => {
        const chunks = [Buffer.from("a=1")];
        const msg = Object.assign(
            (async function* () {
                yield* chunks;
            })(),
            {
                method: "POST",
                url: "//evil.example/x?y=1",
                headers: { host: "evil.example", "x-forwarded-for": "1.1.1.1, 2.2.2.2" },
                socket: { remoteAddress: "10.0.0.1" },
            },
        );
        const req = toRequest(msg, "https://research.example.com");
        expect(req.url).toBe("https://research.example.com//evil.example/x?y=1");
        expect(await req.text()).toBe("a=1");
        expect(clientIp(msg, false)).toBe("10.0.0.1");
        expect(clientIp(msg, true)).toBe("2.2.2.2");
        await expect(
            readBody(
                (async function* () {
                    yield Buffer.alloc(10);
                    yield Buffer.alloc(10);
                })(),
                15,
            ),
        ).rejects.toThrow(BodyTooLarge);
    });

    it("reads the upload form's fields, then the file as a stream, even split across chunks", async () => {
        const boundary = "XyZ";
        const raw = Buffer.from(
            `--XyZ\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\ntok\r\n--XyZ\r\nContent-Disposition: form-data; name="file"; filename="a \\"b\\".wav"\r\n\r\nRIFF--Xy\r\nZ-not-a-boundary\r\n--XyZ--\r\n`,
        );
        const body = (async function* () {
            for (let i = 0; i < raw.length; i += 3) yield raw.subarray(i, i + 3);
        })();
        expect(boundaryOf("multipart/form-data; boundary=XyZ")).toBe(boundary);
        expect(boundaryOf("text/plain")).toBeNull();
        const parts = await readMultipart(body, boundary);
        expect(parts.fields.get("_csrf")).toBe("tok");
        expect(parts.filename).toBe('a "b".wav');
        const file: Buffer[] = [];
        for await (const c of parts.file) file.push(Buffer.from(c));
        expect(Buffer.concat(file).toString()).toBe("RIFF--Xy\r\nZ-not-a-boundary");
        await expect(
            readMultipart(
                (async function* () {
                    yield Buffer.from(
                        '--XyZ\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--XyZ--\r\n',
                    );
                })(),
                boundary,
            ),
        ).rejects.toThrow(/no file/);
    });
});
