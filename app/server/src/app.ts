// HTTP routes (design: HTTP API). Browser routes and the built web app on the public port; operator
// routes on a separate internal port.
import { log } from "./log.ts";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CSRF_HEADER, CredentialKind, DEFAULT_SORT_ICEBOX, DEFAULT_SORT_PRIORITIZED, MAX_COLLABORATORS, MAX_PROMPT_LENGTH,
  MAX_REPO_PROMPT_LENGTH, MAX_REPOS, MAX_TEAMS, MESSAGES, Preferences, SettingsUpdate, SetupRequest, Sort, credentialControlId, exclusionErrors, parseExclusion, parseLogin,
  parseRepo, parseTeam, repoControlId, teamControlId, type FindTeamsResponse, type Team, type CheckResult, type CredentialChip, type FieldError, type Me, type RankingChoice, type SettingsResponse, type SetupResponse,
} from "@gitilizer/shared";
import { agentInUse, completeSetupIfReady, keyKindOf, publishQueued, rankedBy, rankingChosen, rankingPaused, switchAgent } from "./agents.ts";
import type { Ctx } from "./context.ts";
import { exclusionRows, lookUpExclusion, removeExcluded } from "./exclusions.ts";
import { findTeams, lookUpTeam } from "./teams.ts";
import { checkValue, credentialStatus, removeCredential, saveCredential } from "./credentials.ts";
import { registerConnect } from "./connect.ts";
import { appAvailable, connectionMethod, getGitHubToken, revokeAuthorization } from "./connection.ts";
import type { FixtureStore } from "./github/fixtures.ts";
import { pushSync, queueFullRerank, queueRankJobs, syncState } from "./jobs.ts";
import { currentVersion, listRows, publish } from "./list.ts";
import { clear, clearForCredential, markSeen, raise, shownNotifications } from "./notify.ts";
import { localUserId } from "./local.ts";
import { homeWithNext, registerSignIn, safeNext, type SignInFailure } from "./auth.ts";
import { homePage, privacyPage, robotsTxt, signInMethods, sitemapXml, type Provider } from "./site.ts";
import { accountAllowed, completeSignIn } from "./signin.ts";
import type { Scheduler } from "./scheduler.ts";

const SESSION_DAYS = 30; // AUTH-8

/** Routes that work without a session: the health check and signing in. */
const PUBLIC_API = /^\/api\/(health$|auth\/(dev|google\/|github\/))/;

/** The development sign-in form posts here as an ordinary HTML form (design: Public pages). */
const DEV_FORM = "/api/auth/dev/form";

/**
 * A page of the web app, which needs a session (NAV-10): any GET outside the API, the public pages and files.
 * `/` and `/docs/...` have their own routes.
 */
const isAppPage = (url: string) => {
  const path = url.split("?")[0];
  return !path.startsWith("/api/") && !path.startsWith("/docs") && !/\.[a-z0-9]+$/i.test(path);
};

/**
 * The deployed site's Content Security Policy: scripts, styles and fonts from Gitilizer itself (PRD HOME-7), and
 * avatars from GitHub and Google.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: https://avatars.githubusercontent.com https://github.com https://*.googleusercontent.com",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

declare module "fastify" {
  interface FastifyRequest { userId?: string }
}

async function bad(reply: any, status: number, message: string) {
  return reply.code(status).send({ error: message });
}

export function buildApp(ctx: Ctx, scheduler: Scheduler, fixtures: FixtureStore | null): FastifyInstance {
  const app = Fastify({
    // Cloud Run logs every request, so Fastify only reports its own problems (design: Logging).
    logger: { level: "warn", redact: ["req.headers.authorization", "req.headers.cookie"] },
  });
  app.register(cookie);
  const db = ctx.db;
  const secure = ctx.config.secure;
  // In the deployed environments the session cookie is `__Host-`: HTTPS only, this host only, path / (AUTH-8).
  const cookieName = (base: string) => (secure ? `__Host-${base}` : base);
  const cookieOptions = (maxAgeSeconds?: number) => ({
    path: "/", httpOnly: true, sameSite: "lax" as const, secure: secure || process.env.NODE_ENV === "production",
    ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds } : {}),
  });
  const SESSION_COOKIE = cookieName("gitilizer_session");
  // A failed sign-in's notice, shown once by the home page (AUTH-10, AUTH-13; design: Public pages).
  const NOTICE_COOKIE = cookieName("gitilizer_signin_notice");
  const setNotice = (reply: any, category: SignInFailure, provider: string | null) =>
    reply.setCookie(NOTICE_COOKIE, provider ? `${category}.${provider}` : category, cookieOptions(300));

  // --- Security headers (design: Security) ----------------------------------
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    if (secure) {
      reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
      reply.header("content-security-policy", CSP);
    }
    // Only production's pages may be found in search: development would show up as a copy of the home page (HOME-8).
    if (!ctx.config.indexable) reply.header("x-robots-tag", "noindex");
    if (req.url.startsWith("/api/")) reply.header("cache-control", "no-store");
    // `/` and the app's pages depend on the session cookie: the home page or the app, the web app or a redirect to
    // the home page (HOME-1, NAV-10). So no cache may share them between visitors (design: Public pages). Set here,
    // after @fastify/static's own header for index.html.
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?") || isAppPage(req.url))) {
      reply.header("cache-control", "private, no-cache");
      reply.header("vary", "Cookie");
    }
  });

  // --- Health (the uptime check, design: Hosting) -----------------------------
  app.get("/api/health", async (_req, reply) => {
    try {
      await db.one(`select 1 as ok`);
      return { ok: true };
    } catch (e) {
      log.error("api", "health check failed", { error: String(e) });
      return reply.code(503).send({ ok: false });
    }
  });

  // --- Sessions and CSRF (design: Security) ---------------------------------
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/")) return;
    // The development form is a plain HTML form, which can't send the header. It signs anyone in as anyone, so
    // there is nothing for a cross-site request to gain, and it exists only on a developer's computer.
    const devForm = ctx.config.devSignIn && req.url.split("?")[0] === DEV_FORM;
    if (req.method !== "GET" && req.headers[CSRF_HEADER] !== "1" && !devForm) return bad(reply, 403, "missing CSRF header");
    if (PUBLIC_API.test(req.url.split("?")[0])) return;
    const sid = req.cookies[SESSION_COOKIE];
    const s = await sessionOf(req);
    if (!s && ctx.config.localMode && !req.url.startsWith("/api/auth/logout")) {
      // Local mode: there is only one developer, so sign them in without asking.
      req.userId = await startSession(reply, await localUserId(ctx));
      return;
    }
    if (!s) return bad(reply, 401, "not signed in");
    if (!accountAllowed(ctx, s)) {
      // Taken off the allowlist since signing in: the session ends at once (contributor/DEPLOYMENT.md).
      await db.query(`delete from sessions where user_id = $1`, [s.user_id]);
      reply.clearCookie(SESSION_COOKIE, cookieOptions());
      setNotice(reply, "not_allowed", null); // the web app goes to the home page, which says why (AUTH-10)
      return bad(reply, 401, "not_allowed");
    }
    req.userId = s.user_id;
    // Sliding 30-day sessions, extended at most once a day (AUTH-8, design: Sign-in and sessions).
    await db.query(
      `update sessions set expires_at = now() + interval '${SESSION_DAYS} days' where id = $1 and expires_at < now() + interval '${SESSION_DAYS - 1} days'`,
      [sid],
    );
  });
  const uid = (req: FastifyRequest) => req.userId as string;

  /** The request's session and its account, if the session cookie names one that hasn't expired. */
  async function sessionOf(req: FastifyRequest) {
    const sid = req.cookies[SESSION_COOKIE];
    return sid
      ? await db.one(
          `select s.user_id, u.provider, u.provider_user_id, u.email, u.sign_in_login
             from sessions s join users u on u.id = s.user_id where s.id = $1 and s.expires_at > now()`,
          [sid],
        )
      : undefined;
  }

  async function startSession(reply: any, userId: string): Promise<string> {
    const sid = randomBytes(32).toString("base64url");
    await db.query(`insert into sessions (id, user_id, expires_at) values ($1, $2, now() + interval '${SESSION_DAYS} days')`, [sid, userId]);
    reply.setCookie(SESSION_COOKIE, sid, cookieOptions(SESSION_DAYS * 86400));
    return userId;
  }

  // --- Sign-in (design: Sign-in and sessions) ---------------------------------
  registerSignIn(app, ctx, { startSession, cookieName, cookieOptions, setNotice });

  // The development stub signs anyone in as anyone. It exists only in local mode, fixture mode and tests
  // (config.devSignIn); a deployed environment refuses to start with it (contributor/DEPLOYMENT.md).
  const DevSignIn = z.object({
    name: z.string().min(1), email: z.string().email(),
    provider: z.enum(["dev", "github"]).default("dev"),
    login: z.string().min(1).optional(), id: z.string().regex(/^[0-9]+$/).optional(),
  });
  /** Signs in with the development stub; the account's ID, or null if the allowlist refuses it. */
  async function devSignIn(body: z.infer<typeof DevSignIn>): Promise<string | null> {
    if (ctx.config.localMode) return localUserId(ctx); // local mode: any sign-in is the local developer
    const github = body.provider === "github";
    return completeSignIn(ctx, {
      provider: body.provider,
      providerUserId: github ? (body.id ?? body.login!.toLowerCase()) : body.email,
      name: body.name, email: body.email, emailVerified: true, login: github ? body.login! : null,
    });
  }
  if (ctx.config.devSignIn) {
    // The stub stands in for both providers. GitHub also sends a username; `id` (tests only) stands in for
    // GitHub's numeric user ID.
    app.post("/api/auth/dev", async (req, reply) => {
      const body = ctx.config.localMode ? DevSignIn.parse({ name: "local", email: "local@example.com" }) : DevSignIn.parse(req.body);
      if (body.provider === "github" && !body.login) return bad(reply, 400, "GitHub sign-in needs a username");
      const userId = await devSignIn(body);
      if (!userId) return bad(reply, 403, "not_allowed");
      await startSession(reply, userId);
      return { ok: true };
    });
    // The home page's form (HOME-3): an ordinary form post, answered with a redirect like a provider's callback.
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
    app.post(DEV_FORM, async (req, reply) => {
      const f = (req.body ?? {}) as Record<string, string | undefined>;
      const provider: Provider = f.provider === "github" ? "github" : "google";
      const body = DevSignIn.parse({
        name: f.name, email: f.email, provider: provider === "github" ? "github" : "dev", login: f.login || undefined,
      });
      if (provider === "github" && !body.login) return bad(reply, 400, "GitHub sign-in needs a username");
      const userId = await devSignIn(body);
      if (!userId) {
        setNotice(reply, "not_allowed", provider);
        return reply.redirect(homeWithNext(f.next), 302);
      }
      await startSession(reply, userId);
      return reply.redirect(safeNext(f.next), 302);
    });
  }

  app.post("/api/auth/logout", async (req, reply) => {
    await db.query(`delete from sessions where id = $1`, [req.cookies[SESSION_COOKIE]]);
    reply.clearCookie(SESSION_COOKIE, cookieOptions());
    return { ok: true };
  });

  // --- Account ---------------------------------------------------------------
  app.get("/api/me", async (req): Promise<Me> => {
    const u = await db.one(`select * from users where id = $1`, [uid(req)]);
    const status = (kind: CredentialKind) => credentialStatus(ctx, u.id, kind);
    return {
      user: { id: u.id, name: u.name, email: u.email, avatarUrl: u.avatar_url, provider: u.provider, githubLogin: u.github_login },
      // NAV-1, NAV-2: Warm Welcome until GitHub is connected and the developer has chosen how items are ranked.
      screen: u.setup_completed_at ? "app" : "welcome",
      credentials: {
        github_pat: await status("github_pat"), gemini_key: await status("gemini_key"),
        anthropic_key: await status("anthropic_key"), openai_key: await status("openai_key"),
      },
      github: await githubSummary(u.id, u.github_login),
      rankingAgent: await agentInUse(db, u.id),
      rankingChosen: Boolean(u.ranking_chosen_at ?? u.setup_completed_at),
      firstSyncDone: u.first_sync_done,
      sync: await syncState(ctx, u.id),
    };
  });

  /** The connection in use and the GitHub card's chip (SET-30, SET-42). */
  const githubSummary = async (userId: string, login: string | null): Promise<Me["github"]> => {
    const method = await connectionMethod(db, userId);
    let chip: CredentialChip = "not_set";
    if (method === "pat") chip = (await credentialStatus(ctx, userId, "github_pat")).chip;
    else if (method === "app") {
      const codes = new Set((await db.query(`select code from notifications where user_id = $1 and shown`, [userId])).map((n) => n.code as string));
      chip = codes.has("github_connection_ended") ? "not_working" : codes.has("github_app_permission") ? "needs_attention" : "connected";
    }
    const account = method === "app" ? await db.one(`select account_id from credentials where user_id = $1 and kind = 'github_app'`, [userId]) : null;
    return {
      method, login: method ? login : null, chip, app: appAvailable(ctx),
      avatarUrl: account?.account_id ? `https://avatars.githubusercontent.com/u/${account.account_id}?s=64` : null,
      installUrl: ctx.config.githubApp ? `https://github.com/apps/${ctx.config.githubApp.slug}/installations/new` : null,
    };
  };

  /** A GitHub client for the developer's connection, or null: for the checks Settings makes as rows are added. */
  const githubFor = async (userId: string) => {
    try {
      const c = await getGitHubToken(ctx, userId);
      return c ? ctx.github(c.token) : null;
    } catch {
      return null; // the connection has ended, or GitHub can't be reached: the next scan says so
    }
  };

  app.delete("/api/account", async (req, reply) => {
    // Sent after the confirmation dialog (SET-17); the body stops a stray request from deleting an account.
    z.object({ confirm: z.literal(true) }).parse(req.body);
    await revokeAuthorization(ctx, uid(req)); // PRIV-3: the developer's authorization of the app, not its installations
    await db.tx(async (t) => {
      // Kept so a restored backup can delete the account again (PRIV-4).
      await t.query(`insert into deleted_users (id) values ($1) on conflict do nothing`, [uid(req)]);
      await t.query(`delete from users where id = $1`, [uid(req)]); // cascades to everything the user owns (PRIV-3)
    });
    reply.clearCookie(SESSION_COOKIE, cookieOptions());
    return { ok: true };
  });

  // --- List ----------------------------------------------------------------
  // `?known={version}`: a tab checking for changes it missed while disconnected (LIVE-30); usually there are none.
  app.get("/api/list", async (req) => {
    const version = await currentVersion(db, uid(req));
    const known = Number((req.query as { known?: string }).known);
    if (Number.isInteger(known) && known === version) return { version, items: [], unchanged: true };
    return { version, items: await listRows(db, uid(req)) };
  });

  const itemParam = z.object({ key: z.string() });
  app.post("/api/items/icebox", async (req, reply) => {
    const { key } = itemParam.parse(req.body);
    const r = await db.query(
      `update user_items set status = 'iceboxed', iceboxed_at = now() where user_id = $1 and item_key = $2 and status = 'active' returning 1`,
      [uid(req), key],
    );
    if (!r.length) return bad(reply, 404, "no such active item");
    return { version: await publish(ctx, uid(req), [key]) };
  });

  app.post("/api/items/restore", async (req, reply) => {
    const { key } = itemParam.parse(req.body);
    const r = await db.query(
      `update user_items set status = 'active', iceboxed_at = null where user_id = $1 and item_key = $2 and status = 'iceboxed'
       returning ranked_updated_at`,
      [uid(req), key],
    );
    if (!r.length) return bad(reply, 404, "no such iceboxed item");
    // ICE-10: keep the last score unless the item changed since it was ranked.
    const item = await db.one(`select updated_at from items where key = $1`, [key]);
    if (!r[0].ranked_updated_at || Date.parse(item.updated_at) > Date.parse(r[0].ranked_updated_at)) {
      await queueRankJobs(ctx, uid(req), [{ key, reason: "restore" }]);
    }
    return { version: await publish(ctx, uid(req), [key]) };
  });

  // --- Sync and presence -----------------------------------------------------
  // LIST-28: never refused; a request while a sync runs joins it (SCAN-4).
  app.post("/api/sync", async (req, reply) => {
    // Fixture mode: new activity on a few random items in the list, so the sync moves them (design: Testing).
    if (fixtures) fixtures.scramble((await listRows(db, uid(req))).filter((r) => r.status === "active").map((r) => r.key));
    scheduler.trigger(uid(req), "manual");
    return reply.code(202).send({ ok: true });
  });

  app.post("/api/presence", async (req) => {
    const { tabId, visible } = z.object({ tabId: z.string().max(64), visible: z.boolean() }).parse(req.body);
    await scheduler.report(uid(req), tabId, visible);
    return { ok: true };
  });

  // --- Server-sent events (design: Live updates) -----------------------------
  app.get("/api/events", async (req, reply) => {
    const userId = uid(req);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    reply.raw.write("retry: 3000\n\n");
    // A tab that reconnects asks GET /api/list for anything it missed (LIVE-30), so nothing is replayed here.
    const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // Only a tab loaded before that change sends Last-Event-ID, expecting a replay: it reads the list again instead.
    if (req.headers["last-event-id"] !== undefined) {
      send("list", { version: await currentVersion(db, userId), bulk: false, upserts: [], removals: [], resync: true });
    }
    send("notifications", await shownNotifications(ctx, userId));
    send("sync", await syncState(ctx, userId));
    const unsubscribe = ctx.hub.subscribe(userId, reply);
    const keepalive = setInterval(() => reply.raw.write(": keepalive\n\n"), 25_000);
    req.raw.on("close", () => { clearInterval(keepalive); unsubscribe(); });
  });

  app.get("/api/notifications", async (req) => shownNotifications(ctx, uid(req)));
  // The popover was opened: the bell stops swinging on every device (NOTIF-17).
  app.post("/api/notifications/seen", async (req) => {
    await markSeen(ctx, uid(req));
    return { ok: true };
  });

  // Browser timings for METRIC-3. Small bodies only, rate-limited per developer, written to the log.
  const telemetryCounts = new Map<string, { minute: number; n: number }>();
  app.post("/api/telemetry", { bodyLimit: 4096 }, async (req, reply) => {
    const body = z.object({
      events: z.array(z.object({ name: z.string().regex(/^[a-z_]{1,40}$/), value: z.number().finite(), page: z.string().max(40).optional() })).max(20),
    }).parse(req.body);
    const minute = Math.floor(Date.now() / 60_000);
    const c = telemetryCounts.get(uid(req));
    const n = c && c.minute === minute ? c.n + 1 : 1;
    telemetryCounts.set(uid(req), { minute, n });
    if (n > 30) return reply.code(429).send({ error: "too many telemetry reports" });
    // A log-based metric turns these lines into a distribution (design: Monitoring).
    for (const e of body.events) log.info("telemetry", e.name, { value: e.value, page: e.page });
    return reply.code(204).send();
  });

  // --- Settings --------------------------------------------------------------
  app.get("/api/settings", async (req): Promise<SettingsResponse> => {
    const userId = uid(req);
    const s = (await db.one(`select * from settings where user_id = $1`, [userId])) ?? {};
    const repos = await db.query(
      `select full_name, prioritization_prompt, access, token_type, owner_avatar_url, owner_type from additional_repos
       where user_id = $1 order by position, full_name`, [userId],
    );
    const collabs = await db.query(`select login, status, avatar_url from collaborators where user_id = $1 order by position, login`, [userId]);
    const teams = await db.query(`select name, prioritization_prompt, status, avatar_url from teams where user_id = $1 order by position, name`, [userId]);
    const excluded = await exclusionRows(db, userId);
    return {
      additionalRepos: repos.map((r) => ({
        fullName: r.full_name, prioritizationPrompt: r.prioritization_prompt, access: r.access, tokenType: r.token_type,
        ownerAvatarUrl: r.owner_avatar_url, ownerType: r.owner_type === "Organization" || r.owner_type === "User" ? r.owner_type : null,
      })),
      teams: teams.map((t) => ({ name: t.name, prioritizationPrompt: t.prioritization_prompt, status: t.status, avatarUrl: t.avatar_url })),
      excludedRepos: excluded.map((e) => ({
        name: e.name, kind: e.kind, status: e.status, avatarUrl: e.avatar_url,
        ownerType: e.owner_type === "Organization" || e.owner_type === "User" ? e.owner_type : null,
      })),
      collaborators: collabs.map((c) => ({ login: c.login, status: c.status, avatarUrl: c.avatar_url })),
      customPrompt: s.custom_prompt ?? null,
      sortPrioritized: s.sort_prioritized ?? DEFAULT_SORT_PRIORITIZED,
      sortIcebox: s.sort_icebox ?? DEFAULT_SORT_ICEBOX,
      keyboardShortcuts: s.keyboard_shortcuts ?? true,
      defaultPrompt: ctx.config.defaultPrompt,
      rankingAgent: await agentInUse(db, userId),
      rankingChosen: Boolean(await db.one(`select 1 as chosen from users where id = $1 and coalesce(ranking_chosen_at, setup_completed_at) is not null`, [userId])),
      rankedBy: await rankedBy(db, userId),
    };
  });

  /**
   * After credentials are saved: clear their notifications (NOTIF-13, SET-5). Connecting GitHub completes
   * setup for a developer who has already chosen how their items are ranked (WEL-2, NAV-8).
   */
  const credentialsSaved = async (userId: string, kinds: CredentialKind[]) => {
    for (const kind of kinds) await clearForCredential(ctx, userId, kind);
    await completeSetupIfReady(db, userId);
  };

  // --- Connecting GitHub with the Gitilizer app (design: GitHub connection) ------
  registerConnect(app, ctx, {
    cookieName, cookieOptions, uid,
    connected: async (userId) => {
      // As saving a token does (SET-5, NOTIF-13): its notifications clear, and a sync starts once setup is complete.
      await credentialsSaved(userId, ["github_pat"]);
      const u = await db.one(`select setup_completed_at from users where id = $1`, [userId]);
      if (!u?.setup_completed_at) return;
      scheduler.trigger(userId, "credentials");
      await pushSync(ctx, userId, { now: true });
    },
  });

  // "Save changes" and "Save and re-rank" (SET-14, SET-15). Credentials are saved without being validated (SET-29).
  app.put("/api/settings", async (req, reply) => {
    const userId = uid(req);
    const next = SettingsUpdate.parse(req.body);
    const errors = settingsErrors(next);
    // SET-27, SET-38: the chosen agent needs a key, saved or typed, and its key can't be removed (SET-39).
    // Basic ranking needs none, and with it no agent is in use, so every saved key can go.
    const current = await agentInUse(db, userId);
    const agent: RankingChoice = next.rankingAgent ?? current;
    const agentKind = keyKindOf(agent);
    const removals = next.removeCredentials.filter((k) => k !== agentKind && k !== keyKindOf(current));
    if (agent !== "basic" && agentKind && !next.credentials?.[agentKind]?.trim() && !(await credentialStatus(ctx, userId, agentKind)).set) {
      errors.push({ field: credentialControlId(agentKind), message: MESSAGES.agentKeyMissing(agent) });
    }
    if (errors.length) return reply.code(422).send({ errors });

    const repos = next.additionalRepos.map((r) => ({ name: parseRepo(r.fullName)!, prompt: r.prioritizationPrompt.trim() }));
    const logins = next.collaborators.map((l) => parseLogin(l)!);
    const teams = next.teams.map((t) => ({
      name: parseTeam(t.name)!, prompt: t.prioritizationPrompt.trim(),
      // A new team the page has already checked keeps that answer: one search fewer for the scan (SET-52).
      status: t.status === "ok" || t.status === "not_found" ? t.status : "checking",
      avatarUrl: t.avatarUrl && /^https:\/\//.test(t.avatarUrl) ? t.avatarUrl : null,
    }));
    const exclusions = next.excludedRepos.map((e) => parseExclusion(e)!);
    const trimmed = next.customPrompt?.trim() ?? "";
    const prompt = trimmed && trimmed !== ctx.config.defaultPrompt.trim() ? next.customPrompt : null;
    const prev = await db.one(`select custom_prompt from settings where user_id = $1`, [userId]);
    const prevRepos = (await db.query(`select full_name from additional_repos where user_id = $1`, [userId])).map((r) => r.full_name as string);
    const creds = Object.entries(next.credentials ?? {}).filter(([, v]) => v && v.trim()) as [CredentialKind, string][];
    const wasPaused = await rankingPaused(db, userId);

    await db.tx(async (t) => {
      await t.query(
        `insert into settings (user_id, custom_prompt) values ($1, $2) on conflict (user_id) do update set custom_prompt = $2`,
        [userId, prompt],
      );
      // Rows that stay keep their access state and profile (SET-8, SET-19); new ones start unchecked.
      const keep = new Set(repos.map((r) => r.name.toLowerCase()));
      for (const name of prevRepos) if (!keep.has(name.toLowerCase())) await t.query(`delete from additional_repos where user_id = $1 and full_name = $2`, [userId, name]);
      for (const [i, r] of repos.entries()) {
        await t.query(
          `insert into additional_repos (user_id, full_name, prioritization_prompt, position) values ($1, $2, $3, $4)
           on conflict (user_id, full_name) do update set position = $4, prioritization_prompt = $3`,
          [userId, prevRepos.find((p) => p.toLowerCase() === r.name.toLowerCase()) ?? r.name, r.prompt, i],
        );
      }
      // A team takes what the page learned about it, such as a team removed and added again since a check said
      // it was found; otherwise a team that stays keeps its state and avatar, and a new one starts unchecked for
      // the scan that saving starts (SET-52).
      const keepTeams = new Set(teams.map((x) => x.name.toLowerCase()));
      const prevTeams = (await t.query(`select name from teams where user_id = $1`, [userId])).map((r) => r.name as string);
      for (const n of prevTeams) if (!keepTeams.has(n.toLowerCase())) await t.query(`delete from teams where user_id = $1 and name = $2`, [userId, n]);
      for (const [i, x] of teams.entries()) {
        await t.query(
          `insert into teams (user_id, name, prioritization_prompt, position, status, avatar_url, checked_at)
           values ($1, $2, $3, $4, $5, $6, case when $5 = 'checking' then null else now() end)
           on conflict (user_id, name) do update set position = $4, prioritization_prompt = $3,
             status = case when $5 = 'checking' then teams.status else $5 end,
             avatar_url = case when $5 = 'checking' then teams.avatar_url else coalesce($6, teams.avatar_url) end,
             checked_at = case when $5 = 'checking' then teams.checked_at else now() end`,
          [userId, prevTeams.find((n) => n.toLowerCase() === x.name.toLowerCase()) ?? x.name, x.prompt, i, x.status, x.avatarUrl],
        );
      }
      // Exclusions that stay keep their GitHub ID, state and avatar (SET-36); new ones start unchecked.
      const keepEx = new Set(exclusions.map((e) => e.name.toLowerCase()));
      const prevEx = (await t.query(`select name from excluded_repos where user_id = $1`, [userId])).map((r) => r.name as string);
      for (const n of prevEx) if (!keepEx.has(n.toLowerCase())) await t.query(`delete from excluded_repos where user_id = $1 and name = $2`, [userId, n]);
      for (const [i, e] of exclusions.entries()) {
        await t.query(
          `insert into excluded_repos (user_id, name, kind, position) values ($1, $2, $3, $4)
           on conflict (user_id, name) do update set position = $4`,
          [userId, prevEx.find((n) => n.toLowerCase() === e.name.toLowerCase()) ?? e.name, e.kind, i],
        );
      }
      const keepLogins = new Set(logins.map((l) => l.toLowerCase()));
      const prevLogins = (await t.query(`select login from collaborators where user_id = $1`, [userId])).map((r) => r.login as string);
      for (const l of prevLogins) if (!keepLogins.has(l.toLowerCase())) await t.query(`delete from collaborators where user_id = $1 and login = $2`, [userId, l]);
      for (const [i, l] of logins.entries()) {
        const existing = prevLogins.find((p) => p.toLowerCase() === l.toLowerCase()) ?? l;
        await t.query(
          `insert into collaborators (user_id, login, position) values ($1, $2, $3) on conflict (user_id, login) do update set position = $3`,
          [userId, existing, i],
        );
      }
      for (const [kind, value] of creds) await saveCredential(ctx, userId, kind, value.trim(), t);
      for (const kind of removals) await removeCredential(ctx, userId, kind, t);
    });
    // SET-40: switching ends the previous agent's pause and clears its notifications (NOTIF-23); the sync below ranks
    // waiting and new items with the new agent.
    if (agent !== current) await switchAgent(ctx, userId, agent);
    // A new key for the agent in use ended a pause inside the transaction (RANK-20): now that it is committed,
    // the waiting items lose their "–" in open tabs, as they do after a switch.
    else if (wasPaused && !(await rankingPaused(db, userId))) await publishQueued(ctx, userId);
    // A new Gemini key has its own quota, so nothing of this developer's waits for basic ranking (RANK-22, NOTIF-13).
    if (agent === "gemini" && creds.some(([kind]) => kind === "gemini_key")) await clear(ctx, userId, ["basic_paused"]);
    for (const kind of removals) await clearForCredential(ctx, userId, kind);
    // Saving Settings chooses how items are ranked: basic ranking, or an agent that now has a key ("Which screen is shown").
    await rankingChosen(db, userId);

    for (const name of prevRepos) {
      if (!repos.some((r) => r.name.toLowerCase() === name.toLowerCase())) await clear(ctx, userId, ["repo_inaccessible"], name);
    }
    await credentialsSaved(userId, creds.map(([kind]) => kind));
    await removeExcluded(ctx, userId); // SET-37: excluded items leave at once, without waiting for a scan
    if ((prev?.custom_prompt ?? null) !== prompt) await clear(ctx, userId, ["prompt_failing"]);
    // SET-15, LIVE-24. Basic ranking never ranks everything again (RANK-21): its "Save and re-rank" is disabled, and ignored here.
    if (next.rerank && agent !== "basic") await queueFullRerank(ctx, userId, "rerank");
    scheduler.trigger(userId, "settings"); // SCAN-5: saving settings starts a sync
    await pushSync(ctx, userId, { now: true }); // "Save and re-rank" is a sync from the start (LIST-16)
    return { ok: true };
  });

  app.put("/api/sort", async (req) => {
    const { view, sort } = z.object({ view: z.enum(["prioritized", "icebox"]), sort: Sort }).parse(req.body);
    const col = view === "prioritized" ? "sort_prioritized" : "sort_icebox";
    await db.query(`update settings set ${col} = $2 where user_id = $1`, [uid(req), JSON.stringify(sort)]);
    return { ok: true };
  });

  // The Preferences block saves on its own, as soon as it changes, not with the rest of Settings (SET-50).
  app.put("/api/preferences", async (req) => {
    const { keyboardShortcuts } = Preferences.parse(req.body);
    await db.query(`update settings set keyboard_shortcuts = $2 where user_id = $1`, [uid(req), keyboardShortcuts]);
    return { ok: true };
  });

  // --- Credentials -----------------------------------------------------------
  // Validate checks the typed value without saving it (SET-2, SET-28). Saved credentials can't be checked again (SET-21).
  app.post("/api/credentials/:kind/check", async (req) => {
    const kind = CredentialKind.parse((req.params as any).kind);
    const { value } = z.object({ value: z.string().trim().min(1).max(500) }).parse(req.body);
    return checkValue(ctx, kind, value);
  });

  // Warm Welcome's button (WEL-4, design D-12): "Save and start" with a Gemini key, typed or already saved, or
  // "Continue with basic ranking" with none. A typed key is checked here, even one the developer has already
  // validated, and nothing is saved unless it passes.
  app.post("/api/setup", async (req, reply) => {
    const userId = uid(req);
    const { credentials } = SetupRequest.parse(req.body);
    const u = await db.one(`select setup_completed_at from users where id = $1`, [userId]);
    if (u.setup_completed_at) return bad(reply, 409, "Setup is already complete."); // NAV-2
    // Step 2 comes after GitHub is connected (WEL-2): by the Gitilizer app, or by a token saved in Settings.
    if ((await connectionMethod(db, userId)) === null) return bad(reply, 422, "Connect GitHub first.");
    const typed = credentials.gemini_key?.trim() ?? "";
    const results: SetupResponse["results"] = {};
    if (typed) {
      results.gemini_key = (await checkValue(ctx, "gemini_key", typed)) as CheckResult;
      if (!results.gemini_key.ok) return { ok: false, results } satisfies SetupResponse;
    }
    const rankingAgent: RankingChoice = typed || (await credentialStatus(ctx, userId, "gemini_key")).set ? "gemini" : "basic";
    await db.tx(async (t) => {
      await t.query(`update users set ranking_agent = $2 where id = $1`, [userId, rankingAgent]);
      if (typed) await saveCredential(ctx, userId, "gemini_key", typed, t);
    });
    await rankingChosen(db, userId);
    await credentialsSaved(userId, typed ? ["gemini_key"] : []);
    scheduler.trigger(userId, "credentials"); // SET-5: saving a credential starts a sync
    await pushSync(ctx, userId, { now: true });
    return { ok: true, results, rankingAgent } satisfies SetupResponse;
  });

  // --- Immediate feedback in Settings (SET-8, SET-19) -------------------------
  // Look up a repository or collaborator as soon as it is added, before saving. Nothing is stored.
  app.post("/api/repos/check", async (req) => {
    const { fullName } = z.object({ fullName: z.string().max(200) }).parse(req.body);
    const name = parseRepo(fullName);
    const gh = await githubFor(uid(req));
    const unchecked = { access: "checking", fullName: name ?? fullName, tokenType: null, ownerAvatarUrl: null, ownerType: null };
    if (!name || !gh) return unchecked;
    try {
      const info = await gh.repo(name);
      const found = info.access === "ok" || info.access === "archived";
      return {
        access: info.access,
        fullName: found ? info.fullName : name,
        tokenType: info.access === "token_type_blocked" ? info.tokenType : null,
        ownerAvatarUrl: found ? info.ownerAvatarUrl : null,
        ownerType: found ? info.ownerType : null,
      };
    } catch {
      return unchecked; // checked again by the next scan
    }
  });
  app.post("/api/exclusions/check", async (req) => {
    const { name } = z.object({ name: z.string().max(200) }).parse(req.body);
    const e = parseExclusion(name);
    const gh = await githubFor(uid(req));
    const unchecked = { name: e?.name ?? name, kind: e?.kind ?? "repo", status: "checking", ownerType: null, avatarUrl: null };
    if (!e || !gh) return unchecked;
    try {
      const r = await lookUpExclusion(gh, e.kind, { name: e.name });
      return { name: r.name, kind: e.kind, status: r.status, ownerType: r.ownerType, avatarUrl: r.avatarUrl };
    } catch {
      return unchecked; // checked again by the next scan (SET-36)
    }
  });
  // A team, checked as soon as it is added (SET-52): one search, which GitHub refuses for a team it doesn't know.
  app.post("/api/teams/check", async (req): Promise<Team> => {
    const { name } = z.object({ name: z.string().max(200) }).parse(req.body);
    const team = parseTeam(name);
    const userId = uid(req);
    const gh = await githubFor(userId);
    const unchecked: Team = { name: team ?? name, prioritizationPrompt: "", status: "checking", avatarUrl: null };
    if (!team || !gh) return unchecked;
    try {
      const r = await lookUpTeam(gh, team);
      // A saved team still being checked (a scan couldn't, or hasn't yet) takes the answer too.
      await db.query(
        `update teams set status = $3, avatar_url = coalesce($4, avatar_url), checked_at = now() where user_id = $1 and lower(name) = lower($2) and status = 'checking'`,
        [userId, team, r.status, r.avatarUrl],
      );
      return { name: team, prioritizationPrompt: "", status: r.status, avatarUrl: r.avatarUrl };
    } catch {
      return unchecked; // checked again by the next scan (SET-52)
    }
  });
  // "Find my teams" (SET-54). Nothing is stored.
  app.post("/api/teams/find", async (req): Promise<FindTeamsResponse> => {
    const userId = uid(req);
    const gh = await githubFor(userId);
    if (!gh) return { status: "unreachable" };
    const u = await db.one(`select github_login from users where id = $1`, [userId]);
    try {
      const login = u?.github_login ?? (await gh.viewer()).login;
      return await findTeams(gh, login);
    } catch (e) {
      log.warn("teams", "Find my teams failed", { user: userId, error: String((e as Error)?.message ?? e).slice(0, 300) });
      return { status: "unreachable" };
    }
  });
  app.post("/api/collaborators/check", async (req) => {
    const { login } = z.object({ login: z.string().max(60) }).parse(req.body);
    const name = parseLogin(login);
    const gh = await githubFor(uid(req));
    if (!name || !gh) return { login: name ?? login, status: "unknown", avatarUrl: null };
    try {
      const u = await gh.user(name);
      return u.exists ? { login: name, status: "ok", avatarUrl: u.avatarUrl } : { login: name, status: "not_found", avatarUrl: null };
    } catch {
      return { login: name, status: "unknown", avatarUrl: null }; // a generic avatar, without an error (SET-19)
    }
  });

  // --- Fixture mode helpers (design: Testing) --------------------------------
  if (fixtures) {
    app.post("/api/dev/fixtures/touch", async (req) => {
      const { key, by } = z.object({ key: z.string(), by: z.string().optional() }).parse(req.body);
      fixtures.touch(key, by);
      scheduler.trigger(uid(req), "dev");
      return { ok: true };
    });
    app.post("/api/dev/fixtures/close", async (req) => {
      const { key, merged } = z.object({ key: z.string(), merged: z.boolean().optional() }).parse(req.body);
      fixtures.close(key, merged);
      scheduler.trigger(uid(req), "dev");
      return { ok: true };
    });
    app.post("/api/dev/notify", async (req) => {
      const { code, params, subject } = z.object({
        code: z.string(), params: z.record(z.string(), z.string()).optional(), subject: z.string().optional(),
      }).parse(req.body);
      await raise(ctx, uid(req), code as any, params ?? {}, subject ?? "");
      return { ok: true };
    });
  }

  // --- Public pages (PRD "Home page", PRIV-6; design: Public pages) ------------------
  // Finished HTML: Google's checker reads them without JavaScript (HOME-4).
  const methods = signInMethods(
    { google: Boolean(ctx.config.oauth.google), github: Boolean(ctx.config.oauth.github) }, ctx.config.devSignIn);
  const privacyHtml = privacyPage(ctx.config.privacyPolicy, ctx.config.publicUrl);
  /** Whether the request has a session whose account may sign in (NFR-12). Local mode signs everyone in. */
  const signedIn = async (req: FastifyRequest) => {
    if (ctx.config.localMode) return true;
    const s = await sessionOf(req);
    return s !== undefined && s !== null && accountAllowed(ctx, s);
  };
  // The privacy policy, at the address Google's sign-in screen links to. The same for everyone.
  app.get("/docs/privacy", async (_req, reply) =>
    reply.header("cache-control", "no-cache").type("text/html; charset=utf-8").send(privacyHtml));
  // The user guide lives on GitHub (FOOT-3).
  const USER_GUIDE = "https://github.com/brianquinlan/gitilizer/blob/main/docs/user-guide.md";
  app.get("/docs", async (_req, reply) => reply.redirect(USER_GUIDE, 302));

  // For search engines (HOME-8): which addresses to stay out of, and, in production, the public pages.
  const robots = robotsTxt(ctx.config.publicUrl, ctx.config.indexable);
  const sitemap = sitemapXml(ctx.config.publicUrl);
  app.get("/robots.txt", async (_req, reply) =>
    reply.header("cache-control", "public, max-age=3600").type("text/plain; charset=utf-8").send(robots));
  app.get("/sitemap.xml", async (_req, reply) =>
    ctx.config.indexable
      ? reply.header("cache-control", "public, max-age=3600").type("application/xml; charset=utf-8").send(sitemap)
      : reply.code(404).send({ error: "not found" }));

  // --- The web app (design: Hosting) -----------------------------------------
  // The built app is served from the same origin as the API. Vite's hashed files never change, so browsers
  // keep them; index.html is checked every time, so a release reaches open tabs on their next load.
  const webDir = ctx.config.webDir;
  if (webDir) {
    app.register(fastifyStatic, {
      root: webDir,
      wildcard: false,
      index: false, // `/` is decided below (HOME-1)
      cacheControl: false, // set below instead
      setHeaders: (res, path) => {
        res.setHeader("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
  }
  const webApp = (reply: any) =>
    webDir ? reply.type("text/html").sendFile("index.html", webDir) : reply.code(404).send({ error: "the web app isn't built (npm run build -w app/web)" });

  // HOME-1: a signed-in developer gets the web app at `/`, and anyone else the home page. `next` is where a signed-out
  // visitor was going (NAV-10): the buttons carry it, and a visitor who is signed in by now goes straight there.
  app.get("/", async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const next = safeNext(q.next);
    if (await signedIn(req)) return next !== "/" ? reply.redirect(next, 302) : webApp(reply);
    // A failed sign-in's notice, shown once: clearing the cookie means a reload shows the plain page (AUTH-13).
    const raw = req.cookies[NOTICE_COOKIE];
    let failure: { category: SignInFailure; provider: Provider | null } | null = null;
    if (raw) {
      reply.clearCookie(NOTICE_COOKIE, cookieOptions());
      const [category, provider] = raw.split(".");
      const known = ["cancelled", "provider_unavailable", "expired", "not_allowed", "gitilizer_error"];
      failure = {
        category: (known.includes(category) ? category : "gitilizer_error") as SignInFailure,
        provider: provider === "google" || provider === "github" ? provider : null,
      };
    }
    const dev = q.dev === "google" || q.dev === "github" ? q.dev : null;
    return reply.type("text/html; charset=utf-8").send(homePage({ publicUrl: ctx.config.publicUrl, methods, next, failure, dev }));
  });

  // There is no sign-in page (AUTH-4): its old address goes to the home page.
  app.get("/sign-in", async (req, reply) => {
    return reply.redirect(homeWithNext(((req.query ?? {}) as Record<string, string | undefined>).next), 302);
  });

  app.setNotFoundHandler(async (req, reply) => {
    // Any other page is a route in the app (PRD NAV-3), so it gets index.html, if the visitor is signed in. Anyone else
    // goes to the home page, which brings them back after signing in (NAV-10). Unknown API routes are 404s.
    if (req.method === "GET" && isAppPage(req.url)) {
      if (!(await signedIn(req))) return reply.redirect(homeWithNext(req.url), 302);
      if (webDir) return reply.type("text/html").sendFile("index.html", webDir);
    }
    return reply.code(404).send({ error: "not found" });
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues.map((i) => i.message).join("; ") });
    // Fastify's own client errors (a malformed body, for example) keep their status.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: (err as Error).message });
    log.error("api", "unhandled error", { url: _req.url, error: String((err as Error)?.stack ?? err) });
    return reply.code(500).send({ error: "internal error" });
  });
  return app;
}

/** Operator endpoints, on a port that isn't exposed to the internet (design: Security). */
export function buildInternalApp(ctx: Ctx): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook("preHandler", async (req, reply) => {
    if (req.headers.authorization !== `Bearer ${ctx.config.workerToken}`) return reply.code(401).send({ error: "bad token" });
  });
  // Product metrics (PRD METRIC-1): users, users who finished setup, daily/weekly/monthly actives, deleted accounts.
  // And how much ranking each way of ranking did on each of the last 30 days (METRIC-5).
  app.get("/internal/metrics", async () => {
    const ranking = await ctx.db.query(
      `select to_char(day, 'YYYY-MM-DD') as day, choice, agent, model, items from ranking_volume
       where day > current_date - 30 order by day desc, choice, agent, model`);
    const counts = await ctx.db.one(`
      select (select count(*) from users)::int as users,
             (select count(*) from users where setup_completed_at is not null)::int as setup_completed,
             (select count(distinct user_id) from user_activity where day = current_date)::int as daily_active,
             (select count(distinct user_id) from user_activity where day > current_date - 7)::int as weekly_active,
             (select count(distinct user_id) from user_activity where day > current_date - 30)::int as monthly_active,
             (select count(*) from deleted_users)::int as deleted_accounts,
             (select count(*) from deleted_users where deleted_at > now() - interval '30 days')::int as deleted_last_30_days`);
    return { ...counts, ranking };
  });
  return app;
}

/** The rules in SET-7, SET-9, SET-24, SET-25, SET-27, SET-33, SET-35, SET-51 and SET-53, checked again on the server. */
export function settingsErrors(s: SettingsUpdate): FieldError[] {
  const errors: FieldError[] = [];
  const seen = new Set<string>();
  if (s.additionalRepos.length > MAX_REPOS) errors.push({ field: "add-repository", message: MESSAGES.repoLimit });
  for (const r of s.additionalRepos) {
    const name = parseRepo(r.fullName);
    if (!name) { errors.push({ field: "add-repository", message: MESSAGES.repoFormat }); continue; }
    if (seen.has(name.toLowerCase())) errors.push({ field: repoControlId(name), message: MESSAGES.repoDuplicate(name) });
    seen.add(name.toLowerCase());
    if (r.prioritizationPrompt.length > MAX_REPO_PROMPT_LENGTH) errors.push({ field: repoControlId(name), message: MESSAGES.repoPromptLength(r.prioritizationPrompt.length) });
  }
  errors.push(...exclusionErrors(s.excludedRepos, s.additionalRepos.map((r) => parseRepo(r.fullName) ?? r.fullName)));
  const teams = new Set<string>();
  if (s.teams.length > MAX_TEAMS) errors.push({ field: "add-team", message: MESSAGES.teamLimit });
  for (const t of s.teams) {
    const name = parseTeam(t.name);
    if (!name) { errors.push({ field: "add-team", message: MESSAGES.teamFormat }); continue; }
    if (teams.has(name.toLowerCase())) errors.push({ field: teamControlId(name), message: MESSAGES.teamDuplicate(name) });
    teams.add(name.toLowerCase());
    if (t.prioritizationPrompt.length > MAX_REPO_PROMPT_LENGTH) errors.push({ field: teamControlId(name), message: MESSAGES.repoPromptLength(t.prioritizationPrompt.length) });
  }
  const logins = new Set<string>();
  if (s.collaborators.length > MAX_COLLABORATORS) errors.push({ field: "add-collaborator", message: MESSAGES.loginLimit });
  for (const l of s.collaborators) {
    const login = parseLogin(l);
    if (!login) { errors.push({ field: "add-collaborator", message: MESSAGES.loginFormat }); continue; }
    if (logins.has(login.toLowerCase())) errors.push({ field: "add-collaborator", message: MESSAGES.loginDuplicate(login) });
    logins.add(login.toLowerCase());
  }
  if (s.customPrompt !== null && s.customPrompt.length > MAX_PROMPT_LENGTH) errors.push({ field: "ranking-prompt", message: MESSAGES.promptLength(s.customPrompt.length) });
  if (s.customPrompt !== null && !s.customPrompt.trim()) errors.push({ field: "ranking-prompt", message: MESSAGES.promptEmpty });
  return errors;
}
