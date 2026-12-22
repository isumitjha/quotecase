import { createReadStream, lstatSync } from "node:fs";
import { Readable } from "node:stream";
import type { Api, CallResult } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import type { Principal } from "./core/context.ts";
import { authorizePlayback, type FileTarget } from "./core/media.ts";
import { authorizeSharedMedia, viewShare } from "./core/shares.ts";
import { signIn } from "./core/users.ts";
import { ApiError } from "./errors.ts";
import { boundaryOf, readMultipart } from "./multipart.ts";
import { BodyTooLarge, MAX_BODY_BYTES, readBody } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange } from "./operations.ts";
import * as pages from "./pages.ts";
import { bucketOrigin } from "./s3.ts";
import { SCRIPT, STYLE } from "./style.ts";

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://research.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const redirect = (to: string, status = 303) =>
    new Response(null, { status, headers: { location: to } });
const notAllowed = (allow: string) =>
    new Response("Method not allowed", { status: 405, headers: { allow } });
const errorOf = (r: CallResult) => (r.data as { error?: string }).error ?? "That didn't work.";

/** Serves a stored file with byte ranges, which players need to seek. */
function fileResponse(req: Request, target: FileTarget): Response {
    if (target.kind === "redirect") return redirect(target.url, 302);
    let size: number;
    try {
        const st = lstatSync(target.path);
        if (!st.isFile()) throw new Error("not a regular file");
        size = st.size;
    } catch {
        return new Response("Not found", {
            status: 404,
            headers: { "content-type": "text/plain" },
        });
    }
    const ascii = target.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const headers: Record<string, string> = {
        "content-type": target.mime,
        "accept-ranges": "bytes",
        "content-disposition": `${target.inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(target.name)}`,
        "cache-control": "private, no-store",
    };
    const range = req.headers.get("range");
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range !== null) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (m && (m[1] !== "" || m[2] !== "")) {
            if (m[1] === "") {
                start = Math.max(0, size - Number(m[2]));
            } else {
                start = Number(m[1]);
                end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
            }
            if (start > end || start >= size)
                return new Response(null, {
                    status: 416,
                    headers: { "content-range": `bytes */${size}` },
                });
            status = 206;
            headers["content-range"] = `bytes ${start}-${end}/${size}`;
        }
    }
    headers["content-length"] = String(size === 0 ? 0 : end - start + 1);
    if (req.method === "HEAD" || size === 0) return new Response(null, { status, headers });
    return new Response(
        Readable.toWeb(createReadStream(target.path, { start, end })) as ReadableStream,
        { status, headers },
    );
}

/**
 * Every route: the JSON API, member playback, share links, sign-in and the app's pages. Pages
 * and forms call the same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;
    private readonly headers: Record<string, string>;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
        const bucket = this.ctx.settings.s3 ? ` ${bucketOrigin(this.ctx.settings.s3)}` : "";
        // Only this server's own script and styles; players may also load from the bucket.
        this.headers = {
            "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'${bucket}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
            "x-content-type-options": "nosniff",
            "referrer-policy": "same-origin",
            "x-frame-options": "DENY",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-resource-policy": "same-origin",
            "permissions-policy": "camera=(), microphone=(), geolocation=()",
        };
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("qc_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof ApiError || err instanceof BodyTooLarge) {
                const status = err instanceof ApiError ? err.status : 413;
                const message = err instanceof ApiError ? err.message : "That is too large.";
                res = visit.url.pathname.startsWith("/api/")
                    ? json(status, { error: message })
                    : page(
                          status,
                          pages.messagePage(
                              this.chrome(visit),
                              status === 410 ? "Link expired" : "That didn't work",
                              message,
                          ),
                      );
                if (err instanceof ApiError && err.retryAfter !== null)
                    res.headers.set("retry-after", String(err.retryAfter));
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        await req.body?.cancel().catch(() => {});
        for (const [k, val] of Object.entries(this.headers)) res.headers.set(k, val);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css")
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/static/app.js")
            return new Response(SCRIPT, {
                headers: {
                    "content-type": "text/javascript; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            return page(
                400,
                pages.messagePage(this.chrome(v), "Bad request", "That address is malformed."),
            );
        }
        const [first, second, third, fourth, ...more] = segments;
        if (first === "media" && second && third === "file" && fourth === undefined) {
            if (method !== "GET") return notAllowed("GET");
            const q = v.url.searchParams;
            const who = this.principal(v);
            const target = authorizePlayback(
                this.ctx,
                who.kind === "user" ? who.userId : null,
                second,
                { u: q.get("u"), e: q.get("e"), s: q.get("s") },
                v.ip,
            );
            return fileResponse(v.req, target);
        }
        if (first === "s" && second) {
            if (method !== "GET") return notAllowed("GET");
            if (third === undefined) {
                const view = viewShare(this.ctx, second, v.ip);
                const res = page(200, pages.sharedPage(this.ctx.settings.name, view));
                res.headers.set("x-robots-tag", "noindex, nofollow");
                return res;
            }
            if (third === "media" && fourth && more.length === 0) {
                const q = v.url.searchParams;
                return fileResponse(
                    v.req,
                    authorizeSharedMedia(this.ctx, second, fourth, q.get("e"), q.get("s"), v.ip),
                );
            }
        }
        if (first === "login") return this.login(v, method, segments.slice(1));
        if (first === "logout" && !second) {
            if (method !== "POST") return notAllowed("POST");
            if ((await this.trustedForm(v)) === null) return this.expired(v, "/");
            this.ctx.auth.endSession(this.sessionToken(v));
            v.setCookies.push(this.cookie("qc_session", "", 0));
            return redirect("/login");
        }
        const user = this.sessionUser(v);
        if (user === null) return method === "GET" ? redirect("/login") : this.expired(v, "/login");
        if (first === "do" && !second)
            return method === "POST" ? this.doForm(v, user) : notAllowed("POST");
        if (first === "p" && second)
            return this.project(v, method, user, second, segments.slice(2));
        if (method !== "GET") return notAllowed("GET");
        const c = this.chrome(v);
        const get = this.getter(v, user);
        if (first === undefined)
            return page(
                200,
                pages.homePage(c, (await get<{ projects: unknown[] }>("listProjects")).projects),
            );
        if (first === "search" && !second) return this.searchPage(v, user);
        if (first === "account" && !second) {
            const me = await get("me");
            const tokens = await get<{ tokens: unknown[] }>("listApiTokens");
            return page(200, pages.accountPage(c, me, tokens.tokens));
        }
        if (first === "admin" && !second)
            return page(
                200,
                pages.adminPage(c, (await get<{ users: unknown[] }>("listUsers")).users),
            );
        if (first === "admin" && second === "audit" && !third)
            return page(
                200,
                pages.auditPage(
                    c,
                    (await get<{ entries: unknown[] }>("listAudit", { limit: "200" })).entries,
                ),
            );
        return page(404, pages.messagePage(c, "Not found", "There is no such page."));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sessionToken = (v: Visit) => v.cookies.get(this.cookieName("qc_session"));

    private sessionUser(v: Visit): Principal | null {
        const id = this.ctx.auth.sessionUser(this.sessionToken(v));
        return id === null ? null : { kind: "user", userId: id, via: "session" };
    }

    /** A bearer token, or else the browser session. */
    private principal(v: Visit): Principal {
        const auth = v.req.headers.get("authorization");
        if (auth?.startsWith("Bearer ")) {
            const id = this.ctx.auth.apiTokenUser(auth.slice(7).trim());
            return id === null ? { kind: "anonymous" } : { kind: "user", userId: id, via: "token" };
        }
        return this.sessionUser(v) ?? { kind: "anonymous" };
    }

    private csrfData(v: Visit): string {
        return `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`;
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("qc_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", this.csrfData(v));
    }

    private csrfValid(v: Visit, token: string | null | undefined): boolean {
        return (
            v.csrfSeed !== "" &&
            typeof token === "string" &&
            this.ctx.auth.checkSigned("csrf", this.csrfData(v), token)
        );
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        const site = v.req.headers.get("sec-fetch-site");
        return (
            (origin === null || origin === this.origin) &&
            (site === null || site === "same-origin" || site === "none")
        );
    }

    private chrome(v: Visit, project?: pages.Chrome["project"]): pages.Chrome {
        const user = this.sessionUser(v);
        const row = user?.kind === "user" ? this.api.viewer(user, v.ip).user : null;
        return {
            name: this.ctx.settings.name,
            csrf: this.csrf(v),
            user: row ? { email: row.email, name: row.name, admin: row.admin === 1 } : null,
            path: v.url.pathname + v.url.search,
            project: project ?? null,
        };
    }

    private getter(v: Visit, who: Principal) {
        // biome-ignore lint/suspicious/noExplicitAny: pages read API answers by shape
        return async <T = any>(op: string, params: Record<string, unknown> = {}): Promise<T> => {
            const r = await this.api.call(who, v.ip, op, params, true);
            if (r.status >= 400) throw new ApiError(r.status, errorOf(r), r.retryAfter ?? null);
            return r.data as T;
        };
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams((await readBody(v.req.body, MAX_BODY_BYTES)).toString("utf8"));
    }

    /** A form from one of this site's pages: same origin and a valid CSRF token, or null. */
    private async trustedForm(v: Visit): Promise<URLSearchParams | null> {
        if (!this.sameOrigin(v)) return null;
        const form = await this.form(v);
        if (form === null || !this.csrfValid(v, form.get("_csrf"))) return null;
        return form;
    }

    private expired(v: Visit, back: string): Response {
        return page(
            403,
            pages.messagePage(
                this.chrome(v),
                "Form expired",
                "Reload the page and try again.",
                back,
            ),
        );
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        const auth = v.req.headers.get("authorization");
        let principal: Principal;
        if (auth !== null) {
            principal = this.principal(v);
            if (principal.kind === "anonymous")
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
        } else principal = this.sessionUser(v) ?? { kind: "anonymous" };
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are never sent by browsers.
            if (
                principal.kind === "user" &&
                principal.via === "session" &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
        }
        if (op.upload) {
            for (const [k, val] of v.url.searchParams) raw[k] = val;
            const length = Number(v.req.headers.get("content-length") ?? Number.NaN);
            const r = await this.api.upload(
                principal,
                v.ip,
                raw,
                v.req.body ?? (async function* () {})(),
                Number.isFinite(length) ? length : null,
            );
            return json(
                r.status,
                r.data,
                r.retryAfter ? { "retry-after": String(r.retryAfter) } : {},
            );
        }
        if (isChange(op)) {
            const body = (await readBody(v.req.body, MAX_BODY_BYTES)).toString("utf8");
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = await this.api.call(principal, v.ip, op.name, raw, !isChange(op));
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- signing in -------------------------------------------------------------------------

    private async login(v: Visit, method: string, rest: string[]): Promise<Response> {
        const [step, ...more] = rest;
        if (more.length > 0)
            return page(
                404,
                pages.messagePage(this.chrome(v), "Not found", "There is no such page."),
            );
        if (step === undefined) {
            if (method === "GET")
                return this.sessionUser(v)
                    ? redirect("/")
                    : page(
                          200,
                          pages.loginPage(
                              this.chrome(v),
                              null,
                              v.url.searchParams.get("sent") === "1",
                          ),
                      );
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            let userId: number;
            try {
                userId = signIn(
                    this.ctx,
                    v.ip,
                    form.get("email") ?? "",
                    form.get("password") ?? "",
                    form.get("code") ?? "",
                );
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                return page(err.status, pages.loginPage(this.chrome(v), err.message, false));
            }
            return this.startSession(v, userId);
        }
        if (step === "send") {
            if (method !== "POST") return notAllowed("POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            const r = await this.api.call(
                { kind: "anonymous" },
                v.ip,
                "requestSignInLink",
                { email: form.get("email") ?? "" },
                true,
            );
            if (r.status >= 400)
                return page(r.status, pages.loginPage(this.chrome(v), errorOf(r), false));
            return redirect("/login?sent=1");
        }
        if (step === "link") {
            if (method === "GET") {
                const token = v.url.searchParams.get("token") ?? "";
                const valid =
                    token.length > 0 && token.length < 200 && this.ctx.auth.peekSignInLink(token);
                return page(valid ? 200 : 400, pages.linkPage(this.chrome(v), token, valid));
            }
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            const token = form.get("token") ?? "";
            const userId =
                token.length > 0 && token.length < 200
                    ? this.ctx.auth.consumeSignInLink(token)
                    : null;
            if (userId === null) return page(400, pages.linkPage(this.chrome(v), "", false));
            this.ctx.db.run(
                "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $a, 'user.signin', '', $d)",
                {
                    at: this.ctx.now(),
                    a: `user:${this.api.viewer({ kind: "user", userId, via: "session" }, v.ip).user?.email ?? userId}`,
                    d: JSON.stringify({ ip: v.ip, via: "email link" }),
                },
            );
            return this.startSession(v, userId);
        }
        return page(404, pages.messagePage(this.chrome(v), "Not found", "There is no such page."));
    }

    private startSession(v: Visit, userId: number): Response {
        // A fresh session for a fresh sign-in, never one chosen beforehand.
        this.ctx.auth.endSession(this.sessionToken(v));
        const token = this.ctx.auth.createSession(userId);
        v.setCookies.push(this.cookie("qc_session", token, 12 * 3600));
        v.cookies.set(this.cookieName("qc_session"), token);
        return redirect("/");
    }

    // --- forms --------------------------------------------------------------------------------

    /** A form post from one of the app's pages: one API operation, with the session and CSRF token. */
    private async doForm(v: Visit, user: Principal): Promise<Response> {
        const form = await this.trustedForm(v);
        if (form === null) return this.expired(v, "/");
        const back = localPath(form.get("_back"), "/");
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        const c = this.chrome(v);
        if (op === undefined || !isChange(op) || op.access === "operator" || op.upload)
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = {};
        for (const param of op.params) {
            const values = form.getAll(param.name);
            if (values.length === 0) continue;
            // Checkboxes for evidence send one value each.
            raw[param.name] =
                param.name === "highlights"
                    ? values.filter(Boolean).join(",")
                    : values[values.length - 1];
        }
        const r = await this.api.call(user, v.ip, name, raw, true);
        if (r.status >= 400) {
            if (name === "finishTotp")
                return page(
                    r.status,
                    pages.totpPage(
                        c,
                        form.get("_secret") ?? "",
                        form.get("_otpauth") ?? "",
                        errorOf(r),
                        form.has("currentPassword"),
                    ),
                );
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    errorOf(r),
                    back,
                ),
            );
        }
        // biome-ignore lint/suspicious/noExplicitAny: answers read by shape
        const d = r.data as Record<string, any>;
        if (name === "createApiToken") return page(200, pages.tokenPage(c, d.token));
        if (name === "createShare")
            return page(200, pages.shareCreatedPage(c, String(raw.project), d.url));
        if (name === "beginTotp") {
            const me = await this.getter(v, user)("me");
            return page(
                200,
                pages.totpPage(c, d.totpSecret, d.otpauth, null, me.user.signIn !== "email link"),
            );
        }
        if (name === "createProject") return redirect(`/p/${d.project.project.slug}`);
        if (name === "deleteProject") return redirect("/");
        if (name === "createHighlight") return redirect(`${back.split("#")[0]}#h${d.highlight.id}`);
        if (name === "createInsight")
            return redirect(`/p/${d.insight.project}/insights/${d.insight.id}`);
        return redirect(back);
    }

    // --- the app's pages --------------------------------------------------------------------

    private async searchPage(v: Visit, user: Principal): Promise<Response> {
        const q = v.url.searchParams;
        const get = this.getter(v, user);
        const projects = (await get<{ projects: unknown[] }>("listProjects")).projects;
        if ((q.get("q") ?? "").trim() === "")
            return page(200, pages.searchPage(this.chrome(v), q, null, null, projects));
        const params: Record<string, unknown> = {};
        for (const k of ["q", "project", "kind", "tag", "participant", "from", "to"])
            if (q.get(k)) params[k] = q.get(k);
        const r = await this.api.call(user, v.ip, "search", params, true);
        if (r.status >= 400)
            return page(r.status, pages.searchPage(this.chrome(v), q, null, errorOf(r), projects));
        return page(
            200,
            pages.searchPage(
                this.chrome(v),
                q,
                (r.data as { results: unknown[] }).results,
                null,
                projects,
            ),
        );
    }

    private async project(
        v: Visit,
        method: string,
        user: Principal,
        slug: string,
        rest: string[],
    ): Promise<Response> {
        const get = this.getter(v, user);
        const d = await get("getProject", { project: slug });
        const c = this.chrome(v, { slug, name: d.project.name, role: d.project.role });
        const base = `/p/${slug}`;
        const [first, second, third, ...more] = rest;
        const q = v.url.searchParams;
        if (first === "studies" && second && third === "upload" && more.length === 0)
            return method === "POST" ? this.upload(v, user, slug, second) : notAllowed("POST");
        if (method !== "GET") return notAllowed("GET");
        if (more.length > 0)
            return page(404, pages.messagePage(c, "Not found", "There is no such page.", base));
        const media = async (id: string) => {
            const m = await get("getMedia", { media: id });
            if (m.media.project !== slug) throw new ApiError(404, "no such recording");
            return m;
        };
        if (first === undefined) {
            const list = await get("listMedia", { project: slug });
            const insights = await get("listInsights", { project: slug });
            return page(200, pages.projectPage(c, d, list.media, insights.insights));
        }
        if (first === "delete" && !second) {
            const plan = await get("deleteProject", { project: slug, dryRun: "true" });
            return page(
                200,
                pages.deletePreviewPage(
                    c,
                    `Delete ${d.project.name}`,
                    plan.result.deleted,
                    "deleteProject",
                    { project: slug },
                    base,
                    "/",
                ),
            );
        }
        if (first === "studies" && second && !third) {
            const study = d.studies.find((s: { id: number }) => String(s.id) === second);
            if (!study) return page(404, pages.messagePage(c, "Not found", "No such study.", base));
            const list = await get("listMedia", { project: slug, study: second });
            return page(
                200,
                pages.studyPage(
                    c,
                    slug,
                    study,
                    list.media,
                    d.participants,
                    Math.floor(this.ctx.settings.maxUploadBytes / 1048576),
                    this.ctx.settings.engine !== null,
                ),
            );
        }
        if (first === "media" && second && !third) {
            const t = Number(q.get("t"));
            return page(
                200,
                pages.mediaPage(
                    c,
                    slug,
                    await media(second),
                    Number.isFinite(t) && q.has("t") && t >= 0 ? Math.floor(t) : null,
                ),
            );
        }
        if (first === "media" && second && third === "edit")
            return page(200, pages.editTranscriptPage(c, slug, await media(second)));
        if (first === "media" && second && third === "delete") {
            const m = await media(second);
            const plan = await get("deleteMedia", { media: second, dryRun: "true" });
            return page(
                200,
                pages.deletePreviewPage(
                    c,
                    `Delete ${m.media.title}`,
                    plan.result.deleted,
                    "deleteMedia",
                    { media: second },
                    `${base}/media/${second}`,
                    `${base}/studies/${m.media.study.id}`,
                ),
            );
        }
        if (first === "highlights" && !second) {
            const params: Record<string, unknown> = { project: slug };
            for (const k of ["tag", "participant", "media"]) if (q.get(k)) params[k] = q.get(k);
            const list = await get("listHighlights", params);
            return page(
                200,
                pages.highlightsPage(
                    c,
                    slug,
                    list.highlights,
                    await get("listTags", { project: slug }),
                    q.get("tag") ?? "",
                ),
            );
        }
        if (first === "insights" && !second)
            return page(
                200,
                pages.insightsPage(
                    c,
                    slug,
                    (await get("listInsights", { project: slug })).insights,
                ),
            );
        if (first === "insights" && second === "new") {
            const chosen = (q.get("highlights") ?? "")
                .split(",")
                .map(Number)
                .filter((n) => Number.isInteger(n) && n > 0);
            const list = await get("listHighlights", { project: slug, limit: "200" });
            return page(200, pages.newInsightPage(c, slug, list.highlights, chosen, null));
        }
        if (first === "insights" && second) {
            const i = await get("getInsight", { insight: second });
            if (i.insight.project !== slug)
                return page(404, pages.messagePage(c, "Not found", "No such insight.", base));
            return page(200, pages.insightPage(c, slug, i.insight));
        }
        if (first === "tags" && !second)
            return page(200, pages.tagsPage(c, slug, await get("listTags", { project: slug })));
        if (first === "notes" && !second)
            return page(
                200,
                pages.notesPage(c, slug, (await get("listNotes", { project: slug })).notes),
            );
        if (first === "participants" && !second)
            return page(200, pages.participantsPage(c, slug, d.participants));
        if (first === "participants" && second && third === "delete") {
            const plan = await get("deleteParticipant", { participant: second, dryRun: "true" });
            const who = d.participants.find((p: { id: number }) => String(p.id) === second);
            return page(
                200,
                pages.deletePreviewPage(
                    c,
                    `Erase ${who?.name ?? "participant"}`,
                    plan.result.deleted,
                    "deleteParticipant",
                    { participant: second },
                    `${base}/participants`,
                    `${base}/participants`,
                ),
            );
        }
        if (first === "shares" && !second) {
            const list = await get("listShares", { project: slug });
            return page(
                200,
                pages.sharesPage(c, slug, list.shares, {
                    insight: q.get("insight") ?? "",
                    highlights: q.get("highlights") ?? "",
                }),
            );
        }
        if (first === "members" && !second)
            return page(
                200,
                pages.membersPage(c, slug, (await get("listMembers", { project: slug })).members),
            );
        if (first === "suggestions" && !second) {
            const list = await get("listSuggestions", { project: slug });
            const ids = [
                ...new Set(
                    list.suggestions.flatMap(
                        (s: { highlight?: number; statements?: { highlights: number[] }[] }) =>
                            s.highlight
                                ? [s.highlight]
                                : (s.statements ?? []).flatMap((x) => x.highlights),
                    ),
                ),
            ] as number[];
            const map = new Map<number, unknown>();
            for (const id of ids.slice(0, 200)) {
                const r = await this.api.call(user, v.ip, "getHighlight", { highlight: id }, true);
                if (r.status === 200) map.set(id, (r.data as { highlight: unknown }).highlight);
            }
            return page(
                200,
                pages.suggestionsPage(c, slug, list.suggestions, map, this.ctx.ai !== null),
            );
        }
        return page(404, pages.messagePage(c, "Not found", "There is no such page.", base));
    }

    /** The upload form: fields first (CSRF checked before the file is read), then the file, streamed. */
    private async upload(
        v: Visit,
        user: Principal,
        slug: string,
        study: string,
    ): Promise<Response> {
        const back = `/p/${slug}/studies/${study}`;
        const boundary = boundaryOf(v.req.headers.get("content-type"));
        if (!this.sameOrigin(v) || boundary === null || v.req.body === null)
            return this.expired(v, back);
        const parts = await readMultipart(v.req.body, boundary);
        if (!this.csrfValid(v, parts.fields.get("_csrf"))) return this.expired(v, back);
        const raw: Record<string, unknown> = { study, name: parts.filename };
        for (const k of ["title", "participant", "recordedAt"]) {
            const value = (parts.fields.get(k) ?? "").trim();
            if (value !== "") raw[k] = value;
        }
        const length = Number(v.req.headers.get("content-length") ?? Number.NaN);
        // The form's own fields take a little room; the file itself is at least this large.
        const declared = Number.isFinite(length) ? Math.max(0, length - 64 * 1024) : null;
        const r = await this.api.upload(user, v.ip, raw, parts.file, declared);
        if (r.status >= 400)
            return page(
                r.status,
                pages.messagePage(this.chrome(v), "Upload failed", errorOf(r), back),
            );
        return redirect(`/p/${slug}/media/${(r.data as { media: { id: number } }).media.id}`);
    }
}
