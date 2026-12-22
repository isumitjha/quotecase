// What an uploaded file is, from its first bytes. The name and the browser's content type are
// never trusted: they decide nothing about how the file is stored or served.

export interface Sniffed {
    kind: "audio" | "video" | "document";
    mime: string;
    /** Text whose words become a transcript at once: plain text, WebVTT, SubRip or Word. */
    text: "plain" | "vtt" | "srt" | "docx" | null;
}

const ascii = (b: Uint8Array, from: number, to: number) =>
    String.fromCharCode(...b.subarray(from, to));

function isUtf8Text(b: Uint8Array): boolean {
    if (b.length === 0) return false;
    if (b.includes(0)) return false;
    try {
        // A multi-byte character cut off at the end of the sample is fine.
        new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(0, Math.max(0, b.length - 4)));
        return true;
    } catch {
        return false;
    }
}

export function sniff(head: Uint8Array, name: string): Sniffed | null {
    const lower = name.toLowerCase();
    if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WAVE")
        return { kind: "audio", mime: "audio/wav", text: null };
    if (ascii(head, 0, 4) === "OggS") return { kind: "audio", mime: "audio/ogg", text: null };
    if (ascii(head, 0, 4) === "fLaC") return { kind: "audio", mime: "audio/flac", text: null };
    if (ascii(head, 0, 3) === "ID3") return { kind: "audio", mime: "audio/mpeg", text: null };
    if (head[0] === 0xff && head[1] !== undefined && (head[1] & 0xf6) === 0xf0)
        return { kind: "audio", mime: "audio/aac", text: null };
    if (head[0] === 0xff && head[1] !== undefined && (head[1] & 0xe0) === 0xe0)
        return { kind: "audio", mime: "audio/mpeg", text: null };
    if (ascii(head, 4, 8) === "ftyp") {
        const brand = ascii(head, 8, 12);
        if (brand === "M4A " || brand === "M4B ")
            return { kind: "audio", mime: "audio/mp4", text: null };
        if (brand === "qt  ") return { kind: "video", mime: "video/quicktime", text: null };
        return { kind: "video", mime: "video/mp4", text: null };
    }
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)
        return { kind: "video", mime: "video/webm", text: null };
    if (ascii(head, 0, 5) === "%PDF-")
        return { kind: "document", mime: "application/pdf", text: null };
    if (ascii(head, 0, 4) === "PK\u0003\u0004" && lower.endsWith(".docx"))
        return {
            kind: "document",
            mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            text: "docx",
        };
    if (!isUtf8Text(head)) return null;
    const start = new TextDecoder().decode(head).replace(/^﻿/, "");
    if (/^WEBVTT(?:[ \t\r\n]|$)/.test(start))
        return { kind: "document", mime: "text/vtt", text: "vtt" };
    if (/^\s*\d+\r?\n\d{1,2}:\d{2}:\d{2}[,.]\d{1,3} --> /.test(start))
        return { kind: "document", mime: "application/x-subrip", text: "srt" };
    return { kind: "document", mime: "text/plain", text: "plain" };
}
