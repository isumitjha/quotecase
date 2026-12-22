import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";

// Reads entries from a .zip archive without unpacking it to disk. Entries are only ever read
// into memory, by name, within size limits; their paths are never used to write anything.

export class ZipError extends Error {}

export interface ZipEntry {
    name: string;
    method: number;
    crc: number;
    compressedSize: number;
    size: number;
    offset: number;
}

export interface ZipLimits {
    maxEntries: number;
    maxEntryBytes: number;
    maxTotalBytes: number;
}

export const DEFAULT_LIMITS: ZipLimits = {
    maxEntries: 20_000,
    maxEntryBytes: 200 * 1024 * 1024,
    maxTotalBytes: 1024 * 1024 * 1024,
};

export class ZipReader {
    private readonly fd: number;
    private readonly limits: ZipLimits;
    readonly entries: ZipEntry[] = [];
    private extracted = 0;

    constructor(path: string, limits: ZipLimits = DEFAULT_LIMITS) {
        this.limits = limits;
        this.fd = openSync(path, "r");
        try {
            this.readDirectory(fstatSync(this.fd).size);
        } catch (err) {
            closeSync(this.fd);
            throw err;
        }
    }

    private read(position: number, length: number): Buffer {
        const buf = Buffer.alloc(length);
        const n = readSync(this.fd, buf, 0, length, position);
        if (n !== length) throw new ZipError("the archive is truncated");
        return buf;
    }

    private readDirectory(size: number): void {
        const tail = Math.min(size, 22 + 65_535);
        const end = this.read(size - tail, tail);
        let at = -1;
        for (let i = end.length - 22; i >= 0; i--) {
            if (end.readUInt32LE(i) === 0x06054b50) {
                at = i;
                break;
            }
        }
        if (at < 0) throw new ZipError("not a .zip archive");
        const count = end.readUInt16LE(at + 10);
        const dirSize = end.readUInt32LE(at + 12);
        const dirOffset = end.readUInt32LE(at + 16);
        if (count === 0xffff || dirOffset === 0xffffffff)
            throw new ZipError("ZIP64 archives are not supported");
        if (count > this.limits.maxEntries)
            throw new ZipError(`the archive has more than ${this.limits.maxEntries} entries`);
        if (dirOffset + dirSize > size) throw new ZipError("the archive's directory is damaged");
        const dir = this.read(dirOffset, dirSize);
        let p = 0;
        for (let i = 0; i < count; i++) {
            if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50)
                throw new ZipError("the archive's directory is damaged");
            const flags = dir.readUInt16LE(p + 8);
            const nameLength = dir.readUInt16LE(p + 28);
            const next = p + 46 + nameLength + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
            const name = dir
                .subarray(p + 46, p + 46 + nameLength)
                .toString(flags & 0x800 ? "utf8" : "latin1");
            if ((flags & 1) === 0 && !name.endsWith("/"))
                this.entries.push({
                    name,
                    method: dir.readUInt16LE(p + 10),
                    crc: dir.readUInt32LE(p + 16),
                    compressedSize: dir.readUInt32LE(p + 20),
                    size: dir.readUInt32LE(p + 24),
                    offset: dir.readUInt32LE(p + 42),
                });
            p = next;
        }
    }

    /** The entry whose file name (ignoring folders and case) is `name`. */
    find(name: string): ZipEntry | undefined {
        const want = name.toLowerCase();
        return this.entries.find((e) => (e.name.split("/").pop() ?? "").toLowerCase() === want);
    }

    /** An entry's bytes, checked against its size and CRC, within the reader's limits. */
    extract(e: ZipEntry): Buffer {
        if (e.size > this.limits.maxEntryBytes)
            throw new ZipError(`${e.name} is larger than ${this.limits.maxEntryBytes} bytes`);
        if (this.extracted + e.size > this.limits.maxTotalBytes)
            throw new ZipError("the archive unpacks to more than the import allows");
        const head = this.read(e.offset, 30);
        if (head.readUInt32LE(0) !== 0x04034b50) throw new ZipError(`${e.name} is damaged`);
        const data = this.read(
            e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28),
            e.compressedSize,
        );
        let out: Buffer;
        if (e.method === 0) out = data;
        else if (e.method === 8) {
            try {
                // maxOutputLength stops a small entry that claims a small size from inflating to gigabytes.
                out = inflateRawSync(data, { maxOutputLength: Math.max(1, e.size) });
            } catch {
                throw new ZipError(`${e.name} could not be unpacked`);
            }
        } else throw new ZipError(`${e.name} uses an unsupported compression method`);
        if (out.length !== e.size || crc32(out) !== e.crc)
            throw new ZipError(`${e.name} is damaged`);
        this.extracted += out.length;
        return out;
    }

    close(): void {
        closeSync(this.fd);
    }
}
