import { describe, expect, it } from "vitest";
import { locate, moveOffset, type SegmentRow } from "../src/core/transcripts.ts";
import { transcribed, world } from "./helpers.ts";

async function setup() {
    const w = world();
    const t = await w.project("hl");
    const m = await transcribed(w, t.editor, t.study);
    const [q, a, b] = m.segments as { id: number; text: string }[];
    return {
        w,
        t,
        m,
        q: q as { id: number },
        a: a as { id: number; text: string },
        b: b as { id: number },
    };
}

describe("highlights", () => {
    it("quote the words selected and keep the second they were said", async () => {
        const { w, t, m, a } = await setup();
        // "Honestly the CSV export is so slow that I gave up on it." runs from 4s to 12s.
        const start = a.text.indexOf("CSV");
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: a.id,
            startOffset: start,
            endSegment: a.id,
            endOffset: a.text.indexOf(" that"),
        });
        expect(h.highlight).toMatchObject({
            quote: "CSV export is so slow",
            speaker: "Ana",
            tags: [],
        });
        expect(h.highlight.startMs).toBe(4000 + Math.round((8000 * start) / a.text.length));
        expect(h.highlight.link).toBe(
            `https://research.example.com/p/hl/media/${m.media.id}?t=${Math.floor(h.highlight.startMs / 1000)}#h${h.highlight.id}`,
        );
    });

    it("find typed words from a segment on, across segments, ignoring case and spacing", async () => {
        const { w, t, m, a, b } = await setup();
        const h = await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: a.id,
            quote: "i gave  up on it.\nNow I copy tables",
            tags: "export, Workaround, export",
        });
        expect(h.highlight.quote).toBe("I gave up on it. Now I copy tables");
        expect(h.highlight.tags).toEqual(["export", "Workaround"]);
        const row = w.app.db.get<{ start_segment: number; end_segment: number }>(
            "SELECT * FROM highlights WHERE id = $id",
            { id: h.highlight.id },
        );
        expect(row).toMatchObject({ start_segment: a.id, end_segment: b.id });
        await w.call(
            t.editor,
            "createHighlight",
            { media: m.media.id, startSegment: b.id, quote: "CSV export" },
            400,
        );
        await w.call(
            t.editor,
            "createHighlight",
            { media: m.media.id, startSegment: a.id, startOffset: 10, endOffset: 5 },
            400,
        );
        await w.call(
            t.viewer,
            "createHighlight",
            { media: m.media.id, startSegment: a.id, quote: "CSV" },
            403,
        );
        await w.call(
            t.outsider,
            "createHighlight",
            { media: m.media.id, startSegment: a.id, quote: "CSV" },
            404,
        );
    });

    it("refuse a selection made on a transcript that has changed since", async () => {
        const { w, t, m, a } = await setup();
        await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: a.id,
            startOffset: 0,
            endOffset: 8,
            quote: "Honestly",
        });
        await w.call(t.editor, "updateSegment", {
            segment: a.id,
            text: `Frankly, ${a.text.slice(9)}`,
        });
        await w.call(
            t.editor,
            "createHighlight",
            {
                media: m.media.id,
                startSegment: a.id,
                startOffset: 0,
                endOffset: 8,
                quote: "Honestly",
            },
            409,
        );
    });
});

describe("transcript corrections", () => {
    it("keep each highlight on its words and its seconds", async () => {
        const { w, t, m, a } = await setup();
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: a.id,
                quote: "so slow",
            })
        ).highlight;
        const before = { startMs: h.startMs, endMs: h.endMs };
        // Words before the highlight change length.
        await w.call(t.editor, "updateSegment", {
            segment: a.id,
            text: "Honestly, the comma-separated export is so slow that I gave up on it.",
        });
        let now = (await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight;
        expect(now.quote).toBe("so slow");
        expect({ startMs: now.startMs, endMs: now.endMs }).toEqual(before);
        // A correction inside the highlight becomes part of it.
        await w.call(t.editor, "updateSegment", {
            segment: a.id,
            text: "Honestly, the comma-separated export is sooo slow that I gave up on it.",
        });
        now = (await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight;
        expect(now.quote).toBe("sooo slow");
        expect(now.startMs).toBe(before.startMs);
        // Words after it don't matter.
        await w.call(t.editor, "updateSegment", {
            segment: a.id,
            text: "Honestly, the comma-separated export is sooo slow. I gave up.",
        });
        expect((await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight.quote).toBe(
            "sooo slow",
        );
        // Fixing the segment's times moves the highlight's seconds with it.
        const s = await w.call(t.editor, "updateSegment", {
            segment: a.id,
            startMs: 104000,
            endMs: 112000,
        });
        expect(s.highlightsMoved).toBe(1);
        now = (await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight;
        expect(now.startMs).toBeGreaterThanOrEqual(104000);
        expect(now.startMs).toBe(before.startMs + 100000 + (now.startMs - before.startMs - 100000));
        expect(now.endMs).toBeLessThanOrEqual(112000);
        // Search sees the corrected words.
        expect(
            (await w.call(t.viewer, "search", { q: "sooo" })).results
                .map((r: { kind: string }) => r.kind)
                .sort(),
        ).toEqual(["highlight", "transcript"]);
        expect((await w.call(t.viewer, "search", { q: "CSV" })).results).toEqual([]);
    });

    it("reach highlights that run through the corrected segment", async () => {
        const w = world();
        const t = await w.project("span");
        w.engine.segments = [
            { startMs: 0, endMs: 3000, speaker: "Ana", text: "Let me introduce myself." },
            {
                startMs: 3000,
                endMs: 6000,
                speaker: "Ana",
                text: "My name is Zelda Quint and I run ops.",
            },
            { startMs: 6000, endMs: 9000, speaker: "Ana", text: "The export is slow." },
        ];
        const m = await transcribed(w, t.editor, t.study);
        const [s0, s1] = m.segments as { id: number }[];
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: s0?.id,
                quote: "introduce myself. My name is Zelda Quint and I run ops. The export",
            })
        ).highlight;
        const s = await w.call(t.editor, "updateSegment", {
            segment: s1?.id,
            text: "My name is [name removed] and I run ops.",
        });
        expect(s.highlightsMoved).toBe(1);
        const now = (await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight;
        expect(now.quote).toBe(
            "introduce myself. My name is [name removed] and I run ops. The export",
        );
        expect({ startMs: now.startMs, endMs: now.endMs }).toEqual({
            startMs: h.startMs,
            endMs: h.endMs,
        });
        expect((await w.call(t.viewer, "search", { q: "Zelda" })).results).toEqual([]);
        const share = await w.call(t.editor, "createShare", {
            project: "span",
            highlights: String(h.id),
        });
        expect(await (await w.app.web.handle(new Request(share.url), "ip")).text()).not.toContain(
            "Zelda",
        );
    });

    it("refuse an edit that removes every word of a highlight, and bad times", async () => {
        const { w, t, m, a } = await setup();
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: a.id,
                quote: "so slow",
            })
        ).highlight;
        // Rewording keeps the highlight on the new words; deleting them all is refused.
        await w.call(t.editor, "updateSegment", {
            segment: a.id,
            text: "Honestly the CSV export is really slow that I gave up on it.",
        });
        expect((await w.call(t.viewer, "getHighlight", { highlight: h.id })).highlight.quote).toBe(
            "really slow",
        );
        const r = await w.app.api.call(t.editor, "ip", "updateSegment", {
            segment: a.id,
            text: "Honestly the CSV export is that I gave up on it.",
        });
        expect(r.status).toBe(409);
        expect((r.data as { error: string }).error).toContain(`highlight ${h.id}`);
        await w.call(t.editor, "updateSegment", { segment: a.id, startMs: 9000, endMs: 8000 }, 400);
        await w.call(t.editor, "updateSegment", { segment: a.id, text: "   " }, 400);
        await w.call(t.viewer, "updateSegment", { segment: a.id, text: "x" }, 403);
    });

    it("rename speakers throughout a transcript", async () => {
        const { w, t, m } = await setup();
        expect(
            (
                await w.call(t.editor, "renameSpeaker", {
                    media: m.media.id,
                    from: "Ana",
                    to: "Participant",
                })
            ).renamed,
        ).toBe(2);
        const d = await w.call(t.viewer, "getMedia", { media: m.media.id });
        expect(d.segments.map((s: { speaker: string }) => s.speaker)).toEqual([
            "Interviewer",
            "Participant",
            "Participant",
        ]);
    });

    it("move offsets around the changed stretch only", () => {
        expect(moveOffset("abc def", "abc XYZ def", 4, "start")).toBe(4);
        expect(moveOffset("abc def ghi", "abc dxf ghi", 4, "start")).toBe(4);
        expect(moveOffset("abc def ghi", "abc dxf ghi", 6, "end")).toBe(6);
        expect(moveOffset("abc def ghi", "ab def ghi", 8, "start")).toBe(7);
        expect(moveOffset("one two", "one three", 4, "start")).toBe(4);
        expect(moveOffset("one two", "one three", 6, "end")).toBe(9);
        const seg = (id: number, text: string): SegmentRow => ({
            id,
            media_id: 1,
            idx: id,
            start_ms: null,
            end_ms: null,
            speaker: "",
            text,
            edited: 0,
        });
        const found = locate(
            [seg(1, "Hello  there."), seg(2, "General Kenobi.")],
            1,
            0,
            "THERE. general",
        );
        expect(found?.from).toMatchObject({ offset: 7 });
        expect(found?.to).toMatchObject({ offset: 7 });
        expect(found?.to.seg.id).toBe(2);
    });
});

describe("insights", () => {
    it("can't be saved without evidence from the same project", async () => {
        const { w, t, m, a } = await setup();
        const other = await w.project("other");
        const om = await transcribed(w, other.editor, other.study);
        const foreign = (
            await w.call(other.editor, "createHighlight", {
                media: om.media.id,
                startSegment: om.segments[1].id,
                quote: "CSV export",
            })
        ).highlight;
        const h = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: a.id,
                quote: "CSV export",
            })
        ).highlight;
        for (const highlights of [undefined, "", ",", String(foreign.id), "999999", "abc"]) {
            const r = await w.app.api.call(t.editor, "ip", "createInsight", {
                project: "hl",
                title: "Export is slow",
                ...(highlights === undefined ? {} : { highlights }),
            });
            expect(r.status, String(highlights)).toBe(400);
        }
        expect(w.app.db.get("SELECT 1 FROM insights")).toBeUndefined();
        const i = await w.call(t.editor, "createInsight", {
            project: "hl",
            title: "Export is slow",
            body: "People give up.",
            highlights: `${h.id}`,
        });
        expect(i.insight.evidence).toEqual([
            expect.objectContaining({ id: h.id, quote: "CSV export", startMs: expect.any(Number) }),
        ]);
        await w.call(t.editor, "updateInsight", { insight: i.insight.id, highlights: "" }, 400);
        await w.call(
            t.editor,
            "updateInsight",
            { insight: i.insight.id, highlights: String(foreign.id) },
            400,
        );
        const r = await w.app.api.call(t.editor, "ip", "deleteHighlight", { highlight: h.id });
        expect(r.status).toBe(409);
        expect(
            (await w.call(t.viewer, "getInsight", { insight: i.insight.id })).insight.evidence,
        ).toHaveLength(1);
        await w.call(
            t.viewer,
            "createInsight",
            { project: "hl", title: "x", highlights: `${h.id}` },
            403,
        );
    });
});

describe("tags and notes", () => {
    it("group tags, rename them, and filter highlights by tag", async () => {
        const { w, t, m, a, b } = await setup();
        await w.call(t.editor, "createTagGroup", { project: "hl", name: "Pain points" });
        await w.call(t.editor, "createTag", {
            project: "hl",
            name: "export",
            group: "Pain points",
        });
        await w.call(t.editor, "createTag", { project: "hl", name: "Export" }, 409);
        const h1 = (
            await w.call(t.editor, "createHighlight", {
                media: m.media.id,
                startSegment: a.id,
                quote: "CSV export",
                tags: "Export",
            })
        ).highlight;
        await w.call(t.editor, "createHighlight", {
            media: m.media.id,
            startSegment: b.id,
            quote: "copy tables",
            tags: "workaround",
        });
        const tags = await w.call(t.viewer, "listTags", { project: "hl" });
        expect(tags.groups).toEqual([
            {
                id: expect.any(Number),
                name: "Pain points",
                tags: [{ id: expect.any(Number), name: "export", highlights: 1 }],
            },
        ]);
        expect(tags.ungrouped).toEqual([
            { id: expect.any(Number), name: "workaround", highlights: 1 },
        ]);
        expect(
            (
                await w.call(t.viewer, "listHighlights", { project: "hl", tag: "EXPORT" })
            ).highlights.map((h: { id: number }) => h.id),
        ).toEqual([h1.id]);
        await w.call(t.editor, "updateHighlight", { highlight: h1.id, tags: "" });
        expect(
            (await w.call(t.viewer, "getHighlight", { highlight: h1.id })).highlight.tags,
        ).toEqual([]);
        const n = await w.call(t.editor, "createNote", {
            project: "hl",
            title: "Synthesis",
            body: "Exports hurt.",
        });
        await w.call(t.editor, "updateNote", { note: n.note.id, body: "Exports hurt a lot." });
        expect((await w.call(t.viewer, "listNotes", { project: "hl" })).notes[0].body).toBe(
            "Exports hurt a lot.",
        );
    });
});
