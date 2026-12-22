import type { SharedView } from "./core/shares.ts";
import { Html, html } from "./html.ts";

// Server-rendered pages, drawn from JSON API answers. Every value goes through the escaping
// `html` tag. Forms post to /do, which runs one API operation; the pages work without scripts.

// biome-ignore lint/suspicious/noExplicitAny: pages read API answers whose shapes the API tests pin down
type J = any;

export interface Chrome {
    name: string;
    csrf: string;
    user: { email: string; name: string; admin: boolean } | null;
    path: string;
    project?: { slug: string; name: string; role: string } | null;
}

export const clock = (ms: number | null | undefined): string => {
    if (ms === null || ms === undefined) return "";
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const badge = (s: string) => html`<span class="badge s-${s}">${s}</span>`;
const csrfField = (c: Chrome) => html`<input type="hidden" name="_csrf" value="${c.csrf}">`;
const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
const can = (c: Chrome, role: "editor" | "owner") =>
    c.project
        ? role === "editor"
            ? c.project.role !== "viewer"
            : c.project.role === "owner"
        : false;
const tagList = (slug: string, tags: string[]) =>
    tags.map(
        (t) =>
            html`<a class="tag" href="/p/${slug}/highlights?tag=${encodeURIComponent(t)}">${t}</a>`,
    );
const sizeOf = (n: number | null) =>
    n === null ? "" : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

/** A form that runs one API operation and comes back to `back`. */
export function opForm(
    c: Chrome,
    op: string,
    back: string,
    fields: Html | Html[] | string,
    button: string,
    cls = "",
) {
    return html`<form method="post" action="/do" class="${cls}">${csrfField(c)}<input type="hidden" name="_op" value="${op}"><input type="hidden" name="_back" value="${back}">${fields}<button type="submit" class="${cls.includes("inline") ? "small secondary" : ""}">${button}</button></form>`;
}

const hidden = (name: string, value: unknown) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const p = c.project;
    const nav = c.user
        ? html`<nav>
              <a href="/" ${current(section === "home")}>Projects</a>
              <a href="/search" ${current(section === "search")}>Search</a>
              <a href="/account" ${current(section === "account")}>Account</a>
              ${c.user.admin ? html`<a href="/admin" ${current(section === "admin")}>Admin</a>` : ""}
          </nav>
          <form class="search" method="get" action="/search"><input type="search" name="q" placeholder="Search everything" aria-label="Search">${p ? hidden("project", p.slug) : ""}</form>
          <form method="post" action="/logout" class="inline">${csrfField(c)}<button class="secondary small" type="submit">Sign out</button></form>`
        : html`<nav></nav>`;
    const sub = p
        ? html`<nav class="card small" style="display:flex;flex-wrap:wrap;gap:.9rem;margin-bottom:1rem">
              <strong><a href="/p/${p.slug}">${p.name}</a></strong>
              ${[
                  ["highlights", "Highlights"],
                  ["insights", "Insights"],
                  ["tags", "Tags"],
                  ["notes", "Notes"],
                  ["participants", "Participants"],
                  ["suggestions", "Suggestions"],
                  ...(p.role === "viewer" ? [] : [["shares", "Share links"]]),
                  ["members", "Members"],
              ].map(
                  ([path, label]) =>
                      html`<a href="/p/${p.slug}/${path}" ${current(section === path)}>${label}</a>`,
              )}
          </nav>`
        : "";
    return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title} · ${c.name}</title>
<link rel="stylesheet" href="/static/style.css">
<script src="/static/app.js" defer></script>
</head>
<body>
<header class="top"><div class="bar"><a class="brand" href="/">${c.name}</a>${nav}</div></header>
<main>${sub}${body}</main>
<footer>Self-hosted with quotecase. Recordings and transcripts stay on this server.</footer>
</body>
</html>`}`;
}

export function messagePage(c: Chrome, title: string, message: string, back?: string): string {
    return layout(
        title,
        c,
        html`<div class="card narrow stack"><h1>${title}</h1><p>${message}</p>${back ? html`<p><a href="${back}">Back</a></p>` : ""}</div>`,
    );
}

// --- signing in -----------------------------------------------------------------------------------

export function loginPage(c: Chrome, error: string | null, sent: boolean): string {
    return layout(
        "Sign in",
        c,
        html`<div class="narrow stack">
            <h1>Sign in</h1>
            ${error ? html`<p class="error">${error}</p>` : ""}
            ${sent ? html`<p class="notice">If that address has an account that signs in by email, a link is on its way. It works once, within 30 minutes.</p>` : ""}
            <form method="post" action="/login" class="card">${csrfField(c)}
                <label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required>
                <label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required>
                <label for="code">Code from your authenticator app</label><input id="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required>
                <button type="submit">Sign in</button>
            </form>
            <form method="post" action="/login/send" class="card">${csrfField(c)}
                <p class="muted small">Invited, or no password yet? Get a one-time sign-in link by email.</p>
                <label for="link-email">Email</label><input id="link-email" type="email" name="email" autocomplete="email" required>
                <button type="submit" class="secondary">Email me a link</button>
            </form>
        </div>`,
    );
}

/** The link from an email lands here and signs in only on a button press, so mail scanners that open links can't use it up. */
export function linkPage(c: Chrome, token: string, valid: boolean): string {
    return layout(
        "Sign in",
        c,
        valid
            ? html`<div class="card narrow"><h1>Sign in</h1><form method="post" action="/login/link">${csrfField(c)}${hidden("token", token)}<button type="submit">Continue to ${c.name}</button></form></div>`
            : html`<div class="card narrow"><h1>Link expired</h1><p>This sign-in link was used already or is older than 30 minutes.</p><p><a href="/login">Get a new one</a></p></div>`,
    );
}

// --- projects --------------------------------------------------------------------------------------

export function homePage(c: Chrome, projects: J[]): string {
    return layout(
        "Projects",
        c,
        html`<h1>Projects</h1>
        ${projects.length === 0 ? html`<p class="muted">You are not a member of any project yet.${c.user?.admin ? " Create one below." : " Ask an owner to add you."}</p>` : ""}
        <div class="grid">${projects.map(
            (
                p,
            ) => html`<a class="card" href="/p/${p.slug}" style="text-decoration:none;color:inherit"><strong>${p.name}</strong>
            <p class="muted small">${p.recordings} recordings · ${p.highlights} highlights · ${p.insights} insights · ${p.role}</p></a>`,
        )}</div>
        ${c.user?.admin ? html`<h2>New project</h2><div class="card narrow">${opForm(c, "createProject", "/", html`<label for="pn">Name</label><input id="pn" type="text" name="name" required maxlength="120"><label for="pd">Description</label><textarea id="pd" name="description"></textarea>`, "Create project")}</div>` : ""}`,
        "home",
    );
}

export function projectPage(c: Chrome, d: J, media: J[], insights: J[]): string {
    const p = d.project;
    return layout(
        p.name,
        c,
        html`<h1>${p.name}</h1>${p.description ? html`<p class="pre muted">${p.description}</p>` : ""}
        <div class="split">
          <div>
            <h2>Studies</h2>
            <div class="table"><table><tr><th>Study</th><th>Recordings</th></tr>
            ${d.studies.map((s: J) => html`<tr><td><a href="/p/${p.slug}/studies/${s.id}">${s.name}</a></td><td>${s.recordings}</td></tr>`)}
            </table></div>
            ${can(c, "editor") ? html`<details class="card" style="margin-top:.8rem"><summary>New study</summary>${opForm(c, "createStudy", `/p/${p.slug}`, html`${hidden("project", p.slug)}<label for="sn">Name</label><input id="sn" type="text" name="name" required maxlength="120"><label for="sd">Description</label><textarea id="sd" name="description"></textarea>`, "Add study")}</details>` : ""}
            <h2>Latest recordings</h2>
            ${mediaTable(p.slug, media.slice(0, 15))}
          </div>
          <div>
            <h2>Latest insights</h2>
            ${insights.length === 0 ? html`<p class="muted">No insights yet. Highlight what people said, then write an insight that cites it.</p>` : ""}
            <ul class="plain">${insights.slice(0, 10).map((i) => html`<li><a href="/p/${p.slug}/insights/${i.id}">${i.title}</a> ${badge(i.status)} <span class="muted small">${i.evidence.length} quotes</span></li>`)}</ul>
            ${
                can(c, "owner")
                    ? html`<h2>Project</h2><details class="card"><summary>Rename or delete</summary>
              ${opForm(c, "updateProject", `/p/${p.slug}`, html`${hidden("project", p.slug)}<label for="rn">Name</label><input id="rn" type="text" name="name" value="${p.name}" maxlength="120"><label for="rd">Description</label><textarea id="rd" name="description">${p.description}</textarea>`, "Save")}
              <p><a href="/p/${p.slug}/delete">Delete this project…</a></p></details>`
                    : ""
            }
          </div>
        </div>`,
        "overview",
    );
}

function mediaTable(slug: string, media: J[]) {
    if (media.length === 0) return html`<p class="muted">Nothing uploaded yet.</p>`;
    return html`<div class="table"><table><tr><th>Title</th><th>Participant</th><th>Recorded</th><th>Status</th></tr>
    ${media.map((m) => html`<tr><td><a href="/p/${slug}/media/${m.id}">${m.title}</a> <span class="muted small">${m.kind}${m.durationMs ? ` · ${clock(m.durationMs)}` : ""}</span></td><td>${m.participant?.name ?? ""}</td><td>${day(m.recordedAt ?? m.createdAt)}</td><td>${badge(m.status)}</td></tr>`)}
    </table></div>`;
}

export function studyPage(
    c: Chrome,
    slug: string,
    study: J,
    media: J[],
    participants: J[],
    maxMb: number,
    transcribing: boolean,
): string {
    return layout(
        study.name,
        c,
        html`<p class="small"><a href="/p/${slug}">← ${c.project?.name}</a></p><h1>${study.name}</h1>${study.description ? html`<p class="pre muted">${study.description}</p>` : ""}
        ${mediaTable(slug, media)}
        ${
            can(c, "editor")
                ? html`<h2>Upload</h2>
        <form class="card narrow" method="post" action="/p/${slug}/studies/${study.id}/upload" enctype="multipart/form-data">${csrfField(c)}
          <label for="ut">Title</label><input id="ut" type="text" name="title" maxlength="200" placeholder="Defaults to the file name">
          <label for="up">Participant</label><select id="up" name="participant"><option value="">None</option>${participants.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select>
          <label for="ur">Recorded on</label><input id="ur" type="date" name="recordedAt">
          <label for="uf">File</label><input id="uf" type="file" name="file" required accept="audio/*,video/*,.pdf,.docx,.txt,.md,.vtt,.srt">
          <p class="muted small">Audio, video, PDF, Word, plain text, WebVTT or SubRip; up to ${maxMb} MB. ${transcribing ? "Audio and video are transcribed automatically." : "Transcription is off on this server; caption files (.vtt, .srt) and text become transcripts at once."} Get consent before uploading a recording.</p>
          <button type="submit">Upload</button>
        </form>`
                : ""
        }`,
    );
}

function marked(text: string, ranges: [number, number][]): Html {
    if (ranges.length === 0) return html`${text}`;
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const r of sorted) {
        const last = merged.at(-1);
        if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
        else merged.push([r[0], r[1]]);
    }
    const parts: Html[] = [];
    let at = 0;
    for (const [a, b] of merged) {
        parts.push(html`${text.slice(at, a)}<mark>${text.slice(a, b)}</mark>`);
        at = b;
    }
    parts.push(html`${text.slice(at)}`);
    return html`${parts}`;
}

export function mediaPage(c: Chrome, slug: string, d: J, t: number | null): string {
    const m = d.media;
    const segs: J[] = d.segments;
    const order = new Map(segs.map((s, i) => [s.id, i]));
    const ranges = new Map<number, [number, number][]>();
    for (const h of d.highlights) {
        const a = order.get(h.startSegment) ?? 0;
        const b = order.get(h.endSegment) ?? a;
        for (let i = a; i <= b; i++) {
            const s = segs[i];
            const from = i === a ? h.startOffset : 0;
            const to = i === b ? h.endOffset : s.text.length;
            ranges.set(s.id, [...(ranges.get(s.id) ?? []), [from, to]]);
        }
    }
    const currentSeg =
        t === null
            ? null
            : (segs.findLast((s) => s.startMs !== null && s.startMs <= t * 1000) ?? null);
    const src = m.playbackUrl ? `${m.playbackUrl}${t !== null ? `#t=${t}` : ""}` : null;
    const player =
        src === null
            ? ""
            : m.kind === "video"
              ? html`<div class="player"><video controls preload="metadata" src="${src}"></video></div>`
              : m.kind === "audio"
                ? html`<div class="player"><audio controls preload="metadata" src="${src}"></audio></div>`
                : html`<p><a href="${m.playbackUrl}">Open the document</a></p>`;
    const editor = can(c, "editor");
    const options = segs.length <= 1500;
    return layout(
        m.title,
        c,
        html`<p class="small"><a href="/p/${slug}/studies/${m.study?.id}">← ${m.study?.name}</a></p>
        <h1>${m.title}</h1>
        <p class="muted small">${m.kind}${m.participant ? html` · <a href="/p/${slug}/participants">${m.participant.name}</a>` : ""}${m.recordedAt ? ` · recorded ${day(m.recordedAt)}` : ""}${m.durationMs ? ` · ${clock(m.durationMs)}` : ""} · ${badge(m.status)}${m.originalName ? ` · ${m.originalName} (${sizeOf(m.size)})` : ""}</p>
        ${m.status === "failed" ? html`<p class="error">Transcription failed: ${m.error}</p>` : ""}
        ${m.kind !== "document" && !m.hasFile ? html`<p class="muted small">The recording's file was deleted; its transcript is kept.</p>` : ""}
        ${m.status === "queued" || m.status === "transcribing" ? html`<p class="notice">Transcription is ${m.status === "queued" ? "waiting its turn" : "running"}. Reload in a while.</p>` : ""}
        <div class="split">
          <div>
            ${player}
            ${segs.length === 0 ? html`<p class="muted">No transcript yet.</p>` : ""}
            <div id="transcript" class="transcript">${segs.map((s) => {
                const sec = s.startMs === null ? null : Math.floor(s.startMs / 1000);
                return html`<p class="seg${currentSeg?.id === s.id ? " current" : ""}" id="s${s.id}">${sec === null ? html`<span class="ts">¶${s.index + 1}</span>` : html`<a class="ts" href="?t=${sec}#s${s.id}" data-t="${sec}">${clock(s.startMs)}</a>`}<span>${s.speaker ? html`<span class="sp">${s.speaker}</span>` : ""}<span class="t" data-seg="${s.id}">${marked(s.text, ranges.get(s.id) ?? [])}</span></span></p>`;
            })}</div>
          </div>
          <div class="stack">
            ${
                editor && segs.length > 0
                    ? html`<form id="highlight-form" class="card sticky" method="post" action="/do">${csrfField(c)}${hidden("_op", "createHighlight")}${hidden("_back", `/p/${slug}/media/${m.id}`)}${hidden("media", m.id)}
              <h3>New highlight</h3>
              <p class="muted small">Select words in the transcript, or pick where they start and type them.</p>
              <label for="hs">Starts at</label>
              ${
                  options
                      ? html`<select id="hs" name="startSegment">${segs.map((s) => html`<option value="${s.id}">${s.startMs === null ? `¶${s.index + 1}` : clock(s.startMs)} ${s.speaker ? `${s.speaker}: ` : ""}${s.text.slice(0, 50)}</option>`)}</select>`
                      : html`<input id="hs" type="number" name="startSegment" min="1" required>`
              }
              <input type="hidden" name="startOffset" value=""><input type="hidden" name="endSegment" value=""><input type="hidden" name="endOffset" value="">
              <label for="hq">Words</label><textarea id="hq" name="quote" required class="sel-preview"></textarea>
              <label for="ht">Tags</label><input id="ht" type="text" name="tags" placeholder="pricing, onboarding">
              <label for="hn">Note</label><input id="hn" type="text" name="note">
              <button type="submit">Highlight</button>
            </form>`
                    : ""
            }
            <h3>Highlights</h3>
            ${d.highlights.length === 0 ? html`<p class="muted small">None yet.</p>` : ""}
            ${d.highlights.map(
                (h: J) => html`<div class="card" id="h${h.id}"><blockquote>${h.quote}</blockquote>
                <p class="quote-meta">${h.startMs !== null ? html`<a href="?t=${Math.floor(h.startMs / 1000)}#h${h.id}" data-t="${Math.floor(h.startMs / 1000)}">${clock(h.startMs)}</a> · ` : ""}${tagList(slug, h.tags)}${h.note ? html` · ${h.note}` : ""}</p>
                ${
                    editor
                        ? html`<details><summary class="small">Tags, note, insight</summary>
                  ${opForm(c, "updateHighlight", `/p/${slug}/media/${m.id}#h${h.id}`, html`${hidden("highlight", h.id)}<label>Tags</label><input type="text" name="tags" value="${h.tags.join(", ")}"><label>Note</label><input type="text" name="note" value="${h.note}">`, "Save")}
                  <p class="small"><a href="/p/${slug}/insights/new?highlights=${h.id}">Cite in a new insight</a></p>
                  ${opForm(c, "deleteHighlight", `/p/${slug}/media/${m.id}`, hidden("highlight", h.id), "Delete highlight", "inline")}
                </details>`
                        : ""
                }</div>`,
            )}
            ${
                editor
                    ? html`<h3>Recording</h3><ul class="plain small">
              <li><a href="/p/${slug}/media/${m.id}/edit">Correct the transcript</a></li>
              ${m.kind !== "document" && m.hasFile && d.highlights.length === 0 ? html`<li>${opForm(c, "transcribeMedia", `/p/${slug}/media/${m.id}`, hidden("media", m.id), m.status === "stored" || m.status === "failed" ? "Transcribe" : "Transcribe again", "inline")}</li>` : ""}
              ${
                  m.kind !== "document" &&
                  m.hasFile &&
                  segs.length > 0 &&
                  m.status !== "queued" &&
                  m.status !== "transcribing"
                      ? html`<li><details><summary>Delete the file, keep the transcript…</summary>
                <p>The ${m.kind} file goes for good, from this server or its bucket. The transcript, highlights, notes and insights stay, with their times, but nothing can be played any more.</p>
                ${opForm(c, "deleteMediaFile", `/p/${slug}/media/${m.id}`, hidden("media", m.id), "Delete the file", "inline")}</details></li>`
                      : ""
              }
              <li><a href="/p/${slug}/media/${m.id}/delete">Delete this recording…</a></li></ul>`
                    : ""
            }
          </div>
        </div>`,
    );
}

export function editTranscriptPage(c: Chrome, slug: string, d: J): string {
    const m = d.media;
    const back = `/p/${slug}/media/${m.id}/edit`;
    const speakers = [...new Set((d.segments as J[]).map((s) => s.speaker).filter(Boolean))];
    return layout(
        `Correct ${m.title}`,
        c,
        html`<p class="small"><a href="/p/${slug}/media/${m.id}">← ${m.title}</a></p><h1>Correct the transcript</h1>
        <p class="muted">Highlights keep quoting the same words, with your corrections, and keep their seconds.</p>
        ${speakers.length > 0 ? html`<div class="card narrow">${opForm(c, "renameSpeaker", back, html`${hidden("media", m.id)}<div class="row"><div><label>Speaker</label><select name="from">${speakers.map((s) => html`<option>${s}</option>`)}</select></div><div><label>New name</label><input type="text" name="to" required maxlength="60"></div></div>`, "Rename everywhere")}</div>` : ""}
        <div class="stack" style="margin-top:1rem">${(d.segments as J[]).map(
            (s) =>
                html`<div class="card" id="s${s.id}">${opForm(c, "updateSegment", `${back}#s${s.id}`, html`${hidden("segment", s.id)}<div class="row"><div style="flex:0 0 6rem"><label>${s.startMs === null ? `¶${s.index + 1}` : clock(s.startMs)}</label><input type="text" name="speaker" value="${s.speaker}" aria-label="Speaker" maxlength="60"></div><div style="flex:1 1 30rem"><label>Words${s.edited ? " (corrected)" : ""}</label><textarea name="text" required>${s.text}</textarea></div></div>`, "Save")}</div>`,
        )}</div>`,
    );
}

/** What an erasure keeps that still names the participant, for the owner to check. */
function mentionList(m: J): Html | string {
    if (!m) return "";
    const items: [string, J[]][] = [
        ["Recordings (title, transcript, speakers or highlights)", m.recordings],
        ["Notes", m.notes],
        ["Insights", m.insights],
    ];
    if (items.every(([, list]) => list.length === 0))
        return html`<p>Nothing that stays mentions their name or email.</p>`;
    return html`<p>These stay, and mention their name, part of it or their email. Check them, and edit or delete what shouldn't remain:</p>
        <ul>${items
            .filter(([, list]) => list.length > 0)
            .map(
                ([label, list]) =>
                    html`<li>${label}: ${list.map((x: J, i: number) => html`${i ? "; " : ""}<a href="${x.link}">${x.title || `#${x.id}`}</a>`)}</li>`,
            )}</ul>`;
}

export function deletePreviewPage(
    c: Chrome,
    title: string,
    plan: J,
    op: string,
    params: Record<string, unknown>,
    back: string,
    done: string,
): string {
    return layout(
        title,
        c,
        html`<div class="narrow stack"><h1>${title}</h1>
        <div class="warning"><p>This can't be undone. These go for good, from this server and its search index:</p>
        <ul>
          <li>${plan.recordings} recording(s) and ${plan.files} stored file(s)</li>
          <li>${plan.segments} transcript segment(s), ${plan.highlights} highlight(s), ${plan.notes} note(s)</li>
          <li>${plan.insightsDeleted.length} insight(s) that would have no evidence left${plan.insightsDeleted.length ? html`: ${plan.insightsDeleted.map((i: J) => i.title).join("; ")}` : ""}</li>
          <li>${plan.shareLinksDeleted} share link(s) with nothing left to show, and ${plan.suggestionsDeleted} model suggestion(s)</li>
        </ul>
        ${plan.insightsLosingEvidence.length ? html`<p>These insights keep other evidence but lose some; check that their text doesn't repeat what was deleted: ${plan.insightsLosingEvidence.map((i: J) => i.title).join("; ")}.</p>` : ""}
        ${mentionList(plan.stillMentioned)}
        <p class="small">Backups made before now still hold this data. Delete or expire them too if this is an erasure request.</p></div>
        ${opForm(
            c,
            op,
            done,
            Object.entries(params).map(([k, v]) => hidden(k, v)),
            "Delete permanently",
            "",
        )}
        <p><a href="${back}">Cancel</a></p></div>`,
    );
}

// --- highlights, insights, tags, notes ------------------------------------------------------------------

function quoteCard(slug: string, h: J, extra: Html | string = "") {
    return html`<div class="card"><blockquote>${h.quote}</blockquote>
    <p class="quote-meta">${h.speaker ? `${h.speaker} · ` : ""}<a href="${h.link}">${h.media.title}${h.startMs !== null ? ` at ${clock(h.startMs)}` : ""}</a>${h.participant ? ` · ${h.participant.name}` : ""} ${tagList(slug, h.tags)}</p>${extra}</div>`;
}

export function highlightsPage(
    c: Chrome,
    slug: string,
    highlights: J[],
    tags: J,
    tag: string,
): string {
    const all = [...tags.groups.flatMap((g: J) => g.tags), ...tags.ungrouped];
    return layout(
        "Highlights",
        c,
        html`<h1>Highlights${tag ? html` tagged <span class="tag">${tag}</span>` : ""}</h1>
        <form method="get" class="row narrow"><div><label for="tf">Tag</label><select id="tf" name="tag"><option value="">Any</option>${all.map((t: J) => html`<option ${t.name === tag ? new Html("selected") : ""}>${t.name}</option>`)}</select></div><div><button type="submit" class="secondary">Filter</button></div></form>
        ${
            highlights.length > 0 && can(c, "editor")
                ? html`<p class="small"><a href="/p/${slug}/insights/new?highlights=${highlights
                      .slice(0, 20)
                      .map((h) => h.id)
                      .join(
                          ",",
                      )}">Write an insight from these</a> · <a href="/p/${slug}/shares?highlights=${highlights
                      .slice(0, 50)
                      .map((h) => h.id)
                      .join(",")}">Share these as a reel</a></p>`
                : ""
        }
        <div class="stack">${highlights.map((h) => quoteCard(slug, h))}</div>
        ${highlights.length === 0 ? html`<p class="muted">No highlights${tag ? " with this tag" : ""}.</p>` : ""}`,
        "highlights",
    );
}

export function insightsPage(c: Chrome, slug: string, insights: J[]): string {
    return layout(
        "Insights",
        c,
        html`<h1>Insights</h1>
        ${can(c, "editor") ? html`<p><a class="button" href="/p/${slug}/insights/new">New insight</a></p>` : ""}
        <div class="stack">${insights.map((i) => html`<div class="card"><h3><a href="/p/${slug}/insights/${i.id}">${i.title}</a> ${badge(i.status)}</h3><p class="muted small">${i.evidence.length} quote(s) · updated ${day(i.updatedAt)}</p></div>`)}</div>
        ${insights.length === 0 ? html`<p class="muted">No insights yet.</p>` : ""}`,
        "insights",
    );
}

export function insightPage(c: Chrome, slug: string, i: J): string {
    const back = `/p/${slug}/insights/${i.id}`;
    return layout(
        i.title,
        c,
        html`<p class="small"><a href="/p/${slug}/insights">← Insights</a></p><h1>${i.title} ${badge(i.status)}</h1>
        ${i.body ? html`<p class="pre">${i.body}</p>` : ""}
        <h2>Evidence</h2><div class="stack">${i.evidence.map((h: J) => quoteCard(slug, h))}</div>
        ${
            can(c, "editor")
                ? html`<h2>Edit</h2><div class="card">${opForm(
                      c,
                      "updateInsight",
                      back,
                      html`${hidden("insight", i.id)}
            <label for="it">Finding</label><input id="it" type="text" name="title" value="${i.title}" maxlength="200" required>
            <label for="ib">Detail</label><textarea id="ib" name="body">${i.body}</textarea>
            <label for="ih">Evidence (highlight IDs)</label><input id="ih" type="text" name="highlights" value="${i.evidence.map((h: J) => h.id).join(",")}" required>
            <label for="is">Status</label><select id="is" name="status"><option ${i.status === "draft" ? new Html("selected") : ""}>draft</option><option ${i.status === "published" ? new Html("selected") : ""}>published</option></select>`,
                      "Save",
                  )}</div>
            <p class="small"><a href="/p/${slug}/shares?insight=${i.id}">Share this insight…</a></p>
            ${opForm(c, "deleteInsight", `/p/${slug}/insights`, hidden("insight", i.id), "Delete insight", "inline")}`
                : ""
        }`,
        "insights",
    );
}

export function newInsightPage(
    c: Chrome,
    slug: string,
    highlights: J[],
    chosen: number[],
    error: string | null,
): string {
    return layout(
        "New insight",
        c,
        html`<h1>New insight</h1>${error ? html`<p class="error">${error}</p>` : ""}
        <form method="post" action="/do">${csrfField(c)}${hidden("_op", "createInsight")}${hidden("_back", `/p/${slug}/insights`)}${hidden("project", slug)}
          <div class="card narrow"><label for="nt">Finding</label><input id="nt" type="text" name="title" required maxlength="200">
          <label for="nb">Detail</label><textarea id="nb" name="body"></textarea>
          <p class="muted small">Tick at least one highlight below as evidence: an insight can't be saved without one.</p>
          <button type="submit">Save insight</button></div>
          <h2>Evidence</h2>
          <div class="stack">${highlights.map((h) => quoteCard(slug, h, html`<label class="check"><input type="checkbox" name="highlights" value="${h.id}" ${chosen.includes(h.id) ? new Html("checked") : ""}> Cite this</label>`))}</div>
        </form>`,
        "insights",
    );
}

export function tagsPage(c: Chrome, slug: string, tags: J): string {
    const back = `/p/${slug}/tags`;
    const row = (t: J) =>
        html`<li><a class="tag" href="/p/${slug}/highlights?tag=${encodeURIComponent(t.name)}">${t.name}</a> <span class="muted small">${t.highlights}</span>${can(c, "editor") ? html` <details class="inline"><summary class="small">edit</summary>${opForm(c, "updateTag", back, html`${hidden("tag", t.id)}<input type="text" name="name" value="${t.name}" aria-label="Name"><input type="text" name="group" value="${tags.groups.find((g: J) => g.tags.some((x: J) => x.id === t.id))?.name ?? ""}" aria-label="Group" placeholder="Group">`, "Save", "inline")}${opForm(c, "deleteTag", back, hidden("tag", t.id), "Delete", "inline")}</details>` : ""}</li>`;
    return layout(
        "Tags",
        c,
        html`<h1>Tags</h1><div class="grid">
        ${tags.groups.map((g: J) => html`<div class="card"><h3>${g.name}</h3><ul class="plain">${g.tags.map(row)}</ul>${can(c, "editor") ? opForm(c, "deleteTagGroup", back, hidden("group", g.id), "Delete group", "inline") : ""}</div>`)}
        <div class="card"><h3>Ungrouped</h3><ul class="plain">${tags.ungrouped.map(row)}</ul></div></div>
        ${
            can(c, "editor")
                ? html`<div class="grid" style="margin-top:1rem"><div class="card">${opForm(c, "createTag", back, html`${hidden("project", slug)}<label>New tag</label><input type="text" name="name" required maxlength="40"><label>Group</label><input type="text" name="group" maxlength="60">`, "Add tag")}</div>
        <div class="card">${opForm(c, "createTagGroup", back, html`${hidden("project", slug)}<label>New group</label><input type="text" name="name" required maxlength="60">`, "Add group")}</div></div>`
                : ""
        }`,
        "tags",
    );
}

export function notesPage(c: Chrome, slug: string, notes: J[]): string {
    const back = `/p/${slug}/notes`;
    return layout(
        "Notes",
        c,
        html`<h1>Notes</h1>
        ${can(c, "editor") ? html`<details class="card narrow"><summary>New note</summary>${opForm(c, "createNote", back, html`${hidden("project", slug)}<label>Title</label><input type="text" name="title" required maxlength="200"><label>Text</label><textarea name="body"></textarea>`, "Save note")}</details>` : ""}
        <div class="stack" style="margin-top:1rem">${notes.map(
            (
                n,
            ) => html`<div class="card" id="n${n.id}"><h3>${n.title}</h3><p class="pre">${n.body}</p><p class="muted small">${day(n.updatedAt)}${n.media ? html` · <a href="/p/${slug}/media/${n.media}">recording</a>` : ""}</p>
        ${can(c, "editor") ? html`<details><summary class="small">Edit</summary>${opForm(c, "updateNote", `${back}#n${n.id}`, html`${hidden("note", n.id)}<input type="text" name="title" value="${n.title}" aria-label="Title"><textarea name="body" aria-label="Text">${n.body}</textarea>`, "Save")}${opForm(c, "deleteNote", back, hidden("note", n.id), "Delete", "inline")}</details>` : ""}</div>`,
        )}</div>`,
        "notes",
    );
}

export function participantsPage(c: Chrome, slug: string, participants: J[]): string {
    const back = `/p/${slug}/participants`;
    return layout(
        "Participants",
        c,
        html`<h1>Participants</h1>
        <p class="muted small">Record consent in the notes. To honour a withdrawal or an erasure request, delete the participant: every recording of theirs goes with everything made from it.</p>
        <div class="table"><table><tr><th>Name</th><th>Email</th><th>Recordings</th><th>Notes</th><th></th></tr>
        ${participants.map((p) => html`<tr><td>${p.name}</td><td>${p.email ?? ""}</td><td><a href="/p/${slug}/highlights?participant=${p.id}">${p.recordings}</a></td><td class="pre small">${p.notes}</td><td>${can(c, "owner") ? html`<a href="/p/${slug}/participants/${p.id}/delete">Erase…</a>` : ""}</td></tr>`)}
        </table></div>
        ${can(c, "editor") ? html`<h2>Add a participant</h2><div class="card narrow">${opForm(c, "createParticipant", back, html`${hidden("project", slug)}<label>Name or pseudonym</label><input type="text" name="name" required maxlength="120"><label>Email</label><input type="email" name="email"><label>Notes</label><textarea name="notes" placeholder="Consent given on…"></textarea>`, "Add")}</div>` : ""}`,
        "participants",
    );
}

export function sharesPage(
    c: Chrome,
    slug: string,
    shares: J[],
    prefill: { insight: string; highlights: string },
): string {
    const back = `/p/${slug}/shares`;
    return layout(
        "Share links",
        c,
        html`<h1>Share links</h1>
        <p class="muted small">A read-only page for people outside the team: one insight with its quotes, or a reel of highlights. Each link expires and can be turned off at once.</p>
        <div class="table"><table><tr><th>Title</th><th>What</th><th>Names</th><th>Playback</th><th>Expires</th><th>Views</th><th></th></tr>
        ${shares.map((s) => html`<tr><td>${s.title}</td><td>${s.kind === "insight" ? html`<a href="/p/${slug}/insights/${s.insight}">insight</a>` : `${s.highlights} highlights`}</td><td>${s.redact ? "hidden" : "shown"}</td><td>${s.playback ? "yes" : "no"}</td><td>${s.active ? day(s.expiresAt) : badge(s.revokedAt ? "revoked" : "expired")}</td><td>${s.views}</td><td>${s.active ? opForm(c, "revokeShare", back, hidden("share", s.id), "Turn off", "inline") : ""}</td></tr>`)}
        </table></div>
        <h2>New link</h2>
        <div class="card narrow">${opForm(
            c,
            "createShare",
            back,
            html`${hidden("project", slug)}
          <label>Insight ID</label><input type="number" name="insight" value="${prefill.insight}" min="1">
          <label>Or highlight IDs, for a reel</label><input type="text" name="highlights" value="${prefill.highlights}" placeholder="4,9,12">
          <label>Title</label><input type="text" name="title" maxlength="200">
          <label>Days until it stops working</label><input type="number" name="days" value="14" min="1" max="365">
          <label class="check"><input type="checkbox" name="redact" value="true" checked> Hide participants' and speakers' names</label>
          <label class="check"><input type="checkbox" name="playback" value="true"> Let viewers play the recordings (voices and faces identify people, and the whole recording can be played, not only the clip)</label>`,
            "Create link",
        )}</div>`,
        "shares",
    );
}

export function shareCreatedPage(c: Chrome, slug: string, url: string): string {
    return layout(
        "Share link",
        c,
        html`<div class="narrow stack"><h1>Share link</h1><p>Copy it now: it is not shown again.</p><p><span class="key">${url}</span></p><p><a href="/p/${slug}/shares">Back to share links</a></p></div>`,
        "shares",
    );
}

export function membersPage(c: Chrome, slug: string, members: J[]): string {
    const back = `/p/${slug}/members`;
    const owner = can(c, "owner");
    return layout(
        "Members",
        c,
        html`<h1>Members</h1>
        <p class="muted small">Viewers read everything; editors also upload, transcribe, highlight, write insights and make share links; owners also manage members and erase participants.</p>
        <div class="table"><table><tr><th>Person</th><th>Role</th><th>Signs in with</th><th></th></tr>
        ${members.map((m) => html`<tr><td>${m.name ? `${m.name} · ` : ""}${m.email}</td><td>${owner ? opForm(c, "setMember", back, html`${hidden("project", slug)}${hidden("email", m.email)}<select name="role" aria-label="Role">${["owner", "editor", "viewer"].map((r) => html`<option ${r === m.role ? new Html("selected") : ""}>${r}</option>`)}</select>`, "Change", "inline") : m.role}</td><td>${m.signIn}</td><td>${owner ? opForm(c, "removeMember", back, html`${hidden("project", slug)}${hidden("user", m.userId)}`, "Remove", "inline") : ""}</td></tr>`)}
        </table></div>
        ${owner ? html`<h2>Add someone</h2><div class="card narrow">${opForm(c, "setMember", back, html`${hidden("project", slug)}<label>Email</label><input type="email" name="email" required><label>Name</label><input type="text" name="name"><label>Role</label><select name="role"><option>viewer</option><option>editor</option><option>owner</option></select><p class="muted small">People without an account get an email with a one-time sign-in link.</p>`, "Add")}</div>` : ""}`,
        "members",
    );
}

export function suggestionsPage(
    c: Chrome,
    slug: string,
    suggestions: J[],
    highlights: Map<number, J>,
    enabled: boolean,
): string {
    const back = `/p/${slug}/suggestions`;
    return layout(
        "Suggestions",
        c,
        html`<h1>Suggestions</h1>
        <p class="muted small">${enabled ? "Suggestions come from the model this server is set up with. Nothing is saved until you accept it." : "AI help is off on this server (set QUOTECASE_AI_URL and QUOTECASE_AI_MODEL)."}</p>
        ${
            enabled && can(c, "editor")
                ? html`<div class="grid"><div class="card">${opForm(c, "suggestTags", back, html`${hidden("project", slug)}<label>Suggest tags for a recording's highlights</label><input type="number" name="media" min="1" placeholder="Recording ID" required>`, "Suggest tags")}</div>
        <div class="card">${opForm(c, "draftInsight", back, html`${hidden("project", slug)}<label>Draft an insight from the highlights with tag</label><input type="text" name="tag" required>`, "Draft insight")}</div></div>`
                : ""
        }
        <div class="stack" style="margin-top:1rem">${suggestions.map((s) => {
            const actions = can(c, "editor")
                ? html`<div class="row">${opForm(c, "acceptSuggestion", back, hidden("suggestion", s.id), "Accept", "inline")}${opForm(c, "dismissSuggestion", back, hidden("suggestion", s.id), "Dismiss", "inline")}</div>`
                : "";
            if (s.kind === "tags") {
                const h = highlights.get(s.highlight);
                return html`<div class="card"><p class="small muted">Tags for</p>${h ? html`<blockquote>${h.quote}</blockquote>` : ""}<p>${s.tags.map((t: string) => html`<span class="tag">${t}</span>`)}${s.newTags.length ? html` <span class="muted small">(new: ${s.newTags.join(", ")})</span>` : ""}</p>${actions}</div>`;
            }
            return html`<div class="card"><p class="small muted">Drafted insight · ${s.model}</p><h3>${s.title}</h3>
            ${s.statements.map(
                (st: J) =>
                    html`<p>${st.text} ${st.highlights.map((id: number) => {
                        const h = highlights.get(id);
                        return h
                            ? html`<a class="tag" href="${h.link}" title="${h.quote}">“${h.quote.slice(0, 40)}…”</a>`
                            : "";
                    })}</p>`,
            )}
            ${can(c, "editor") ? html`<details><summary class="small">Edit, then accept</summary>${opForm(c, "acceptSuggestion", back, html`${hidden("suggestion", s.id)}<label>Finding</label><input type="text" name="title" value="${s.title}"><label>Detail</label><textarea name="body">${s.statements.map((st: J) => st.text).join("\n\n")}</textarea>`, "Accept with my edits")}</details>` : ""}${actions}</div>`;
        })}</div>
        ${suggestions.length === 0 ? html`<p class="muted">Nothing waiting.</p>` : ""}`,
        "suggestions",
    );
}

// --- search -------------------------------------------------------------------------------------------

function snippet(r: J): Html {
    const parts: Html[] = [];
    let at = 0;
    for (const [a, b] of r.marks as [number, number][]) {
        parts.push(html`${r.snippet.slice(at, a)}<mark>${r.snippet.slice(a, b)}</mark>`);
        at = b;
    }
    parts.push(html`${r.snippet.slice(at)}`);
    return html`${parts}`;
}

export function searchPage(
    c: Chrome,
    q: URLSearchParams,
    results: J[] | null,
    error: string | null,
    projects: J[],
): string {
    const v = (k: string) => q.get(k) ?? "";
    return layout(
        "Search",
        c,
        html`<h1>Search</h1>
        <form method="get" action="/search" class="card"><div class="row">
          <div style="flex:3 1 16rem"><label for="q">Words or "a phrase"</label><input id="q" type="search" name="q" value="${v("q")}" required></div>
          <div><label for="sp">Project</label><select id="sp" name="project"><option value="">All yours</option>${projects.map((p) => html`<option value="${p.slug}" ${p.slug === v("project") ? new Html("selected") : ""}>${p.name}</option>`)}</select></div>
          <div><label for="sk">Kind</label><select id="sk" name="kind"><option value="">All</option>${["transcript", "highlight", "insight", "note", "recording"].map((k) => html`<option ${k === v("kind") ? new Html("selected") : ""}>${k}</option>`)}</select></div>
          <div><label for="st">Tag</label><input id="st" type="text" name="tag" value="${v("tag")}"></div>
          <div><label for="sf">From</label><input id="sf" type="date" name="from" value="${v("from")}"></div>
          <div><label for="su">To</label><input id="su" type="date" name="to" value="${v("to")}"></div>
          ${v("participant") ? hidden("participant", v("participant")) : ""}
        </div><button type="submit">Search</button></form>
        ${error ? html`<p class="error">${error}</p>` : ""}
        ${results === null ? "" : results.length === 0 ? html`<p class="muted">Nothing found.</p>` : ""}
        <div class="stack" style="margin-top:1rem">${(results ?? []).map(
            (
                r,
            ) => html`<div class="card"><p class="small muted">${r.kind} · ${r.project}${r.media ? html` · ${r.media.title}` : ""}${r.startMs != null ? ` at ${clock(r.startMs)}` : ""}${r.speaker ? ` · ${r.speaker}` : ""}</p>
            <p>${r.title ? html`<strong>${r.title}</strong> · ` : ""}${snippet(r)}</p><p class="small"><a href="${r.link}">Open${r.startMs != null ? " at this second" : ""}</a></p></div>`,
        )}</div>`,
        "search",
    );
}

// --- accounts -------------------------------------------------------------------------------------------

export function accountPage(c: Chrome, me: J, tokens: J[]): string {
    return layout(
        "Account",
        c,
        html`<h1>Account</h1><p>${me.user.email}${me.user.name ? ` · ${me.user.name}` : ""} · signs in with ${me.user.signIn}</p>
        <h2>Password and authenticator app</h2>
        <div class="card narrow"><p class="small">${me.user.signIn === "email link" ? "Set a password and an authenticator app (TOTP). After that, email sign-in links stop working for you." : "Change your password and authenticator app."}</p>
        ${opForm(c, "beginTotp", "/account", "", "Start")}</div>
        <h2>API tokens</h2>
        <p class="muted small">For the quotecase CLI and the MCP server: <code>QUOTECASE_URL</code> and <code>QUOTECASE_TOKEN</code>. A token can do what you can do.</p>
        <div class="table"><table><tr><th>Label</th><th>Created</th><th>Last used</th><th></th></tr>
        ${tokens.map((t) => html`<tr><td>${t.label}</td><td>${day(t.createdAt)}</td><td>${day(t.lastUsedAt)}</td><td>${opForm(c, "revokeApiToken", "/account", hidden("token", t.id), "Revoke", "inline")}</td></tr>`)}
        </table></div>
        <div class="card narrow" style="margin-top:.8rem">${opForm(c, "createApiToken", "/account", html`<label>Label</label><input type="text" name="label" required maxlength="80" placeholder="Laptop CLI">`, "Create token")}</div>`,
        "account",
    );
}

export function totpPage(
    c: Chrome,
    secret: string,
    otpauth: string,
    error: string | null,
    hasPassword: boolean,
): string {
    return layout(
        "Authenticator",
        c,
        html`<div class="narrow stack"><h1>Password and authenticator app</h1>${error ? html`<p class="error">${error}</p>` : ""}
        <p>Add this secret to your authenticator app (or open the otpauth link on the device that has it):</p>
        <p><span class="key">${secret}</span></p><p class="small"><a href="${otpauth}">${otpauth}</a></p>
        <form method="post" action="/do" class="card">${csrfField(c)}${hidden("_op", "finishTotp")}${hidden("_back", "/account")}${hidden("_secret", secret)}${hidden("_otpauth", otpauth)}
          ${hasPassword ? html`<label>Current password</label><input type="password" name="currentPassword" autocomplete="current-password" required>` : ""}
          <label>New password (at least 12 characters)</label><input type="password" name="password" autocomplete="new-password" minlength="12" required>
          <label>Code from the app</label><input type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required>
          <button type="submit">Save</button></form></div>`,
        "account",
    );
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "API token",
        c,
        html`<div class="narrow stack"><h1>API token</h1><p>Copy it now: it is not shown again.</p><p><span class="key">${token}</span></p><p><a href="/account">Back</a></p></div>`,
        "account",
    );
}

export function adminPage(c: Chrome, users: J[]): string {
    return layout(
        "Admin",
        c,
        html`<h1>Accounts</h1><p class="small"><a href="/admin/audit">Audit log</a></p>
        <div class="table"><table><tr><th>Person</th><th>Signs in with</th><th>Admin</th><th>Status</th><th></th></tr>
        ${users.map(
            (
                u,
            ) => html`<tr><td>${u.name ? `${u.name} · ` : ""}${u.email}</td><td>${u.signIn}</td><td>${u.admin ? "yes" : ""}</td><td>${u.disabled ? "disabled" : "active"}</td>
        <td>${c.user?.email === u.email ? "" : opForm(c, "updateUser", "/admin", html`${hidden("user", u.id)}${hidden("disabled", u.disabled ? "false" : "true")}`, u.disabled ? "Enable" : "Disable", "inline")}</td></tr>`,
        )}
        </table></div>
        <h2>Invite someone</h2><div class="card narrow">${opForm(c, "createUser", "/admin", html`<label>Email</label><input type="email" name="email" required><label>Name</label><input type="text" name="name"><input type="hidden" name="admin" value="false"><label class="check"><input type="checkbox" name="admin" value="true"> Admin (creates projects, manages accounts)</label>`, "Invite")}</div>`,
        "admin",
    );
}

export function auditPage(c: Chrome, entries: J[]): string {
    return layout(
        "Audit log",
        c,
        html`<h1>Audit log</h1><div class="table"><table><tr><th>When</th><th>Who</th><th>What</th><th>Subject</th><th>Detail</th></tr>
        ${entries.map((e) => html`<tr><td class="small">${e.at.replace("T", " ").slice(0, 19)}</td><td>${e.actor}</td><td>${e.action}</td><td>${e.subject}</td><td class="small"><code>${e.detail}</code></td></tr>`)}
        </table></div>`,
        "admin",
    );
}

// --- what a share link shows ---------------------------------------------------------------------

export function sharedPage(name: string, v: SharedView): string {
    const clip = (h: SharedView["highlights"][number]) => {
        if (h.mediaUrl === null) return "";
        const src = `${h.mediaUrl}#t=${Math.floor((h.startMs ?? 0) / 1000)}${h.endMs !== null ? `,${Math.ceil(h.endMs / 1000)}` : ""}`;
        return h.kind === "video"
            ? html`<video controls preload="none" src="${src}"></video>`
            : html`<audio controls preload="none" src="${src}"></audio>`;
    };
    return `<!doctype html>${html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex, nofollow"><title>${v.title}</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main class="stack" style="max-width:48rem">
<p class="muted small">Shared from ${name}${v.redacted ? " · names hidden" : ""} · this link works until ${v.expiresAt.slice(0, 10)}</p>
<h1>${v.title}</h1>
${v.insight ? html`${v.insight.title !== v.title ? html`<h2>${v.insight.title}</h2>` : ""}${v.insight.body ? html`<p class="pre">${v.insight.body}</p>` : ""}<h2>What people said</h2>` : ""}
${v.highlights.map(
    (h) => html`<div class="card"><blockquote>${h.quote}</blockquote>
<p class="quote-meta">${h.speaker || h.participant || ""}${h.startMs !== null ? ` · ${h.recording} at ${clock(h.startMs)}` : ` · ${h.recording}`} ${h.tags.map((t) => html`<span class="tag">${t}</span>`)}</p>${clip(h)}</div>`,
)}
</main></body></html>`}`;
}
