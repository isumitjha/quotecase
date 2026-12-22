import { ZipReader } from "../importer/zip.ts";

// The text of a Word (.docx) document, read from its main XML part without unpacking anything
// to disk or running anything. Only the five XML entities and character references are decoded;
// a DTD or any other entity is never expanded.

const LIMITS = {
    maxEntries: 10_000,
    maxEntryBytes: 50 * 1024 * 1024,
    maxTotalBytes: 60 * 1024 * 1024,
};

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decode(s: string): string {
    return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
        if (!e.startsWith("#")) return ENTITIES[e] as string;
        const code = e[1] === "x" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

/** The paragraphs of a document.xml, as plain text. */
export function docxParagraphs(xml: string): string[] {
    const body = xml
        // Paragraph properties hold tab stops, not tabs.
        .replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/g, "")
        // Alternate content repeats a text box for older readers: keep one copy.
        .replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, "");
    const out: string[] = [];
    let para = "";
    // Text, tabs and breaks in order; deleted text (w:delText) and field codes are not w:t.
    for (const m of body.matchAll(
        /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<\/w:p>|<w:p\b[^>]*\/>/g,
    )) {
        if (m[1] !== undefined) para += decode(m[1]);
        else if (m[2] === "tab") para += "\t";
        else if (m[2] !== undefined) para += "\n";
        else {
            if (para.trim() !== "") out.push(para.trim());
            para = "";
        }
    }
    if (para.trim() !== "") out.push(para.trim());
    return out;
}

/** The text of the .docx at `path`, paragraphs separated by blank lines. */
export function docxText(path: string): string {
    const zip = new ZipReader(path, LIMITS);
    try {
        const entry = (name: string) => zip.entries.find((e) => e.name === name);
        // The package's relationships name the main part; it is almost always word/document.xml.
        const rels = entry("_rels/.rels");
        const target = rels
            ? /<Relationship\b[^>]*Type="[^"]*\/officeDocument"[^>]*Target="\/?([^"]+)"/.exec(
                  zip.extract(rels).toString("utf8"),
              )?.[1]
            : undefined;
        const main = entry(target ?? "word/document.xml") ?? entry("word/document.xml");
        if (main === undefined) throw new Error("it has no document text");
        return docxParagraphs(zip.extract(main).toString("utf8")).join("\n\n");
    } finally {
        zip.close();
    }
}
