import { createHash, createHmac } from "node:crypto";
import type { S3Config } from "./config.ts";

// AWS Signature Version 4 for S3-compatible stores: presigned GET URLs, so members' players
// fetch recordings straight from the bucket for a few minutes, and signed headers for the
// server's own PUT, GET and DELETE requests.

/** RFC 3986 encoding, which SigV4 requires (encodeURIComponent leaves !'()* alone). */
function uriEncode(text: string): string {
    return encodeURIComponent(text).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

const hmac = (key: Buffer | string, data: string) =>
    createHmac("sha256", key).update(data).digest();
const sha256hex = (data: string) => createHash("sha256").update(data).digest("hex");

function target(s3: S3Config, key: string) {
    const endpoint = new URL(s3.endpoint);
    const host = s3.pathStyle ? endpoint.host : `${s3.bucket}.${endpoint.host}`;
    const objectPath = key.split("/").map(uriEncode).join("/");
    const path = s3.pathStyle ? `/${uriEncode(s3.bucket)}/${objectPath}` : `/${objectPath}`;
    return { origin: `${endpoint.protocol}//${host}`, host, path };
}

function stamps(now: number) {
    const stamp = new Date(now)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    return { stamp, day: stamp.slice(0, 8) };
}

function signature(
    s3: S3Config,
    day: string,
    stamp: string,
    scope: string,
    canonical: string,
): string {
    const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonical)].join("\n");
    let key = hmac(`AWS4${s3.secretAccessKey}`, day);
    for (const part of [s3.region, "s3", "aws4_request"]) key = hmac(key, part);
    return createHmac("sha256", key).update(toSign).digest("hex");
}

export function presignGet(
    s3: S3Config,
    key: string,
    o: { now: number; expiresSeconds: number; contentType?: string; disposition?: string },
): string {
    const { origin, host, path } = target(s3, key);
    const { stamp, day } = stamps(o.now);
    const scope = `${day}/${s3.region}/s3/aws4_request`;
    const query: [string, string][] = [
        ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
        ["X-Amz-Credential", `${s3.accessKeyId}/${scope}`],
        ["X-Amz-Date", stamp],
        ["X-Amz-Expires", String(o.expiresSeconds)],
        ["X-Amz-SignedHeaders", "host"],
    ];
    if (o.contentType) query.push(["response-content-type", o.contentType]);
    if (o.disposition) query.push(["response-content-disposition", o.disposition]);
    const canonicalQuery = query
        .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    const canonical = [
        "GET",
        path,
        canonicalQuery,
        `host:${host}`,
        "",
        "host",
        "UNSIGNED-PAYLOAD",
    ].join("\n");
    return `${origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature(s3, day, stamp, scope, canonical)}`;
}

/** The URL and headers of a signed request for one object; the body is not part of the signature. */
export function signRequest(
    s3: S3Config,
    method: "GET" | "PUT" | "DELETE",
    key: string,
    now: number,
): { url: string; headers: Record<string, string> } {
    const { origin, host, path } = target(s3, key);
    const { stamp, day } = stamps(now);
    const scope = `${day}/${s3.region}/s3/aws4_request`;
    const signed = "host;x-amz-content-sha256;x-amz-date";
    const canonical = [
        method,
        path,
        "",
        `host:${host}`,
        "x-amz-content-sha256:UNSIGNED-PAYLOAD",
        `x-amz-date:${stamp}`,
        "",
        signed,
        "UNSIGNED-PAYLOAD",
    ].join("\n");
    return {
        url: `${origin}${path}`,
        headers: {
            "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
            "x-amz-date": stamp,
            authorization: `AWS4-HMAC-SHA256 Credential=${s3.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature(s3, day, stamp, scope, canonical)}`,
        },
    };
}

/** The origin players are redirected to, for the content security policy. */
export function bucketOrigin(s3: S3Config): string {
    return target(s3, "x").origin;
}
