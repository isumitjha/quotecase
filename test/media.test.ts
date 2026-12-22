import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { backup, restore } from "../src/backup.ts";
import { reapplyErasures } from "../src/core/media.ts";
import { Db } from "../src/db.ts";
import { type Answer, browser, OPERATOR, transcribed, wav, world, zip } from "./helpers.ts";

const files = (dir: string): string[] =>
    existsSync(dir)
        ? readdirSync(dir, { recursive: true, withFileTypes: true })
              .filter((e) => e.isFile())
              .map((e) => join(e.parentPath, e.name))
        : [];

describe("uploads", () => {
    it("stores a recording under a generated name, owner-readable only, and queues transcription", async () => {
        const w = world();
        const t = await w.project("onb");
        const name = "$(touch pwned); rm -rf ~ -oj --model=x.wav";
        const r = await w.upload(t.editor, t.study, wav(5000), name);
        expect(r.status).toBe(201);
        expect(r.data.media).toMatchObject({
            kind: "audio",
            mime: "audio/wav",
            size: 5000,
            status: "queued",
            originalName: name,
        });
        const stored = files(join(w.dir, "files"));
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatch(/files\/media\/\d+\/[A-Za-z0-9_-]{32}$/);
        expect(statSync(stored[0] as string).mode & 0o077).toBe(0);
        expect(files(join(w.dir, "tmp"))).toEqual([]);
        expect(r.data.media.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("refuses files over the limit, by declared length and while streaming, leaving nothing behind", async () => {
        const w = world({ maxUploadBytes: 10_000 });
        const t = await w.project("lim");
        const big = await w.upload(t.editor, t.study, wav(10_001), "big.wav");
        expect(big.status).toBe(413);
        // A body that lies about its length is stopped once it passes the limit.
        const chunks = (async function* () {
            for (let i = 0; i < 30; i++) yield wav(1000);
        })();
        const lying = await w.app.api.upload(
            t.editor,
            "ip",
            { study: String(t.study), name: "x.wav" },
            chunks,
            100,
        );
        expect(lying.status).toBe(413);
        expect(files(join(w.dir, "files"))).toEqual([]);
        expect(files(join(w.dir, "tmp"))).toEqual([]);
        expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM media")?.n).toBe(0);
    });

    it("identifies files by their bytes and refuses what isn't media or a document", async () => {
        const w = world();
        const t = await w.project("kind");
        const exe = Buffer.concat([
            Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0]),
            Buffer.alloc(100),
        ]);
        expect((await w.upload(t.editor, t.study, exe, "talk.mp3")).status).toBe(415);
        expect((await w.upload(t.editor, t.study, Buffer.alloc(0), "empty.wav")).status).toBe(400);
        const html = await w.upload(
            t.editor,
            t.study,
            Buffer.from("<script>alert(1)</script>"),
            "page.html",
        );
        expect(html.data.media).toMatchObject({ kind: "document", mime: "text/plain" });
        const vtt = Buffer.from(
            "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Ana>The export never finishes.\n\n00:00:04.000 --> 00:00:06.500\nBen: Same for me.\n",
        );
        const captions = await w.upload(t.editor, t.study, vtt, "zoom.vtt");
        expect(captions.data.media).toMatchObject({
            kind: "document",
            mime: "text/vtt",
            status: "transcribed",
            durationMs: 6500,
        });
        const d = await w.call(t.viewer, "getMedia", { media: captions.data.media.id });
        expect(d.segments).toEqual([
            expect.objectContaining({
                startMs: 1000,
                endMs: 4000,
                speaker: "Ana",
                text: "The export never finishes.",
            }),
            expect.objectContaining({
                startMs: 4000,
                endMs: 6500,
                speaker: "Ben",
                text: "Same for me.",
            }),
        ]);
    });

    it("makes a Word document's text a transcript, without deleted text or duplicates", async () => {
        const w = world();
        const t = await w.project("word");
        const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
        const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Interviewer: How do you export today?</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Ana: The CSV </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>export</w:t></w:r><w:del><w:r><w:delText> never</w:delText></w:r></w:del><w:r><w:t xml:space="preserve"> is slow &amp; I copy &lt;tables&gt; by hand&#8230;</w:t></w:r></w:p>
<w:p/>
<w:p><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:t>Notes on zorblatquux</w:t></w:r></w:p>
<mc:AlternateContent><mc:Choice Requires="wps"><w:p><w:r><w:t>In a text box</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>In a text box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
</w:body></w:document>`;
        const rels = (target: string) =>
            `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`;
        const docx = zip({
            "[Content_Types].xml": "<Types/>",
            "_rels/.rels": rels("word/document.xml"),
            "word/document.xml": xml,
        });
        const r = await w.upload(t.editor, t.study, docx, "Call notes.docx");
        expect(r.status).toBe(201);
        expect(r.data.media).toMatchObject({ kind: "document", status: "transcribed" });
        const d = await w.call(t.viewer, "getMedia", { media: r.data.media.id });
        expect(d.segments.map((s: Answer) => [s.speaker, s.text])).toEqual([
            ["Interviewer", "How do you export today?"],
            ["Ana", "The CSV export is slow & I copy <tables> by hand…"],
            ["", "Notes on zorblatquux"],
            ["", "In a text box"],
        ]);
        expect((await w.call(t.viewer, "search", { q: "zorblatquux" })).results).toHaveLength(1);
        await w.call(t.editor, "createHighlight", {
            media: r.data.media.id,
            startSegment: d.segments[1].id,
            quote: "export is slow",
        });
        // The main part is wherever the package's relationships say.
        const moved = zip({
            "_rels/.rels": rels("/word/main.xml"),
            "word/main.xml": xml.replace("zorblatquux", "quokkaberry"),
        });
        expect((await w.upload(t.editor, t.study, moved, "b.docx")).data.media.status).toBe(
            "transcribed",
        );
        expect((await w.call(t.viewer, "search", { q: "quokkaberry" })).results).toHaveLength(1);
        // Damaged or empty packages are refused and leave nothing behind.
        for (const bad of [
            Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(200)]),
            zip({ "word/other.xml": xml }),
        ]) {
            const refused = await w.upload(t.editor, t.study, bad, "bad.docx");
            expect(refused.status).toBe(400);
            expect(refused.data.error).toMatch(/^this Word document can't be read/);
        }
        expect(files(join(w.dir, "files"))).toHaveLength(2);
        expect(files(join(w.dir, "tmp"))).toEqual([]);
    });

    it("lets only editors and owners upload, and only into their own projects", async () => {
        const w = world();
        const a = await w.project("a");
        const b = await w.project("b");
        expect((await w.upload(a.viewer, a.study, wav(), "x.wav")).status).toBe(403);
        expect((await w.upload(a.outsider, a.study, wav(), "x.wav")).status).toBe(404);
        expect((await w.upload(a.editor, b.study, wav(), "x.wav")).status).toBe(404);
        const p = await w.call(b.editor, "createParticipant", { project: "b", name: "Bea" });
        expect(
            (
                await w.upload(a.editor, a.study, wav(), "x.wav", {
                    participant: String(p.participant.id),
                })
            ).status,
        ).toBe(400);
    });

    it("streams into an S3 bucket with a signed PUT and plays through a short presigned link", async () => {
        const requests: { method: string; url: string; headers: Headers; size: number }[] = [];
        const fetchFn = async (url: string | URL, init: RequestInit = {}) => {
            const body = init.body instanceof Blob ? init.body.size : 0;
            requests.push({
                method: init.method ?? "GET",
                url: String(url),
                headers: new Headers(init.headers),
                size: body,
            });
            return new Response(null, { status: init.method === "DELETE" ? 204 : 200 });
        };
        const w = world({ s3: true, fetch: fetchFn, engine: false });
        const t = await w.project("s3");
        const r = await w.upload(t.editor, t.study, wav(3000), "call.wav");
        expect(r.status).toBe(201);
        expect(files(join(w.dir, "files"))).toEqual([]);
        const put = requests.find((q) => q.method === "PUT");
        expect(put?.url).toMatch(
            /^https:\/\/s3\.example\.com\/rec\/media\/\d+\/[A-Za-z0-9_-]{32}$/,
        );
        expect(put?.size).toBe(3000);
        expect(put?.headers.get("authorization")).toMatch(
            /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
        );
        const url = new URL(r.data.media.playbackUrl);
        const res = await w.app.web.handle(
            new Request(url, {
                headers: {
                    authorization: `Bearer ${w.app.ctx.auth.createApiToken(t.ids.editor, "t").token}`,
                },
            }),
            "ip",
        );
        expect(res.status).toBe(302);
        const to = new URL(res.headers.get("location") as string);
        expect(to.origin).toBe("https://s3.example.com");
        expect(to.searchParams.get("X-Amz-Expires")).toBe("300");
        expect(to.searchParams.get("response-content-type")).toBe("audio/wav");
        expect(res.headers.get("content-security-policy")).toContain(
            "media-src 'self' https://s3.example.com",
        );
        await w.call(t.editor, "deleteMedia", { media: r.data.media.id });
        expect(requests.filter((q) => q.method === "DELETE")).toHaveLength(1);
        expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM file_removals")?.n).toBe(0);
    });
});

describe("signed playback links", () => {
    async function setup() {
        const w = world();
        const t = await w.project("play");
        const other = await w.project("other");
        const r = await w.upload(t.editor, t.study, wav(4000), "a.wav");
        const token = (id: number) => w.app.ctx.auth.createApiToken(id, "t").token;
        const fetchAs = (url: string, who: number | null, headers: Record<string, string> = {}) =>
            w.app.web.handle(
                new Request(url, {
                    headers: {
                        ...(who === null ? {} : { authorization: `Bearer ${token(who)}` }),
                        ...headers,
                    },
                }),
                "ip",
            );
        return { w, t, other, id: r.data.media.id as number, fetchAs };
    }

    it("serves the file with byte ranges to the member the link was made for", async () => {
        const { w, t, id, fetchAs } = await setup();
        const d = await w.call(t.viewer, "getMedia", { media: id });
        const res = await fetchAs(d.media.playbackUrl, t.ids.viewer, { range: "bytes=0-99" });
        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe("bytes 0-99/4000");
        expect(res.headers.get("content-type")).toBe("audio/wav");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect((await res.arrayBuffer()).byteLength).toBe(100);
        const all = await fetchAs(d.media.playbackUrl, t.ids.viewer);
        expect(all.status).toBe(200);
        expect(
            Buffer.from(await all.arrayBuffer())
                .subarray(0, 4)
                .toString(),
        ).toBe("RIFF");
        expect(
            (await fetchAs(d.media.playbackUrl, t.ids.viewer, { range: "bytes=5000-" })).status,
        ).toBe(416);
    });

    it("serves documents as downloads, never inline", async () => {
        const { w, t, fetchAs } = await setup();
        const doc = await w.upload(
            t.editor,
            t.study,
            Buffer.from("<html><script>alert(1)</script>"),
            "notes.html",
        );
        const url = (await w.call(t.viewer, "getMedia", { media: doc.data.media.id })).media
            .playbackUrl;
        const res = await fetchAs(url, t.ids.viewer);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/plain");
        expect(res.headers.get("content-disposition")).toMatch(
            /^attachment; filename="notes.html"/,
        );
    });

    it("refuses other people, signed-out requests, tampering, expiry and removed members", async () => {
        const { w, t, other, id, fetchAs } = await setup();
        const url = (await w.call(t.viewer, "getMedia", { media: id })).media.playbackUrl as string;
        expect((await fetchAs(url, null)).status).toBe(401);
        expect((await fetchAs(url, t.ids.editor)).status).toBe(403);
        expect((await fetchAs(url, other.ids.owner)).status).toBe(403);
        expect(
            (await fetchAs(url.replace(`/media/${id}/`, `/media/${id + 1}/`), t.ids.viewer)).status,
        ).toBe(403);
        const forged = new URL(url);
        forged.searchParams.set("e", String(Number(forged.searchParams.get("e")) + 3600));
        expect((await fetchAs(forged.href, t.ids.viewer)).status).toBe(403);
        // An outsider can't get a link at all.
        await w.call(other.owner, "getMedia", { media: id }, 404);
        w.clock.t += 61 * 60_000;
        expect((await fetchAs(url, t.ids.viewer)).status).toBe(410);
        w.clock.t -= 61 * 60_000;
        await w.call(t.owner, "removeMember", { project: "play", user: t.ids.viewer });
        expect((await fetchAs(url, t.ids.viewer)).status).toBe(404);
    });
});

describe("deletion", () => {
    it("removes the file, transcript, highlights, notes, jobs, insights left without evidence and every search entry", async () => {
        const w = world();
        const t = await w.project("gdpr");
        w.engine.segments = [
            {
                startMs: 0,
                endMs: 5000,
                speaker: "Ana",
                text: "My employer zorblatquux makes onboarding painful.",
            },
            { startMs: 5000, endMs: 9000, speaker: "Ana", text: "Call me on the main line." },
        ];
        const keep = await transcribed(w, t.editor, t.study);
        w.engine.segments = [
            { startMs: 0, endMs: 3000, speaker: "Bo", text: "Onboarding was fine for me." },
        ];
        const other = await transcribed(w, t.editor, t.study);
        void other;
        const m = keep;
        const seg = m.segments[0].id;
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: seg,
            quote: "zorblatquux makes onboarding painful",
            tags: "onboarding",
        });
        const h2 = await w.call(t.editor, "createHighlight", {
            media: other.media.id,
            startSegment: other.segments[0].id,
            quote: "Onboarding was fine",
        });
        const lonely = await w.call(t.editor, "createInsight", {
            project: "gdpr",
            title: "zorblatquux hurts",
            highlights: String(h.highlight.id),
        });
        const mixed = await w.call(t.editor, "createInsight", {
            project: "gdpr",
            title: "Onboarding is mixed",
            highlights: `${h.highlight.id},${h2.highlight.id}`,
        });
        await w.call(t.editor, "createNote", {
            project: "gdpr",
            media: m.media.id,
            title: "Call notes",
            body: "zorblatquux again",
        });
        await w.call(t.editor, "createShare", {
            project: "gdpr",
            highlights: String(h.highlight.id),
        });
        expect(
            (await w.call(t.viewer, "search", { q: "zorblatquux" })).results.length,
        ).toBeGreaterThan(0);

        const preview = await w.call(t.editor, "deleteMedia", { media: m.media.id, dryRun: true });
        expect(preview.result.deleted).toMatchObject({
            recordings: 1,
            files: 1,
            segments: 2,
            highlights: 1,
            notes: 1,
            insightsDeleted: [{ id: lonely.insight.id, title: "zorblatquux hurts" }],
            insightsLosingEvidence: [
                { id: mixed.insight.id, title: "Onboarding is mixed", citationsLeft: 1 },
            ],
            shareLinksDeleted: 1,
        });
        expect(
            (await w.call(t.viewer, "search", { q: "zorblatquux" })).results.length,
        ).toBeGreaterThan(0);

        await w.call(t.editor, "deleteMedia", { media: m.media.id });
        expect(files(join(w.dir, "files"))).toHaveLength(1);
        expect((await w.call(t.viewer, "search", { q: "zorblatquux" })).results).toEqual([]);
        expect(
            (
                await w.call(t.viewer, "getInsight", { insight: mixed.insight.id })
            ).insight.evidence.map((e: { id: number }) => e.id),
        ).toEqual([h2.highlight.id]);
        await w.call(t.viewer, "getInsight", { insight: lonely.insight.id }, 404);
        for (const table of [
            "segments",
            "highlights",
            "notes",
            "jobs",
            "shares",
            "share_items",
            "suggestions",
            "file_removals",
        ]) {
            const leftover = w.app.db
                .all(`SELECT * FROM ${table}`)
                .filter(
                    (r) =>
                        JSON.stringify(r).includes("zorblatquux") ||
                        (table === "jobs" && (r as { media_id: number }).media_id === m.media.id),
                );
            expect(leftover, table).toEqual([]);
        }
        // Not even in the database file's free pages or the search index's segments.
        w.app.db.checkpoint();
        expect(readFileSync(join(w.dir, "quotecase.db")).includes("zorblatquux")).toBe(false);
        expect(statSync(join(w.dir, "quotecase.db-wal")).size).toBe(0);
        // The audit log says what happened without repeating any of it.
        const audit = w.app.db.all<{ action: string; detail: string; subject: string }>(
            "SELECT * FROM audit WHERE action = 'media.delete'",
        );
        expect(audit).toHaveLength(1);
        expect(JSON.stringify(audit)).not.toMatch(/zorblatquux|interview|Ana/);
    });

    it("erases a participant everywhere, and erases again after restoring an older backup", async () => {
        const w = world();
        const t = await w.project("erase");
        const gone = await w.project("gone");
        const ana = await w.call(t.editor, "createParticipant", {
            project: "erase",
            name: "Ana Lima",
            email: "ana@example.org",
        });
        const bo = await w.call(t.editor, "createParticipant", { project: "erase", name: "Bo" });
        w.engine.segments = [
            { startMs: 0, endMs: 2000, speaker: "Ana", text: "quokkaberry is what I call it." },
        ];
        await transcribed(w, t.editor, t.study, { participant: String(ana.participant.id) });
        await transcribed(w, t.editor, t.study, { participant: String(ana.participant.id) });
        w.engine.segments = [
            { startMs: 0, endMs: 2000, speaker: "Bo", text: "I keep my data here." },
        ];
        const kept = await transcribed(w, t.editor, t.study, {
            participant: String(bo.participant.id),
        });
        await transcribed(w, gone.editor, gone.study);
        const older = join(w.dir, "older.db");
        backup(w.app.db, older);

        await w.call(t.editor, "deleteParticipant", { participant: ana.participant.id }, 403);
        const r = await w.call(t.owner, "deleteParticipant", { participant: ana.participant.id });
        expect(r.deleted.recordings).toBe(2);
        await w.call(gone.owner, "deleteProject", { project: "gone" });
        expect(w.app.db.all("SELECT name FROM participants")).toEqual([{ name: "Bo" }]);
        expect((await w.call(t.owner, "search", { q: "quokkaberry" })).results).toEqual([]);
        expect(files(join(w.dir, "files"))).toHaveLength(1);
        expect(readFileSync(join(w.dir, "erasures.jsonl"), "utf8")).not.toMatch(
            /Ana|quokkaberry|gone/,
        );

        // Restore the backup made before the erasure: it brings everything back...
        const dbPath = join(w.dir, "quotecase.db");
        w.app.db.close();
        restore(dbPath, older, w.clock.t, (path) => new Db(path));
        const app = openApp({
            dbPath,
            baseUrl: "https://research.example.com",
            settings: {
                filesDir: join(w.dir, "files"),
                tmpDir: join(w.dir, "tmp"),
                erasureLog: join(w.dir, "erasures.jsonl"),
            },
            now: () => w.clock.t,
        });
        expect(app.db.all("SELECT name FROM participants ORDER BY name")).toEqual([
            { name: "Ana Lima" },
            { name: "Bo" },
        ]);
        expect(app.db.get("SELECT 1 FROM projects WHERE slug = 'gone'")).toBeDefined();
        // ...until the erasures are applied again, which leaves everything else alone.
        expect(await reapplyErasures(app.ctx)).toEqual({
            projects: 1,
            participants: 1,
            recordings: 3,
            files: 0,
        });
        expect(app.db.all("SELECT name FROM participants")).toEqual([{ name: "Bo" }]);
        expect(app.db.all("SELECT slug FROM projects")).toEqual([{ slug: "erase" }]);
        expect(app.db.all("SELECT id FROM media")).toEqual([{ id: kept.media.id }]);
        expect(app.db.get("SELECT 1 FROM search WHERE search MATCH 'quokkaberry'")).toBeUndefined();
        expect(await reapplyErasures(app.ctx)).toEqual({
            projects: 0,
            participants: 0,
            recordings: 0,
            files: 0,
        });
        app.db.close();
    });
});

describe("erasing a participant", () => {
    it("lists what stays but still names them, without touching it", async () => {
        // Accents and case are ignored: "Lima" in a note and "ANA LÎMA" as a speaker both count.
        const w = world();
        const t = await w.project("names");
        const ana = await w.call(t.editor, "createParticipant", {
            project: "names",
            name: "Ana Lîma",
            email: "ana@example.org",
        });
        const bo = await w.call(t.editor, "createParticipant", { project: "names", name: "Bo" });
        const record = async (who: number, title: string, lines: [string, string][]) => {
            w.engine.segments = lines.map(([speaker, text], i) => ({
                startMs: i * 1000,
                endMs: i * 1000 + 1000,
                speaker,
                text,
            }));
            return transcribed(w, t.editor, t.study, { participant: String(who), title });
        };
        const own = await record(ana.participant.id, "Interview 1", [
            ["Ana", "quokkaberry is my word."],
        ]);
        const group = await record(bo.participant.id, "Group call", [
            ["ANA LÎMA", "I joined this one too."],
            ["Bo", "Same here."],
        ]);
        const later = await record(bo.participant.id, "Follow-up", [["Bo", "Exports are slow."]]);
        const clean = await record(bo.participant.id, "Clean", [["Bo", "Nothing about anyone."]]);
        const highlight = async (m: Answer, note = "") =>
            (
                await w.call(t.editor, "createHighlight", {
                    media: m.media.id,
                    startSegment: m.segments[0].id,
                    quote: m.segments[0].text,
                    note,
                })
            ).highlight.id;
        const hOwn = await highlight(own);
        const hLater = await highlight(later, "Ana disagreed");
        const hClean = await highlight(clean);
        await w.call(t.editor, "createInsight", {
            project: "names",
            title: "Ana is unhappy",
            highlights: String(hOwn),
        });
        const kept = await w.call(t.editor, "createInsight", {
            project: "names",
            title: "Ana Lima wants faster exports",
            highlights: `${hOwn},${hLater}`,
        });
        await w.call(t.editor, "createInsight", {
            project: "names",
            title: "Nobody",
            highlights: String(hClean),
        });
        const note = await w.call(t.editor, "createNote", {
            project: "names",
            title: "Recruiting",
            body: "Ask Lima about pricing; write to ana@example.org.",
        });
        await w.call(t.editor, "createNote", {
            project: "names",
            title: "Other",
            body: "Nothing.",
        });

        const link = (path: string) => `https://research.example.com/p/names/${path}`;
        const expected = {
            recordings: [
                { id: group.media.id, title: "Group call", link: link(`media/${group.media.id}`) },
                { id: later.media.id, title: "Follow-up", link: link(`media/${later.media.id}`) },
            ],
            notes: [
                { id: note.note.id, title: "Recruiting", link: link(`notes#n${note.note.id}`) },
            ],
            insights: [
                {
                    id: kept.insight.id,
                    title: "Ana Lima wants faster exports",
                    link: link(`insights/${kept.insight.id}`),
                },
            ],
        };
        const dry = await w.call(t.owner, "deleteParticipant", {
            participant: ana.participant.id,
            dryRun: true,
        });
        expect(dry.result.deleted.stillMentioned).toEqual(expected);
        const page = browser(w, t.ids.owner);
        const html = await (
            await page.get(`/p/names/participants/${ana.participant.id}/delete`)
        ).text();
        expect(html).toContain("These stay, and mention their name, part of it or their email.");
        expect(html).toContain(`<a href="${link(`media/${group.media.id}`)}">Group call</a>`);

        const r = await w.call(t.owner, "deleteParticipant", { participant: ana.participant.id });
        expect(r.deleted.stillMentioned).toEqual(expected);
        // Listed, not changed: the owner decides.
        expect((await w.call(t.viewer, "listNotes", { project: "names" })).notes).toHaveLength(2);
        expect(
            JSON.stringify(
                w.app.db.all(
                    "SELECT detail, subject FROM audit WHERE action = 'participant.erase'",
                ),
            ),
        ).not.toMatch(/Lima|Group call|Recruiting/);
        // With nothing left that names them, the page says so.
        const empty = await w.call(t.owner, "deleteParticipant", {
            participant: bo.participant.id,
            dryRun: true,
        });
        expect(empty.result.deleted.stillMentioned).toEqual({
            recordings: [],
            notes: [],
            insights: [],
        });
    });
});

describe("deleting only the file", () => {
    it("keeps the transcript, highlights and insights, and deletes the file again after a restore", async () => {
        const w = world();
        const t = await w.project("keep");
        const m = await transcribed(w, t.editor, t.study);
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: m.segments[1].id,
            quote: "the CSV export is so slow",
        });
        const insight = await w.call(t.editor, "createInsight", {
            project: "keep",
            title: "Exports are slow",
            highlights: String(h.highlight.id),
        });
        const share = await w.call(t.editor, "createShare", {
            project: "keep",
            highlights: String(h.highlight.id),
            playback: true,
        });
        const visit = async (url: string) =>
            (await w.app.web.handle(new Request(url), "198.51.100.7")).text();
        expect(await visit(share.url)).toContain("/media/");
        const older = join(w.dir, "older.db");
        backup(w.app.db, older);

        const page = browser(w, t.ids.editor);
        const path = `/p/keep/media/${m.media.id}`;
        expect(await (await page.get(path)).text()).toContain(
            "Delete the file, keep the transcript",
        );
        await w.call(t.viewer, "deleteMediaFile", { media: m.media.id }, 403);
        const dry = await w.call(t.editor, "deleteMediaFile", { media: m.media.id, dryRun: true });
        expect(dry.result.media.hasFile).toBe(false);
        expect(files(join(w.dir, "files"))).toHaveLength(1);

        const done = await page.post("/do", {
            _op: "deleteMediaFile",
            _back: path,
            media: String(m.media.id),
        });
        expect(done.status).toBe(303);
        const html = await (await page.get(path)).text();
        expect(html).toContain("The recording's file was deleted; its transcript is kept.");
        expect(html).not.toContain("<audio");
        const r = await w.call(t.viewer, "getMedia", { media: m.media.id });
        expect(r.media).toMatchObject({
            hasFile: false,
            playbackUrl: null,
            size: null,
            sha256: null,
            status: "transcribed",
        });
        expect(files(join(w.dir, "files"))).toEqual([]);
        expect(w.app.db.all("SELECT * FROM file_removals")).toEqual([]);
        const after = await w.call(t.viewer, "getMedia", { media: m.media.id });
        expect(after.segments).toHaveLength(3);
        expect(after.highlights.map((x: { startMs: number }) => x.startMs)).toEqual([
            h.highlight.startMs,
        ]);
        expect(
            (await w.call(t.viewer, "getInsight", { insight: insight.insight.id })).insight
                .evidence,
        ).toHaveLength(1);
        expect((await w.call(t.viewer, "search", { q: "spreadsheet" })).results).toHaveLength(1);
        // Share links still show the quote, with nothing to play.
        const shared = await visit(share.url);
        expect(shared).toContain("the CSV export is so slow");
        expect(shared).not.toContain("/media/");
        await w.call(t.editor, "deleteMediaFile", { media: m.media.id }, 409);
        const again = await w.call(t.editor, "transcribeMedia", { media: m.media.id }, 409);
        expect(again.error).toContain("file was deleted");
        expect(
            w.app.db.all("SELECT action FROM audit WHERE action = 'media.delete_file'"),
        ).toHaveLength(1);
        const log = readFileSync(join(w.dir, "erasures.jsonl"), "utf8");
        expect(JSON.parse(log)).toMatchObject({ kind: "file", id: m.media.id });

        // A backup from before brings the file's location back, until the deletion is reapplied.
        const dbPath = join(w.dir, "quotecase.db");
        w.app.db.close();
        restore(dbPath, older, w.clock.t, (path) => new Db(path));
        const app = openApp({
            dbPath,
            baseUrl: "https://research.example.com",
            settings: {
                filesDir: join(w.dir, "files"),
                tmpDir: join(w.dir, "tmp"),
                erasureLog: join(w.dir, "erasures.jsonl"),
            },
            now: () => w.clock.t,
        });
        const where = () =>
            app.db.get<{ location: string | null }>("SELECT location FROM media WHERE id = $id", {
                id: m.media.id,
            })?.location;
        expect(where()).not.toBeNull();
        expect(await reapplyErasures(app.ctx)).toEqual({
            projects: 0,
            participants: 0,
            recordings: 0,
            files: 1,
        });
        expect(where()).toBeNull();
        expect(
            app.db.all("SELECT id FROM segments WHERE media_id = $m", { m: m.media.id }),
        ).toHaveLength(3);
        expect(app.db.all("SELECT * FROM file_removals")).toEqual([]);
        expect((await reapplyErasures(app.ctx)).files).toBe(0);
        app.db.close();
    });

    it("refuses while transcribing, and when there is no transcript to keep", async () => {
        const w = world();
        const t = await w.project("refuse");
        const pdf = await w.upload(t.editor, t.study, Buffer.from("%PDF-1.7\n%..."), "a.pdf");
        const none = await w.call(t.editor, "deleteMediaFile", { media: pdf.data.media.id }, 409);
        expect(none.error).toContain("delete the recording instead");
        w.engine.hold = true;
        const r = await w.upload(t.editor, t.study, wav(), "call.wav");
        const busy = await w.call(t.editor, "deleteMediaFile", { media: r.data.media.id }, 409);
        expect(busy.error).toContain("being transcribed");
        while (w.engine.inputs.length === 0) await new Promise((r) => setTimeout(r, 5));
        w.engine.release();
        await w.app.worker.idle();
        await w.call(t.editor, "deleteMediaFile", { media: r.data.media.id });
        expect(files(join(w.dir, "files"))).toHaveLength(1);
    });
});

describe("operator", () => {
    it("can delete as the CLI on the server", async () => {
        const w = world();
        const t = await w.project("op");
        const r = await w.upload(t.editor, t.study, wav(), "x.wav");
        await w.call(OPERATOR, "deleteMedia", { media: r.data.media.id });
        expect(files(join(w.dir, "files"))).toEqual([]);
    });
});
