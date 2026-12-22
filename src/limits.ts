import { ApiError } from "./errors.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** [how many, per how many milliseconds]. The local CLI is never limited. */
export const LIMITS = {
    loginIp: [10, 15 * MINUTE],
    // Per address and IP, so nobody can lock an account out from somewhere else.
    loginEmail: [5, 15 * MINUTE],
    // Per account, counting only the right password with a wrong code: someone who has the
    // password can't try codes from many addresses, and only they can trip it.
    totpUser: [10, 15 * MINUTE],
    linkEmail: [3, 15 * MINUTE],
    linkIp: [20, HOUR],
    shareIp: [120, 10 * MINUTE],
    // Players ask for many byte ranges while seeking, so media allows more.
    mediaIp: [2_000, 10 * MINUTE],
    uploadUser: [60, HOUR],
    // Model calls cost money; a runaway script should hit this first.
    aiUser: [60, HOUR],
    apiUser: [3_000, 10 * MINUTE],
} as const satisfies Record<string, readonly [number, number]>;

export type LimitName = keyof typeof LIMITS;

/**
 * The key an address is limited under. IPv6 users usually hold a whole /64, so the limit applies
 * to the /64; IPv4 addresses (also IPv4-mapped IPv6) count one by one.
 */
export function ipKey(ip: string): string {
    const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
    if (v4) return v4[1] as string;
    if (!ip.includes(":")) return ip;
    const [head = "", tail = ""] = ip.toLowerCase().split("%")[0]?.split("::") ?? [];
    const left = head === "" ? [] : head.split(":");
    const right = tail === "" ? [] : tail.split(":");
    const groups = ip.includes("::")
        ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
        : left;
    return `${groups
        .slice(0, 4)
        .map((g) => g.replace(/^0+(?=.)/, ""))
        .join(":")}::/64`;
}

/**
 * Fixed-window counters kept in memory. One process serves everything, so this is exact for
 * the process; the counters start again after a restart.
 */
export class Limiter {
    private readonly windows = new Map<string, { count: number; resetAt: number }>();
    private readonly now: () => number;

    constructor(now: () => number = Date.now) {
        this.now = now;
    }

    /** Whether `key` has used up its limit in the current window, without counting a hit. */
    spent(name: LimitName, key: string): boolean {
        const w = this.windows.get(`${name}\u0000${key}`);
        return w !== undefined && w.resetAt > this.now() && w.count >= LIMITS[name][0];
    }

    /** Counts one hit for `key` and returns how many there are in the current window. */
    hit(name: LimitName, key: string): number {
        const now = this.now();
        const id = `${name}\u0000${key}`;
        let w = this.windows.get(id);
        if (w === undefined || w.resetAt <= now) {
            w = { count: 0, resetAt: now + LIMITS[name][1] };
            this.windows.set(id, w);
            if (this.windows.size > 50_000) this.prune(now);
        }
        return ++w.count;
    }

    /** Counts one hit for `key`; throws 429 once it is over the limit. */
    take(name: LimitName, key: string): void {
        const [max] = LIMITS[name];
        const count = this.hit(name, key);
        const w = this.windows.get(`${name}\u0000${key}`) as { count: number; resetAt: number };
        const now = this.now();
        if (count > max) {
            throw new ApiError(
                429,
                "too many requests; try again later",
                Math.ceil((w.resetAt - now) / 1000),
            );
        }
    }

    private prune(now: number): void {
        for (const [id, w] of this.windows) if (w.resetAt <= now) this.windows.delete(id);
    }
}
