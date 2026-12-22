import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { importDovetail } from "../src/importer/dovetail.ts";
import { ZipError, ZipReader } from "../src/importer/zip.ts";
import { world, zip } from "./helpers.ts";

const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;
const fixture = (dir: string, prefix = "") =>
    Object.fromEntries(
        readdirSync(join(FIXTURES, dir)).map((f) => [
            `${prefix}${f}`,
            readFileSync(join(FIXTURES, dir, f)),
        ]),
    );

async function setup(files: Record<string, string | Buffer>) {
    const w = world();
    const t = await w.project("dv");
    const file = join(w.dir, "export.zip");
    writeFileSync(file, zip(files));
    const project = w.app.db.get<{
        id: number;
        slug: string;
        name: string;
        description: string;
        created_at: number;
    }>("SELECT * FROM projects WHERE slug = 'dv'");
    const run = (dry: boolean) => {
        const z = new ZipReader(file);
        try {
            return dry
                ? w.app.db.rollback(() => importDovetail(w.app.ctx, project as never, z))
                : w.app.db.tx(() => importDovetail(w.app.ctx, project as never, z));
        } finally {
            z.close();
        }
    };
    return { w, t, file, run };
}

const count = (w: ReturnType<typeof world>, table: string) =>
    (w.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n;

describe("Dovetail import", () => {
    it("reports everything in a dry run and changes nothing", async () => {
        const { w, run } = await setup(fixture("dovetail", "Research project export/"));
        const report = run(true);
        expect(report).toMatchObject({
            files: {
                read: [
                    "Research project export/notes.jsonl",
                    "Research project export/highlights.jsonl",
                    "Research project export/tags.jsonl",
                    "Research project export/insights.jsonl",
                ],
                ignored: 1,
            },
            participants: 2,
            notes: { created: 2, skipped: 0 },
            highlights: { created: 4, skipped: 0, notFoundInNote: 1 },
            tagGroups: 2,
            tags: 3,
            insights: { created: 2, skipped: 0, asNotes: 1 },
        });
        expect(report.warnings).toEqual([
            "Research project export/highlights.jsonl line 5 is not JSON; skipped",
            'insight "Mobile matters" had no highlights that could be found, so it was imported as a note',
        ]);
        for (const table of [
            "media",
            "segments",
            "highlights",
            "insights",
            "tags",
            "participants",
            "notes",
        ])
            expect(count(w, table), table).toBe(0);
        expect(count(w, "studies")).toBe(1);
    });

    it("imports notes as transcripts, highlights on the words they quote, and insights with their evidence", async () => {
        const { w, t, run } = await setup(fixture("dovetail"));
        run(false);
        const media = await w.call(t.viewer, "listMedia", { project: "dv" });
        const ana = media.media.find(
            (m: { title: string }) => m.title === "Interview: Ana (operations lead)",
        );
        expect(ana).toMatchObject({
            kind: "document",
            source: "dovetail",
            status: "transcribed",
            participant: { name: "Ana Ribeiro" },
            recordedAt: "2026-03-02T10:00:00.000Z",
            playbackUrl: null,
        });
        const d = await w.call(t.viewer, "getMedia", { media: ana.id });
        expect(
            d.segments.map((s: { speaker: string; text: string }) => `${s.speaker}|${s.text}`),
        ).toEqual([
            "|Context",
            "|Ana runs operations at a logistics company.",
            "Interviewer|How do you export your data today?",
            "Ana|Honestly the CSV export is so slow that I gave up on it.",
            "Ana|Now I copy tables by hand every Friday.",
        ]);
        const highlights = (await w.call(t.viewer, "listHighlights", { project: "dv" })).highlights;
        const slow = highlights.find((h: { quote: string }) =>
            h.quote.startsWith("the CSV export"),
        );
        expect(slow).toMatchObject({ tags: ["Export"], speaker: "Ana", source: "dovetail" });
        expect(
            highlights.find((h: { quote: string }) => h.quote.startsWith("I copy tables")),
        ).toMatchObject({ startMs: 95500, endMs: 101000, tags: ["Workaround"] });
        const tags = await w.call(t.viewer, "listTags", { project: "dv" });
        expect(
            tags.groups.map((g: { name: string; tags: { name: string }[] }) => [
                g.name,
                g.tags.map((x) => x.name),
            ]),
        ).toEqual([
            ["Pain points", ["Export", "Workaround"]],
            ["Themes", ["Pricing"]],
        ]);
        const insights = (await w.call(t.viewer, "listInsights", { project: "dv" })).insights;
        expect(
            insights.find(
                (i: { title: string }) => i.title === "Exports push people to manual work",
            ),
        ).toMatchObject({
            status: "published",
            body: "Two of five participants gave up on the CSV export.",
            evidence: [expect.objectContaining({ id: slow.id }), expect.anything()],
        });
        expect((await w.call(t.viewer, "listNotes", { project: "dv" })).notes).toEqual([
            expect.objectContaining({
                title: "Insight: Mobile matters",
                body: "From the survey, not the interviews.",
                source: "dovetail",
            }),
        ]);
        expect((await w.call(t.viewer, "search", { q: "SSO" })).results.length).toBeGreaterThan(0);

        // Running it again adds nothing.
        const again = run(false);
        expect(again).toMatchObject({
            notes: { created: 0, skipped: 2 },
            highlights: { created: 0, skipped: 4 },
            insights: { created: 0, skipped: 3 },
            participants: 0,
            tags: 0,
        });
        expect(count(w, "highlights")).toBe(4);
    });

    it("reads the CSV files when there are no JSONL files", async () => {
        const { w, t, run } = await setup(fixture("dovetail-csv"));
        expect(run(false)).toMatchObject({
            files: { read: ["notes.csv", "highlights.csv"] },
            notes: { created: 1 },
            highlights: { created: 1, notFoundInNote: 0 },
            participants: 1,
        });
        const h = (await w.call(t.viewer, "listHighlights", { project: "dv" })).highlights[0];
        expect(h).toMatchObject({
            quote: "dashboard loads slowly",
            speaker: "Cleo",
            participant: { name: "Cleo Park" },
            tags: ["Dashboards", "Performance"],
        });
    });

    it("refuses archives that aren't exports, are damaged, or unpack to more than they say", async () => {
        const { w, file, run } = await setup({
            "readme.txt": "hello",
            "../../etc/passwd.jsonl": "x",
        });
        expect(() => run(true)).toThrow(ZipError);
        const bytes = zip({ "notes.jsonl": '{"id":"a","title":"t","content":"x"}' });
        const at = bytes.indexOf("notes.jsonl") + 11 + 2;
        bytes[at] = (bytes[at] as number) ^ 0xff;
        writeFileSync(file, bytes);
        expect(() => run(true)).toThrow(/damaged|unpacked/);
        // An entry that claims to be tiny but inflates to a megabyte.
        const bomb = zip({ "notes.jsonl": Buffer.alloc(1024 * 1024, 32) });
        bomb.writeUInt32LE(10, bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
        writeFileSync(file, bomb);
        expect(() => run(true)).toThrow(/damaged|unpacked/);
        writeFileSync(file, "not a zip");
        expect(() => new ZipReader(file)).toThrow(/not a .zip/);
        expect(readdirSync(w.dir)).not.toContain("etc");
    });

    it("runs from the CLI, as a dry run unless --yes", async () => {
        const { w, file } = await setup(fixture("dovetail"));
        w.app.db.close();
        const io = { out: "", err: "" };
        const run = (...argv: string[]) =>
            main(argv, {
                env: { QUOTECASE_DATA_DIR: w.dir },
                out: (s) => (io.out += s),
                err: (s) => (io.err += s),
            });
        expect(await run("import", "dovetail", file, "--project", "nope")).toBe(1);
        expect(io.err).toContain("no project called nope");
        expect(await run("import", "dovetail", file, "--project", "dv")).toBe(0);
        expect(io.err).toContain("Dry run");
        expect(JSON.parse(io.out).highlights.created).toBe(4);
        io.out = "";
        expect(await run("import", "dovetail", file, "--project", "dv", "--yes")).toBe(0);
        expect(await run("list-highlights", "--project", "dv")).toBe(0);
        expect(io.out).toContain("I copy tables by hand every Friday");
    });
});
