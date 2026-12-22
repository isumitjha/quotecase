import {
    checkPassword,
    checkTotp,
    dummyHash,
    hashPassword,
    newSecret,
    newTotpSecret,
    otpauthUri,
} from "../auth.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { ipKey, LIMITS } from "../limits.ts";
import { enqueue } from "../mail.ts";
import {
    actor,
    audit,
    type Ctx,
    email,
    isAdmin,
    isOperator,
    iso,
    line,
    type P,
    requireUser,
    type UserRow,
    type Viewer,
} from "./context.ts";

// People sign in in one of two ways. Invited members get one-time links by email until they set
// a password and an authenticator app (TOTP); from then on, only the password and a code work.
// The first admin is made on the server with the CLI, which prints a password and TOTP secret.

export function userById(ctx: Ctx, id: number): UserRow | null {
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) ?? null;
}

function userJson(u: UserRow) {
    return {
        id: u.id,
        email: u.email,
        name: u.name,
        admin: u.admin === 1,
        disabled: u.disabled === 1,
        signIn: u.password_hash === null ? "email link" : "password and code",
        createdAt: iso(u.created_at),
    };
}

export function me(ctx: Ctx, v: Viewer, _p: P) {
    const id = requireUser(v);
    return {
        user: userJson(userById(ctx, id) as UserRow),
        pendingTotp: v.user?.totp_pending !== null,
    };
}

/** Emails a one-time sign-in link. Used for invitations and for "email me a link". */
function sendSignInLink(
    ctx: Ctx,
    userId: number,
    to: string,
    subject: string,
    intro: string,
): void {
    const token = ctx.auth.createSignInLink(userId);
    enqueue(ctx, {
        to,
        subject,
        text: `${intro}\n\nOpen this link to sign in to ${ctx.settings.name}. It works once, within 30 minutes:\n\n${ctx.baseUrl}/login/link?token=${token}\n\nIf you didn't expect this email, you can ignore it.\n`,
    });
}

/** Makes an account for someone invited to a project, and emails them a sign-in link. */
export function inviteUser(
    ctx: Ctx,
    v: Viewer,
    address: string,
    name: string,
    projectName: string,
): number {
    const { id } = ctx.db.run("INSERT INTO users (email, name, created_at) VALUES ($e, $n, $now)", {
        e: address,
        n: name,
        now: ctx.now(),
    });
    sendSignInLink(
        ctx,
        id,
        address,
        `You're invited to ${projectName}`,
        `${v.user?.name || v.user?.email || "An admin"} invited you to the research project "${projectName}".`,
    );
    audit(ctx, actor(v), "user.invite", id);
    return id;
}

export function listUsers(ctx: Ctx, v: Viewer, _p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can list accounts");
    return { users: ctx.db.all<UserRow>("SELECT * FROM users ORDER BY email").map(userJson) };
}

function credentials(ctx: Ctx, address: string) {
    const password = newSecret(18);
    const totp = newTotpSecret();
    return {
        password,
        totpSecret: totp,
        otpauth: otpauthUri(totp, address, ctx.settings.name),
        hash: hashPassword(password),
    };
}

/**
 * Creates an account. From the CLI on the server it gets a password and TOTP secret, printed
 * once; an admin in the app invites instead, and the person signs in with an emailed link.
 */
export function createUser(ctx: Ctx, v: Viewer, p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can create accounts");
    const address = email(p.email);
    if (ctx.db.get("SELECT 1 FROM users WHERE email = $e", { e: address }))
        throw conflict("that account exists already");
    const name = line(p.name ?? "", "name", 0, 120);
    const admin = p.admin === true ? 1 : 0;
    if (!isOperator(v)) {
        const id = inviteUser(ctx, v, address, name, ctx.settings.name);
        ctx.db.run("UPDATE users SET admin = $a WHERE id = $id", { a: admin, id });
        return { user: userJson(userById(ctx, id) as UserRow), invited: true };
    }
    const c = credentials(ctx, address);
    const { id } = ctx.db.run(
        "INSERT INTO users (email, name, admin, password_hash, totp_secret, created_at) VALUES ($e, $n, $a, $h, $t, $now)",
        { e: address, n: name, a: admin, h: c.hash, t: c.totpSecret, now: ctx.now() },
    );
    audit(ctx, actor(v), "user.create", id, { admin: admin === 1 });
    return {
        user: userJson(userById(ctx, id) as UserRow),
        password: c.password,
        totpSecret: c.totpSecret,
        otpauth: c.otpauth,
    };
}

export function updateUser(ctx: Ctx, v: Viewer, p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can change accounts");
    const row = userById(ctx, Number(p.user));
    if (row === null) throw notFound("no such account");
    if (v.user?.id === row.id && (p.admin === false || p.disabled === true))
        throw conflict("you can't remove your own admin role or disable yourself");
    ctx.db.run("UPDATE users SET name = $n, admin = $a, disabled = $d WHERE id = $id", {
        n: p.name === undefined ? row.name : line(p.name, "name", 0, 120),
        a: p.admin === undefined ? row.admin : p.admin ? 1 : 0,
        d: p.disabled === undefined ? row.disabled : p.disabled ? 1 : 0,
        id: row.id,
    });
    if (p.disabled === true) {
        ctx.db.run("DELETE FROM sessions WHERE user_id = $id", { id: row.id });
        ctx.db.run("DELETE FROM api_tokens WHERE user_id = $id", { id: row.id });
    }
    audit(ctx, actor(v), "user.update", row.id, { admin: p.admin, disabled: p.disabled });
    return { user: userJson(userById(ctx, row.id) as UserRow) };
}

/** New password and TOTP secret (CLI only); signs the person out everywhere. */
export function resetUser(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    const row = ctx.db.get<UserRow>("SELECT * FROM users WHERE email = $e", { e: address });
    if (row === undefined) throw notFound("no such account");
    const c = credentials(ctx, address);
    ctx.db.run(
        "UPDATE users SET password_hash = $h, totp_secret = $t, totp_pending = NULL, totp_last_step = 0 WHERE id = $id",
        { h: c.hash, t: c.totpSecret, id: row.id },
    );
    ctx.db.run("DELETE FROM sessions WHERE user_id = $id", { id: row.id });
    ctx.db.run("DELETE FROM api_tokens WHERE user_id = $id", { id: row.id });
    audit(ctx, actor(v), "user.reset", row.id);
    return { email: address, password: c.password, totpSecret: c.totpSecret, otpauth: c.otpauth };
}

// --- signing in ----------------------------------------------------------------------------------

const WRONG = "wrong email, password or code";

/**
 * Checks a password sign-in. Limited per address and per IP; the same answer, after the same
 * amount of work, whichever part was wrong; each TOTP code works only once.
 */
export function signIn(
    ctx: Ctx,
    ip: string,
    address: string,
    password: string,
    code: string,
): number {
    ctx.limiter.take("loginIp", ipKey(ip));
    const normal = address.trim().toLowerCase().slice(0, 254);
    ctx.limiter.take("loginEmail", `${normal}\u0000${ipKey(ip)}`);
    const row = ctx.db.get<UserRow>("SELECT * FROM users WHERE email = $e", { e: normal });
    const passwordOk = checkPassword(password.slice(0, 1000), row?.password_hash ?? dummyHash());
    const step =
        row?.totp_secret == null
            ? null
            : checkTotp(row.totp_secret, code.trim(), ctx.now(), row.totp_last_step);
    const account = row === undefined ? "" : `user:${row.id}`;
    // Paused after too many wrong codes with the right password; the answer doesn't say so.
    const paused = row !== undefined && ctx.limiter.spent("totpUser", account);
    if (row !== undefined && row.disabled === 0 && passwordOk && step === null && !paused) {
        if (ctx.limiter.hit("totpUser", account) === LIMITS.totpUser[0]) {
            enqueue(ctx, {
                to: row.email,
                subject: `Sign-ins to ${ctx.settings.name} are paused for your account`,
                text: `Someone entered your password with wrong authenticator codes ${LIMITS.totpUser[0]} times. Signing in with a password is paused for your account for ${LIMITS.totpUser[1] / 60_000} minutes.\n\nIf this wasn't you, your password is known to someone else: sign in after the pause and set a new password and authenticator app on your Account page (${ctx.baseUrl}/account), or ask an admin to disable your account.\n`,
            });
            audit(ctx, `ip:${ip}`, "user.signin_paused", row.id);
        }
    }
    if (row === undefined || row.disabled === 1 || !passwordOk || step === null || paused) {
        audit(ctx, `ip:${ip}`, "user.signin_failed");
        throw new ApiError(401, WRONG);
    }
    // Only one sign-in can use a step, even if two arrive at once.
    const used = ctx.db.run(
        "UPDATE users SET totp_last_step = $s WHERE id = $id AND totp_last_step < $s",
        {
            s: step,
            id: row.id,
        },
    );
    if (used.changes !== 1) throw new ApiError(401, WRONG);
    audit(ctx, `user:${row.email}`, "user.signin", "", { ip, via: "password" });
    return row.id;
}

/**
 * "Email me a sign-in link". The answer is the same whether or not the address has an account,
 * so the form can't be used to find out who is a member.
 */
export function requestSignInLink(ctx: Ctx, v: Viewer, p: P) {
    ctx.limiter.take("linkIp", ipKey(v.ip));
    const address = email(p.email);
    ctx.limiter.take("linkEmail", address);
    const row = ctx.db.get<UserRow>("SELECT * FROM users WHERE email = $e", { e: address });
    if (row !== undefined && row.disabled === 0 && row.password_hash === null)
        sendSignInLink(
            ctx,
            row.id,
            address,
            `Sign in to ${ctx.settings.name}`,
            "You asked for a sign-in link.",
        );
    return {
        sent: true,
        message: "If that address has an account that signs in by email, a link is on its way.",
    };
}

// --- your own account ------------------------------------------------------------------------

/** Starts setting up a password and an authenticator app: a new secret, shown once. */
export function beginTotp(ctx: Ctx, v: Viewer, _p: P) {
    const id = requireUser(v);
    const secret = newTotpSecret();
    ctx.db.run("UPDATE users SET totp_pending = $s WHERE id = $id", { s: secret, id });
    const row = userById(ctx, id) as UserRow;
    return { totpSecret: secret, otpauth: otpauthUri(secret, row.email, ctx.settings.name) };
}

/** Finishes it: a new password and a current code from the app. Email links stop working. */
export function finishTotp(ctx: Ctx, v: Viewer, p: P) {
    const id = requireUser(v);
    const row = userById(ctx, id) as UserRow;
    if (row.totp_pending === null) throw conflict("start by getting a new authenticator secret");
    const password = String(p.password ?? "");
    if (password.length < 12) throw badRequest("password must be at least 12 characters");
    if (password.length > 1000) throw badRequest("password is too long");
    if (
        row.password_hash !== null &&
        !checkPassword(String(p.currentPassword ?? ""), row.password_hash)
    )
        throw new ApiError(401, "your current password is wrong");
    const step = checkTotp(row.totp_pending, String(p.code ?? "").trim(), ctx.now(), 0);
    if (step === null)
        throw badRequest(
            "that code doesn't match; check the time on your device and try a new code",
        );
    ctx.db.run(
        "UPDATE users SET password_hash = $h, totp_secret = totp_pending, totp_pending = NULL, totp_last_step = $s WHERE id = $id",
        { h: hashPassword(password), s: step, id },
    );
    ctx.db.run("DELETE FROM magic_links WHERE user_id = $id", { id });
    audit(ctx, actor(v), "user.totp", id);
    return { user: userJson(userById(ctx, id) as UserRow) };
}

export function listApiTokens(ctx: Ctx, v: Viewer, _p: P) {
    const id = requireUser(v);
    const rows = ctx.db.all<{
        id: number;
        label: string;
        created_at: number;
        last_used_at: number | null;
    }>(
        "SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = $u ORDER BY id",
        { u: id },
    );
    return {
        tokens: rows.map((t) => ({
            id: t.id,
            label: t.label,
            createdAt: iso(t.created_at),
            lastUsedAt: iso(t.last_used_at),
        })),
    };
}

export function createApiToken(ctx: Ctx, v: Viewer, p: P) {
    const label = line(p.label, "label", 1, 80);
    let owner = v.user?.id ?? null;
    if (owner === null) {
        // The CLI on the server makes tokens for a named account.
        const row = ctx.db.get<{ id: number }>("SELECT id FROM users WHERE email = $e", {
            e: email(p.email),
        });
        if (row === undefined) throw notFound("no such account; create one with create-user");
        owner = row.id;
    }
    const { id, token } = ctx.auth.createApiToken(owner, label);
    audit(ctx, actor(v), "token.create", id);
    return { id, label, token };
}

export function revokeApiToken(ctx: Ctx, v: Viewer, p: P) {
    const r = isOperator(v)
        ? ctx.db.run("DELETE FROM api_tokens WHERE id = $id", { id: Number(p.token) })
        : ctx.db.run("DELETE FROM api_tokens WHERE id = $id AND user_id = $u", {
              id: Number(p.token),
              u: requireUser(v),
          });
    if (r.changes === 0) throw notFound("no such token");
    audit(ctx, actor(v), "token.revoke", Number(p.token));
    return { removed: Number(p.token) };
}

export function listAudit(ctx: Ctx, v: Viewer, p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can read the audit log");
    const rows = ctx.db.all<{
        id: number;
        at: number;
        actor: string;
        action: string;
        subject: string;
        detail: string;
    }>(
        `SELECT * FROM audit WHERE ($action IS NULL OR action LIKE $action || '%')
         ORDER BY id DESC LIMIT $limit OFFSET $offset`,
        {
            action: (p.action as string | undefined) ?? null,
            limit: (p.limit as number | undefined) ?? 100,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return {
        entries: rows.map((r) => ({
            id: r.id,
            at: iso(r.at),
            actor: r.actor,
            action: r.action,
            subject: r.subject,
            detail: r.detail,
        })),
    };
}
