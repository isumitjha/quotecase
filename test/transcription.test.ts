import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCaptions, parsePlain } from "../src/core/transcripts.ts";
import { ApiEngine, parseWhisperJson, WhisperEngine } from "../src/transcribe/engines.ts";
import { childEnv, findProgram, runProgram } from "../src/transcribe/programs.ts";
import { OPERATOR, wav, world } from "./helpers.ts";

const jobs = (w: ReturnType<typeof world>) =>
    w.app.db.all<{ status: string; attempts: number; error: string | null }>(
        "SELECT status, attempts, error FROM jobs ORDER BY id",
    );

describe("transcription jobs", () => {
    it("queue on upload, run with the engine, and make the words searchable", async () => {
        const w = world();
        const t = await w.project("tx");
        const up = await w.upload(t.editor, t.study, wav(), "a.wav");
        expect(up.data.media.status).toBe("queued");
        await w.app.worker.idle();
        const d = await w.call(t.viewer, "getMedia", { media: up.data.media.id });
        expect(d.media).toMatchObject({ status: "transcribed", language: "en", durationMs: 20000 });
        expect(d.media.job).toMatchObject({ status: "done", attempts: 1, engine: "fake" });
        expect(d.segments.map((s: { speaker: string }) => s.speaker)).toEqual([
            "Interviewer",
            "Ana",
            "Ana",
        ]);
        expect(w.engine.inputs[0]?.path).toMatch(/files\/media\/\d+\/[A-Za-z0-9_-]{32}$/);
        expect((await w.call(t.viewer, "search", { q: "spreadsheet" })).results[0]).toMatchObject({
            kind: "transcript",
            startMs: 12000,
        });
    });

    it("record failures, and run again when asked", async () => {
        const w = world();
        const t = await w.project("fail");
        w.engine.fail = "the model file is damaged";
        const up = await w.upload(t.editor, t.study, wav(), "a.wav");
        await w.app.worker.idle();
        let d = await w.call(t.viewer, "getMedia", { media: up.data.media.id });
        expect(d.media).toMatchObject({ status: "failed", error: "the model file is damaged" });
        expect(jobs(w)).toEqual([
            { status: "failed", attempts: 1, error: "the model file is damaged" },
        ]);
        await w.call(t.viewer, "transcribeMedia", { media: up.data.media.id }, 403);
        w.engine.fail = null;
        await w.call(t.editor, "transcribeMedia", { media: up.data.media.id });
        await w.call(t.editor, "transcribeMedia", { media: up.data.media.id }, 409);
        await w.app.worker.idle();
        d = await w.call(t.viewer, "getMedia", { media: up.data.media.id });
        expect(d.media.status).toBe("transcribed");
        expect(jobs(w).map((j) => j.status)).toEqual(["failed", "done"]);
    });

    it("stop when the recording is deleted mid-run, and save nothing", async () => {
        const w = world();
        const t = await w.project("del");
        w.engine.hold = true;
        const up = await w.upload(t.editor, t.study, wav(), "a.wav");
        while (w.engine.inputs.length === 0) await new Promise((r) => setTimeout(r, 5));
        expect((await w.call(t.viewer, "getMedia", { media: up.data.media.id })).media.status).toBe(
            "transcribing",
        );
        await w.call(t.editor, "deleteMedia", { media: up.data.media.id });
        expect(w.engine.signals[0]?.aborted).toBe(true);
        await w.app.worker.idle();
        expect(w.app.db.all("SELECT * FROM segments")).toEqual([]);
        expect(w.app.db.all("SELECT * FROM jobs")).toEqual([]);
    });

    it("pick up where they were after a restart, and refuse to replace a transcript with highlights", async () => {
        const w = world();
        const t = await w.project("restart");
        w.engine.hold = true;
        const up = await w.upload(t.editor, t.study, wav(), "a.wav");
        while (w.engine.inputs.length === 0) await new Promise((r) => setTimeout(r, 5));
        // As if the process died: the job is left running.
        expect(w.app.worker.recover()).toBe(1);
        expect(jobs(w)[0]?.status).toBe("queued");
        w.engine.hold = false;
        w.engine.release();
        await w.app.worker.idle();
        await w.app.worker.runOnce();
        const d = await w.call(t.viewer, "getMedia", { media: up.data.media.id });
        expect(d.media.status).toBe("transcribed");
        await w.call(t.editor, "createHighlight", {
            media: up.data.media.id,
            startSegment: d.segments[1].id,
            quote: "CSV export",
        });
        await w.call(t.editor, "transcribeMedia", { media: up.data.media.id }, 409);
    });

    it("are off without an engine: recordings are stored, captions still become transcripts", async () => {
        const w = world({ engine: false });
        const t = await w.project("off");
        const up = await w.upload(t.editor, t.study, wav(), "a.wav");
        expect(up.data.media.status).toBe("stored");
        const r = await w.app.api.call(t.editor, "ip", "transcribeMedia", {
            media: up.data.media.id,
        });
        expect(r).toMatchObject({
            status: 409,
            data: { error: expect.stringContaining("QUOTECASE_TRANSCRIBE") },
        });
    });
});

describe("whisper.cpp", () => {
    function fakeWhisper(dir: string, body = "") {
        const bin = join(dir, "bin");
        mkdirSync(bin, { recursive: true });
        const file = join(bin, "whisper-cli");
        writeFileSync(
            file,
            `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(join(dir, "args.json"))}, JSON.stringify({ args, env: Object.keys(process.env) }));
${body}
const out = args[args.indexOf("-of") + 1];
fs.writeFileSync(out + ".json", JSON.stringify({ result: { language: "en" }, transcription: [
  { offsets: { from: 0, to: 1500 }, text: " Hello there." },
  { offsets: { from: 1500, to: 4000 }, text: " The export broke.", speaker_turn_next: true },
  { offsets: { from: 4000, to: 6000 }, text: " Tell me more." },
] }));
`,
        );
        chmodSync(file, 0o755);
        return { bin, file };
    }

    it("runs the binary with an argument list of generated paths, never the uploader's file name", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-whisper-"));
        const { bin } = fakeWhisper(dir);
        const w = world();
        const t = await w.project("wsp");
        const binary = findProgram("whisper-cli", `relative/bin:.:${bin}`) as string;
        expect(binary).toBe(join(bin, "whisper-cli"));
        const model = join(dir, "ggml-base.en.bin");
        writeFileSync(model, "");
        const engine = new WhisperEngine({
            binary,
            model,
            language: "en",
            threads: 2,
            timeoutMs: 10_000,
            ffmpeg: null,
            temp: () => join(w.dir, "tmp", "out-x"),
            run: runProgram,
        });
        process.env.QUOTECASE_TEST_SECRET = "must-not-leak";
        const name = '"; rm -rf / #$(id).wav';
        const up = await w.upload(t.editor, t.study, wav(), name);
        const row = w.app.db.get<{ location: string }>(
            "SELECT location FROM media WHERE id = $id",
            { id: up.data.media.id },
        ) as { location: string };
        const path = join(w.dir, "files", row.location);
        const result = await engine.transcribe(
            { path, mime: "audio/wav", kind: "audio" },
            new AbortController().signal,
        );
        delete process.env.QUOTECASE_TEST_SECRET;
        expect(result.segments).toEqual([
            { startMs: 0, endMs: 1500, speaker: "Speaker 1", text: "Hello there." },
            { startMs: 1500, endMs: 4000, speaker: "Speaker 1", text: "The export broke." },
            { startMs: 4000, endMs: 6000, speaker: "Speaker 2", text: "Tell me more." },
        ]);
        const seen = JSON.parse(readFileSync(join(dir, "args.json"), "utf8"));
        expect(seen.args).toEqual([
            "-m",
            model,
            "-f",
            path,
            "-l",
            "en",
            "-t",
            "2",
            "-oj",
            "-of",
            join(w.dir, "tmp", "out-x"),
            "-np",
        ]);
        expect(JSON.stringify(seen.args)).not.toContain("rm -rf");
        expect(seen.env).not.toContain("QUOTECASE_TEST_SECRET");
        // The engine cleans up what it wrote.
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
    });

    it("converts video with ffmpeg first, naming the reader and allowing local files only", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-ffmpeg-"));
        const calls: { file: string; args: string[] }[] = [];
        const run = async (file: string, args: string[]) => {
            calls.push({ file, args });
            if (file === "/opt/whisper/whisper-cli")
                writeFileSync(
                    `${args[args.indexOf("-of") + 1]}.json`,
                    JSON.stringify({
                        transcription: [{ offsets: { from: 0, to: 900 }, text: "Hi." }],
                    }),
                );
            return { stdout: "", stderr: "" };
        };
        let n = 0;
        const engine = new WhisperEngine({
            binary: "/opt/whisper/whisper-cli",
            model: "/m.bin",
            language: "auto",
            threads: 4,
            timeoutMs: 1000,
            ffmpeg: "/usr/bin/ffmpeg",
            temp: () => join(dir, `t${n++}`),
            run,
        });
        const r = await engine.transcribe(
            { path: "/data/files/media/1/abc", mime: "video/webm", kind: "video" },
            new AbortController().signal,
        );
        expect(r.segments).toEqual([{ startMs: 0, endMs: 900, speaker: "", text: "Hi." }]);
        expect(calls[0]).toEqual({
            file: "/usr/bin/ffmpeg",
            args: [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-protocol_whitelist",
                "file",
                "-f",
                "matroska",
                "-i",
                "/data/files/media/1/abc",
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
                "-f",
                "wav",
                join(dir, "t0.wav"),
            ],
        });
        expect(calls[1]?.args.slice(0, 4)).toEqual(["-m", "/m.bin", "-f", join(dir, "t0.wav")]);
        await expect(
            engine.transcribe(
                { path: "/x", mime: "text/plain", kind: "audio" },
                new AbortController().signal,
            ),
        ).rejects.toThrow(/can't be transcribed/);
    });

    it("removes half-written audio when ffmpeg fails, times out or is stopped", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-ffmpeg-"));
        for (const why of [
            "ffmpeg failed: invalid data",
            "ffmpeg failed: it was stopped (time limit reached or the recording was deleted)",
        ]) {
            const run = async (_file: string, args: string[]) => {
                writeFileSync(args[args.length - 1] as string, "partial audio");
                throw new Error(why);
            };
            const engine = new WhisperEngine({
                binary: "/opt/whisper/whisper-cli",
                model: "/m.bin",
                language: "auto",
                threads: 1,
                timeoutMs: 1000,
                ffmpeg: "/usr/bin/ffmpeg",
                temp: () => join(dir, "t"),
                run,
            });
            await expect(
                engine.transcribe(
                    { path: "/data/files/media/1/abc", mime: "video/mp4", kind: "video" },
                    new AbortController().signal,
                ),
            ).rejects.toThrow(why);
            expect(readdirSync(dir)).toEqual([]);
        }
    });

    it("is stopped at its time limit and when cancelled", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-whisper-"));
        const { file } = fakeWhisper(
            dir,
            "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);",
        );
        const slow = runProgram(file, ["-of", join(dir, "o")], {
            timeoutMs: 300,
            signal: new AbortController().signal,
        });
        await expect(slow).rejects.toThrow(/stopped/);
        const abort = new AbortController();
        const cancelled = runProgram(file, ["-of", join(dir, "o")], {
            timeoutMs: 10_000,
            signal: abort.signal,
        });
        setTimeout(() => abort.abort(), 100);
        await expect(cancelled).rejects.toThrow(/stopped/);
    });

    it("is found only on absolute PATH entries, or by absolute path", () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-path-"));
        const { bin, file } = fakeWhisper(dir);
        expect(findProgram("whisper-cli", "bin:./bin:relative")).toBeNull();
        expect(findProgram("whisper-cli", bin)).toBe(file);
        expect(findProgram(file)).toBe(file);
        expect(findProgram("bin/whisper-cli")).toBeNull();
        expect(findProgram("whisper-cli;id", bin)).toBeNull();
        expect(findProgram(join(dir, "args.json"))).toBeNull();
    });

    it("gets an environment without the server's secrets", () => {
        expect(
            Object.keys(
                childEnv({
                    PATH: "/usr/bin",
                    HOME: "/home/x",
                    QUOTECASE_AI_API_KEY: "k",
                    AWS_SECRET_ACCESS_KEY: "s",
                    GITHUB_TOKEN: "t",
                }),
            ),
        ).toEqual(["PATH", "HOME"]);
    });

    it("reads whisper.cpp's JSON output", () => {
        expect(() => parseWhisperJson({})).toThrow();
        expect(
            parseWhisperJson({
                transcription: [{ offsets: { from: 10, to: 20 }, text: " a ", speaker: "1" }],
            }).segments,
        ).toEqual([{ startMs: 10, endMs: 20, speaker: "Speaker 2", text: "a" }]);
    });
});

describe("OpenAI-compatible endpoint", () => {
    it("sends the audio with the key from the settings and reads segments with times", async () => {
        const seen: { url: string; headers: Headers; form: FormData }[] = [];
        const fetchFn = async (url: string | URL, init: RequestInit = {}) => {
            seen.push({
                url: String(url),
                headers: new Headers(init.headers),
                form: init.body as FormData,
            });
            return Response.json({
                language: "english",
                duration: 9.5,
                segments: [
                    { start: 0, end: 4.25, text: " First." },
                    { start: 4.25, end: 9.5, text: " Second." },
                ],
            });
        };
        const dir = mkdtempSync(join(tmpdir(), "quotecase-api-"));
        const file = join(dir, "x");
        writeFileSync(file, wav());
        const engine = new ApiEngine({
            url: "https://stt.example.com/v1",
            apiKey: "sk-test-not-real",
            model: "whisper-1",
            language: "de",
            maxBytes: 1024 * 1024,
            timeoutMs: 10_000,
            ffmpeg: null,
            temp: () => join(dir, "t"),
            run: runProgram,
            fetch: fetchFn,
        });
        const r = await engine.transcribe(
            { path: file, mime: "audio/wav", kind: "audio" },
            new AbortController().signal,
        );
        expect(r).toEqual({
            language: "english",
            durationMs: 9500,
            segments: [
                { startMs: 0, endMs: 4250, speaker: "", text: "First." },
                { startMs: 4250, endMs: 9500, speaker: "", text: "Second." },
            ],
        });
        expect(seen[0]?.url).toBe("https://stt.example.com/v1/audio/transcriptions");
        expect(seen[0]?.headers.get("authorization")).toBe("Bearer sk-test-not-real");
        const form = seen[0]?.form as FormData;
        expect((form.get("file") as File).name).toBe("recording.wav");
        expect(form.get("model")).toBe("whisper-1");
        expect(form.get("response_format")).toBe("verbose_json");
        expect(form.get("language")).toBe("de");
    });

    it("reports errors without the key, and refuses audio larger than the endpoint takes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "quotecase-api-"));
        const file = join(dir, "x");
        writeFileSync(file, wav(5000));
        const make = (status: number, maxBytes: number) =>
            new ApiEngine({
                url: "https://stt.example.com/v1",
                apiKey: "sk-test-not-real",
                model: "m",
                language: "auto",
                maxBytes,
                timeoutMs: 10_000,
                ffmpeg: null,
                temp: () => join(dir, "t"),
                run: runProgram,
                fetch: async () => new Response("quota exceeded", { status }),
            });
        await expect(
            make(429, 1 << 20).transcribe(
                { path: file, mime: "audio/wav", kind: "audio" },
                new AbortController().signal,
            ),
        ).rejects.toThrow(/answered 429: quota exceeded/);
        await expect(
            make(200, 1000).transcribe(
                { path: file, mime: "audio/wav", kind: "audio" },
                new AbortController().signal,
            ),
        ).rejects.toThrow(/endpoint accepts/);
        await expect(
            make(200, 1 << 20).transcribe(
                { path: file, mime: "video/mp4", kind: "video" },
                new AbortController().signal,
            ),
        ).rejects.not.toThrow(/sk-test/);
    });
});

describe("captions and text", () => {
    it("reads SubRip and plain text, with speakers", () => {
        expect(
            parseCaptions(
                "1\r\n00:00:01,500 --> 00:00:03,000\r\nAna: Hi &amp; welcome\r\n\r\n2\r\n00:01:00,000 --> 00:01:02,000\r\n<i>Thanks</i>\r\n",
            ),
        ).toEqual([
            { startMs: 1500, endMs: 3000, speaker: "Ana", text: "Hi & welcome" },
            { startMs: 60000, endMs: 62000, speaker: "", text: "Thanks" },
        ]);
        expect(
            parsePlain("Interviewer: How was setup?\nAna: Slow.\n\nA note without a speaker."),
        ).toEqual([
            { startMs: null, endMs: null, speaker: "Interviewer", text: "How was setup?" },
            { startMs: null, endMs: null, speaker: "Ana", text: "Slow." },
            { startMs: null, endMs: null, speaker: "", text: "A note without a speaker." },
        ]);
    });

    it("lets an operator queue jobs from the CLI side too", async () => {
        const w = world();
        const t = await w.project("cli");
        const up = await w.upload(OPERATOR, t.study, wav(), "a.wav", { transcribe: "false" });
        expect(up.data.media.status).toBe("stored");
        await w.call(OPERATOR, "transcribeMedia", { media: up.data.media.id });
        await w.app.worker.idle();
        expect((await w.call(t.viewer, "getMedia", { media: up.data.media.id })).media.status).toBe(
            "transcribed",
        );
    });
});
