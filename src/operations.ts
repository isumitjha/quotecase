// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/**
 * Who may call it: everyone; any signed-in person (each handler then checks their role in the
 * project concerned); admins; or only the CLI on the server.
 */
export type Access = "public" | "user" | "admin" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP server: it returns secrets or manages accounts. */
    secret?: true;
    /** Left out of the MCP server: only a person should do it (accepting model output, sharing, deleting). */
    people?: true;
    /** Waits for I/O (a model, a file), so it runs its own transactions and dry runs. */
    async?: true;
    /** Takes the file itself as the request body. */
    upload?: true;
}

const param =
    (where: Param["in"], required: boolean) =>
    (name: string, type: ParamType, description: string, extra: Partial<Param> = {}): Param => ({
        name,
        in: where,
        type,
        required,
        description,
        ...extra,
    });
const p = param("path", true);
const q = param("query", false);
const b = param("body", false);
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true; people?: true; async?: true; upload?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const ROLE = ["owner", "editor", "viewer"] as const;
export const KIND = ["transcript", "highlight", "note", "insight", "recording"] as const;

const PROJECT = p("project", "string", "Project slug", { max: 40 });
const ID = (name: string, what: string) => p(name, "integer", `${what} ID`, { min: 1 });
const PAGE = [
    q("limit", "integer", "At most this many", { min: 1, max: 200 }),
    q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
];
const IDS = "Highlight IDs, comma-separated, such as 4,9,12";

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op("me", "GET", "/api/me", "Who you are signed in as", "user", [], "MeResult"),

    // Projects, members, studies and participants
    op(
        "listProjects",
        "GET",
        "/api/projects",
        "The projects you are a member of",
        "user",
        [],
        "ProjectList",
    ),
    op(
        "getProject",
        "GET",
        "/api/projects/{project}",
        "A project with its studies and participants",
        "user",
        [PROJECT],
        "ProjectResult",
    ),
    op(
        "createProject",
        "POST",
        "/api/projects",
        "Create a project (admins); you become its owner",
        "user",
        [
            b("name", "string", "Name", { ...req, max: 120 }),
            b("slug", "string", "Address: lower-case letters, digits and hyphens", { max: 40 }),
            b("description", "string", "Description, plain text", { max: 5000 }),
        ],
        "ProjectResult",
    ),
    op(
        "updateProject",
        "PATCH",
        "/api/projects/{project}",
        "Rename or describe a project (owners)",
        "user",
        [
            PROJECT,
            b("name", "string", "Name", { max: 120 }),
            b("description", "string", "Description", { max: 5000 }),
        ],
        "ProjectResult",
    ),
    op(
        "deleteProject",
        "DELETE",
        "/api/projects/{project}",
        "Delete a project and every recording, transcript and file in it (owners)",
        "user",
        [PROJECT],
        "Deleted",
        { people: true },
    ),
    op(
        "listMembers",
        "GET",
        "/api/projects/{project}/members",
        "Members and their roles",
        "user",
        [PROJECT],
        "MemberList",
    ),
    op(
        "setMember",
        "POST",
        "/api/projects/{project}/members",
        "Add a member or change their role (owners); new people get an emailed sign-in link",
        "user",
        [
            PROJECT,
            b("email", "string", "Their email address", { ...req, max: 254 }),
            b("role", "string", "owner, editor or viewer", { ...req, enum: ROLE }),
            b("name", "string", "Their name, for a new account", { max: 120 }),
        ],
        "MemberList",
        { people: true },
    ),
    op(
        "removeMember",
        "DELETE",
        "/api/projects/{project}/members/{user}",
        "Remove a member (owners)",
        "user",
        [PROJECT, ID("user", "Account")],
        "Removed",
        { people: true },
    ),
    op(
        "createStudy",
        "POST",
        "/api/projects/{project}/studies",
        "Add a study: a round of interviews",
        "user",
        [
            PROJECT,
            b("name", "string", "Name", { ...req, max: 120 }),
            b("description", "string", "Description", { max: 5000 }),
        ],
        "StudyResult",
    ),
    op(
        "updateStudy",
        "PATCH",
        "/api/studies/{study}",
        "Rename or describe a study",
        "user",
        [
            ID("study", "Study"),
            b("name", "string", "Name", { max: 120 }),
            b("description", "string", "Description", { max: 5000 }),
        ],
        "StudyResult",
    ),
    op(
        "createParticipant",
        "POST",
        "/api/projects/{project}/participants",
        "Add a participant",
        "user",
        [
            PROJECT,
            b("name", "string", "Name or pseudonym", { ...req, max: 120 }),
            b("email", "string", "Email address", { max: 254 }),
            b("notes", "string", "Notes, such as consent given", { max: 5000 }),
        ],
        "ParticipantResult",
    ),
    op(
        "updateParticipant",
        "PATCH",
        "/api/participants/{participant}",
        "Change a participant",
        "user",
        [
            ID("participant", "Participant"),
            b("name", "string", "Name or pseudonym", { max: 120 }),
            b("email", "string", "Email address; empty to remove", { max: 254 }),
            b("notes", "string", "Notes", { max: 5000 }),
        ],
        "ParticipantResult",
    ),
    op(
        "deleteParticipant",
        "DELETE",
        "/api/participants/{participant}",
        "Erase a participant and every recording of theirs with everything made from it (owners)",
        "user",
        [ID("participant", "Participant")],
        "ParticipantErased",
        { people: true },
    ),

    // Recordings and transcripts
    op(
        "listMedia",
        "GET",
        "/api/projects/{project}/media",
        "Recordings and documents in a project",
        "user",
        [
            PROJECT,
            q("study", "integer", "Only this study", { min: 1 }),
            q("participant", "integer", "Only this participant", { min: 1 }),
        ],
        "MediaList",
    ),
    op(
        "getMedia",
        "GET",
        "/api/media/{media}",
        "A recording with its transcript, highlights and a short-lived playback link",
        "user",
        [ID("media", "Recording")],
        "MediaDetail",
    ),
    op(
        "uploadMedia",
        "POST",
        "/api/studies/{study}/media",
        "Upload audio, video or a document as the request body",
        "user",
        [
            ID("study", "Study"),
            q("name", "string", "The file's name, shown to members", { max: 200 }),
            q("title", "string", "Title; defaults to the file name", { max: 200 }),
            q("participant", "integer", "Participant ID", { min: 1 }),
            q("recordedAt", "string", "When it was recorded, such as 2026-03-01", { max: 40 }),
            q(
                "transcribe",
                "boolean",
                "Transcribe audio and video (default true when an engine is set up)",
            ),
        ],
        "MediaResult",
        { async: true, upload: true },
    ),
    op(
        "updateMedia",
        "PATCH",
        "/api/media/{media}",
        "Change a recording's title, participant or date",
        "user",
        [
            ID("media", "Recording"),
            b("title", "string", "Title", { max: 200 }),
            b("participant", "integer", "Participant ID; 0 for none", { min: 0 }),
            b("recordedAt", "string", "When it was recorded", { max: 40 }),
        ],
        "MediaResult",
    ),
    op(
        "deleteMedia",
        "DELETE",
        "/api/media/{media}",
        "Delete a recording, its file, transcript, highlights, notes and search entries",
        "user",
        [ID("media", "Recording")],
        "Deleted",
        { people: true },
    ),
    op(
        "deleteMediaFile",
        "DELETE",
        "/api/media/{media}/file",
        "Delete a recording's audio or video file and keep its transcript, highlights and notes",
        "user",
        [ID("media", "Recording")],
        "MediaResult",
        { people: true },
    ),
    op(
        "transcribeMedia",
        "POST",
        "/api/media/{media}/transcribe",
        "Queue a recording for transcription (again)",
        "user",
        [ID("media", "Recording")],
        "MediaResult",
    ),
    op(
        "updateSegment",
        "PATCH",
        "/api/segments/{segment}",
        "Correct a transcript segment; highlights keep their words and seconds",
        "user",
        [
            ID("segment", "Segment"),
            b("text", "string", "The words", { max: 5000 }),
            b("speaker", "string", "Who said it", { max: 60 }),
            b("startMs", "integer", "Start, in milliseconds", { min: 0, max: 86_400_000 }),
            b("endMs", "integer", "End, in milliseconds", { min: 0, max: 86_400_000 }),
        ],
        "SegmentResult",
    ),
    op(
        "renameSpeaker",
        "POST",
        "/api/media/{media}/speakers",
        "Rename a speaker throughout a transcript",
        "user",
        [
            ID("media", "Recording"),
            b("from", "string", "Current name, such as Speaker 1", { ...req, max: 60 }),
            b("to", "string", "New name, such as Interviewer", { ...req, max: 60 }),
        ],
        "Renamed",
    ),

    // Highlights, tags and notes
    op(
        "listHighlights",
        "GET",
        "/api/projects/{project}/highlights",
        "Highlights, newest first",
        "user",
        [
            PROJECT,
            q("tag", "string", "Only highlights with this tag", { max: 40 }),
            q("media", "integer", "Only this recording", { min: 1 }),
            q("participant", "integer", "Only this participant", { min: 1 }),
            ...PAGE,
        ],
        "HighlightList",
    ),
    op(
        "getHighlight",
        "GET",
        "/api/highlights/{highlight}",
        "A highlight",
        "user",
        [ID("highlight", "Highlight")],
        "HighlightResult",
    ),
    op(
        "createHighlight",
        "POST",
        "/api/media/{media}/highlights",
        "Highlight words of a transcript: exact positions, or a start segment and the words",
        "user",
        [
            ID("media", "Recording"),
            b("startSegment", "integer", "The segment the words start in", { ...req, min: 1 }),
            b("startOffset", "integer", "Character in that segment to start at (default 0)", {
                min: 0,
                max: 5000,
            }),
            b("endSegment", "integer", "The segment the words end in (with endOffset)", { min: 1 }),
            b("endOffset", "integer", "Character in endSegment just after the last word", {
                min: 0,
                max: 5000,
            }),
            b("quote", "string", "The words; found from startSegment on when no end is given", {
                max: 5000,
            }),
            b("note", "string", "Your note", { max: 5000 }),
            b("tags", "string", "Tag names, comma-separated; new names make new tags", {
                max: 2000,
            }),
        ],
        "HighlightResult",
    ),
    op(
        "updateHighlight",
        "PATCH",
        "/api/highlights/{highlight}",
        "Change a highlight's note or tags",
        "user",
        [
            ID("highlight", "Highlight"),
            b("note", "string", "Your note", { max: 5000 }),
            b("tags", "string", "Tag names, comma-separated; replaces the current tags", {
                max: 2000,
            }),
        ],
        "HighlightResult",
    ),
    op(
        "deleteHighlight",
        "DELETE",
        "/api/highlights/{highlight}",
        "Delete a highlight that no insight depends on alone",
        "user",
        [ID("highlight", "Highlight")],
        "Removed",
    ),
    op(
        "listTags",
        "GET",
        "/api/projects/{project}/tags",
        "Tags by group, with how often each is used",
        "user",
        [PROJECT],
        "TagList",
    ),
    op(
        "createTag",
        "POST",
        "/api/projects/{project}/tags",
        "Add a tag",
        "user",
        [
            PROJECT,
            b("name", "string", "Name", { ...req, max: 40 }),
            b("group", "string", "Tag group name", { max: 60 }),
        ],
        "TagList",
    ),
    op(
        "updateTag",
        "PATCH",
        "/api/tags/{tag}",
        "Rename a tag or move it to a group (empty for none)",
        "user",
        [
            ID("tag", "Tag"),
            b("name", "string", "Name", { max: 40 }),
            b("group", "string", "Tag group name; empty for none", { max: 60 }),
        ],
        "TagList",
    ),
    op(
        "deleteTag",
        "DELETE",
        "/api/tags/{tag}",
        "Delete a tag (highlights keep everything else)",
        "user",
        [ID("tag", "Tag")],
        "Removed",
    ),
    op(
        "createTagGroup",
        "POST",
        "/api/projects/{project}/tag-groups",
        "Add a tag group",
        "user",
        [PROJECT, b("name", "string", "Name", { ...req, max: 60 })],
        "TagList",
    ),
    op(
        "deleteTagGroup",
        "DELETE",
        "/api/tag-groups/{group}",
        "Delete a tag group; its tags stay, ungrouped",
        "user",
        [ID("group", "Tag group")],
        "Removed",
    ),
    op(
        "listNotes",
        "GET",
        "/api/projects/{project}/notes",
        "Notes",
        "user",
        [
            PROJECT,
            q("study", "integer", "Only this study", { min: 1 }),
            q("media", "integer", "Only this recording", { min: 1 }),
        ],
        "NoteList",
    ),
    op(
        "createNote",
        "POST",
        "/api/projects/{project}/notes",
        "Write a note, for the project, a study or a recording",
        "user",
        [
            PROJECT,
            b("title", "string", "Title", { ...req, max: 200 }),
            b("body", "string", "Text", { max: 100_000 }),
            b("study", "integer", "Study ID", { min: 1 }),
            b("media", "integer", "Recording ID", { min: 1 }),
        ],
        "NoteResult",
    ),
    op(
        "updateNote",
        "PATCH",
        "/api/notes/{note}",
        "Change a note",
        "user",
        [
            ID("note", "Note"),
            b("title", "string", "Title", { max: 200 }),
            b("body", "string", "Text", { max: 100_000 }),
        ],
        "NoteResult",
    ),
    op(
        "deleteNote",
        "DELETE",
        "/api/notes/{note}",
        "Delete a note",
        "user",
        [ID("note", "Note")],
        "Removed",
    ),

    // Insights
    op(
        "listInsights",
        "GET",
        "/api/projects/{project}/insights",
        "Insights with their evidence",
        "user",
        [PROJECT, q("status", "string", "draft or published", { enum: ["draft", "published"] })],
        "InsightList",
    ),
    op(
        "getInsight",
        "GET",
        "/api/insights/{insight}",
        "An insight with its evidence",
        "user",
        [ID("insight", "Insight")],
        "InsightResult",
    ),
    op(
        "createInsight",
        "POST",
        "/api/projects/{project}/insights",
        "Write an insight; it must cite at least one highlight",
        "user",
        [
            PROJECT,
            b("title", "string", "The finding, in one line", { ...req, max: 200 }),
            b("body", "string", "More detail", { max: 20_000 }),
            b("highlights", "string", `${IDS}: the evidence`, { ...req, max: 2000 }),
            b("status", "string", "draft (default) or published", { enum: ["draft", "published"] }),
        ],
        "InsightResult",
    ),
    op(
        "updateInsight",
        "PATCH",
        "/api/insights/{insight}",
        "Change an insight; its evidence can change but never be empty",
        "user",
        [
            ID("insight", "Insight"),
            b("title", "string", "The finding", { max: 200 }),
            b("body", "string", "More detail", { max: 20_000 }),
            b("highlights", "string", `${IDS}: replaces the evidence`, { max: 2000 }),
            b("status", "string", "draft or published", { enum: ["draft", "published"] }),
        ],
        "InsightResult",
    ),
    op(
        "deleteInsight",
        "DELETE",
        "/api/insights/{insight}",
        "Delete an insight (its highlights stay)",
        "user",
        [ID("insight", "Insight")],
        "Removed",
    ),

    // Search and questions
    op(
        "search",
        "GET",
        "/api/search",
        "Search transcripts, highlights, notes and insights in every project you can see",
        "user",
        [
            q("q", "string", 'Words or "a phrase"; word* matches beginnings', { ...req, max: 500 }),
            q("project", "string", "Only this project", { max: 40 }),
            q("kind", "string", "Only this kind of result", { enum: KIND }),
            q("tag", "string", "Only highlights with this tag, and insights citing them", {
                max: 40,
            }),
            q("participant", "integer", "Only what comes from this participant", { min: 1 }),
            q("from", "string", "Recorded (or written) on or after this date, such as 2026-01-01", {
                max: 40,
            }),
            q("to", "string", "Recorded (or written) on or before this date", { max: 40 }),
            ...PAGE,
        ],
        "SearchResult",
    ),
    op(
        "askCustomers",
        "GET",
        "/api/ask",
        "What customers said about a topic: verbatim quotes with links to the exact second",
        "user",
        [
            q("q", "string", "The topic, such as onboarding or CSV export", { ...req, max: 500 }),
            q("project", "string", "Only this project", { max: 40 }),
            q("limit", "integer", "At most this many quotes (default 10)", { min: 1, max: 50 }),
            q(
                "summarize",
                "boolean",
                "Also a short summary in which every statement cites its quotes (needs AI help)",
            ),
        ],
        "AskResult",
        { async: true },
    ),

    // Sharing
    op(
        "listShares",
        "GET",
        "/api/projects/{project}/shares",
        "Share links",
        "user",
        [PROJECT],
        "ShareList",
    ),
    op(
        "createShare",
        "POST",
        "/api/projects/{project}/shares",
        "A read-only link to one insight or a reel of highlights; its address is shown once",
        "user",
        [
            PROJECT,
            b("insight", "integer", "Insight ID", { min: 1 }),
            b("highlights", "string", `${IDS}, for a reel`, { max: 2000 }),
            b("title", "string", "Title shown on the page", { max: 200 }),
            b("days", "integer", "Days until it stops working (default 14)", { min: 1, max: 365 }),
            b("redact", "boolean", "Replace participants' and speakers' names"),
            b(
                "playback",
                "boolean",
                "Let viewers play the recordings (they hear voices and see faces)",
            ),
        ],
        "ShareCreated",
        { people: true },
    ),
    op(
        "revokeShare",
        "DELETE",
        "/api/shares/{share}",
        "Turn a share link off now",
        "user",
        [ID("share", "Share link")],
        "ShareResult",
    ),

    // AI help
    op(
        "suggestTags",
        "POST",
        "/api/projects/{project}/suggestions/tags",
        "Ask your model for tags; they wait for a person to accept them",
        "user",
        [
            PROJECT,
            b("highlights", "string", IDS, { max: 2000 }),
            b("media", "integer", "Or every highlight of this recording", { min: 1 }),
            b("tag", "string", "Or every highlight with this tag", { max: 40 }),
        ],
        "SuggestionList",
        { async: true },
    ),
    op(
        "draftInsight",
        "POST",
        "/api/projects/{project}/suggestions/insight",
        "Ask your model to draft an insight that cites its highlights; it waits for a person",
        "user",
        [
            PROJECT,
            b("highlights", "string", IDS, { max: 2000 }),
            b("media", "integer", "Or the highlights of this recording", { min: 1 }),
            b("tag", "string", "Or the highlights with this tag", { max: 40 }),
        ],
        "SuggestionResult",
        { async: true },
    ),
    op(
        "listSuggestions",
        "GET",
        "/api/projects/{project}/suggestions",
        "Suggestions from your model",
        "user",
        [
            PROJECT,
            q("status", "string", "pending (default), accepted or dismissed", {
                enum: ["pending", "accepted", "dismissed"],
            }),
        ],
        "SuggestionList",
    ),
    op(
        "acceptSuggestion",
        "POST",
        "/api/suggestions/{suggestion}/accept",
        "Accept a suggestion: add its tags, or save its draft as an insight",
        "user",
        [
            ID("suggestion", "Suggestion"),
            b("title", "string", "Your title for a drafted insight", { max: 200 }),
            b("body", "string", "Your text for a drafted insight", { max: 20_000 }),
        ],
        "Accepted",
        { people: true },
    ),
    op(
        "dismissSuggestion",
        "POST",
        "/api/suggestions/{suggestion}/dismiss",
        "Dismiss a suggestion",
        "user",
        [ID("suggestion", "Suggestion")],
        "Dismissed",
        { people: true },
    ),

    // Accounts
    op(
        "requestSignInLink",
        "POST",
        "/api/signin/link",
        "Email a one-time sign-in link (accounts without a password)",
        "public",
        [b("email", "string", "Your email address", { ...req, max: 254 })],
        "Sent",
        { people: true },
    ),
    op(
        "beginTotp",
        "POST",
        "/api/me/totp",
        "Start setting a password and authenticator app: a new secret, shown once",
        "user",
        [],
        "TotpSecret",
        { secret: true },
    ),
    op(
        "finishTotp",
        "POST",
        "/api/me/totp/confirm",
        "Set your password with a code from the app; email links stop working for you",
        "user",
        [
            b("password", "string", "New password, at least 12 characters", { ...req, max: 1000 }),
            b("code", "string", "The current 6-digit code", { ...req, max: 6 }),
            b("currentPassword", "string", "Your current password, if you have one", { max: 1000 }),
        ],
        "MeResult",
        { secret: true },
    ),
    op("listApiTokens", "GET", "/api/tokens", "Your API tokens", "user", [], "TokenList", {
        secret: true,
    }),
    op(
        "createApiToken",
        "POST",
        "/api/tokens",
        "Create an API token; it is shown once",
        "user",
        [
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("email", "string", "CLI on the server only: whose token it is", { max: 254 }),
        ],
        "TokenResult",
        { secret: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        "/api/tokens/{token}",
        "Revoke one of your API tokens",
        "user",
        [ID("token", "Token")],
        "Removed",
        { secret: true },
    ),
    op("listUsers", "GET", "/api/users", "Every account (admins)", "admin", [], "UserList", {
        secret: true,
    }),
    op(
        "createUser",
        "POST",
        "/api/users",
        "Create an account (admins): invited by email, or with a password and TOTP secret from the CLI",
        "admin",
        [
            b("email", "string", "Email address", { ...req, max: 254 }),
            b("name", "string", "Name", { max: 120 }),
            b("admin", "boolean", "Can create projects and manage accounts"),
        ],
        "UserCreated",
        { secret: true },
    ),
    op(
        "updateUser",
        "PATCH",
        "/api/users/{user}",
        "Change an account (admins); disabling signs them out everywhere",
        "admin",
        [
            ID("user", "Account"),
            b("name", "string", "Name", { max: 120 }),
            b("admin", "boolean", "Admin"),
            b("disabled", "boolean", "Disabled"),
        ],
        "UserResult",
        { secret: true },
    ),
    op(
        "resetUser",
        "POST",
        "/api/users/reset",
        "New password and TOTP secret for an account (CLI on the server only)",
        "operator",
        [b("email", "string", "Email address", { ...req, max: 254 })],
        "Credentials",
        { secret: true },
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log, newest first (admins)",
        "admin",
        [
            q("action", "string", "Only actions starting with this, such as media. or share.", {
                max: 60,
            }),
            ...PAGE,
        ],
        "AuditList",
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
