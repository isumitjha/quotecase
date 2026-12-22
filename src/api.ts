import * as ai from "./core/ai.ts";
import type { Ctx, P, Principal, Viewer } from "./core/context.ts";
import * as highlights from "./core/highlights.ts";
import * as insights from "./core/insights.ts";
import * as media from "./core/media.ts";
import * as projects from "./core/projects.ts";
import * as search from "./core/search.ts";
import * as shares from "./core/shares.ts";
import * as transcripts from "./core/transcripts.ts";
import * as users from "./core/users.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { VERSION } from "./version.ts";

export type { Principal } from "./core/context.ts";

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;
type AsyncHandler = (ctx: Ctx, v: Viewer, p: P, dryRun: boolean) => Promise<unknown>;
type AsyncName = "askCustomers" | "suggestTags" | "draftInsight";

const HANDLERS: Record<Exclude<OpName, "health" | "uploadMedia" | AsyncName>, Handler> = {
    me: users.me,
    listProjects: projects.listProjects,
    getProject: projects.getProject,
    createProject: projects.createProject,
    updateProject: projects.updateProject,
    deleteProject: media.deleteProject,
    listMembers: projects.listMembers,
    setMember: projects.setMember,
    removeMember: projects.removeMember,
    createStudy: projects.createStudy,
    updateStudy: projects.updateStudy,
    createParticipant: projects.createParticipant,
    updateParticipant: projects.updateParticipant,
    deleteParticipant: media.deleteParticipant,
    listMedia: media.listMedia,
    getMedia: media.getMedia,
    updateMedia: media.updateMedia,
    deleteMedia: media.deleteMedia,
    deleteMediaFile: media.deleteMediaFile,
    transcribeMedia: media.transcribeMedia,
    updateSegment: transcripts.updateSegment,
    renameSpeaker: transcripts.renameSpeaker,
    listHighlights: highlights.listHighlights,
    getHighlight: highlights.getHighlight,
    createHighlight: highlights.createHighlight,
    updateHighlight: highlights.updateHighlight,
    deleteHighlight: highlights.deleteHighlight,
    listTags: highlights.listTags,
    createTag: highlights.createTag,
    updateTag: highlights.updateTag,
    deleteTag: highlights.deleteTag,
    createTagGroup: highlights.createTagGroup,
    deleteTagGroup: highlights.deleteTagGroup,
    listNotes: highlights.listNotes,
    createNote: highlights.createNote,
    updateNote: highlights.updateNote,
    deleteNote: highlights.deleteNote,
    listInsights: insights.listInsights,
    getInsight: insights.getInsight,
    createInsight: insights.createInsight,
    updateInsight: insights.updateInsight,
    deleteInsight: insights.deleteInsight,
    search: search.search,
    listShares: shares.listShares,
    createShare: shares.createShare,
    revokeShare: shares.revokeShare,
    listSuggestions: ai.listSuggestions,
    acceptSuggestion: ai.acceptSuggestion,
    dismissSuggestion: ai.dismissSuggestion,
    requestSignInLink: users.requestSignInLink,
    beginTotp: users.beginTotp,
    finishTotp: users.finishTotp,
    listApiTokens: users.listApiTokens,
    createApiToken: users.createApiToken,
    revokeApiToken: users.revokeApiToken,
    listUsers: users.listUsers,
    createUser: users.createUser,
    updateUser: users.updateUser,
    resetUser: users.resetUser,
    listAudit: users.listAudit,
};

const ASYNC: Record<AsyncName, AsyncHandler> = {
    askCustomers: ai.askCustomers,
    suggestTags: ai.suggestTags,
    draftInsight: ai.draftInsight,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/** Checks one value against its declared type. `loose` accepts the strings URLs and forms carry. */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw))
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        // An empty form field means "not given", except a text field in a body, where it clears.
        if (
            value === null ||
            (loose && value === "" && (param.type !== "string" || param.in !== "body"))
        )
            value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

function asError(err: unknown): CallResult {
    if (err instanceof ApiError)
        return {
            status: err.status,
            data: { error: err.message },
            ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
        };
    if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
    throw err;
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path and its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    viewer(principal: Principal, ip: string): Viewer {
        const user = principal.kind === "user" ? users.userById(this.ctx, principal.userId) : null;
        return { principal, user: user?.disabled === 0 ? user : null, ip, after: [] };
    }

    private access(op: Operation, v: Viewer): void {
        const operator = v.principal.kind === "operator";
        if (op.access === "operator" && !operator)
            throw forbidden("only the quotecase CLI on the server can do this");
        if ((op.access === "user" || op.access === "admin") && v.user === null && !operator)
            throw new ApiError(401, "sign in first");
        if (op.access === "admin" && !operator && v.user?.admin !== 1)
            throw forbidden("only admins can do this");
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            if (op.upload) throw badRequest("uploads send the file as the request body");
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, this.viewer(principal, ip), params, dryRun);
        } catch (err) {
            return asError(err);
        }
    }

    /** An upload: the parameters, and the file as a stream of bytes. */
    async upload(
        principal: Principal,
        ip: string,
        raw: P,
        body: AsyncIterable<Uint8Array>,
        declared: number | null,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get("uploadMedia") as Operation;
            const { params, dryRun } = validate(op, raw, true);
            const v = this.viewer(principal, ip);
            this.access(op, v);
            const data = await media.uploadMedia(this.ctx, v, params, body, declared, dryRun);
            for (const f of v.after) await f();
            return { status: dryRun ? 200 : 201, data };
        } catch (err) {
            return asError(err);
        }
    }

    private async run(op: Operation, v: Viewer, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        this.access(op, v);
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return { status: 200, data: { status: "ok", name: "quotecase", version: VERSION } };
        }
        // Scripts with API tokens are limited; the app's own pages make several calls per view.
        if (v.user !== null && v.principal.kind === "user" && v.principal.via === "token")
            ctx.limiter.take("apiUser", `user:${v.user.id}`);
        const created = isChange(op) && /^create/.test(op.name) ? 201 : 200;
        if (op.async) {
            const data = await ASYNC[op.name as AsyncName](ctx, v, params, dryRun);
            if (dryRun) return { status: 200, data: { dryRun: true, result: data } };
            for (const f of v.after) await f();
            return { status: isChange(op) ? created : 200, data };
        }
        const handler = HANDLERS[op.name as keyof typeof HANDLERS];
        const work = () => handler(ctx, v, params);
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        const data = ctx.db.tx(work);
        for (const f of v.after) await f();
        return { status: created, data };
    }
}
