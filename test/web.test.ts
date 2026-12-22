import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { signIn } from "../src/core/users.ts";
import { BASE, browser, PASSWORD, transcribed, wav, world } from "./helpers.ts";

const linkFrom = (w: ReturnType<typeof world>) => {
    const mail =
        w.app.db.all<{ body: string }>("SELECT body FROM outbox ORDER BY id DESC")[0]?.body ?? "";
    return /\/login\/link\?token=([\w-]+)/.exec(mail)?.[1] ?? null;
};

describe("signing in", () => {
    it("takes a password and a one-time code, each code once, and sets a hardened session cookie", async () => {
        const w = world();
        const u = w.user("ana@example.com");
        const b = browser(w, null);
        const login = (code: string, password = PASSWORD) =>
            b.post("/login", { email: "ANA@example.com", password, code });
        expect((await login("000000")).status).toBe(401);
        expect((await login(w.code(u.totp as string), "wrong password")).status).toBe(401);
        const ok = await login(w.code(u.totp as string));
        expect(ok.status).toBe(303);
        expect(ok.headers.get("location")).toBe("/");
        const cookie = ok.headers
            .getSetCookie()
            .find((c) => c.startsWith("__Host-qc_session=")) as string;
        expect(cookie).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
        expect((await login(w.code(u.totp as string))).status).toBe(401);
        const audit = w.app.db
            .all<{ action: string }>("SELECT action FROM audit")
            .map((a) => a.action);
        expect(audit.filter((a) => a === "user.signin")).toHaveLength(1);
        for (let i = 0; i < 4; i++) await login("111111");
        expect((await login(w.code(u.totp as string))).status).toBe(429);
    });

    it("pause an account after ten wrong codes with the right password, from any address, and tell its owner", async () => {
        const w = world();
        const u = w.user("ana@example.com");
        const other = w.user("bo@example.com");
        const attempt = (who: string, ip: string, password: string, code: string) => {
            try {
                signIn(w.app.ctx, ip, who, password, code);
                return "ok";
            } catch (err) {
                return `${(err as { status: number }).status} ${(err as Error).message}`;
            }
        };
        const wrong = (code: string) => (code === "000000" ? "111111" : "000000");
        // Strangers without the password can't pause anyone.
        for (let i = 0; i < 30; i++)
            expect(attempt("bo@example.com", `198.51.100.${i}`, "guess", "123456")).toBe(
                "401 wrong email, password or code",
            );
        for (let i = 0; i < 9; i++)
            expect(
                attempt(
                    "ana@example.com",
                    `203.0.113.${i}`,
                    PASSWORD,
                    wrong(w.code(u.totp as string)),
                ),
            ).toBe("401 wrong email, password or code");
        expect(w.app.db.get("SELECT 1 FROM outbox")).toBeUndefined();
        expect(
            attempt("ana@example.com", "203.0.113.50", PASSWORD, wrong(w.code(u.totp as string))),
        ).toBe("401 wrong email, password or code");
        const alert = w.app.db.all<{ to_addr: string; subject: string }>(
            "SELECT to_addr, subject FROM outbox",
        );
        expect(alert).toEqual([
            {
                to_addr: "ana@example.com",
                subject: "Sign-ins to Research are paused for your account",
            },
        ]);
        expect(
            w.app.db.get("SELECT 1 FROM audit WHERE action = 'user.signin_paused'"),
        ).toBeDefined();
        // Even the right code is refused now, with the same answer.
        expect(attempt("ana@example.com", "192.0.2.1", PASSWORD, w.code(u.totp as string))).toBe(
            "401 wrong email, password or code",
        );
        expect(attempt("bo@example.com", "192.0.2.2", PASSWORD, w.code(other.totp as string))).toBe(
            "ok",
        );
        w.clock.t += 15 * 60_000;
        expect(attempt("ana@example.com", "192.0.2.3", PASSWORD, w.code(u.totp as string))).toBe(
            "ok",
        );
        expect(w.app.db.all("SELECT 1 FROM outbox")).toHaveLength(1);
    });

    it("emails one-time links to accounts without a password, without saying who has one", async () => {
        const w = world();
        const t = await w.project("links");
        await w.call(t.owner, "setMember", {
            project: "links",
            email: "new.person@example.com",
            role: "viewer",
            name: "New Person",
        });
        const invite = linkFrom(w) as string;
        expect(invite).toBeTruthy();
        const b = browser(w, null);
        const unknown = await b.post("/login/send", { email: "nobody@example.com" });
        const known = await b.post("/login/send", { email: "new.person@example.com" });
        expect([unknown.status, unknown.headers.get("location")]).toEqual([
            known.status,
            known.headers.get("location"),
        ]);
        const token = linkFrom(w) as string;
        // Opening the link (as a mail scanner would) doesn't use it.
        expect((await b.get(`/login/link?token=${token}`)).status).toBe(200);
        expect((await b.get(`/login/link?token=${token}`)).status).toBe(200);
        const used = await b.post("/login/link", { token });
        expect(used.status).toBe(303);
        expect((await b.post("/login/link", { token })).status).toBe(400);
        expect((await b.post("/login/link", { token: invite })).status).toBe(400);
        expect((await b.get(`/login/link?token=${token}`)).status).toBe(400);
        // After setting a password and an authenticator app, links stop working.
        const id = (
            w.app.db.get<{ id: number }>(
                "SELECT id FROM users WHERE email = 'new.person@example.com'",
            ) as { id: number }
        ).id;
        const me = { kind: "user" as const, userId: id, via: "session" as const };
        const secret = (await w.call(me, "beginTotp")).totpSecret;
        await w.call(me, "finishTotp", { password: "short", code: "123456" }, 400);
        await w.call(me, "finishTotp", { password: "a long enough password", code: "123456" }, 400);
        await w.call(me, "finishTotp", {
            password: "a long enough password",
            code: w.code(secret),
        });
        await b.post("/login/send", { email: "new.person@example.com" });
        const after = linkFrom(w);
        expect(after).toBe(token);
        w.clock.t += 31_000;
        const signedIn = await b.post("/login", {
            email: "new.person@example.com",
            password: "a long enough password",
            code: w.code(secret),
        });
        expect(signedIn.status).toBe(303);
    });

    it("ends sessions of disabled accounts and refuses bad tokens", async () => {
        const w = world();
        const admin = w.user("admin@example.com", { admin: true });
        const u = w.user("u@example.com");
        const b = browser(w, u.id);
        expect((await b.get("/")).status).toBe(200);
        const token = w.app.ctx.auth.createApiToken(u.id, "cli").token;
        await w.call(admin.p, "updateUser", { user: u.id, disabled: true });
        expect((await b.get("/")).headers.get("location")).toBe("/login");
        const api = await w.app.web.handle(
            new Request(`${BASE}/api/me`, { headers: { authorization: `Bearer ${token}` } }),
            "ip",
        );
        expect(api.status).toBe(401);
        expect((await w.app.web.handle(new Request(`${BASE}/api/projects`), "ip")).status).toBe(
            401,
        );
        await w.call(admin.p, "updateUser", { user: admin.id, admin: false }, 409);
        await w.call(u.p, "listUsers", {}, 401);
    });
});

describe("CSRF and origins", () => {
    it("refuse forms without the page's token or from another site", async () => {
        const w = world();
        const t = await w.project("csrf");
        const b = browser(w, t.ids.owner);
        const create = { _op: "createStudy", _back: "/p/csrf", project: "csrf", name: "Round 2" };
        expect((await b.post("/do", { ...create, _csrf: "forged" })).status).toBe(403);
        expect((await b.post("/do", create, { origin: "https://evil.example" })).status).toBe(403);
        expect((await b.post("/do", create, { "sec-fetch-site": "cross-site" })).status).toBe(403);
        const other = browser(w, t.ids.editor);
        expect((await b.post("/do", { ...create, _csrf: other.csrf })).status).toBe(403);
        expect(w.app.db.get("SELECT 1 FROM studies WHERE name = 'Round 2'")).toBeUndefined();
        const ok = await b.post("/do", create);
        expect([ok.status, ok.headers.get("location")]).toEqual([303, "/p/csrf"]);
        expect(w.app.db.get("SELECT 1 FROM studies WHERE name = 'Round 2'")).toBeDefined();
        // Off-site redirects are not followed back.
        expect(
            (
                await b.post("/do", { ...create, name: "Round 3", _back: "//evil.example/x" })
            ).headers.get("location"),
        ).toBe("/");
        // A form can't call operator-only operations.
        expect(
            (await b.post("/do", { _op: "resetUser", _back: "/", email: "owner-csrf@example.com" }))
                .status,
        ).toBe(400);
    });

    it("need the CSRF header for session calls to the JSON API, and JSON bodies", async () => {
        const w = world();
        const t = await w.project("api");
        const b = browser(w, t.ids.owner);
        const post = (headers: Record<string, string>, body = JSON.stringify({ name: "S" })) =>
            b.send("/api/projects/api/studies", {
                method: "POST",
                body,
                headers: { "content-type": "application/json", ...headers },
            });
        expect((await post({})).status).toBe(403);
        expect(
            (await post({ "x-csrf-token": b.csrf, origin: "https://evil.example" })).status,
        ).toBe(403);
        expect((await post({ "x-csrf-token": b.csrf, "content-type": "text/plain" })).status).toBe(
            415,
        );
        expect((await post({ "x-csrf-token": b.csrf })).status).toBe(201);
        expect(
            (await post({ "x-csrf-token": b.csrf }, '{"__proto__":{"admin":true}}')).status,
        ).toBe(400);
        const token = w.app.ctx.auth.createApiToken(t.ids.owner, "cli").token;
        const viaToken = await w.app.web.handle(
            new Request(`${BASE}/api/projects/api/studies?dryRun=true`, {
                method: "POST",
                body: JSON.stringify({ name: "T" }),
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            }),
            "ip",
        );
        expect(viaToken.status).toBe(200);
        expect(await viaToken.json()).toMatchObject({ dryRun: true });
        expect(w.app.db.get("SELECT 1 FROM studies WHERE name = 'T'")).toBeUndefined();
    });
});

describe("pages", () => {
    it("send strict security headers and run no inline script", async () => {
        const w = world();
        const t = await w.project("hdr");
        const res = await browser(w, t.ids.viewer).get("/p/hdr");
        expect(res.headers.get("content-security-policy")).toBe(
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        );
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("strict-transport-security")).toContain("max-age");
        expect(res.headers.get("cache-control")).toBe("no-store");
        const body = await res.text();
        expect(body.match(/<script[^>]*>/g)).toEqual(['<script src="/static/app.js" defer>']);
        expect(body).not.toMatch(/ on\w+=/);
        expect((await browser(w, null).get("/p/hdr")).headers.get("location")).toBe("/login");
    });

    it("escape what people typed and what transcripts say, on every page", async () => {
        const w = world();
        const t = await w.project("xss");
        const evil = `"><script>alert(1)</script><img src=x onerror=alert(2)>`;
        await w.call(t.owner, "updateProject", { project: "xss", name: evil, description: evil });
        const p = await w.call(t.editor, "createParticipant", {
            project: "xss",
            name: evil,
            notes: evil,
        });
        await w.call(t.editor, "createStudy", { project: "xss", name: evil });
        w.engine.segments = [
            { startMs: 0, endMs: 3000, speaker: evil, text: `before ${evil} after` },
        ];
        const m = await transcribed(w, t.editor, t.study, {
            title: evil,
            participant: String(p.participant.id),
        });
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: m.segments[0].id,
            quote: `before ${evil}`,
            tags: `${evil.slice(0, 39)}`,
            note: evil,
        });
        await w.call(t.editor, "createInsight", {
            project: "xss",
            title: evil,
            body: evil,
            highlights: String(h.highlight.id),
        });
        await w.call(t.editor, "createNote", { project: "xss", title: evil, body: evil });
        const b = browser(w, t.ids.editor);
        const pages = [
            "/",
            "/p/xss",
            `/p/xss/studies/${t.study}`,
            `/p/xss/media/${m.media.id}`,
            `/p/xss/media/${m.media.id}/edit`,
            "/p/xss/highlights",
            "/p/xss/insights",
            "/p/xss/insights/new",
            "/p/xss/tags",
            "/p/xss/notes",
            "/p/xss/participants",
            "/p/xss/members",
            `/search?q=${encodeURIComponent(`before ${evil}`)}`,
        ];
        for (const path of pages) {
            const res = await b.get(path);
            const body = await res.text();
            expect(res.status, path).toBe(200);
            expect(body, path).not.toContain("<script>alert");
            expect(body, path).not.toContain("<img src=x");
        }
    });

    it("render for every role, and hide what a viewer can't do", async () => {
        const w = world({ ai: true });
        const t = await w.project("roles");
        const m = await transcribed(w, t.editor, t.study);
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: m.segments[1].id,
            quote: "CSV export",
        });
        const i = await w.call(t.editor, "createInsight", {
            project: "roles",
            title: "Exports",
            highlights: String(h.highlight.id),
        });
        const paths = [
            "/",
            "/account",
            "/search",
            "/p/roles",
            `/p/roles/studies/${t.study}`,
            `/p/roles/media/${m.media.id}?t=5`,
            `/p/roles/insights/${i.insight.id}`,
            "/p/roles/highlights?tag=x",
            "/p/roles/suggestions",
            "/p/roles/shares",
            "/p/roles/members",
        ];
        const viewer = browser(w, t.ids.viewer);
        for (const path of paths)
            expect((await viewer.get(path)).status, path).toBe(
                path === "/p/roles/shares" ? 403 : 200,
            );
        const media = await (await viewer.get(`/p/roles/media/${m.media.id}?t=5`)).text();
        expect(media).not.toContain('id="highlight-form"');
        expect(media).toContain('class="seg current"');
        expect(media).toMatch(
            /<audio controls preload="metadata" src="https:\/\/research\.example\.com\/media\/\d+\/file\?u=\d+&amp;e=\d+&amp;s=[\w-]+#t=5">/,
        );
        const editor = browser(w, t.ids.editor);
        expect(await (await editor.get(`/p/roles/media/${m.media.id}`)).text()).toContain(
            'id="highlight-form"',
        );
        expect((await editor.get(`/p/roles/media/${m.media.id}/delete`)).status).toBe(200);
        expect(w.app.db.get("SELECT 1 FROM media")).toBeDefined();
        const owner = browser(w, t.ids.owner);
        for (const path of ["/admin", "/admin/audit", "/p/roles/delete"])
            expect((await owner.get(path)).status, path).toBe(200);
        expect((await viewer.get("/admin")).status).toBe(403);
        const outsider = browser(w, t.ids.outsider);
        expect((await outsider.get("/p/roles")).status).toBe(404);
        expect((await outsider.get(`/p/roles/media/${m.media.id}`)).status).toBe(404);
    });

    it("upload through the form, streaming the file after checking the token", async () => {
        const w = world();
        const t = await w.project("form");
        const b = browser(w, t.ids.editor);
        const boundary = "----quotecaseBoundary7MA4YWxk";
        const body = (csrf: string) =>
            Buffer.concat([
                Buffer.from(
                    `--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nKickoff call\r\n--${boundary}\r\nContent-Disposition: form-data; name="participant"\r\n\r\n\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../etc/kick off.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
                ),
                wav(70_000),
                Buffer.from(`\r\n--${boundary}--\r\n`),
            ]);
        const send = (csrf: string) =>
            b.send(`/p/form/studies/${t.study}/upload`, {
                method: "POST",
                body: body(csrf),
                headers: {
                    "content-type": `multipart/form-data; boundary=${boundary}`,
                    origin: BASE,
                },
            });
        expect((await send("forged")).status).toBe(403);
        expect(w.app.db.get("SELECT 1 FROM media")).toBeUndefined();
        const ok = await send(b.csrf);
        expect(ok.status).toBe(303);
        const id = Number(/\/media\/(\d+)$/.exec(ok.headers.get("location") as string)?.[1]);
        const d = await w.call(t.viewer, "getMedia", { media: id });
        expect(d.media).toMatchObject({
            title: "Kickoff call",
            size: 70_000,
            originalName: "../../etc/kick off.wav",
            kind: "audio",
        });
        const stored = readdirSync(join(w.dir, "files"), { recursive: true }).map(String);
        expect(stored.some((f) => f.includes("kick") || f.includes("etc"))).toBe(false);
        const viewer = browser(w, t.ids.viewer);
        expect(
            (
                await viewer.send(`/p/form/studies/${t.study}/upload`, {
                    method: "POST",
                    body: body(viewer.csrf),
                    headers: {
                        "content-type": `multipart/form-data; boundary=${boundary}`,
                        origin: BASE,
                    },
                })
            ).status,
        ).toBe(403);
    });
});
