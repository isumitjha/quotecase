import { isChange, OPERATIONS, type Param } from "./operations.ts";

// openapi.json is generated from the operations table (`quotecase openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const arr = (item: Schema) => ({ type: "array", items: item });
const list = (key: string, item: Schema) => obj({ [key]: arr(item) });
const named = { id: int, name: str };

const HIGHLIGHT = obj({
    id: int,
    project: str,
    media: obj({ id: int, title: str, kind: str }),
    participant: nullable(obj(named)),
    speaker: str,
    quote: { type: "string", description: "The words, verbatim from the transcript" },
    note: str,
    startMs: { ...nullable(int), description: "When the words start; null for text documents" },
    endMs: nullable(int),
    tags: arr(str),
    link: {
        type: "string",
        description: "The recording's page, playing from the second the quote starts",
    },
    recordedAt: nullable(time),
    source: str,
    createdAt: time,
});
const MEDIA = obj({
    id: int,
    project: str,
    study: obj(named),
    participant: nullable(obj(named)),
    title: str,
    kind: { type: "string", enum: ["audio", "video", "document"] },
    mime: nullable(str),
    originalName: nullable(str),
    size: nullable(int),
    sha256: nullable(str),
    durationMs: nullable(int),
    language: nullable(str),
    status: { type: "string", enum: ["stored", "queued", "transcribing", "transcribed", "failed"] },
    error: nullable(str),
    recordedAt: nullable(time),
    source: str,
    createdAt: time,
    link: str,
    job: nullable(obj({ status: str, error: nullable(str), attempts: int, engine: str })),
    hasFile: {
        ...bool,
        description: "False once the file is deleted and only the transcript is kept",
    },
    playbackUrl: {
        ...nullable(str),
        description: "Works only for you, signed in, for a few minutes",
    },
});
const SEGMENT = obj({
    id: int,
    index: int,
    startMs: nullable(int),
    endMs: nullable(int),
    speaker: str,
    text: str,
    edited: bool,
});
const INSIGHT = obj({
    id: int,
    project: str,
    title: str,
    body: str,
    status: str,
    evidence: arr(HIGHLIGHT),
    link: str,
    source: str,
    createdAt: time,
    updatedAt: time,
});
const PROJECT = obj({
    slug: str,
    name: str,
    description: str,
    role: str,
    recordings: int,
    highlights: int,
    insights: int,
    createdAt: time,
});
const STUDY = obj({ id: int, name: str, description: str, recordings: int, createdAt: time });
const PARTICIPANT = obj({ id: int, name: str, email: nullable(str), notes: str, recordings: int });
const USER = obj({
    id: int,
    email: str,
    name: str,
    admin: bool,
    disabled: bool,
    signIn: str,
    createdAt: time,
});
const SHARE = obj({
    id: int,
    kind: { type: "string", enum: ["insight", "reel"] },
    insight: nullable(int),
    highlights: int,
    title: str,
    redact: bool,
    playback: bool,
    expiresAt: time,
    active: bool,
    revokedAt: nullable(time),
    views: int,
    lastViewedAt: nullable(time),
    createdAt: time,
});
const TAG = obj({ id: int, name: str, highlights: int });
const SUGGESTION = {
    type: "object",
    description:
        "kind tags: highlight, tags, newTags. kind insight: title, statements[{text, highlights}]",
    properties: { id: int, kind: str, status: str, model: str },
};
const QUOTE = obj({
    n: int,
    quote: { type: "string", description: "Verbatim" },
    speaker: str,
    participant: nullable(str),
    recording: str,
    project: str,
    startMs: nullable(int),
    recordedAt: nullable(time),
    highlightId: nullable(int),
    tags: arr(str),
    link: { type: "string", description: "Plays from the second the quote starts" },
});
const PLAN = obj({
    recordings: int,
    files: int,
    segments: int,
    highlights: int,
    notes: int,
    insightsDeleted: arr(obj({ id: int, title: str })),
    insightsLosingEvidence: arr(obj({ id: int, title: str, citationsLeft: int })),
    shareLinksDeleted: int,
    suggestionsDeleted: int,
});
const MENTION = arr(obj({ id: int, title: str, link: str }));

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    MeResult: obj({ user: USER }, ["user"]),
    ProjectList: list("projects", PROJECT),
    ProjectResult: obj({ project: PROJECT, studies: arr(STUDY), participants: arr(PARTICIPANT) }),
    MemberList: list(
        "members",
        obj({ userId: int, email: str, name: str, role: str, signIn: str, since: time }),
    ),
    StudyResult: obj({ study: STUDY }),
    ParticipantResult: obj({ participant: PARTICIPANT }),
    MediaList: list("media", MEDIA),
    MediaResult: obj({ media: MEDIA }),
    MediaDetail: obj({
        media: MEDIA,
        role: str,
        segments: arr(SEGMENT),
        highlights: arr({ type: "object" }),
    }),
    SegmentResult: obj({ segment: SEGMENT, highlightsMoved: int }),
    Renamed: obj({ renamed: int }),
    HighlightList: list("highlights", HIGHLIGHT),
    HighlightResult: obj({ highlight: HIGHLIGHT }),
    TagList: obj({ groups: arr(obj({ id: int, name: str, tags: arr(TAG) })), ungrouped: arr(TAG) }),
    NoteList: list(
        "notes",
        obj({
            id: int,
            title: str,
            body: str,
            study: nullable(int),
            media: nullable(int),
            source: str,
            createdAt: time,
            updatedAt: time,
        }),
    ),
    NoteResult: obj({ note: { type: "object" } }),
    InsightList: list("insights", INSIGHT),
    InsightResult: obj({ insight: INSIGHT }),
    SearchResult: obj({
        query: str,
        results: arr({
            type: "object",
            properties: {
                kind: {
                    type: "string",
                    enum: ["transcript", "highlight", "note", "insight", "recording"],
                },
                id: int,
                snippet: str,
                marks: {
                    type: "array",
                    items: arr(int),
                    description: "[start, end) of each matched word in snippet",
                },
                link: str,
            },
        }),
    }),
    AskResult: obj(
        {
            topic: str,
            quotes: arr(QUOTE),
            summary: nullable(
                arr(
                    obj({
                        text: str,
                        quotes: {
                            type: "array",
                            items: int,
                            description: "The n of each quote it rests on",
                        },
                    }),
                ),
            ),
        },
        ["topic", "quotes", "summary"],
    ),
    ShareList: list("shares", SHARE),
    ShareResult: obj({ share: SHARE }),
    ShareCreated: obj({ share: SHARE, url: { type: "string", description: "Shown once" } }),
    SuggestionList: list("suggestions", SUGGESTION),
    SuggestionResult: obj({ suggestion: SUGGESTION }),
    Accepted: obj({ accepted: int }, ["accepted"]),
    Dismissed: obj({ dismissed: int }),
    Deleted: obj({ deleted: PLAN }),
    ParticipantErased: obj({
        deleted: obj({
            ...(PLAN.properties as Record<string, Schema>),
            participant: int,
            stillMentioned: {
                ...obj({ recordings: MENTION, notes: MENTION, insights: MENTION }),
                description:
                    "Kept, but still naming the participant: check and edit them (not in the audit log)",
            },
        }),
    }),
    Removed: obj({ removed: int }),
    Sent: obj({ sent: bool, message: str }),
    TotpSecret: obj({ totpSecret: str, otpauth: str }),
    TokenList: list(
        "tokens",
        obj({ id: int, label: str, createdAt: time, lastUsedAt: nullable(time) }),
    ),
    TokenResult: obj({ id: int, label: str, token: { type: "string", description: "Shown once" } }),
    UserList: list("users", USER),
    UserResult: obj({ user: USER }),
    UserCreated: obj({ user: USER, invited: bool, password: str, totpSecret: str, otpauth: str }, [
        "user",
    ]),
    Credentials: obj({ email: str, password: str, totpSecret: str, otpauth: str }),
    AuditList: list(
        "entries",
        obj({ id: int, at: time, actor: str, action: str, subject: str, detail: str }),
    ),
};

const ERRORS: Record<string, string> = {
    "400": "Invalid parameters",
    "401": "Not signed in",
    "403": "Not allowed (role, CSRF or origin)",
    "404": "Not found, or not in a project you belong to",
    "409": "Conflicts with the current state",
    "429": "Too many requests",
};

function schemaOf(p: Param): Schema {
    const s: Schema = { type: p.type, description: p.description };
    if (p.enum) s.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) s.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) s.maximum = p.max;
    if (p.min !== undefined) s.minimum = p.min;
    return s;
}

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const parameters = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({ name: p.name, in: p.in, required: p.required, schema: schemaOf(p) }));
        const body = op.params.filter((p) => p.in === "body");
        if (isChange(op) && !op.upload)
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                schema: {
                    type: "boolean",
                    description: "Validate and show the result without changing anything",
                },
            });
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            tags: [op.path.split("/")[2] ?? "api"],
            parameters,
            responses: {
                [isChange(op) && op.name.startsWith("create") ? "201" : "200"]: {
                    description: "Done",
                    content: { "application/json": { schema: ref(op.result) } },
                },
                ...Object.fromEntries(
                    Object.entries(ERRORS).map(([code, description]) => [
                        code,
                        { description, content: { "application/json": { schema: ref("Error") } } },
                    ]),
                ),
                ...(op.upload
                    ? {
                          "413": { description: "Larger than the upload limit" },
                          "415": { description: "Not a supported kind of file" },
                      }
                    : {}),
            },
            security: op.access === "public" ? [] : [{ bearer: [] }, { session: [] }],
        };
        if (op.upload)
            entry.requestBody = {
                required: true,
                content: {
                    "application/octet-stream": { schema: { type: "string", format: "binary" } },
                },
            };
        else if (body.length > 0)
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            properties: Object.fromEntries(body.map((p) => [p.name, schemaOf(p)])),
                            required: body.filter((p) => p.required).map((p) => p.name),
                            additionalProperties: false,
                        },
                    },
                },
            };
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "quotecase API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every quotecase page, the CLI and the MCP server. Send an API token as `Authorization: Bearer qc_…`. Every change accepts `dryRun`. Recordings are served to members only, through short-lived links in `playbackUrl`.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (qc_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
