import { describe, expect, it } from "vitest";
import { Redactor } from "../src/core/shares.ts";
import { BASE, browser, transcribed, world } from "./helpers.ts";

async function setup() {
    const w = world();
    const t = await w.project("sh");
    const ana = (
        await w.call(t.editor, "createParticipant", {
            project: "sh",
            name: "Ana Lima",
            email: "ana.lima@example.org",
        })
    ).participant.id;
    w.engine.segments = [
        {
            startMs: 0,
            endMs: 4000,
            speaker: "Interviewer",
            text: "Thanks Ana, tell me about exports.",
        },
        {
            startMs: 4000,
            endMs: 12000,
            speaker: "Ana Lima",
            text: "As Ana Lima from Lima I say the export is slow; email ana.lima@example.org.",
        },
    ];
    const m = await transcribed(w, t.editor, t.study, {
        participant: String(ana),
        title: "Interview with Ana Lima",
    });
    const h = (
        await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: m.segments[1].id,
            quote: "As Ana Lima from Lima I say the export is slow",
            tags: "export",
        })
    ).highlight;
    const other = await transcribed(w, t.editor, t.study, { title: "Second call" });
    const i = (
        await w.call(t.editor, "createInsight", {
            project: "sh",
            title: "Ana Lima hates exports",
            body: "Ana said so twice.",
            highlights: String(h.id),
        })
    ).insight;
    const visit = (url: string) => w.app.web.handle(new Request(url), "198.51.100.7");
    return { w, t, m, h, i, other, visit };
}

describe("share links", () => {
    it("show one insight with its quotes to anyone with the link, until it expires", async () => {
        const { w, t, i, visit } = await setup();
        const s = await w.call(t.editor, "createShare", { project: "sh", insight: i.id, days: 2 });
        expect(s.url).toMatch(/^https:\/\/research\.example\.com\/s\/[\w-]{43}$/);
        expect(JSON.stringify(w.app.db.all("SELECT * FROM shares"))).not.toContain(
            s.url.split("/s/")[1],
        );
        const res = await visit(s.url);
        expect(res.status).toBe(200);
        expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
        const body = await res.text();
        expect(body).toContain("Ana Lima hates exports");
        expect(body).toContain("As Ana Lima from Lima I say the export is slow");
        expect(body).not.toContain("<audio");
        expect((await w.call(t.viewer, "listShares", { project: "sh" }, 403)).error).toBeDefined();
        expect((await w.call(t.editor, "listShares", { project: "sh" })).shares[0]).toMatchObject({
            views: 1,
            active: true,
            kind: "insight",
        });
        w.clock.t += 2 * 86_400_000;
        expect((await visit(s.url)).status).toBe(410);
    });

    it("stop working the moment they are revoked, and only editors make them", async () => {
        const { w, t, h, i, visit } = await setup();
        const other = await w.project("other");
        await w.call(t.viewer, "createShare", { project: "sh", insight: i.id }, 403);
        await w.call(t.outsider, "createShare", { project: "sh", insight: i.id }, 404);
        await w.call(
            other.editor,
            "createShare",
            { project: "other", highlights: String(h.id) },
            400,
        );
        await w.call(other.editor, "createShare", { project: "other", insight: i.id }, 404);
        await w.call(t.editor, "createShare", { project: "sh" }, 400);
        const s = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
            title: "Export pain",
        });
        expect((await visit(s.url)).status).toBe(200);
        await w.call(other.owner, "revokeShare", { share: s.share.id }, 404);
        await w.call(t.editor, "revokeShare", { share: s.share.id });
        expect((await visit(s.url)).status).toBe(410);
        expect((await visit(`${BASE}/s/not-a-real-token-but-long-enough-0123456789`)).status).toBe(
            410,
        );
    });

    it("hide participants' names, emails, speakers and recording titles when asked", async () => {
        const { w, t, i, visit } = await setup();
        const s = await w.call(t.editor, "createShare", {
            project: "sh",
            insight: i.id,
            redact: true,
            title: "Findings about Ana",
        });
        const body = await (await visit(s.url)).text();
        expect(body).not.toMatch(/Ana|Lima|ana\.lima|Interview with/i);
        expect(body).toContain("Participant 1 hates exports");
        expect(body).toContain("As Participant 1 from Participant 1 I say the export is slow");
        expect(body).toContain("Recording 1");
        const plain = new Redactor(
            [{ name: "Jo", email: null }],
            ["Speaker 1", "Interviewer", "Max Mustermann"],
        );
        expect(plain.text("Jo and Joanna met Max.")).toBe(
            "Participant 1 and Joanna met Speaker A.",
        );
        expect(plain.speaker("Interviewer")).toBe("Interviewer");
    });

    it("hide the names of everyone who speaks in a shared recording, first names too", async () => {
        const { w, t, visit } = await setup();
        const vtt =
            "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Ana>I asked Carla and Diaz agreed with her.\n\n00:00:04.000 --> 00:00:07.000\n<v Carla Diaz>Yes, the export is slow.\n";
        const up = await w.upload(t.editor, t.study, Buffer.from(vtt), "call.vtt");
        const d = await w.call(t.viewer, "getMedia", { media: up.data.media.id });
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: d.media.id,
                startSegment: d.segments[0].id,
                quote: "I asked Carla and Diaz agreed",
            })
        ).highlight;
        const s = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
            redact: true,
        });
        const body = await (await visit(s.url)).text();
        expect(body).not.toMatch(/Carla|Diaz|Ana/);
        expect(body).toMatch(/I asked Speaker [AB] and Speaker [AB] agreed/);
    });

    it("play recordings only when allowed, and only the recordings the link shows", async () => {
        const { w, t, h, m, other, visit } = await setup();
        const plain = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
        });
        expect(await (await visit(plain.url)).text()).not.toContain("/media/");
        const s = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
            playback: true,
        });
        const body = await (await visit(s.url)).text();
        const src = /src="([^"]+)"/.exec(body.slice(body.indexOf("<audio")))?.[1] as string;
        expect(src).toContain(`/media/${m.media.id}?`);
        expect(
            src.endsWith(`#t=${Math.floor(h.startMs / 1000)},${Math.ceil(h.endMs / 1000)}`),
        ).toBe(true);
        const url = `${BASE}${src.split("#")[0]?.replaceAll("&amp;", "&")}`;
        const res = await w.app.web.handle(
            new Request(url, { headers: { range: "bytes=0-9" } }),
            "ip",
        );
        expect(res.status).toBe(206);
        expect(res.headers.get("content-disposition")).toBe(
            `inline; filename="recording-${m.media.id}"; filename*=UTF-8''recording-${m.media.id}`,
        );
        // Another recording of the same project is not reachable through this link.
        expect(
            (await visit(url.replace(`/media/${m.media.id}?`, `/media/${other.media.id}?`))).status,
        ).toBe(403);
        const plainToken = plain.url.split("/s/")[1];
        expect((await visit(url.replace(/\/s\/[\w-]+\//, `/s/${plainToken}/`))).status).toBe(403);
        await w.call(t.editor, "revokeShare", { share: s.share.id });
        expect((await visit(url)).status).toBe(410);
    });

    it("check playback and scope even for a correctly signed recording link", async () => {
        const { w, t, h, m, other, visit } = await setup();
        const signed = (shareUrl: string, shareId: number, mediaId: number) => {
            const e = Math.floor(w.clock.t / 1000) + 600;
            const sig = w.app.ctx.auth.sign("share-media", `${shareId}\u0000${mediaId}\u0000${e}`);
            return `${shareUrl}/media/${mediaId}?e=${e}&s=${sig}`;
        };
        const off = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
        });
        expect((await visit(signed(off.url, off.share.id, m.media.id))).status).toBe(403);
        const on = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
            playback: true,
        });
        expect((await visit(signed(on.url, on.share.id, m.media.id))).status).toBe(200);
        expect((await visit(signed(on.url, on.share.id, other.media.id))).status).toBe(404);
    });

    it("escape everything they show", async () => {
        const { w, t, visit } = await setup();
        const evil = "<img src=x onerror=alert(1)>\"'";
        w.engine.segments = [
            { startMs: 0, endMs: 1000, speaker: evil, text: `I said ${evil} out loud` },
        ];
        const m = await transcribed(w, t.editor, t.study, { title: evil });
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: m.segments[0].id,
                quote: `said ${evil}`,
                tags: "<b>tag</b>",
            })
        ).highlight;
        const s = await w.call(t.editor, "createShare", {
            project: "sh",
            highlights: String(h.id),
            title: evil,
        });
        const body = await (await visit(s.url)).text();
        expect(body).not.toContain("<img");
        expect(body).not.toContain("<b>tag");
        expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;");
        const page = await (await browser(w, t.ids.viewer).get(`/p/sh/media/${m.media.id}`)).text();
        expect(page).not.toContain("<img");
        expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
    });
});
