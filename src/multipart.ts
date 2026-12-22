import { ApiError } from "./errors.ts";

// A streaming reader for the upload form (multipart/form-data): small text fields are read
// into memory, and the one file field is handed on as a stream of bytes as it arrives, so a
// recording of any size never sits in memory. Fields must come before the file, as the
// upload form sends them.

const MAX_FIELDS = 30;
const MAX_FIELD_BYTES = 16 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;

export interface MultipartUpload {
    fields: Map<string, string>;
    /** The file's name as the browser sent it: shown to members, never used as a path. */
    filename: string;
    file: AsyncIterable<Uint8Array>;
}

const bad = (why: string) => new ApiError(400, `the upload form is malformed: ${why}`);

export function boundaryOf(contentType: string | null): string | null {
    const m = /^multipart\/form-data\s*;.*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(
        contentType ?? "",
    );
    return m ? ((m[1] ?? m[2]) as string) : null;
}

function headerValue(headers: string, name: string): string | null {
    const m = new RegExp(`^${name}:\\s*(.*)$`, "im").exec(headers);
    return m ? (m[1] as string).trim() : null;
}

function dispositionParam(disposition: string, key: string): string | null {
    const m = new RegExp(`;\\s*${key}="((?:[^"\\\\]|\\\\.)*)"`, "i").exec(disposition);
    return m ? (m[1] as string).replace(/\\(.)/g, "$1") : null;
}

/**
 * Reads fields until the file part starts, then returns them with the file's bytes as a stream.
 * The stream ends at the closing boundary; anything after the file is ignored.
 */
export async function readMultipart(
    body: AsyncIterable<Uint8Array>,
    boundary: string,
): Promise<MultipartUpload> {
    const iterator = body[Symbol.asyncIterator]();
    let buf = Buffer.alloc(0);
    let done = false;
    const more = async (): Promise<boolean> => {
        if (done) return false;
        const r = await iterator.next();
        if (r.done) {
            done = true;
            return false;
        }
        buf = Buffer.concat([buf, Buffer.from(r.value)]);
        return true;
    };
    const delimiter = Buffer.from(`\r\n--${boundary}`);
    // The body starts with the boundary without the leading line break.
    buf = Buffer.from("\r\n");
    const fields = new Map<string, string>();
    for (let parts = 0; parts <= MAX_FIELDS; parts++) {
        while (buf.indexOf(delimiter) < 0) {
            if (buf.length > MAX_HEADER_BYTES + delimiter.length) throw bad("expected a boundary");
            if (!(await more())) throw bad("it ended early");
        }
        buf = buf.subarray(buf.indexOf(delimiter) + delimiter.length);
        while (buf.length < 2 && (await more())) {}
        if (buf.subarray(0, 2).toString() === "--") throw bad("there is no file in it");
        let end = buf.indexOf("\r\n\r\n");
        while (end < 0) {
            if (buf.length > MAX_HEADER_BYTES) throw bad("a part's headers are too long");
            if (!(await more())) throw bad("it ended early");
            end = buf.indexOf("\r\n\r\n");
        }
        const headers = buf.subarray(2, end).toString("utf8");
        buf = buf.subarray(end + 4);
        const disposition = headerValue(headers, "content-disposition") ?? "";
        const name = dispositionParam(disposition, "name");
        if (name === null) throw bad("a part has no name");
        const filename = dispositionParam(disposition, "filename");
        if (filename !== null) {
            const file = (async function* () {
                while (true) {
                    const at = buf.indexOf(delimiter);
                    if (at >= 0) {
                        if (at > 0) yield buf.subarray(0, at);
                        return;
                    }
                    // Keep enough back to find a boundary split across two chunks.
                    const safe = buf.length - delimiter.length;
                    if (safe > 0) {
                        yield buf.subarray(0, safe);
                        buf = buf.subarray(safe);
                    }
                    if (!(await more())) throw bad("the file ended without a closing boundary");
                }
            })();
            return { fields, filename, file };
        }
        let at = buf.indexOf(delimiter);
        while (at < 0) {
            if (buf.length > MAX_FIELD_BYTES) throw bad(`field ${name} is too long`);
            if (!(await more())) throw bad("it ended early");
            at = buf.indexOf(delimiter);
        }
        fields.set(name, buf.subarray(0, at).toString("utf8"));
        buf = buf.subarray(at);
    }
    throw bad("too many fields");
}
