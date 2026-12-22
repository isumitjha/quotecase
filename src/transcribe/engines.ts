import { openAsBlob } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import type { FetchLike } from "../core/context.ts";
import type { SegmentInput } from "../core/transcripts.ts";
import { clip, printable } from "../text.ts";
import type { RunProgram } from "./programs.ts";

// Transcription engines. Each turns a recording on local disk into segments with times and,
// where the engine knows them, speakers. Tests use a fake engine; the server picks whisper.cpp
// or an OpenAI-compatible endpoint from its settings.

export interface Transcript {
    segments: SegmentInput[];
    language: string | null;
    durationMs: number | null;
}

export interface EngineInput {
    /** An absolute path the server generated; never derived from the uploader's file name. */
    path: string;
    mime: string;
    kind: "audio" | "video";
}

export interface Engine {
    readonly name: string;
    transcribe(input: EngineInput, signal: AbortSignal): Promise<Transcript>;
}

interface Tools {
    ffmpeg: string | null;
    /** A fresh temp path to write to; the engine deletes what it creates. */
    temp: () => string;
    run: RunProgram;
}

/** Audio as a small mono file for the engine: 16 kHz WAV for whisper.cpp, MP3 for an endpoint. */
/**
 * ffmpeg's reader for each kind of file the server accepts. Naming it stops ffmpeg from
 * guessing from the content, so a crafted upload can't pick a reader that follows playlists or
 * lists of other files; and only local files may be opened.
 */
const DEMUXER: Record<string, string> = {
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/mpeg": "mp3",
    "audio/aac": "aac",
    "audio/mp4": "mov",
    "video/mp4": "mov",
    "video/quicktime": "mov",
    "video/webm": "matroska",
};

async function toAudio(
    t: Tools,
    input: EngineInput,
    format: "wav" | "mp3",
    timeoutMs: number,
    signal: AbortSignal,
) {
    if (t.ffmpeg === null)
        throw new Error(
            "this recording needs ffmpeg to become audio first; install it or set QUOTECASE_FFMPEG_BIN",
        );
    const demuxer = DEMUXER[input.mime];
    if (demuxer === undefined) throw new Error(`${input.mime} can't be transcribed`);
    const out = `${t.temp()}.${format}`;
    const codec = format === "wav" ? ["-c:a", "pcm_s16le"] : ["-b:a", "32k"];
    try {
        await t.run(
            t.ffmpeg,
            [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-protocol_whitelist",
                "file",
                "-f",
                demuxer,
                "-i",
                input.path,
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                ...codec,
                "-f",
                format,
                out,
            ],
            { timeoutMs, signal },
        );
    } catch (err) {
        // A failed, timed-out or cancelled run can leave half a file.
        await unlink(out).catch(() => {});
        throw err;
    }
    return out;
}

const seconds = (n: unknown) =>
    typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;

function speakerLabel(raw: unknown): string {
    if (typeof raw === "number") return `Speaker ${raw + 1}`;
    if (typeof raw === "string" && raw.trim() !== "") {
        const n = /^(?:speaker[_ ]?)?(\d{1,3})$/i.exec(raw.trim());
        return n ? `Speaker ${Number(n[1]) + 1}` : clip(printable(raw.trim()), 60);
    }
    return "";
}

/** whisper.cpp's JSON output (-oj): transcription[] with offsets in milliseconds. */
export function parseWhisperJson(json: unknown): Transcript {
    const doc = json as {
        result?: { language?: unknown };
        transcription?: {
            offsets?: { from?: unknown; to?: unknown };
            text?: unknown;
            speaker?: unknown;
            speaker_turn_next?: unknown;
        }[];
    };
    if (!Array.isArray(doc?.transcription)) throw new Error("whisper.cpp wrote no transcription");
    const segments: SegmentInput[] = [];
    let turn = 0;
    const turns = doc.transcription.some((s) => s.speaker_turn_next !== undefined);
    for (const s of doc.transcription) {
        const from = Number(s.offsets?.from);
        const to = Number(s.offsets?.to);
        const text = typeof s.text === "string" ? s.text.trim() : "";
        if (text !== "" && Number.isFinite(from) && Number.isFinite(to))
            segments.push({
                startMs: Math.max(0, Math.round(from)),
                endMs: Math.max(0, Math.round(to)),
                speaker:
                    s.speaker !== undefined
                        ? speakerLabel(s.speaker)
                        : turns
                          ? `Speaker ${(turn % 2) + 1}`
                          : "",
                text,
            });
        if (s.speaker_turn_next === true) turn++;
    }
    const last = segments.at(-1);
    return {
        segments,
        language: typeof doc.result?.language === "string" ? doc.result.language : null,
        durationMs: last ? last.endMs : null,
    };
}

/** A local whisper.cpp binary (whisper-cli) and a ggml model. */
export class WhisperEngine implements Engine {
    readonly name = "whisper";
    private readonly o: Tools & {
        binary: string;
        model: string;
        language: string;
        threads: number;
        timeoutMs: number;
    };

    constructor(
        o: Tools & {
            binary: string;
            model: string;
            language: string;
            threads: number;
            timeoutMs: number;
        },
    ) {
        this.o = o;
    }

    async transcribe(input: EngineInput, signal: AbortSignal): Promise<Transcript> {
        const made: string[] = [];
        try {
            let audio = input.path;
            // whisper.cpp wants 16 kHz mono WAV; ffmpeg makes it from anything else.
            if (this.o.ffmpeg !== null || input.mime !== "audio/wav") {
                audio = await toAudio(this.o, input, "wav", this.o.timeoutMs, signal);
                made.push(audio);
            }
            const out = this.o.temp();
            made.push(`${out}.json`);
            await this.o.run(
                this.o.binary,
                [
                    "-m",
                    this.o.model,
                    "-f",
                    audio,
                    "-l",
                    this.o.language,
                    "-t",
                    String(this.o.threads),
                    "-oj",
                    "-of",
                    out,
                    "-np",
                ],
                { timeoutMs: this.o.timeoutMs, signal },
            );
            return parseWhisperJson(JSON.parse(await readFile(`${out}.json`, "utf8")));
        } finally {
            for (const f of made) await unlink(f).catch(() => {});
        }
    }
}

/** OpenAI's verbose_json transcription answer, which compatible servers also give. */
export function parseVerboseJson(json: unknown): Transcript {
    const doc = json as {
        text?: unknown;
        language?: unknown;
        duration?: unknown;
        segments?: { start?: unknown; end?: unknown; text?: unknown; speaker?: unknown }[];
    };
    const segments: SegmentInput[] = [];
    for (const s of Array.isArray(doc?.segments) ? doc.segments : []) {
        const start = seconds(s.start);
        const end = seconds(s.end);
        const text = typeof s.text === "string" ? s.text.trim() : "";
        if (text !== "" && start !== null && end !== null)
            segments.push({
                startMs: start,
                endMs: Math.max(start, end),
                speaker: speakerLabel(s.speaker),
                text,
            });
    }
    const duration = seconds(doc?.duration);
    if (segments.length === 0 && typeof doc?.text === "string" && doc.text.trim() !== "")
        segments.push({ startMs: 0, endMs: duration ?? 0, speaker: "", text: doc.text.trim() });
    return {
        segments,
        language: typeof doc?.language === "string" ? doc.language : null,
        durationMs: duration,
    };
}

/** Any OpenAI-compatible /audio/transcriptions endpoint, with a key from the environment. */
export class ApiEngine implements Engine {
    readonly name = "api";
    private readonly o: Tools & {
        url: string;
        apiKey: string;
        model: string;
        language: string;
        maxBytes: number;
        timeoutMs: number;
        fetch: FetchLike;
    };

    constructor(o: ApiEngine["o"]) {
        this.o = o;
    }

    async transcribe(input: EngineInput, signal: AbortSignal): Promise<Transcript> {
        const made: string[] = [];
        try {
            let audio = input.path;
            let mime = input.mime;
            // Video, and audio larger than the endpoint accepts, go as small MP3 when ffmpeg is here.
            if (
                this.o.ffmpeg !== null &&
                (input.kind === "video" || (await stat(audio)).size > this.o.maxBytes)
            ) {
                audio = await toAudio(this.o, input, "mp3", this.o.timeoutMs, signal);
                mime = "audio/mpeg";
                made.push(audio);
            }
            const size = (await stat(audio)).size;
            if (size > this.o.maxBytes)
                throw new Error(
                    `the audio is ${Math.ceil(size / 1048576)} MB and the endpoint accepts ${Math.floor(this.o.maxBytes / 1048576)} MB; install ffmpeg or raise QUOTECASE_TRANSCRIBE_MAX_MB`,
                );
            const form = new FormData();
            // A fixed name: the uploader's file name never leaves the server.
            form.set(
                "file",
                await openAsBlob(audio, { type: mime }),
                `recording.${mime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin"}`,
            );
            form.set("model", this.o.model);
            form.set("response_format", "verbose_json");
            form.append("timestamp_granularities[]", "segment");
            if (this.o.language !== "auto") form.set("language", this.o.language);
            const res = await this.o.fetch(`${this.o.url}/audio/transcriptions`, {
                method: "POST",
                headers: { authorization: `Bearer ${this.o.apiKey}`, accept: "application/json" },
                body: form,
                redirect: "error",
                signal: AbortSignal.any([signal, AbortSignal.timeout(this.o.timeoutMs)]),
            });
            const body = await res.text();
            if (!res.ok)
                throw new Error(
                    `the transcription endpoint answered ${res.status}: ${clip(printable(body), 200)}`,
                );
            let json: unknown;
            try {
                json = JSON.parse(body);
            } catch {
                throw new Error("the transcription endpoint did not answer with JSON");
            }
            return parseVerboseJson(json);
        } finally {
            for (const f of made) await unlink(f).catch(() => {});
        }
    }
}
