import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Queue } from "bullmq";
import pg from "pg";
import { runner as runMigrations } from "node-pg-migrate";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadConfig } from "../config.js";
import { createRedis } from "../redis.js";
import { createQueues } from "../queues.js";
import { getJobType } from "../jobs/registry.js";
import { generateApiKey, hashApiKey, hasQueueScope, safeEqual, type Consumer } from "../auth.js";
import { archiveCancelled, archiveQueued } from "../archive.js";
import { enqueueJob, parseJobOptions } from "../jobs/enqueue.js";
import { handleRemoveJob } from "../jobs/remove.js";
import { createVolumeStorage } from "../storage/index.js";
import { verifyTempUrl } from "../storage/temp-url.js";
import { isFresh, linearTriggers, verifyLinearSignature } from "../webhooks/linear.js";
import {
  CREDENTIAL_NAME_PATTERN,
  deleteCredential,
  deleteOAuthApp,
  getOAuthApp,
  listCredentials,
  listOAuthApps,
  upsertCredential,
  upsertOAuthApp,
} from "../credentials/store.js";
import { consumeState, createState } from "../credentials/state.js";
import * as google from "../credentials/providers/google.js";
import * as shopify from "../credentials/providers/shopify.js";
import {
  createSchedule,
  deleteSchedule,
  getSchedule,
  listActiveSchedules,
  listSchedules,
  SCHEDULE_NAME_PATTERN,
} from "../schedules/store.js";
import { isCronShape, isValidTimezone } from "../schedules/validate.js";
import { removeScheduler, upsertScheduler } from "../schedules/sync.js";
import "../jobs/all.js";

const config = loadConfig();
const redis = createRedis(config.REDIS_URL);
const db = new pg.Pool({ connectionString: config.DATABASE_URL });
const queues = createQueues(redis, config);

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
await runMigrations({
  databaseUrl: config.DATABASE_URL,
  dir: migrationsDir,
  direction: "up",
  migrationsTable: "pgmigrations",
  log: (msg) => console.log(`[migrate] ${msg}`),
});

function getQueue(name: string): Queue {
  return queues.get(name);
}

// Boot-Sync (ADR-0008): aktive Schedules idempotent in BullMQ upserten - gleiches
// Muster wie der stündliche Cleanup im Worker. Reproduziert Schedules nach Redeploy
// oder Redis-Verlust aus der Source of Truth in Postgres.
async function syncSchedulesOnBoot(): Promise<void> {
  const active = await listActiveSchedules(db);
  for (const schedule of active) {
    const jobType = getJobType(schedule.jobType);
    if (!jobType) {
      console.error(JSON.stringify({ event: "schedule.skip", reason: "unknown_job_type", schedule: schedule.name }));
      continue;
    }
    await upsertScheduler(getQueue(jobType.queue), schedule);
  }
  console.log(JSON.stringify({ event: "schedule.synced", count: active.length }));
}
await syncSchedulesOnBoot();

async function findConsumerByKey(key: string): Promise<Consumer | null> {
  const result = await db.query<{ id: string; name: string; queue_scopes: string[] }>(
    "select id, name, queue_scopes from consumer where key_hash = $1 and active",
    [hashApiKey(key)],
  );
  const row = result.rows[0];
  return row ? { id: row.id, name: row.name, queueScopes: row.queue_scopes } : null;
}

const app = Fastify({ logger: true });

declare module "fastify" {
  interface FastifyRequest {
    consumer?: Consumer;
  }
}

// Admin-Guard (App-Secret, GLOSSARY.md): true = durchgelassen, sonst ist die Reply schon gesendet.
function requireAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  const adminKey = request.headers["x-admin-key"];
  if (!config.ADMIN_KEY) {
    void reply.code(503).send({ error: "Admin API not configured" });
    return false;
  }
  if (typeof adminKey !== "string" || !safeEqual(adminKey, config.ADMIN_KEY)) {
    void reply.code(401).send({ error: "Invalid admin key" });
    return false;
  }
  return true;
}

app.addHook("onRequest", async (request, reply) => {
  // /webhooks/linear: Linear-Signatur (ADR-0014). /files: HMAC-Signatur (Temp-URL). /credentials/callback: OAuth-State (single-use, Redis).
  if (
    request.url === "/health" ||
    request.url.startsWith("/admin/") ||
    request.url.startsWith("/files/") ||
    request.url.startsWith("/credentials/callback/") ||
    request.url === "/webhooks/linear"
  )
    return;
  const auth = request.headers.authorization;
  const key = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
  const consumer = key ? await findConsumerByKey(key) : null;
  if (!consumer) {
    return reply.code(401).send({ error: "Missing or invalid API key" });
  }
  request.consumer = consumer;
});

app.get("/health", async (_request, reply) => {
  const [redisOk, dbOk] = await Promise.all([
    redis.ping().then(() => true, () => false),
    db.query("select 1").then(() => true, () => false),
  ]);
  const healthy = redisOk && dbOk;
  return reply
    .code(healthy ? 200 : 503)
    .send({ status: healthy ? "ok" : "degraded", redis: redisOk, postgres: dbOk });
});

app.post<{ Body: { name: string; queueScopes: string[] } }>(
  "/admin/consumers",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { name, queueScopes } = request.body ?? {};
    if (!name || !Array.isArray(queueScopes) || queueScopes.length === 0) {
      return reply.code(400).send({ error: "name and queueScopes[] required" });
    }
    const key = generateApiKey();
    try {
      const result = await db.query<{ id: string }>(
        "insert into consumer (name, key_hash, queue_scopes) values ($1, $2, $3) returning id",
        [name, hashApiKey(key), queueScopes],
      );
      // Klartext-Key nur in dieser Response — gespeichert wird ausschließlich der Hash.
      return reply.code(201).send({ id: result.rows[0]?.id, name, queueScopes, apiKey: key });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: `Consumer already exists: ${name}` });
      }
      throw err;
    }
  },
);

const LINEAR_CONSUMER = "linear-webhook";

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

app.post<{
  Body: {
    type: string;
    payload?: unknown;
    tenant?: string;
    callbackUrl?: string;
    delay?: unknown;
    jobId?: unknown;
    onExisting?: unknown;
  };
}>("/jobs", async (request, reply) => {
  const { type, payload, tenant, callbackUrl, delay, jobId, onExisting } = request.body ?? {};
  const jobType = type ? getJobType(type) : undefined;
  if (!jobType) {
    return reply.code(400).send({ error: `Unknown job type: ${type}` });
  }
  if (!hasQueueScope(request.consumer!, jobType.queue)) {
    return reply.code(403).send({ error: `No scope for queue: ${jobType.queue}` });
  }
  if (tenant !== undefined && !TENANT_PATTERN.test(tenant)) {
    return reply.code(422).send({ error: "Invalid tenant: lowercase letters, digits, hyphens, max 64 chars" });
  }
  if (callbackUrl !== undefined && !/^https?:\/\//.test(callbackUrl)) {
    return reply.code(422).send({ error: "Invalid callbackUrl: must be http(s) URL" });
  }
  const options = parseJobOptions({ delay, jobId, onExisting });
  if (!options.ok) {
    return reply.code(422).send({ error: options.error });
  }
  const parsed = jobType.payloadSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return reply.code(422).send({ error: "Invalid payload", issues: parsed.error.issues });
  }
  const result = await enqueueJob(
    getQueue(jobType.queue),
    jobType.name,
    {
      payload: parsed.data,
      consumer: request.consumer!.name,
      tenant: tenant ?? null,
      callbackUrl: callbackUrl ?? null,
    },
    { ...options.value, attempts: jobType.attempts, backoff: jobType.backoff },
  );
  if (result.outcome === "active") {
    return reply.code(409).send({ error: `Job already active: ${options.value.jobId}`, state: "active" });
  }
  if (result.outcome === "deduplicated") {
    return reply
      .code(200)
      .send({ jobId: result.job.id, queue: jobType.queue, type: jobType.name, tenant: tenant ?? null, deduplicated: true });
  }
  await archiveQueued(db, {
    jobId: result.job.id!,
    queue: jobType.queue,
    type: jobType.name,
    consumer: request.consumer!.name,
    tenant,
    payload: parsed.data,
  });
  return reply.code(202).send({ jobId: result.job.id, queue: jobType.queue, type: jobType.name, tenant: tenant ?? null });
});

// Job-Archiv-Abfrage hinter ADMIN_KEY: Filter nach Mandant, Consumer, Typ, Status (ADR-0007).
app.get<{
  Querystring: { tenant?: string; consumer?: string; type?: string; status?: string; limit?: string };
}>("/admin/jobs", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const filters: string[] = [];
  const params: unknown[] = [];
  for (const field of ["tenant", "consumer", "type", "status"] as const) {
    const value = request.query[field];
    if (value) {
      params.push(value);
      filters.push(`${field} = $${params.length}`);
    }
  }
  params.push(Math.min(Number(request.query.limit) || 50, 500));
  const where = filters.length ? `where ${filters.join(" and ")}` : "";
  const result = await db.query(
    `select job_id, queue, type, consumer, tenant, status, result, error, created_at, finished_at
     from job_archive ${where}
     order by created_at desc
     limit $${params.length}`,
    params,
  );
  return { jobs: result.rows, count: result.rowCount };
});

// Credential Store (ADR-0002): nur apikey wird direkt angelegt, OAuth läuft über Connect-Flow.
app.post<{ Body: { name: string; provider: string; data: Record<string, unknown> } }>(
  "/admin/credentials",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    if (!config.CREDENTIAL_MASTER_KEY) return reply.code(503).send({ error: "Credential store not configured" });
    const { name, provider, data } = request.body ?? {};
    if (provider !== "apikey") {
      return reply.code(422).send({ error: "Only provider 'apikey' can be created directly — use the connect flow" });
    }
    if (typeof name !== "string" || !CREDENTIAL_NAME_PATTERN.test(name)) {
      return reply.code(422).send({ error: "Invalid name: lowercase letters, digits, hyphens, max 64 chars" });
    }
    if (typeof data !== "object" || data === null || Array.isArray(data) || Object.keys(data).length === 0) {
      return reply.code(422).send({ error: "data must be a non-empty object" });
    }
    const ok = await upsertCredential(db, config.CREDENTIAL_MASTER_KEY, {
      name,
      provider: "apikey",
      data,
      tokenExpiresAt: null,
    });
    if (!ok) return reply.code(409).send({ error: `Name already used by another provider: ${name}` });
    // Nie Klartext in der Response (Spec).
    return reply.code(201).send({ name, provider: "apikey" });
  },
);

app.get("/admin/credentials", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const credentials = await listCredentials(db);
  return { credentials, count: credentials.length };
});

app.delete<{ Params: { name: string } }>("/admin/credentials/:name", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const removed = await deleteCredential(db, request.params.name);
  if (!removed) return reply.code(404).send({ error: "Credential not found" });
  return reply.code(204).send();
});

// OAuth-App-Verwaltung: Client-ID/Secret verschlüsselt im Store, mehrere Apps pro Provider.
app.post<{ Body: { name: string; provider: string; clientId: string; clientSecret: string } }>(
  "/admin/credentials/oauth-app",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    if (!config.CREDENTIAL_MASTER_KEY) return reply.code(503).send({ error: "Credential store not configured" });
    const { name, provider, clientId, clientSecret } = request.body ?? {};
    if (typeof name !== "string" || !CREDENTIAL_NAME_PATTERN.test(name)) {
      return reply.code(422).send({ error: "Invalid name: lowercase letters, digits, hyphens, max 64 chars" });
    }
    if (provider !== "google" && provider !== "shopify") {
      return reply.code(422).send({ error: "provider must be 'google' or 'shopify'" });
    }
    if (typeof clientId !== "string" || !clientId || typeof clientSecret !== "string" || !clientSecret) {
      return reply.code(422).send({ error: "clientId and clientSecret required" });
    }
    const ok = await upsertOAuthApp(db, config.CREDENTIAL_MASTER_KEY, { name, provider, clientId, clientSecret });
    if (!ok) return reply.code(409).send({ error: `Name already used by another provider: ${name}` });
    return reply.code(201).send({ name, provider: `${provider}-app` });
  },
);

app.get("/admin/credentials/oauth-app", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const apps = await listOAuthApps(db);
  return { apps, count: apps.length };
});

app.delete<{ Params: { name: string } }>("/admin/credentials/oauth-app/:name", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const removed = await deleteOAuthApp(db, request.params.name);
  if (!removed) return reply.code(404).send({ error: "OAuth app not found" });
  return reply.code(204).send();
});

// Native Schedules (ADR-0008): Source of Truth ist die schedule-Tabelle; der BullMQ-Scheduler
// wird sofort mit upsertet/entfernt. Ein gescheduelter Job läuft durch denselben Worker-Pfad
// wie ein POST /jobs-Job.
app.post<{ Body: { name: string; cron: string; tz?: string; jobType: string; payload?: unknown; consumer: string } }>(
  "/admin/schedules",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { name, cron, tz, jobType: jobTypeName, payload, consumer } = request.body ?? {};
    if (typeof name !== "string" || !SCHEDULE_NAME_PATTERN.test(name)) {
      return reply.code(422).send({ error: "Invalid name: lowercase letters, digits, hyphens, max 64 chars" });
    }
    if (typeof cron !== "string" || !isCronShape(cron)) {
      return reply.code(422).send({ error: "Invalid cron: expected 5 or 6 space-separated fields" });
    }
    const timezone = tz ?? "UTC";
    if (!isValidTimezone(timezone)) {
      return reply.code(422).send({ error: `Invalid tz: ${timezone}` });
    }
    if (typeof consumer !== "string" || !consumer) {
      return reply.code(422).send({ error: "consumer required" });
    }
    const jobType = typeof jobTypeName === "string" ? getJobType(jobTypeName) : undefined;
    if (!jobType) {
      return reply.code(422).send({ error: `Unknown job type: ${jobTypeName}` });
    }
    const parsed = jobType.payloadSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      return reply.code(422).send({ error: "Invalid payload", issues: parsed.error.issues });
    }
    const record = await createSchedule(db, {
      name,
      cron,
      tz: timezone,
      jobType: jobType.name,
      payload: parsed.data,
      consumer,
    });
    if (!record) return reply.code(409).send({ error: `Schedule already exists: ${name}` });
    try {
      await upsertScheduler(getQueue(jobType.queue), record);
    } catch (err) {
      // Cron vom BullMQ-Scheduler abgelehnt: Zeile zurücknehmen, damit DB und Scheduler konsistent bleiben.
      await deleteSchedule(db, name);
      return reply.code(422).send({ error: `Scheduler rejected cron: ${(err as Error).message}` });
    }
    return reply.code(201).send({ id: record.id, name: record.name, queue: jobType.queue });
  },
);

app.get("/admin/schedules", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const schedules = await listSchedules(db);
  return { schedules, count: schedules.length };
});

app.delete<{ Params: { name: string } }>("/admin/schedules/:name", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  // Erst die Zeile lesen, um aus dem Job-Typ die Queue des Schedulers zu bestimmen.
  const existing = await getSchedule(db, request.params.name);
  if (!existing) return reply.code(404).send({ error: "Schedule not found" });
  const jobType = getJobType(existing.jobType);
  await deleteSchedule(db, request.params.name);
  if (jobType) await removeScheduler(getQueue(jobType.queue), request.params.name).catch(() => false);
  return reply.code(204).send();
});

// OAuth-Connect (Spec): Admin startet, bekommt authUrl, klickt Consent selbst durch.
// State liegt single-use in Redis; der Callback ist öffentlich, aber nur mit State nutzbar.
function oauthRedirectUri(provider: "google" | "shopify"): string | null {
  return config.PUBLIC_BASE_URL ? `${config.PUBLIC_BASE_URL}/credentials/callback/${provider}` : null;
}

app.post<{ Body: { name: string; app: string; scopes: string[] } }>(
  "/admin/credentials/google/connect",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const redirectUri = oauthRedirectUri("google");
    if (!config.CREDENTIAL_MASTER_KEY || !redirectUri) {
      return reply.code(503).send({ error: "Credential store not configured" });
    }
    const { name, app, scopes } = request.body ?? {};
    if (typeof name !== "string" || !CREDENTIAL_NAME_PATTERN.test(name)) {
      return reply.code(422).send({ error: "Invalid name: lowercase letters, digits, hyphens, max 64 chars" });
    }
    if (typeof app !== "string" || !app) return reply.code(422).send({ error: "app (OAuth app name) required" });
    if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => typeof s === "string")) {
      return reply.code(422).send({ error: "scopes[] required" });
    }
    let oauthApp;
    try {
      oauthApp = await getOAuthApp(db, config.CREDENTIAL_MASTER_KEY, app);
    } catch {
      return reply.code(422).send({ error: `OAuth app not found: ${app}` });
    }
    if (oauthApp.provider !== "google") return reply.code(422).send({ error: `App '${app}' is not a google app` });
    const state = await createState(redis, { name, provider: "google", app, scopes });
    const authUrl = google.buildAuthUrl({ clientId: oauthApp.clientId, redirectUri, scopes, state });
    return { authUrl };
  },
);

app.post<{ Body: { name: string; app: string; shop: string; scopes: string[] } }>(
  "/admin/credentials/shopify/connect",
  async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const redirectUri = oauthRedirectUri("shopify");
    if (!config.CREDENTIAL_MASTER_KEY || !redirectUri) {
      return reply.code(503).send({ error: "Credential store not configured" });
    }
    const { name, app, shop, scopes } = request.body ?? {};
    if (typeof name !== "string" || !CREDENTIAL_NAME_PATTERN.test(name)) {
      return reply.code(422).send({ error: "Invalid name: lowercase letters, digits, hyphens, max 64 chars" });
    }
    if (typeof app !== "string" || !app) return reply.code(422).send({ error: "app (OAuth app name) required" });
    if (typeof shop !== "string" || !shopify.SHOP_PATTERN.test(shop)) {
      return reply.code(422).send({ error: "Invalid shop: expected <shop>.myshopify.com" });
    }
    if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => typeof s === "string")) {
      return reply.code(422).send({ error: "scopes[] required" });
    }
    let oauthApp;
    try {
      oauthApp = await getOAuthApp(db, config.CREDENTIAL_MASTER_KEY, app);
    } catch {
      return reply.code(422).send({ error: `OAuth app not found: ${app}` });
    }
    if (oauthApp.provider !== "shopify") return reply.code(422).send({ error: `App '${app}' is not a shopify app` });
    const state = await createState(redis, { name, provider: "shopify", app, shop });
    const authUrl = shopify.buildAuthUrl({ clientId: oauthApp.clientId, shop, scopes, redirectUri, state });
    return { authUrl };
  },
);

app.get<{ Querystring: { code?: string; state?: string } }>(
  "/credentials/callback/google",
  async (request, reply) => {
    const redirectUri = oauthRedirectUri("google");
    if (!config.CREDENTIAL_MASTER_KEY || !redirectUri) {
      return reply.code(503).send({ error: "Credential store not configured" });
    }
    const { code, state } = request.query;
    const payload = state ? await consumeState(redis, state) : null;
    if (!code || !payload || payload.provider !== "google" || !payload.app) {
      return reply.code(403).send({ error: "Invalid or expired state" });
    }
    let oauthApp;
    try {
      oauthApp = await getOAuthApp(db, config.CREDENTIAL_MASTER_KEY, payload.app);
    } catch {
      return reply.code(409).send({ error: `OAuth app gone: ${payload.app}` });
    }
    const tokens = await google.exchangeCode({
      clientId: oauthApp.clientId,
      clientSecret: oauthApp.clientSecret,
      redirectUri,
      code,
    });
    const ok = await upsertCredential(db, config.CREDENTIAL_MASTER_KEY, {
      name: payload.name,
      provider: "google",
      data: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, scopes: tokens.scopes },
      tokenExpiresAt: tokens.expiresAt,
      parentCredentialId: oauthApp.id,
    });
    if (!ok) return reply.code(409).send({ error: `Name already used by another provider: ${payload.name}` });
    return reply.type("text/plain").send(`Credential '${payload.name}' (google) verbunden. Fenster kann geschlossen werden.`);
  },
);

app.get<{ Querystring: Record<string, string | undefined> }>(
  "/credentials/callback/shopify",
  async (request, reply) => {
    if (!config.CREDENTIAL_MASTER_KEY) {
      return reply.code(503).send({ error: "Credential store not configured" });
    }
    const { code, state, shop } = request.query;
    const payload = state ? await consumeState(redis, state) : null;
    if (!code || !payload || payload.provider !== "shopify" || payload.shop !== shop || !payload.app) {
      return reply.code(403).send({ error: "Invalid or expired state" });
    }
    let oauthApp;
    try {
      oauthApp = await getOAuthApp(db, config.CREDENTIAL_MASTER_KEY, payload.app);
    } catch {
      return reply.code(409).send({ error: `OAuth app gone: ${payload.app}` });
    }
    // HMAC erst nach State-Konsum: das Secret stammt aus der referenzierten App-Row.
    if (!shopify.verifyCallbackHmac(request.query, oauthApp.clientSecret)) {
      return reply.code(403).send({ error: "Invalid HMAC" });
    }
    const tokens = await shopify.exchangeCode({
      shop: payload.shop!,
      clientId: oauthApp.clientId,
      clientSecret: oauthApp.clientSecret,
      code,
    });
    const ok = await upsertCredential(db, config.CREDENTIAL_MASTER_KEY, {
      name: payload.name,
      provider: "shopify",
      data: { shop: tokens.shop, accessToken: tokens.accessToken },
      tokenExpiresAt: null,
      parentCredentialId: oauthApp.id,
    });
    if (!ok) return reply.code(409).send({ error: `Name already used by another provider: ${payload.name}` });
    return reply.type("text/plain").send(`Credential '${payload.name}' (shopify) verbunden. Fenster kann geschlossen werden.`);
  },
);

const storage = createVolumeStorage(config.FILES_DIR);
const CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  jpg: "image/jpeg",
  png: "image/png",
};

app.get<{ Params: { key: string }; Querystring: { exp?: string; sig?: string } }>(
  "/files/:key",
  async (request, reply) => {
    if (!config.URL_SIGNING_SECRET) return reply.code(503).send({ error: "File delivery not configured" });
    const { key } = request.params;
    const exp = Number(request.query.exp);
    const sig = request.query.sig ?? "";
    if (!exp || !sig) return reply.code(400).send({ error: "Missing exp/sig" });
    const verdict = verifyTempUrl({ secret: config.URL_SIGNING_SECRET, fileKey: key, exp, sig });
    if (!verdict.valid) {
      return reply.code(verdict.reason === "expired" ? 410 : 403).send({ error: `Temp URL ${verdict.reason}` });
    }
    try {
      const data = await storage.read(key);
      const ext = key.split(".").pop() ?? "";
      return reply.header("content-type", CONTENT_TYPES[ext] ?? "application/octet-stream").send(data);
    } catch {
      return reply.code(404).send({ error: "File not found or already cleaned up" });
    }
  },
);

app.get<{ Params: { queue: string; id: string } }>("/jobs/:queue/:id", async (request, reply) => {
  if (!hasQueueScope(request.consumer!, request.params.queue)) {
    return reply.code(403).send({ error: `No scope for queue: ${request.params.queue}` });
  }
  const job = await getQueue(request.params.queue).getJob(request.params.id);
  if (!job) {
    return reply.code(404).send({ error: "Job not found" });
  }
  const state = await job.getState();
  return { id: job.id, name: job.name, state, returnvalue: job.returnvalue ?? null };
});

// DELETE /jobs/:jobId?queue=<name> (Ticket #7): bricht einen noch nicht laufenden Job ab.
// Kein Body nötig — DELETE ohne content-type schlägt bei Fastify nicht fehl.
app.delete<{ Params: { jobId: string }; Querystring: { queue?: string } }>("/jobs/:jobId", async (request, reply) => {
  const result = await handleRemoveJob({
    consumer: request.consumer!,
    queue: request.query.queue ?? "",
    jobId: request.params.jobId,
    getQueue,
    onRemoved: (queue, jobId) => archiveCancelled(db, queue, jobId),
  });
  return reply.code(result.status).send(result.body);
});

// Linear-Webhook (ADR-0014): agent:explore startet factory.explore, agent:implement startet factory.implement (jeweils publish).
// Eigener Scope, weil die Signatur über den rohen Body läuft. Linear erwartet 200 binnen 5 s,
// alles andere stellt es bis zu dreimal erneut zu.
await app.register(async (scope) => {
  scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  scope.post<{ Body: Buffer }>("/webhooks/linear", async (request, reply) => {
    if (!config.LINEAR_WEBHOOK_SECRET) return reply.code(503).send({ error: "Linear webhook not configured" });
    const signature = request.headers["linear-signature"];
    if (!verifyLinearSignature(request.body, typeof signature === "string" ? signature : undefined, config.LINEAR_WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "Invalid signature" });
    }
    const event = JSON.parse(request.body.toString("utf8"));
    if (!isFresh(event.webhookTimestamp, Date.now())) return reply.code(401).send({ error: "Stale webhook" });
    const triggers = linearTriggers(event);
    if (!triggers.length) return reply.code(200).send({ ignored: true });
    const results = [];
    for (const { kind, ticket } of triggers) {
      const jobType = getJobType(kind === "explore" ? "factory.explore" : "factory.implement")!;
      const payload = jobType.payloadSchema.parse(
        kind === "explore" ? { tickets: [ticket], mode: "publish" } : { ticket, mode: "publish" },
      );
      // Eine jobId je Ticket und Phase: doppelte Zustellung oder Label-Wackeln legt keinen zweiten Lauf an.
      const result = await enqueueJob(
        getQueue(jobType.queue),
        jobType.name,
        { payload, consumer: LINEAR_CONSUMER, tenant: null, callbackUrl: null },
        { jobId: `${kind}-${ticket}`, onExisting: "skip" },
      );
      request.log.info({ kind, ticket, outcome: result.outcome, jobId: result.job.id }, "linear webhook");
      if (result.outcome === "enqueued") {
        await archiveQueued(db, {
          jobId: result.job.id!,
          queue: jobType.queue,
          type: jobType.name,
          consumer: LINEAR_CONSUMER,
          payload,
        });
      }
      results.push({ kind, ticket, outcome: result.outcome, jobId: result.job.id });
    }
    return reply.code(200).send(results.length === 1 ? results[0] : { results });
  });
});

await app.listen({ port: config.PORT, host: "0.0.0.0" });
