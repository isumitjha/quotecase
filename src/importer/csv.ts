/** Parses CSV (RFC 4180): quoted fields, doubled quotes, commas and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    let fieldStarted = false;
    const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const endRow = () => {
        row.push(field);
        if (row.some((f) => f !== "")) rows.push(row);
        row = [];
        field = "";
        fieldStarted = false;
    };
    for (let i = 0; i < s.length; i++) {
        const c = s[i] as string;
        if (quoted) {
            if (c === '"') {
                if (s[i + 1] === '"') {
                    field += '"';
                    i++;
                } else quoted = false;
            } else field += c;
        } else if (c === '"' && !fieldStarted) {
            quoted = true;
            fieldStarted = true;
        } else if (c === ",") {
            row.push(field);
            field = "";
            fieldStarted = false;
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && s[i + 1] === "\n") i++;
            endRow();
        } else {
            field += c;
            fieldStarted = true;
        }
    }
    if (field !== "" || row.length > 0) endRow();
    return rows;
}
