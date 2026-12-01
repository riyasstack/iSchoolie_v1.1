/**
 * A local stand-in for WorkOS (User Management API + the hosted AuthKit pages) for tests, the
 * migration rehearsal and development without WorkOS keys. It is not WorkOS: it implements only
 * what iSchoolie and @workos-inc/authkit-nextjs call, closely enough that the real SDKs run
 * against it unchanged (point them here with WORKOS_API_HOSTNAME / WORKOS_API_PORT /
 * WORKOS_API_HTTPS=false).
 *
 *  AuthKit   GET  /user_management/authorize      sign-in / sign-up pages, email-code verification,
 *                                                  test Google and GitHub buttons
 *            POST /user_management/authenticate   authorization_code (PKCE S256) and refresh_token
 *                                                  (rotated; a replay within 30 s returns the same
 *                                                  result, as WorkOS documents)
 *            GET  /sso/jwks/:clientId             RS256 signing key
 *            GET  /user_management/sessions/logout
 *  Users     POST/GET /user_management/users, GET/PUT/DELETE /user_management/users/:id,
 *            GET /user_management/users/external_id/:id, GET …/:id/identities
 *  Resets    POST /user_management/password_reset (returns the link; sends nothing), GET/POST /reset-password
 *  Tests     GET  /__fake/emails?to=…   verification codes "sent" by the sign-in pages
 *            GET  /__fake/users
 *
 * Run alone: node scripts/fake-workos.mjs [--port 4455] [--state .data/fake-workos.json]
 * Defaults match scripts/dev-live.mjs --fake-workos. Passwords are kept as bcrypt hashes.
 */
import http from "node:http";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomInt, sign as rsaSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";

export const FAKE_CLIENT_ID = "client_fake_ischoolie";
export const FAKE_API_KEY = "sk_test_fake_ischoolie";
const CODE_TTL_MS = 10 * 60_000;
const REFRESH_GRACE_MS = 30_000;

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const newId = (prefix) => `${prefix}_01${randomBytes(12).toString("hex").toUpperCase()}`;
const token = () => randomBytes(24).toString("base64url");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const normEmail = (e) => String(e ?? "").trim().toLowerCase();
const isLocalUrl = (u) => {
  try {
    const url = new URL(u);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
};

/**
 * Starts the server. Options: port (0 = any), clientId, apiKey, stateFile (users and signing key
 * survive restarts), accessTtlSeconds (default 300), signOutUri (default redirect after logout),
 * appUrl (link on the reset page).
 */
export async function startFakeWorkOS(options = {}) {
  const clientId = options.clientId ?? FAKE_CLIENT_ID;
  const apiKey = options.apiKey ?? FAKE_API_KEY;
  const accessTtl = options.accessTtlSeconds ?? 300;
  const stateFile = options.stateFile ? path.resolve(options.stateFile) : null;

  /** @type {Map<string, any>} */
  const users = new Map();
  const sessions = new Map();
  const codes = new Map();
  const refreshTokens = new Map();
  const resets = new Map();
  const verifications = new Map();
  const outbox = [];
  let privateJwk;

  if (stateFile && existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    for (const u of saved.users ?? []) users.set(u.id, u);
    privateJwk = saved.key;
  }
  if (!privateJwk) privateJwk = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" });
  const privateKey = createPrivateKey({ key: privateJwk, format: "jwk" });
  const kid = `key_${createHash("sha256").update(privateJwk.n).digest("hex").slice(0, 16)}`;
  const publicJwk = { ...createPublicKey(privateKey).export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };

  const save = () => {
    if (!stateFile) return;
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ key: privateJwk, users: [...users.values()] }, null, 2));
  };
  save();

  let base = "";
  const now = () => new Date().toISOString();
  const byEmail = (email) => [...users.values()].find((u) => u.email === normEmail(email)) ?? null;
  const userJson = (u) => ({
    object: "user",
    id: u.id,
    email: u.email,
    email_verified: u.emailVerified,
    first_name: u.firstName ?? null,
    last_name: u.lastName ?? null,
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || null,
    profile_picture_url: null,
    last_sign_in_at: u.lastSignInAt ?? null,
    locale: null,
    created_at: u.createdAt,
    updated_at: u.updatedAt,
    external_id: u.externalId ?? null,
    metadata: u.metadata ?? {},
  });
  const createUser = (input) => {
    const t = now();
    const u = {
      id: newId("user"),
      email: normEmail(input.email),
      emailVerified: !!input.emailVerified,
      firstName: input.firstName ?? null,
      lastName: input.lastName ?? null,
      passwordHash: input.passwordHash ?? null,
      externalId: input.externalId ?? null,
      metadata: input.metadata ?? {},
      identities: [],
      createdAt: t,
      updatedAt: t,
      lastSignInAt: null,
    };
    users.set(u.id, u);
    save();
    return u;
  };

  function signJwt(payload) {
    const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const body = b64u(JSON.stringify(payload));
    return `${head}.${body}.${b64u(rsaSign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey))}`;
  }

  function issueTokens(session, user) {
    const iat = Math.floor(Date.now() / 1000);
    const accessToken = signJwt({
      iss: `${base}/user_management/${clientId}`,
      sub: user.id,
      sid: session.id,
      jti: newId("jti"),
      iat,
      exp: iat + accessTtl,
      auth_time: session.authTime,
    });
    const refreshToken = token();
    refreshTokens.set(refreshToken, { sessionId: session.id, consumedAt: null, result: null });
    return { user: userJson(user), access_token: accessToken, refresh_token: refreshToken, authentication_method: session.method };
  }

  // ---------------------------------------------------------------- HTML (fake AuthKit pages)
  const page = (title, body, status = 200) => ({
    status,
    type: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.45 system-ui,sans-serif;background:#f5f5f7;color:#1d1d1f;margin:0}main{max-width:420px;margin:40px auto;background:#fff;border-radius:18px;padding:28px;box-shadow:0 2px 16px #0001}
h1{font-size:22px;margin:0 0 6px}.note{font-size:13px;color:#6e6e73;margin:0 0 18px}label{display:block;font-weight:600;margin:12px 0 4px}input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #c7c7cc;border-radius:10px;font:inherit}
button{margin-top:16px;width:100%;padding:11px;border:0;border-radius:10px;background:#0071e3;color:#fff;font:inherit;font-weight:600;cursor:pointer}button.alt{background:#fff;color:#1d1d1f;border:1px solid #c7c7cc}
.err{background:#fde8e8;color:#b3261e;border-radius:10px;padding:8px 10px}a{color:#0071e3}</style></head>
<body><main>${body}<p class="note" style="margin-top:22px">Local test stand-in for WorkOS AuthKit — not the real WorkOS.</p></main></body></html>`,
  });
  const flowField = (flow) => `<input type="hidden" name="flow" value="${esc(b64u(JSON.stringify(flow)))}">`;
  const readFlow = (form) => {
    try {
      return JSON.parse(Buffer.from(String(form.flow ?? ""), "base64url").toString("utf8"));
    } catch {
      return null;
    }
  };
  const authorizeLink = (flow, screenHint) => {
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: flow.redirectUri, response_type: "code", provider: "authkit", code_challenge: flow.codeChallenge, code_challenge_method: "S256", screen_hint: screenHint });
    if (flow.state) q.set("state", flow.state);
    return `/user_management/authorize?${q}`;
  };

  function passwordPage(flow, { error, email } = {}) {
    const signUp = flow.screenHint === "sign-up";
    return page(
      signUp ? "Create your iSchoolie account" : "Sign in to iSchoolie",
      `<h1>${signUp ? "Create your iSchoolie account" : "Sign in to iSchoolie"}</h1>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/__authkit/password">${flowField(flow)}
${signUp ? `<label for="fn">First name</label><input id="fn" name="firstName" autocomplete="given-name"><label for="ln">Last name</label><input id="ln" name="lastName" autocomplete="family-name">` : ""}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" value="${esc(email ?? flow.loginHint ?? "")}" required>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="${signUp ? "new-password" : "current-password"}" required>
<button type="submit">${signUp ? "Create account" : "Continue"}</button></form>
<form method="get" action="/__authkit/oauth">${flowField(flow)}<button class="alt" name="provider" value="GoogleOAuth">Continue with Google (test)</button><button class="alt" name="provider" value="GitHubOAuth">Continue with GitHub (test)</button></form>
<p>${signUp ? `Already have an account? <a href="${esc(authorizeLink(flow, "sign-in"))}">Sign in</a>` : `No account? <a href="${esc(authorizeLink(flow, "sign-up"))}">Sign up</a>`}</p>`,
      error ? 400 : 200,
    );
  }

  function verifyPage(flow, user, method, error) {
    return page(
      "Verify your email",
      `<h1>Verify your email</h1><p>Enter the code we emailed to <strong>${esc(user.email)}</strong>.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/__authkit/verify">${flowField({ ...flow, userId: user.id, method })}
<label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required><button type="submit">Verify</button></form>`,
      error ? 400 : 200,
    );
  }

  function sendVerification(user) {
    const code = String(randomInt(100000, 1000000));
    verifications.set(user.id, { code, expiresAt: Date.now() + CODE_TTL_MS });
    outbox.push({ to: user.email, kind: "email-verification", code, createdAt: now() });
  }

  /** Signed in at "AuthKit": hand an authorization code back to the app's callback. */
  function complete(flow, user, method) {
    const code = token();
    codes.set(code, { userId: user.id, method, codeChallenge: flow.codeChallenge, redirectUri: flow.redirectUri, expiresAt: Date.now() + CODE_TTL_MS, used: false });
    user.lastSignInAt = now();
    save();
    const to = new URL(flow.redirectUri);
    to.searchParams.set("code", code);
    if (flow.state) to.searchParams.set("state", flow.state);
    return { status: 302, headers: { location: to.toString() } };
  }

  // ---------------------------------------------------------------- routes
  const json = (status, body) => ({ status, type: "application/json", body: JSON.stringify(body) });
  const notFound = (what = "Resource") => json(404, { message: `${what} not found.`, code: "entity_not_found" });
  const oauthError = (error, description, status = 400) => json(status, { error, error_description: description });

  async function handle(req, url, form) {
    const p = url.pathname;
    const m = req.method;

    // --- AuthKit pages
    if (m === "GET" && p === "/user_management/authorize") {
      const q = url.searchParams;
      const redirectUri = q.get("redirect_uri") ?? "";
      if (q.get("client_id") !== clientId) return page("Error", `<h1>Unknown client</h1>`, 400);
      if (!isLocalUrl(redirectUri)) return page("Error", `<h1>Redirect URI not allowed</h1>`, 400);
      if (q.get("response_type") !== "code" || !q.get("code_challenge") || q.get("code_challenge_method") !== "S256") return page("Error", `<h1>Invalid authorization request</h1>`, 400);
      const flow = { redirectUri, state: q.get("state"), codeChallenge: q.get("code_challenge"), screenHint: q.get("screen_hint") === "sign-up" ? "sign-up" : "sign-in", loginHint: q.get("login_hint") };
      return passwordPage(flow);
    }
    if (m === "POST" && p === "/__authkit/password") {
      const flow = readFlow(form);
      if (!flow || !isLocalUrl(flow.redirectUri)) return page("Error", "<h1>Invalid request</h1>", 400);
      const email = normEmail(form.email);
      const password = String(form.password ?? "");
      if (flow.screenHint === "sign-up") {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return passwordPage(flow, { error: "Enter a valid email address.", email });
        if (password.length < 8) return passwordPage(flow, { error: "Use at least 8 characters for your password.", email });
        if (byEmail(email)) return passwordPage(flow, { error: "An account with this email already exists. Sign in instead.", email });
        const user = createUser({ email, firstName: String(form.firstName ?? "").trim() || null, lastName: String(form.lastName ?? "").trim() || null, passwordHash: bcrypt.hashSync(password, 8) });
        sendVerification(user);
        return verifyPage(flow, user, "Password");
      }
      const user = byEmail(email);
      if (!user?.passwordHash || !bcrypt.compareSync(password, user.passwordHash)) return passwordPage(flow, { error: "Incorrect email or password.", email });
      if (!user.emailVerified) {
        sendVerification(user);
        return verifyPage(flow, user, "Password");
      }
      return complete(flow, user, "Password");
    }
    if (m === "POST" && p === "/__authkit/verify") {
      const flow = readFlow(form);
      const user = flow && users.get(flow.userId);
      if (!flow || !user) return page("Error", "<h1>Invalid request</h1>", 400);
      const pending = verifications.get(user.id);
      if (!pending || pending.expiresAt < Date.now() || pending.code !== String(form.code ?? "").trim()) return verifyPage(flow, user, flow.method, "That code isn’t right or has expired.");
      verifications.delete(user.id);
      user.emailVerified = true;
      user.updatedAt = now();
      return complete(flow, user, flow.method);
    }
    if (m === "GET" && p === "/__authkit/oauth") {
      const flow = readFlow(Object.fromEntries(url.searchParams));
      const provider = url.searchParams.get("provider");
      if (!flow || !["GoogleOAuth", "GitHubOAuth"].includes(provider ?? "")) return page("Error", "<h1>Invalid request</h1>", 400);
      const name = provider === "GoogleOAuth" ? "Google" : "GitHub";
      return page(`${name} (test)`, `<h1>${name} (test)</h1><p>Which ${name} account? Its email counts as verified, as with the real provider.</p>
<form method="post" action="/__authkit/oauth">${flowField({ ...flow, provider })}<label for="email">${name} email</label><input id="email" name="email" type="email" required><button type="submit">Continue</button></form>`);
    }
    if (m === "POST" && p === "/__authkit/oauth") {
      const flow = readFlow(form);
      const email = normEmail(form.email);
      if (!flow || !email) return page("Error", "<h1>Invalid request</h1>", 400);
      // Like WorkOS: an OAuth sign-in with a verified email joins the existing user with that email.
      const user = byEmail(email) ?? createUser({ email, emailVerified: true });
      user.emailVerified = true;
      if (!user.identities.includes(flow.provider)) user.identities.push(flow.provider);
      user.updatedAt = now();
      return complete(flow, user, flow.provider);
    }

    // --- token endpoint
    if (m === "POST" && p === "/user_management/authenticate") {
      if (form.client_id !== clientId) return oauthError("invalid_client", "Unknown client.");
      if (form.client_secret !== undefined && form.client_secret !== apiKey) return oauthError("invalid_client", "Invalid client secret.", 401);
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code);
        if (!c || c.used || c.expiresAt < Date.now()) return oauthError("invalid_grant", "The code is invalid or has expired.");
        const challenge = createHash("sha256").update(String(form.code_verifier ?? "")).digest("base64url");
        if (challenge !== c.codeChallenge) return oauthError("invalid_grant", "PKCE verification failed.");
        c.used = true;
        const user = users.get(c.userId);
        if (!user) return oauthError("invalid_grant", "User not found.");
        const session = { id: newId("session"), userId: user.id, method: c.method, authTime: Math.floor(Date.now() / 1000), revoked: false };
        sessions.set(session.id, session);
        return json(200, issueTokens(session, user));
      }
      if (form.grant_type === "refresh_token") {
        const r = refreshTokens.get(form.refresh_token);
        const session = r && sessions.get(r.sessionId);
        if (!r || !session || session.revoked) return oauthError("invalid_grant", "Session has already ended.");
        if (r.consumedAt) {
          if (Date.now() - r.consumedAt <= REFRESH_GRACE_MS) return json(200, r.result);
          return oauthError("invalid_grant", "Refresh token already used.");
        }
        const user = users.get(session.userId);
        if (!user) return oauthError("invalid_grant", "User not found.");
        r.consumedAt = Date.now();
        r.result = issueTokens(session, user);
        return json(200, r.result);
      }
      return oauthError("unsupported_grant_type", "Unsupported grant type.");
    }
    if (m === "GET" && p.startsWith("/sso/jwks/")) {
      if (decodeURIComponent(p.slice("/sso/jwks/".length)) !== clientId) return notFound("Client");
      return json(200, { keys: [publicJwk] });
    }
    if (m === "GET" && p === "/user_management/sessions/logout") {
      const session = sessions.get(url.searchParams.get("session_id") ?? "");
      if (session) session.revoked = true;
      const to = url.searchParams.get("return_to") ?? options.signOutUri;
      if (to && isLocalUrl(to)) return { status: 302, headers: { location: to } };
      return page("Signed out", "<h1>Signed out</h1>");
    }

    // --- hosted password reset page
    if (p === "/reset-password") {
      const t = (m === "GET" ? url.searchParams.get("token") : form.token) ?? "";
      const reset = resets.get(t);
      const user = reset && users.get(reset.userId);
      if (!reset || !user || reset.used || reset.expiresAt < Date.now()) return page("Link expired", "<h1>This reset link has expired</h1>", 400);
      if (m === "GET") {
        return page("Reset your password", `<h1>Reset your password</h1><p>for ${esc(user.email)}</p><form method="post" action="/reset-password"><input type="hidden" name="token" value="${esc(t)}">
<label for="pw">New password</label><input id="pw" name="password" type="password" autocomplete="new-password" required><button type="submit">Reset password</button></form>`);
      }
      const password = String(form.password ?? "");
      if (password.length < 8) return page("Reset your password", `<h1>Reset your password</h1><p class="err" role="alert">Use at least 8 characters.</p><p><a href="/reset-password?token=${esc(t)}">Try again</a></p>`, 400);
      reset.used = true;
      user.passwordHash = bcrypt.hashSync(password, 8);
      user.emailVerified = true;
      user.updatedAt = now();
      save();
      // WorkOS revokes every session of the user when the password is reset.
      for (const s of sessions.values()) if (s.userId === user.id) s.revoked = true;
      const back = options.appUrl ? `<p><a href="${esc(options.appUrl)}">Back to iSchoolie</a></p>` : "";
      return page("Password reset", `<h1>Your password has been reset</h1><p>Sign in with your new password.</p>${back}`);
    }

    // --- test hooks
    if (m === "GET" && p === "/__fake/emails") {
      const to = normEmail(url.searchParams.get("to"));
      return json(200, { data: outbox.filter((e) => !to || e.to === to) });
    }
    if (m === "GET" && p === "/__fake/users") return json(200, { data: [...users.values()].map(userJson) });

    // --- management API (needs the API key)
    if (p.startsWith("/user_management/")) {
      if (req.headers.authorization !== `Bearer ${apiKey}`) return json(401, { message: "Unauthorized", code: "unauthorized" });
      if (m === "POST" && p === "/user_management/users") {
        const email = normEmail(form.email);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(422, { code: "invalid_request_parameters", message: "Email is invalid.", errors: [{ field: "email", code: "invalid_email" }] });
        if (byEmail(email)) return json(422, { code: "email_not_available", message: "A user with this email already exists." });
        if (form.external_id && [...users.values()].some((u) => u.externalId === form.external_id)) return json(422, { code: "external_id_not_available", message: "A user with this external id already exists." });
        if (form.password_hash && form.password_hash_type !== "bcrypt") return json(422, { code: "invalid_request_parameters", message: "This stand-in only accepts bcrypt hashes." });
        const user = createUser({
          email,
          emailVerified: form.email_verified,
          firstName: form.first_name,
          lastName: form.last_name,
          passwordHash: form.password_hash ?? (form.password ? bcrypt.hashSync(String(form.password), 8) : null),
          externalId: form.external_id,
          metadata: form.metadata,
        });
        return json(201, userJson(user));
      }
      if (m === "GET" && p === "/user_management/users") {
        const email = url.searchParams.get("email");
        const list = [...users.values()].filter((u) => !email || u.email === normEmail(email)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return json(200, { object: "list", data: list.map(userJson), list_metadata: { before: null, after: null } });
      }
      if (m === "GET" && p.startsWith("/user_management/users/external_id/")) {
        const ext = decodeURIComponent(p.slice("/user_management/users/external_id/".length));
        const user = [...users.values()].find((u) => u.externalId === ext);
        return user ? json(200, userJson(user)) : notFound("User");
      }
      const one = p.match(/^\/user_management\/users\/([^/]+)(\/identities)?$/);
      if (one) {
        const user = users.get(decodeURIComponent(one[1]));
        if (!user) return notFound("User");
        if (one[2] && m === "GET") return json(200, user.identities.map((provider) => ({ idp_id: `${provider}-${user.id}`, type: "OAuth", provider })));
        if (m === "GET") return json(200, userJson(user));
        if (m === "PUT") {
          if (form.email_verified !== undefined) user.emailVerified = !!form.email_verified;
          if (form.first_name !== undefined) user.firstName = form.first_name;
          if (form.last_name !== undefined) user.lastName = form.last_name;
          if (form.external_id !== undefined) user.externalId = form.external_id;
          if (form.password) user.passwordHash = bcrypt.hashSync(String(form.password), 8);
          user.updatedAt = now();
          save();
          return json(200, userJson(user));
        }
        if (m === "DELETE") {
          users.delete(user.id);
          save();
          return { status: 202, body: "" };
        }
      }
      if (m === "POST" && p === "/user_management/password_reset") {
        const user = byEmail(form.email);
        if (!user) return notFound("User");
        const t = token();
        const reset = { id: newId("password_reset"), userId: user.id, expiresAt: Date.now() + 15 * 60_000, used: false };
        resets.set(t, reset);
        return json(201, {
          object: "password_reset",
          id: reset.id,
          user_id: user.id,
          email: user.email,
          password_reset_token: t,
          password_reset_url: `${base}/reset-password?token=${t}`,
          expires_at: new Date(reset.expiresAt).toISOString(),
          created_at: now(),
        });
      }
    }
    return notFound("Route");
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", base || "http://127.0.0.1");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const type = req.headers["content-type"] ?? "";
      const form = !raw ? {} : type.includes("application/json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      const out = await handle(req, url, form);
      res.writeHead(out.status, { ...(out.type ? { "content-type": out.type } : {}), "cache-control": "no-store", ...(out.headers ?? {}) });
      res.end(out.body ?? "");
      if (options.log) console.log(`[fake-workos] ${req.method} ${url.pathname} → ${out.status}`);
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: e instanceof Error ? e.message : "error" }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4455, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  return {
    url: base,
    port,
    clientId,
    apiKey,
    users,
    /** Environment for an app or SDK that should talk to this server instead of WorkOS. */
    env: { WORKOS_CLIENT_ID: clientId, WORKOS_API_KEY: apiKey, WORKOS_API_HOSTNAME: "127.0.0.1", WORKOS_API_PORT: String(port), WORKOS_API_HTTPS: "false" },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// Run directly: node scripts/fake-workos.mjs [--port N] [--state file] [--sign-out-uri URL] [--access-ttl S]
// (No top-level await: tsx loads this module from CommonJS scripts too.)
if (import.meta.url && import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  startFakeWorkOS({
    port: Number(arg("--port") ?? 4455),
    stateFile: arg("--state"),
    signOutUri: arg("--sign-out-uri"),
    appUrl: arg("--app-url"),
    accessTtlSeconds: arg("--access-ttl") ? Number(arg("--access-ttl")) : undefined,
    log: true,
  }).then((s) => console.log(`[fake-workos] listening on ${s.url} (client ${s.clientId})`));
}
