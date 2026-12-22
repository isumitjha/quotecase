import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

// Running local programs (whisper.cpp, ffmpeg) without a shell. Programs are found only in
// absolute PATH entries, so a relative entry such as "." or "bin" can't make the server run a
// file someone left in its working directory. Arguments are always a list, file names are
// always absolute paths the server generated, and every run has a time limit.

function executable(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** An absolute path for `name`: itself if absolute, or the first match on an absolute PATH entry. */
export function findProgram(
    name: string,
    pathVar: string | undefined = process.env.PATH,
): string | null {
    if (name.includes("/") || name.includes("\\"))
        return isAbsolute(name) && executable(name) ? name : null;
    if (!/^[\w.+-]+$/.test(name)) return null;
    for (const dir of (pathVar ?? "").split(delimiter)) {
        if (!dir || !isAbsolute(dir)) continue;
        const candidate = join(dir, name);
        if (executable(candidate)) return candidate;
    }
    return null;
}

export type RunProgram = (
    file: string,
    args: string[],
    o: { timeoutMs: number; signal: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

const SENSITIVE = /^QUOTECASE_|KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i;

/** The environment for a child process: the server's own secrets are left out. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(env).filter(([k]) => !SENSITIVE.test(k)));
}

export const runProgram: RunProgram = (file, args, o) =>
    new Promise((resolve, reject) => {
        execFile(
            file,
            args,
            {
                shell: false,
                timeout: o.timeoutMs,
                killSignal: "SIGKILL",
                maxBuffer: 16 * 1024 * 1024,
                signal: o.signal,
                env: childEnv(),
                windowsHide: true,
            },
            (err, stdout, stderr) => {
                if (err) {
                    const why =
                        err.killed || (err as { code?: unknown }).code === "ABORT_ERR"
                            ? "it was stopped (time limit reached or the recording was deleted)"
                            : String(stderr || err.message)
                                  .trim()
                                  .split("\n")
                                  .slice(-3)
                                  .join(" ");
                    reject(new Error(`${file.split(/[\\/]/).pop()} failed: ${why.slice(0, 300)}`));
                } else resolve({ stdout: String(stdout), stderr: String(stderr) });
            },
        );
    });
