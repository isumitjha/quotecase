import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface S3Config {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    pathStyle: boolean;
}

export type TranscribeConfig =
    | {
          engine: "whisper";
          /** A name looked up on absolute PATH entries only, or an absolute path. */
          binary: string;
          model: string;
          language: string;
          threads: number;
          timeoutMs: number;
      }
    | {
          engine: "api";
          url: string;
          apiKey: string;
          model: string;
          language: string;
          maxBytes: number;
          timeoutMs: number;
      };

export interface AiConfig {
    url: string;
    model: string;
    apiKey: string | null;
    timeoutMs: number;
}

export interface Config {
    dataDir: string;
    dbPath: string;
    /** Where recordings stored on disk live; every path is generated inside it. */
    filesDir: string;
    baseUrl: string;
    host: string;
    port: number;
    name: string;
    /** smtp:// or smtps:// URL; null logs emails instead of sending them (development). */
    smtpUrl: string | null;
    mailFrom: string;
    trustProxy: boolean;
    s3: S3Config | null;
    maxUploadBytes: number;
    mediaUrlMinutes: number;
    transcribe: TranscribeConfig | null;
    /** ffmpeg, to turn video and other formats into audio for transcription; null if absent. */
    ffmpeg: string | null;
    ai: AiConfig | null;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
export function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

export function dataDir(env: Env): string {
    return resolve(env.QUOTECASE_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "quotecase.db");
}

const yes = (v: string | undefined) => ["1", "true", "yes"].includes((v ?? "").toLowerCase());

function whole(env: Env, name: string, fallback: number, min: number, max: number): number {
    const n = Number(env[name] || fallback);
    if (!Number.isInteger(n) || n < min || n > max)
        throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
    return n;
}

function httpUrl(value: string, name: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new ConfigError(`${name} is not a URL`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new ConfigError(`${name} must be an http or https URL`);
    if (url.username || url.password)
        throw new ConfigError(
            `${name} must not contain a user name or password; use the key setting`,
        );
    return url.href.replace(/\/+$/, "");
}

function s3Config(env: Env): S3Config | null {
    const bucket = env.QUOTECASE_S3_BUCKET;
    if (!bucket) return null;
    const accessKeyId = secret(env, "QUOTECASE_S3_ACCESS_KEY_ID");
    const secretAccessKey = secret(env, "QUOTECASE_S3_SECRET_ACCESS_KEY");
    if (!accessKeyId || !secretAccessKey) {
        throw new ConfigError(
            "QUOTECASE_S3_BUCKET is set, so QUOTECASE_S3_ACCESS_KEY_ID and QUOTECASE_S3_SECRET_ACCESS_KEY are needed too",
        );
    }
    const region = env.QUOTECASE_S3_REGION || "us-east-1";
    const custom = env.QUOTECASE_S3_ENDPOINT;
    const endpoint = new URL(
        httpUrl(custom || `https://s3.${region}.amazonaws.com`, "QUOTECASE_S3_ENDPOINT"),
    );
    return {
        endpoint: endpoint.origin,
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        // Custom endpoints (MinIO, R2, Backblaze and others) usually want path-style URLs.
        pathStyle: env.QUOTECASE_S3_PATH_STYLE ? yes(env.QUOTECASE_S3_PATH_STYLE) : Boolean(custom),
    };
}

function transcribeConfig(env: Env): TranscribeConfig | null {
    const engine = (env.QUOTECASE_TRANSCRIBE || "").toLowerCase();
    const language = (env.QUOTECASE_TRANSCRIBE_LANGUAGE || "auto").toLowerCase();
    if (!/^(auto|[a-z]{2,3})$/.test(language))
        throw new ConfigError(
            "QUOTECASE_TRANSCRIBE_LANGUAGE must be auto or a language code such as en",
        );
    const timeoutMs = whole(env, "QUOTECASE_TRANSCRIBE_TIMEOUT_MINUTES", 120, 1, 24 * 60) * 60_000;
    if (engine === "") return null;
    if (engine === "whisper") {
        const model = env.QUOTECASE_WHISPER_MODEL;
        if (!model || !isAbsolute(model))
            throw new ConfigError(
                "QUOTECASE_TRANSCRIBE=whisper needs QUOTECASE_WHISPER_MODEL, the absolute path of a ggml model file",
            );
        return {
            engine,
            binary: env.QUOTECASE_WHISPER_BIN || "whisper-cli",
            model,
            language,
            threads: whole(env, "QUOTECASE_WHISPER_THREADS", 4, 1, 64),
            timeoutMs,
        };
    }
    if (engine === "api") {
        const apiKey = secret(env, "QUOTECASE_TRANSCRIBE_API_KEY");
        if (!apiKey)
            throw new ConfigError("QUOTECASE_TRANSCRIBE=api needs QUOTECASE_TRANSCRIBE_API_KEY");
        return {
            engine,
            url: httpUrl(
                env.QUOTECASE_TRANSCRIBE_URL || "https://api.openai.com/v1",
                "QUOTECASE_TRANSCRIBE_URL",
            ),
            apiKey,
            model: env.QUOTECASE_TRANSCRIBE_MODEL || "whisper-1",
            language,
            maxBytes: whole(env, "QUOTECASE_TRANSCRIBE_MAX_MB", 25, 1, 2048) * 1024 * 1024,
            timeoutMs,
        };
    }
    throw new ConfigError("QUOTECASE_TRANSCRIBE must be whisper, api or unset");
}

function aiConfig(env: Env): AiConfig | null {
    const url = env.QUOTECASE_AI_URL;
    if (!url) return null;
    const model = env.QUOTECASE_AI_MODEL;
    if (!model)
        throw new ConfigError("QUOTECASE_AI_URL is set, so QUOTECASE_AI_MODEL is needed too");
    return {
        url: httpUrl(url, "QUOTECASE_AI_URL"),
        model,
        apiKey: secret(env, "QUOTECASE_AI_API_KEY") ?? null,
        timeoutMs: whole(env, "QUOTECASE_AI_TIMEOUT_SECONDS", 120, 5, 3600) * 1000,
    };
}

export function loadConfig(
    env: Env,
    findProgram: (name: string) => string | null = () => null,
): Config {
    const raw = (env.QUOTECASE_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`QUOTECASE_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "QUOTECASE_BASE_URL must be an origin such as https://research.example.com, without a path",
        );
    }
    const smtpUrl = secret(env, "QUOTECASE_SMTP_URL") ?? null;
    if (smtpUrl !== null && !/^smtps?:\/\//.test(smtpUrl)) {
        throw new ConfigError("QUOTECASE_SMTP_URL must start with smtp:// or smtps://");
    }
    const dir = dataDir(env);
    const ffmpegSetting = env.QUOTECASE_FFMPEG_BIN;
    const ffmpeg = ffmpegSetting === "off" ? null : findProgram(ffmpegSetting || "ffmpeg");
    if (ffmpeg === null && ffmpegSetting && ffmpegSetting !== "off")
        throw new ConfigError(
            `QUOTECASE_FFMPEG_BIN: ${ffmpegSetting} was not found (give an absolute path, or "off")`,
        );
    return {
        dataDir: dir,
        dbPath: dbPath(env),
        filesDir: resolve(env.QUOTECASE_FILES_DIR || join(dir, "files")),
        baseUrl: base.origin,
        host: env.QUOTECASE_HOST || "127.0.0.1",
        port: whole(env, "QUOTECASE_PORT", 8080, 1, 65535),
        name: (env.QUOTECASE_NAME || "quotecase").slice(0, 80),
        smtpUrl,
        mailFrom: env.QUOTECASE_MAIL_FROM || `quotecase <noreply@${base.hostname}>`,
        trustProxy: yes(env.QUOTECASE_TRUST_PROXY),
        s3: s3Config(env),
        maxUploadBytes: whole(env, "QUOTECASE_MAX_UPLOAD_MB", 2048, 1, 51_200) * 1024 * 1024,
        mediaUrlMinutes: whole(env, "QUOTECASE_MEDIA_URL_MINUTES", 60, 1, 720),
        transcribe: transcribeConfig(env),
        ffmpeg,
        ai: aiConfig(env),
    };
}
