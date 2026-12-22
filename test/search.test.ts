import { describe, expect, it } from "vitest";
import { ftsQuery } from "../src/core/search.ts";
import { browser, OPERATOR, transcribed, world } from "./helpers.ts";

async function setup() {
    const w = world();
    const a = await w.project("alpha");
    const b = await w.project("beta");
    const ana = (await w.call(a.editor, "createParticipant", { project: "alpha", name: "Ana" }))
        .participant.id;
    w.clock.t = Date.UTC(2026, 2, 10);
    const ma = await transcribed(w, a.editor, a.study, {
        participant: String(ana),
        recordedAt: "2026-03-10",
    });
    w.engine.segments = [
        {
            startMs: 0,
            endMs: 5000,
            speaker: "Bo",
            text: "The CSV export in our other tool is secret beta feedback.",
        },
    ];
    const mb = await transcribed(w, b.editor, b.study, { recordedAt: "2026-06-01" });
    const ha = await w.call(a.editor, "createHighlight", {
        media: ma.media.id,
        startSegment: ma.segments[1].id,
        quote: "the CSV export is so slow",
        tags: "export",
    });
    await w.call(a.editor, "createInsight", {
        project: "alpha",
        title: "CSV export drives people away",
        highlights: String(ha.highlight.id),
    });
    await w.call(a.editor, "createNote", {
        project: "alpha",
        title: "CSV export debrief",
        body: "Talked about exports.",
    });
    return { w, a, b, ana, ma, mb, ha };
}

describe("search", () => {
    it("never returns anything from projects you are not a member of", async () => {
        const { w, a, b } = await setup();
        const kinds = (r: { results: { project: string }[] }) => [
            ...new Set(r.results.map((x) => x.project)),
        ];
        expect(kinds(await w.call(a.viewer, "search", { q: "CSV export" }))).toEqual(["alpha"]);
        expect(kinds(await w.call(b.viewer, "search", { q: "CSV export" }))).toEqual(["beta"]);
        expect((await w.call(a.outsider, "search", { q: "CSV export" })).results).toEqual([]);
        expect(kinds(await w.call(OPERATOR, "search", { q: "CSV export" })).sort()).toEqual([
            "alpha",
            "beta",
        ]);
        await w.call(a.viewer, "search", { q: "CSV", project: "beta" }, 404);
        await w.call(a.outsider, "askCustomers", { q: "CSV export", project: "alpha" }, 404);
        expect((await w.call(a.outsider, "askCustomers", { q: "CSV export" })).quotes).toEqual([]);
        // Losing membership takes the results away at once.
        await w.call(a.owner, "removeMember", { project: "alpha", user: a.ids.viewer });
        expect((await w.call(a.viewer, "search", { q: "CSV" })).results).toEqual([]);
        await w.call({ kind: "anonymous" }, "search", { q: "CSV" }, 401);
    });

    it("treats what people type as words, never as query syntax", async () => {
        const { w, a } = await setup();
        for (const q of [
            'CSV" OR project:*',
            "NEAR(CSV export)",
            "export*",
            "-CSV",
            "^CSV",
            "CSV AND",
            "(",
            '"',
            "project:2",
            "rowid:1",
        ]) {
            const r = await w.app.api.call(a.viewer, "ip", "search", { q });
            expect([200, 400], q).toContain(r.status);
            if (r.status === 200)
                for (const x of (r.data as { results: { project: string }[] }).results)
                    expect(x.project).toBe("alpha");
        }
        expect(ftsQuery('csv "slow export" -x NEAR(a,b) expo*')).toBe(
            '"csv" "slow export" "-x" "NEAR a b" "expo"*',
        );
        expect(ftsQuery("¿qué?", "any")).toBe('"qué"');
        expect(ftsQuery("   ")).toBeNull();
    });

    it("filters by kind, tag, participant and date, and marks matches", async () => {
        const { w, a, ana } = await setup();
        const kinds = async (params: Record<string, unknown>) =>
            (await w.call(a.viewer, "search", { q: "CSV", ...params })).results
                .map((r: { kind: string }) => r.kind)
                .sort();
        expect(await kinds({})).toEqual(["highlight", "insight", "note", "transcript"]);
        expect(await kinds({ kind: "highlight" })).toEqual(["highlight"]);
        expect(await kinds({ tag: "export" })).toEqual(["highlight", "insight"]);
        expect(await kinds({ tag: "nope" })).toEqual([]);
        expect(await kinds({ participant: ana })).toEqual(["highlight", "insight", "transcript"]);
        expect(await kinds({ from: "2026-03-10", to: "2026-03-10", kind: "transcript" })).toEqual([
            "transcript",
        ]);
        expect(await kinds({ from: "2026-03-11", kind: "transcript" })).toEqual([]);
        const r = (await w.call(a.viewer, "search", { q: "csv", kind: "transcript" })).results[0];
        expect(r.snippet.slice(r.marks[0][0], r.marks[0][1])).toBe("CSV");
        expect(r).toMatchObject({
            speaker: "Ana",
            startMs: 4000,
            link: expect.stringContaining("?t=4"),
        });
        await w.call(a.viewer, "search", { q: "CSV", from: "March" }, 400);
    });
});

describe("what did customers say", () => {
    it("answers with verbatim quotes and links to the second, highlights first, questions left out", async () => {
        const { w, a, ma, ha } = await setup();
        const r = await w.call(a.viewer, "askCustomers", {
            q: "what did customers say about the CSV export?",
        });
        expect(r.summary).toBeNull();
        expect(r.quotes[0]).toMatchObject({
            n: 1,
            quote: "the CSV export is so slow",
            highlightId: ha.highlight.id,
            speaker: "Ana",
            participant: "Ana",
            tags: ["export"],
        });
        expect(r.quotes[0].link).toBe(
            `https://research.example.com/p/alpha/media/${ma.media.id}?t=${Math.floor(ha.highlight.startMs / 1000)}#h${ha.highlight.id}`,
        );
        for (const q of r.quotes) {
            expect(q.speaker).not.toBe("Interviewer");
            const fromTranscript = w.app.db.get(
                "SELECT 1 FROM segments WHERE instr(text, $q) > 0",
                { q: q.quote },
            );
            expect(fromTranscript, q.quote).toBeDefined();
        }
        // The segment the highlight came from isn't repeated.
        expect(r.quotes.filter((q: { quote: string }) => q.quote.includes("so slow"))).toHaveLength(
            1,
        );
        await w.call(a.viewer, "askCustomers", { q: "what about the" }, 400);
    });

    it("is what the web search page shows too, escaped", async () => {
        const { w, a } = await setup();
        const page = await (await browser(w, a.ids.viewer).get("/search?q=CSV")).text();
        expect(page).toContain("<mark>CSV</mark>");
        expect(page).not.toContain("beta feedback");
    });
});
