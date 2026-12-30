/**
 * A stand-in for the provisioner, serving the routes the scripts call with
 * the provisioner's real shapes (crates/provisioner/src/api/*.rs).
 *
 * It enforces what the real one enforces about the caller -- the bearer
 * token, an X-Actor-Did, owner scoping, and staff seeing everything -- so a
 * script that forgets to scope a call is caught here, not in production.
 *
 * Mutating routes behave as the real ones do behind its idempotency layer
 * (crates/provisioner/src/idempotency.rs): no Idempotency-Key is a 400, a
 * successful reply is stored per actor and key and replayed verbatim to a
 * retry, the same key on a different request is a 422, and a failure is not
 * stored, so a retry runs again.
 *
 * Control routes, all under /__:
 *   POST /__state    seed { tenants?, groups?, operations?, plans?, hosts?, staff?, instanceLimit?,
 *                    entitlementMode?, invites?, accountTerms?, accountTermsAt?, termsPrevious?,
 *                    maintenanceUnsubscribed?, notifications? }. maintenanceUnsubscribed lists
 *                    the DIDs that used a notice's one-click unsubscribe. notifications maps a DID
 *                    to what GET /v1/account/notifications/pending answers it, until marked copied.
 *                    accountTerms maps a DID to
 *                    the terms version its account accepted at sign-in, and accountTermsAt to when. termsPrevious is
 *                    {version, until} (TERMS_PREVIOUS_VERSION and TERMS_PREVIOUS_UNTIL): an
 *                    account on that version still counts as accepted before until, and is
 *                    told of the terms to come. invites are rows as the
 *                    real table holds them, token_hash included. entitlementMode is "invite" (the
 *                    default, as production runs: anyone may create and
 *                    change) or "staff" (entitlement.rs today: only staff may,
 *                    everyone else gets 403 NotEntitled). customDomains turns
 *                    the domain routes on (CUSTOM_DOMAINS_ENABLED; off by
 *                    default, as production runs until it is switched on).
 *                    domainLimit is every instance's plan limit (1 by default).
 *                    domains are rows: the API's Domain shape plus tenant_id,
 *                    and removed: true for one that is gone.
 *                    autoscale is GET /v1/autoscale's answer; hostRequests
 *                    are rows as GET /v1/host-requests/:id answers them,
 *                    events included.
 *                    encryptionKeys maps a tenant id to its key's
 *                    `{stage, rotated_at?, sealing?, blocked_by?}`; sealing is
 *                    `{previous_key_live, remaining, unreadable}`.
 *   POST /__script   queue one canned reply { method, path, status, body }; the
 *                    next request matching method and path gets it, once.
 *                    With { drop: true } instead, that request gets no reply:
 *                    the connection closes, as a dead provisioner's would.
 *   POST /__progress queue the states the NEXT operation a mutating route
 *                    creates moves through, one per GET /v1/operations/:id:
 *                    [{ status, step?, error_code?, error_message? }, ...]. It
 *                    holds at the last. An entry { http: 503, error? } answers
 *                    that read with that error status and code instead,
 *                    leaving the operation as it was. Without one, an operation succeeds
 *                    at its first read.
 *   GET  /__requests every request received since the last reset
 *   GET  /__links    the contact-email links sent, oldest first, tokens included
 *   POST /__reset    clear state, scripts, progressions and requests
 *
 * Runs inside the stack (compose.yml), and is driven from the tests through
 * its published port.
 */

type Json = any;

type Recorded = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Json;
};

type Scripted = { method: string; path: string; status: number; body: Json; drop?: boolean };

type Progress =
  | { status: string; step?: string; error_code?: string; error_message?: string; http?: undefined }
  | { http: number; error?: string };

const TOKEN = process.env.PROVISIONER_TOKEN ?? "integration-provisioner-token";

const DEFAULT_PLANS = [
  { id: "small", name: "Small", memory_mb: 512, cpu_millis: 500, disk_gb: 5 },
  { id: "medium", name: "Medium", memory_mb: 1024, cpu_millis: 1000, disk_gb: 10 },
];

let state = fresh();
let scripts: Scripted[] = [];
let requests: Recorded[] = [];
/** Progressions waiting for the next operation a mutating route creates. */
let queuedProgress: Progress[][] = [];
/** Operation id -> the states its reads still have to move through. */
let progress = new Map<string, Progress[]>();
/** `actor\nkey` -> the request it was first used for, and the stored reply. */
let idempotency = new Map<string, { request: string; status: number; body: Json }>();

function fresh() {
  return {
    tenants: [] as Json[],
    /** Group DID -> member DID -> roles, as the provisioner's roster cache holds them. */
    groups: {} as Record<string, Record<string, string[]>>,
    operations: [] as Json[],
    plans: DEFAULT_PLANS as Json[],
    hosts: [] as Json[],
    staff: [] as string[],
    instanceLimit: 3,
    /** DID -> `{email, email_confirmed, email_seen_at}`, as accounts holds them. */
    accountEmails: {} as Record<string, Json>,
    /** DID -> the uri of its preferences space, once recorded (HAP-463). */
    preferencesSpaces: {} as Record<string, string>,
    /** Whether owner contact email is on (EMAIL_PROOF_KEY set). */
    contactEmail: true,
    /** DID -> the lowercase addresses proven to be its own. */
    emailProofs: {} as Record<string, string[]>,
    /** DIDs that used a notice's one-click unsubscribe (HAP-463 phase 2). */
    maintenanceUnsubscribed: [] as string[],
    /** DID -> its notifications as GET /v1/account/notifications/pending words them. */
    notifications: {} as Record<string, Json[]>,
    /** DID -> the notification ids marked copied. */
    notificationsDelivered: {} as Record<string, string[]>,
    /** Links sent: `{did, email, token, used}`, oldest first. */
    emailLinks: [] as Json[],
    /** DID -> the terms version its account last accepted at sign-in. */
    accountTerms: {} as Record<string, string>,
    /** DID -> when its account last accepted, in whole seconds. */
    accountTermsAt: {} as Record<string, string>,
    /** DID -> its suspension's reason, while staff have it suspended. */
    suspended: {} as Record<string, string>,
    /** DID -> `{plan, queued_at, notified_at}`, its place in the capacity queue. */
    capacityWaits: {} as Record<string, Json>,
    /** DIDs that signed up in the open beta. */
    signedUp: [] as string[],
    /** The previous terms and when they stop counting, during a change. */
    termsPrevious: null as { version: string; until: string } | null,
    /** DID -> a raw `terms_upcoming` to send instead of the computed one, to test bad replies. */
    termsUpcomingRaw: {} as Record<string, unknown>,
    /** DID -> GET /v1/account's `billing`; absent while billing is off. */
    billing: {} as Record<string, Json>,
    /** Whether every trial slot without a card is taken. */
    trialPoolFull: false,
    /** Checkouts started: `{actor, plan, with_card, code, session_id}`, oldest first. */
    checkouts: [] as Json[],
    entitlementMode: "invite" as "invite" | "staff",
    invites: [] as Json[],
    customDomains: false,
    /** The plan's custom-domain limit every instance gets (`limit_custom_domains`). */
    domainLimit: 1,
    domains: [] as Json[],
    /** GET /v1/tenants/:id/logs's page, by tenant id. */
    logs: {} as Record<string, Json>,
    /** Tenant id -> GET /v1/admin/tenants's `usage` for it. */
    tenantUsage: {} as Record<string, Json>,
    autoscale: {
      enabled: true,
      paused: false,
      paused_by: null,
      paused_at: null,
      max_hosts: 3,
      hosts: 1,
      in_flight: 0,
      blocked_by: null,
      cost_eur: "13.10",
      thresholds: { free_memory_mb: 2048, free_disk_gb: 50, sustain_secs: 600, cooldown_secs: 21600 },
      low_since: null,
      cooldown_until: null,
      current: { free_memory_mb: 3072, free_disk_gb: 120 },
    } as Json,
    hostRequests: [] as Json[],
    /**
     * Tenant id -> `{stage, rotated_at?, sealing?, blocked_by?}`, what GET
     * /v1/tenants/:id/encryption-key reads. A tenant with none has one key.
     */
    encryptionKeys: {} as Record<string, Json>,
  };
}

/**
 * The autoscaler's staff routes, as api/autoscale.rs answers them: the
 * overview and its pause toggle, and host requests with their timelines.
 * Retry and cancel apply the real state rules, not the workflows behind them.
 */
function scalerRoute(req: Request, url: URL, parts: string[], body: Json, actor: string): Response {
  const [, resource, id, verb] = parts;
  if (resource === "autoscale" && parts.length === 2) {
    if (req.method === "GET") return reply(200, state.autoscale);
    if (req.method === "PATCH") {
      if (typeof body?.paused !== "boolean") return error(422, "InvalidBody", "paused must be a boolean");
      const a = state.autoscale;
      if (a.paused !== body.paused) {
        a.paused = body.paused;
        a.paused_by = body.paused ? actor : null;
        a.paused_at = body.paused ? new Date().toISOString() : null;
      }
      return reply(200, a);
    }
  }
  if (resource !== "host-requests") return error(404, "NotFound", "no such route");

  const summary = ({ events: _, ...r }: Json) => r;
  if (req.method === "GET" && parts.length === 2) {
    const limit = Number(url.searchParams.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return error(400, "InvalidQuery", "limit must be from 1 to 200");
    }
    const newest = [...state.hostRequests].sort(
      (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
    );
    const before = url.searchParams.get("before");
    const from = before === null ? 0 : newest.findIndex((r) => r.id === before) + 1;
    const page = before !== null && from === 0 ? [] : newest.slice(from, from + limit);
    return reply(200, { requests: page.map(summary) });
  }

  const r = state.hostRequests.find((x) => x.id === id);
  if (!r) return error(404, "NotFound", "host request not found");
  const at = new Date().toISOString();
  if (req.method === "GET" && parts.length === 3) return reply(200, { request: r });
  if (req.method === "POST" && verb === "retry") {
    if (r.state !== "failed") return error(409, "NotRetryable", "only a failed request can be retried");
    r.events.push({ at, kind: "retried", message: `Retried by ${actor}`, detail: { actor_did: actor, previous_error: r.error } });
    Object.assign(r, { state: "requested", error: null, current_step: null, finished_at: null, dispatched_at: at, updated_at: at });
    return reply(200, { request: r });
  }
  if (req.method === "POST" && verb === "cancel") {
    if (r.state === "registered" || r.state === "cancelled") {
      return error(409, "NotCancellable", `${r.name} is ${r.state}`);
    }
    if (body?.confirm !== r.name) return error(400, "ConfirmationMismatch", `type ${r.name} to cancel it`);
    r.events.push({ at, kind: "cancel_requested", message: `Cancel requested by ${actor}`, detail: { actor_did: actor, from: r.state } });
    Object.assign(r, { state: "cancelling", dispatched_at: at, updated_at: at });
    return reply(200, { request: r });
  }
  return error(404, "NotFound", "no such route");
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** An invite as api/invites.rs serialises it: never its token hash. */
function inviteRow(i: Json): Json {
  const { token_hash: _, ...row } = i;
  const status = i.redeemed_did ? "redeemed" : Date.parse(i.expires_at) <= Date.now() ? "expired" : "pending";
  return { ...row, status };
}

function reply(status: number, body: Json): Response {
  return Response.json(body, { status });
}

function error(status: number, code: string, message: string): Response {
  return reply(status, { error: code, message });
}

/** The tenant as the real list and get serialise it: every column. */
function tenantRow(t: Json): Json {
  const { current_operation: _, members: __, ...row } = t;
  return row;
}

/** A seeded tenant's `members`: its team besides the owner (HAP-746). */
const isMember = (t: Json, did: string) => !t.deleted_at && Array.isArray(t.members) && t.members.includes(did);

const ALL_ROLES = ["admin", "billing", "deployer", "member"];

/**
 * The caller's standing on a tenant, as authz::access gives it: `role` the
 * old field (owner, member or staff) and `roles` their roles in its group.
 * Null when they have none.
 */
function standing(t: Json, actor: string, staff: boolean): { role: string; roles: string[] } | null {
  if (t.owner_did === actor) return { role: "owner", roles: ALL_ROLES };
  const roles = state.groups[t.owner_did]?.[actor];
  if (roles) return { role: roles.includes("admin") ? "owner" : "member", roles };
  if (isMember(t, actor)) return { role: "member", roles: [] };
  return staff ? { role: "staff", roles: [] } : null;
}

/** A list row: the tenant, with the caller's standing as the provisioner adds it. */
function listed(t: Json, actor: string, staff: boolean): Json {
  const s = standing(t, actor, staff) ?? { role: null, roles: [] };
  return { ...tenantRow(t), role: s.role, grant: { roles: s.roles, staff } };
}

/** The newest pending or running operation for a tenant, full shape. */
function activeOperation(tenantId: string): Json {
  const live = state.operations.filter(
    (o) => o.tenant_id === tenantId && (o.status === "pending" || o.status === "running"),
  );
  return live.at(-1) ?? null;
}

/** The list's compact `current_operation`: id, kind, status, step?. */
function compactOperation(op: Json): Json {
  if (!op) return null;
  const out: Json = { id: op.id, kind: op.kind, status: op.status };
  const last = Array.isArray(op.steps) ? op.steps.at(-1) : undefined;
  if (last?.name) out.step = last.name;
  return out;
}

/**
 * A host as hosts::list serialises it: every column, plus what its tenants
 * hold, by placement.rs's rules. Memory is held by tenants not deleted; disk
 * until a tenant is purged. Free capacity is what is left, and can go
 * negative; a plan fits where its memory and disk both do, on an active host.
 */
function hostUsage(h: Json): Json {
  const plan = (t: Json) => state.plans.find((p) => p.id === t.plan_id) ?? {};
  const here = state.tenants.filter((t) => t.host_id === h.id);
  const live = here.filter((t) => !t.deleted_at);
  const reservedMemory = live.reduce((sum, t) => sum + (plan(t).memory_mb ?? 0), 0);
  const reservedDisk = here.filter((t) => !t.purged_at).reduce((sum, t) => sum + (plan(t).disk_gb ?? 0), 0);
  const free = { memory: h.memory_mb - reservedMemory, disk: h.disk_gb - reservedDisk };
  return {
    ...h,
    tenant_count: live.length,
    reserved_memory_mb: reservedMemory,
    reserved_disk_gb: reservedDisk,
    free_memory_mb: free.memory,
    free_disk_gb: free.disk,
    placeable_plans: h.state === "active" ? activePlans().filter((p) => fits(free, p)).map((p) => p.id) : [],
  };
}

/** Plans open for new instances, smallest first, as placement::active_plans orders them. */
function activePlans(): Json[] {
  return state.plans
    .filter((p) => p.active !== false)
    .sort((a, b) => a.memory_mb - b.memory_mb || String(a.id).localeCompare(String(b.id)));
}

const fits = (free: { memory: number; disk: number }, plan: Json) =>
  free.memory >= plan.memory_mb && free.disk >= plan.disk_gb;

/** GET /v1/hosts: every host, and the active plans no active host has room for. */
function hostsList(): Json {
  const hosts = [...state.hosts].sort((a, b) => a.name.localeCompare(b.name)).map(hostUsage);
  const active = hosts.filter((h) => h.state === "active");
  const unplaceable = activePlans()
    .filter((p) => !active.some((h) => fits({ memory: h.free_memory_mb, disk: h.free_disk_gb }, p)))
    .map((p) => p.id);
  return { hosts, unplaceable_plans: unplaceable };
}

/** A new pending operation, as ops::enqueue writes it. */
function enqueue(tenantId: string, kind: string, params: Json, actor: string): Json {
  const op = {
    id: crypto.randomUUID(),
    tenant_id: tenantId,
    kind,
    status: "pending",
    params,
    steps: [],
    error_code: null,
    error_message: null,
    requested_by: actor,
    created_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
  };
  state.operations.push(op);
  progress.set(op.id, queuedProgress.shift() ?? [{ status: "succeeded" }]);
  return op;
}

/**
 * Move an operation to its next scripted state, in place. Returns the HTTP
 * status to fail this read with, when that is what the script says.
 */
function advance(op: Json): { http: number; error?: string } | undefined {
  const states = progress.get(op.id);
  if (!states || states.length === 0) return;
  const next = states.length > 1 ? states.shift()! : states[0];
  if (next.http !== undefined) return next;
  op.status = next.status;
  if (next.step && op.steps.at(-1)?.name !== next.step) {
    op.steps.push({ name: next.step, status: "ok", at: new Date().toISOString() });
  }
  op.error_code = next.error_code ?? null;
  op.error_message = next.error_message ?? null;
  if (op.status !== "pending") op.started_at ??= new Date().toISOString();
  if (op.status !== "pending" && op.status !== "running") op.finished_at = new Date().toISOString();
}

/** entitlement::check_create and check_change, under the seeded mode. */
function entitled(staff: boolean): boolean {
  return state.entitlementMode === "invite" || staff;
}

function notEntitled(): Response {
  return error(403, "NotEntitled", "this account cannot do that yet");
}

/** A domain row as api/domains.rs serialises it: the Domain shape alone. */
function domainRow(d: Json): Json {
  const { tenant_id: _, removed: __, last_verify_at: ___, ...row } = d;
  return row;
}

/** A tenant's live domains: pending, verified or lapsed. */
function liveDomains(tenantId: string): Json[] {
  return state.domains.filter((d) => d.tenant_id === tenantId && !d.removed);
}

/**
 * The /v1/tenants/:id/domains routes, with the rulings T4 settled: 404
 * NotAvailable for non-staff while the flag is off, the plan's domainLimit
 * live domains per instance, DELETE answering {operation} (null unless routing changed).
 */
function domainsRoute(req: Request, parts: string[], body: Json, actor: string, staff: boolean): Response {
  if (!state.customDomains && !staff) {
    return error(404, "NotAvailable", "custom domains are not available yet");
  }
  const [, , id, , domainId, verb] = parts;
  const tenant = state.tenants.find((t) => t.id === id);
  if (!tenant || !(staff || tenant.owner_did === actor) || tenant.deleted_at) {
    return error(404, "NotFound", "instance not found");
  }
  const base = `${tenant.slug}.hpy.at`;

  if (req.method === "GET" && parts.length === 4 && parts[3] === "domains") {
    const domains = liveDomains(tenant.id);
    return reply(200, {
      platform: { hostname: base, primary: !domains.some((d) => d.primary) },
      domains: domains.map(domainRow),
      requestedPrimary: tenant.requested_primary ?? null,
      limit: state.domainLimit,
    });
  }

  // PUT primary-domain, with T12's checks in its order. The fake has no
  // versions, so VersionTooOld is scripted where a test needs it.
  if (req.method === "PUT" && parts.length === 4 && parts[3] === "primary-domain") {
    const hostname = typeof body?.hostname === "string" ? body.hostname.trim().toLowerCase() : "";
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) {
      return error(400, "InvalidHostname", "that is not a hostname");
    }
    const live = liveDomains(tenant.id);
    const current = tenant.requested_primary ?? live.find((d) => d.primary)?.hostname ?? base;
    if (hostname !== base) {
      const domain = live.find((d) => d.hostname === hostname);
      if (!domain || domain.state !== "verified") {
        return error(409, "NotVerified", "that is not a verified domain of this instance");
      }
      if (domain.serving !== "live") {
        return error(409, "CertificateNotReady", "that domain is not serving over HTTPS yet");
      }
    }
    if (hostname === current) return reply(200, { operation: null });
    const livePrimary = live.find((d) => d.primary)?.hostname ?? base;
    tenant.requested_primary = hostname === livePrimary ? null : hostname;
    return reply(202, { operation: enqueue(tenant.id, "update", { reason: "primary-domain" }, actor) });
  }

  if (req.method === "POST" && parts.length === 4) {
    const hostname = typeof body?.hostname === "string" ? body.hostname.trim().toLowerCase() : "";
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) {
      return error(400, "InvalidHostname", "that is not a hostname");
    }
    if (["hpy.at", "happyproto.at"].some((p) => hostname === p || hostname.endsWith(`.${p}`))) {
      return error(400, "PlatformHostname", "that hostname belongs to HappyProto");
    }
    const live = liveDomains(tenant.id);
    if (live.some((d) => d.hostname === hostname)) {
      return error(409, "DomainExists", "this instance already has that domain");
    }
    if (live.length >= state.domainLimit) {
      return error(409, "DomainLimit", `this instance's plan allows ${state.domainLimit} custom domains`);
    }
    const token = crypto.randomUUID().replaceAll("-", "").slice(0, 26);
    const now = new Date();
    const domain = {
      id: crypto.randomUUID(),
      tenant_id: tenant.id,
      hostname,
      state: "pending",
      primary: false,
      records: [
        { type: "TXT", name: `_happyproto.${hostname}`, value: `happyproto-verify=${token}` },
        { type: "CNAME", name: hostname, value: base, alt: { type: "A", value: "2.29.59.39" } },
      ],
      checks: null,
      serving: "off",
      lapsesAt: null,
      expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
      createdAt: now.toISOString(),
      verifiedAt: null,
    };
    state.domains.push(domain);
    return reply(201, domainRow(domain));
  }

  const domain = state.domains.find((d) => d.id === domainId && d.tenant_id === tenant.id && !d.removed);
  if (!domain) return error(404, "NotFound", "domain not found");

  if (req.method === "POST" && parts.length === 6 && verb === "verify") {
    if (domain.last_verify_at && Date.now() - domain.last_verify_at < 10_000) {
      return error(429, "TooSoon", "this domain was checked moments ago");
    }
    domain.last_verify_at = Date.now();
    domain.checks = { ownership: "missing", pointing: "error", checkedAt: new Date().toISOString() };
    return reply(200, domainRow(domain));
  }

  if (req.method === "DELETE" && parts.length === 5) {
    if (domain.primary || domain.hostname === tenant.requested_primary) {
      return error(409, "DomainIsPrimary", "make the platform subdomain primary first");
    }
    domain.removed = true;
    if (domain.state !== "verified") return reply(200, { operation: null });
    return reply(202, { operation: enqueue(tenant.id, "update", { reason: "domains" }, actor) });
  }

  return error(404, "NotFound", `the fake provisioner has no route for ${req.method} ${parts.join("/")}`);
}

/** The provisioner's terms::TERMS_VERSION. */
const TERMS_VERSION = "beta-2026-11";

/** terms::check: an acceptance of the terms in force, with its wording. */
function termsRefusal(terms: Json): Response | null {
  if (!terms || typeof terms !== "object" || !String(terms.text ?? "").trim() || !String(terms.text_version ?? "").trim()) {
    return error(400, "TermsRequired", "accept the beta terms to create an instance");
  }
  if (terms.terms_version !== TERMS_VERSION) {
    return error(400, "TermsOutdated", "the beta terms have changed; reload and accept the current ones");
  }
  return null;
}

/** terms::check_account: has `actor`'s account accepted the terms in force? */
function accountTermsRefusal(actor: string): Response | null {
  const accepted = state.accountTerms[actor];
  if (accepted === undefined) return error(400, "TermsRequired", "accept the beta terms to create an instance");
  if (accepted !== TERMS_VERSION && !onPreviousTerms(actor)) {
    return error(400, "TermsOutdated", "the beta terms have changed; reload and accept the current ones");
  }
  return null;
}

/** POST /v1/tenants, tenants::create's checks in its order. */
function createTenant(body: Json, actor: string, staff: boolean): Response {
  if (!body || typeof body !== "object") return error(400, "InvalidRequest", "body must be JSON");
  if (!(staff || body.owner_did === actor)) {
    return error(403, "Forbidden", "you can only create instances for yourself");
  }
  if (!entitled(staff)) return notEntitled();
  // terms::check on an acceptance made with the create, else
  // terms::check_account on the caller's sign-in acceptance.
  const refused = body.terms === undefined || body.terms === null ? accountTermsRefusal(actor) : termsRefusal(body.terms);
  if (refused) return refused;
  if (!state.plans.some((p) => p.id === body.plan)) {
    return error(400, "UnknownPlan", "no such plan");
  }
  const owned = state.tenants.filter((t) => t.owner_did === body.owner_did && !t.deleted_at);
  if (owned.length >= state.instanceLimit) {
    return error(409, "InstanceLimit", "this account has the maximum number of instances");
  }
  if (state.tenants.some((t) => t.slug === body.slug)) {
    return error(409, "SlugTaken", "that slug is taken");
  }
  const tenant = {
    id: crypto.randomUUID(),
    slug: body.slug,
    owner_did: body.owner_did,
    plan_id: body.plan,
    host_id: "99999999-9999-4999-8999-999999999999",
    happyview_version: body.version ?? "3.0.0-alpha.4",
    version_label: null,
    available_version: null,
    public_url: `https://${body.slug}.happyview.app`,
    image: "ghcr.io/gamesgamesgamesgamesgames/happyview",
    routed: false,
    desired_state: "running",
    observed_state: "pending",
    spec_hash: null,
    created_at: new Date().toISOString(),
    deleted_at: null,
    purge_after: null,
    purged_at: null,
    owner_confirmed_at: null,
  };
  state.tenants.push(tenant);
  const operation = enqueue(tenant.id, "create", {}, actor);
  return reply(201, { tenant, operation });
}

/** PATCH /v1/tenants/:id: plan and version, upgrade when the version moves. */
function updateTenant(tenant: Json, body: Json, actor: string): Response {
  const plan = body?.plan;
  const version = body?.version;
  if (plan == null && version == null) return error(400, "EmptyUpdate", "give a plan or a version");
  const params: Json = {};
  if (plan != null && plan !== tenant.plan_id) {
    if (!state.plans.some((p) => p.id === plan)) return error(400, "UnknownPlan", "no such plan");
    params.plan = { from: tenant.plan_id, to: plan };
  }
  if (version != null && version !== tenant.happyview_version) {
    params.version = { from: tenant.happyview_version, to: version };
  }
  if (Object.keys(params).length === 0) {
    return error(400, "NoChange", "the instance already has that plan and version");
  }
  const operation = enqueue(tenant.id, params.version ? "upgrade" : "update", params, actor);
  if (params.plan) tenant.plan_id = plan;
  if (params.version) tenant.happyview_version = version;
  return reply(202, { operation });
}

/**
 * POST /v1/tenants/:id/upgrade: only to the release the tenant's
 * available_version offers, as the provisioner refuses anything else.
 */
function upgradeTenant(tenant: Json, body: Json, actor: string): Response {
  const offered = tenant.available_version;
  if (!offered || body?.version !== offered.version) {
    return error(409, "UpgradeUnavailable", "that release is not on offer for this instance");
  }
  const params = { version: { from: tenant.happyview_version, to: offered.version } };
  const operation = enqueue(tenant.id, "upgrade", params, actor);
  tenant.happyview_version = offered.version;
  tenant.version_label = offered.label ?? null;
  tenant.available_version = null;
  return reply(202, { operation });
}

/** GET /v1/account's body for `actor`. */
/** The actor's deleted tenants still in their grace period. */
function inGrace(actor: string): Json[] {
  return state.tenants.filter(
    (t) => t.owner_did === actor && t.deleted_at && !t.purged_at && t.purge_after && Date.parse(t.purge_after) > Date.now(),
  );
}

function accountBody(actor: string): Json {
  const count = state.tenants.filter((t) => t.owner_did === actor && !t.deleted_at).length;
  const recorded = state.accountEmails[actor] ?? {};
  return {
    instance_count: count,
    email: recorded.email ?? null,
    email_confirmed: recorded.email_confirmed ?? null,
    email_seen_at: recorded.email_seen_at ?? null,
    preferences_space: state.preferencesSpaces[actor] ?? null,
    maintenance_unsubscribed: state.maintenanceUnsubscribed.includes(actor),
    contact_email: state.contactEmail,
    terms_version: TERMS_VERSION,
    terms_accepted: state.accountTerms[actor] === TERMS_VERSION || onPreviousTerms(actor),
    terms_accepted_version: state.accountTerms[actor] ?? null,
    terms_accepted_at: state.accountTermsAt[actor] ?? null,
    deleted_instance_count: inGrace(actor).length,
    deleted_instances: inGrace(actor).map((t) => ({
      id: t.id,
      slug: t.slug,
      owner_did: t.owner_did,
      deleted_at: t.deleted_at,
      purge_after: t.purge_after,
    })),
    suspended: Boolean(state.suspended[actor]),
    capacity_wait: state.capacityWaits[actor] ?? null,
    signed_up: state.signedUp.includes(actor),
    ...(actor in state.termsUpcomingRaw
      ? { terms_upcoming: state.termsUpcomingRaw[actor] }
      : onPreviousTerms(actor)
        ? { terms_upcoming: { terms_version: TERMS_VERSION, effective_at: wholeSeconds(state.termsPrevious!.until) } }
        : {}),
    billing: state.billing[actor] ?? null,
    trial: state.billing[actor] && !state.billing[actor].has_payment_method
      ? { card_free: true, instance_limit: 1, resource_plan: "small", pool_full: state.trialPoolFull }
      : null,
  };
}

/** As the provisioner writes times: whole seconds, UTC, Z. */
function wholeSeconds(at: string): string {
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Whether the account is on the previous terms, while they still count. */
function onPreviousTerms(actor: string): boolean {
  const previous = state.termsPrevious;
  return previous !== null
    && state.accountTerms[actor] === previous.version
    && Date.now() < Date.parse(previous.until);
}

/**
 * HappyView's /admin/metrics bodies (src/admin/metrics.rs), as the relay
 * passes them through: snake_case, float milliseconds or null, and only the
 * non-zero outcomes.
 */
const METRICS_FIXTURE = (() => {
  const stats = {
    runs: 42,
    outcomes: { ok: 40, runtime: 1, timeout: 1 },
    wall_ms: { p50: 1.2344, p95: 8.5, p99: 12.0005, max: 30.25, mean: 2.5 },
    guest_ms: { p50: 0.8, p95: 6, p99: 9, max: 20, mean: 1.5 },
    prepare_ms_mean: 0.1,
    instantiate_ms_mean: 0.2,
    link_ms_mean: null,
    allocate_ms_mean: null,
    teardown_ms_mean: 0.05,
    host_ms_mean: 0.4,
    settle_ms_mean: null,
    host_imports: [{ name: "db.query", calls: 84, ms_mean: 0.3 }],
    memory_peak_bytes: { max: 1048576, mean: 524288.5 },
    instructions_mean: 15000.5,
    module_cache: { hits: 41, misses: 1 },
  };
  const trigger = "xrpc.query:com.example.getThing";
  return {
    scripts: {
      window: "1h",
      enabled: true,
      overflow: false,
      scripts: [
        { trigger, kind: "xrpc_query", layer: "project", ...stats },
        {
          trigger: "job.run:com.example.sweep",
          kind: "job",
          layer: "dashboard",
          ...stats,
          runs: 1,
          outcomes: { brand_new_outcome: 1 },
          wall_ms: { p50: null, p95: null, p99: null, max: null, mean: null },
          memory_peak_bytes: { max: null, mean: null },
        },
      ],
    },
    series: {
      trigger,
      kind: "xrpc_query",
      layers: ["project"],
      enabled: true,
      ...stats,
      points: [
        {
          start: "2026-11-05T10:00:00+00:00",
          runs: 40,
          outcomes: { ok: 40 },
          wall_ms: { p50: 1.1, p95: 8, max: 30.25 },
          guest_ms: { p50: 0.8, p95: 6, max: 20 },
          host_ms_mean: 0.4,
          instantiate_ms_mean: 0.2,
          link_ms_mean: null,
          allocate_ms_mean: null,
          teardown_ms_mean: 0.05,
        },
        {
          start: "2026-11-05T10:01:00+00:00",
          runs: 0,
          outcomes: {},
          wall_ms: { p50: null, p95: null, max: null },
          guest_ms: { p50: null, p95: null, max: null },
          host_ms_mean: null,
          instantiate_ms_mean: null,
          link_ms_mean: null,
          allocate_ms_mean: null,
          teardown_ms_mean: null,
        },
      ],
    },
    ingest: {
      window: "1h",
      enabled: true,
      overflow: false,
      scripts_table_reads: 3,
      collections: [
        {
          collection: "com.example.post",
          action: "create",
          records: 1200,
          records_per_s: 0.3333,
          record_ms: { p50: 0.25, p95: 2.5, p99: 4.0004, max: 9, mean: 0.5 },
          stages: { decode: { ms_mean: 0.01, share: 0.02 } },
          outcomes: { indexed: 1190, skipped: 10 },
          failed: 2,
          timeouts: 1,
          dead_lettered: 1,
          script_ms_mean: 0.2,
          script_share: 0.4,
          platform_share: 0.6,
        },
      ],
    },
  };
})();

async function route(req: Request, url: URL, actor: string, body: Json): Promise<Response> {
  const staff = state.staff.includes(actor);
  const can = (owner: string) => staff || owner === actor;
  const parts = url.pathname.split("/").filter(Boolean); // ["v1", ...]
  const [, resource, id] = parts;

  if (req.method === "GET" && resource === "plans" && parts.length === 2) {
    return reply(200, { plans: state.plans });
  }

  if (req.method === "GET" && resource === "account" && parts.length === 2) {
    return reply(200, accountBody(actor));
  }

  // POST /v1/account/terms: the account accepts the terms in force.
  if (req.method === "POST" && resource === "account" && parts[2] === "terms" && parts.length === 3) {
    const refused = termsRefusal(body);
    if (refused) return refused;
    state.accountTerms[actor] = TERMS_VERSION;
    state.accountTermsAt[actor] = wholeSeconds(new Date().toISOString());
    return reply(200, { terms_version: TERMS_VERSION, terms_accepted: true });
  }

  // PUT /v1/tenants/:id/members: the owner's report of the team (HAP-746).
  if (req.method === "PUT" && resource === "tenants" && id && parts[3] === "members" && parts.length === 4) {
    const t = state.tenants.find((x) => x.id === id);
    if (!t || !can(t.owner_did) || t.deleted_at) return error(404, "NotFound", "instance not found");
    const dids: string[] = [...new Set<string>(body?.dids ?? [])].filter((d) => d !== t.owner_did);
    const before: string[] = t.members ?? [];
    t.members = dids;
    return reply(200, {
      added: dids.filter((d) => !before.includes(d)).length,
      removed: before.filter((d) => !dids.includes(d)).length,
    });
  }

  // POST /v1/tenants/:id/purge-now: give up a deleted tenant's grace period.
  if (req.method === "POST" && resource === "tenants" && parts[3] === "purge-now" && parts.length === 4) {
    const t = state.tenants.find((x) => x.id === id);
    if (!t || !can(t.owner_did)) return error(404, "NotFound", "tenant not found");
    if (!t.deleted_at || t.purged_at) {
      return error(409, "NotInGrace", "only a deleted instance that hasn't been purged can be deleted now");
    }
    t.purge_after = new Date().toISOString();
    return reply(200, { purging: true });
  }

  // POST /v1/billing/checkout: start a Checkout for the actor's account.
  if (req.method === "POST" && resource === "billing" && parts[2] === "checkout" && parts.length === 3) {
    if (!state.plans.some((p) => p.id === body?.plan)) return error(400, "PlanNotOffered", "that plan isn't offered");
    if (body?.code === "USED") return error(400, "CodeUsed", "that code has been used");
    if (state.billing[actor]) return error(409, "AlreadySubscribed", "the account has a subscription");
    const session_id = `cs_test_${state.checkouts.length + 1}`;
    state.checkouts.push({ actor, plan: body.plan, with_card: body.with_card === true, code: body.code ?? null, session_id });
    return reply(200, {
      url: `https://checkout.stripe.com/c/pay/${session_id}`,
      session_id,
      expires_at: "2026-11-26T15:00:00Z",
    });
  }

  // POST /v1/billing/checkout/confirm: the actor came back from a Checkout.
  if (req.method === "POST" && resource === "billing" && parts[2] === "checkout" && parts[3] === "confirm") {
    const started = state.checkouts.find((c) => c.session_id === body?.session_id && c.actor === actor);
    if (!started) return error(400, "CheckoutNotComplete", "that checkout isn't complete");
    state.billing[actor] = {
      status: "trialing",
      provider: "stripe_mp",
      trial_ends_at: "2026-12-09T15:00:00Z",
      billing_starts_at: null,
      current_period_end: "2026-12-09T15:00:00Z",
      cancel_at_period_end: false,
      has_payment_method: started.with_card,
      exempt: false,
      hold: null,
      discount_stage: null,
      credit_code: { reserved: Boolean(started.code), applied: false },
      plans_on_subscription: [{ plan: started.plan, quantity: 0 }],
      customer_id: "cus_never_passed_on",
    };
    return reply(200, state.billing[actor]);
  }

  // POST /v1/billing/recover: a Checkout replacing a subscription whose pinned card failed.
  if (req.method === "POST" && resource === "billing" && parts[2] === "recover" && parts.length === 3) {
    if (!state.billing[actor]?.recovery?.available) return error(409, "RecoveryNotAvailable", "nothing to recover");
    return reply(200, { url: "https://checkout.stripe.com/c/pay/cs_test_recover", session_id: "cs_test_recover", expires_at: "2026-12-22T15:00:00Z" });
  }

  // POST /v1/billing/resume: retry a paused trial's resume.
  if (req.method === "POST" && resource === "billing" && parts[2] === "resume" && parts.length === 3) {
    const b = state.billing[actor];
    if (!b) return error(409, "NoBillingAccount", "no billing account yet");
    if (!b.has_payment_method) return error(409, "CardRequired", "add a card first");
    return reply(200, b);
  }

  // POST /v1/billing/portal: a Portal session for the actor's account.
  if (req.method === "POST" && resource === "billing" && parts[2] === "portal" && parts.length === 3) {
    if (!state.billing[actor]) return error(409, "NoBillingAccount", "no billing account yet");
    return reply(200, { url: `https://billing.stripe.com/p/session/${body?.flow ?? "home"}` });
  }

  // DELETE /v1/account/capacity-wait: leave the capacity queue.
  if (req.method === "DELETE" && resource === "account" && parts[2] === "capacity-wait" && parts.length === 3) {
    const removed = Boolean(state.capacityWaits[actor]);
    delete state.capacityWaits[actor];
    return reply(200, { removed });
  }

  // POST /v1/account/signup: the account signs itself up in the open beta,
  // accepting the terms in force. Refusals (SignupsPaused, AccountSuspended)
  // are scripted with /__script.
  if (req.method === "POST" && resource === "account" && parts[2] === "signup" && parts.length === 3) {
    const refused = termsRefusal(body);
    if (refused) return refused;
    state.accountTerms[actor] = TERMS_VERSION;
    state.accountTermsAt[actor] = wholeSeconds(new Date().toISOString());
    if (!state.signedUp.includes(actor)) state.signedUp.push(actor);
    return reply(200, { cohort: "open_beta", terms_version: TERMS_VERSION, terms_accepted: true });
  }

  // PUT /v1/account/email: a blank or missing address keeps the last one, and
  // an unconfirmed one never replaces a confirmed one. The reply says what is
  // held, never the address.
  if (req.method === "PUT" && resource === "account" && parts[2] === "email" && parts.length === 3) {
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return error(400, "InvalidEmail", "email must be an email address");
    }
    const held = state.accountEmails[actor];
    const confirmed = body.email_confirmed === true;
    if (email && (confirmed || held?.email_confirmed !== true || held.email === email)) {
      state.accountEmails[actor] = {
        email,
        email_confirmed:
          held?.email === email && held.email_confirmed === true
            ? true
            : typeof body.email_confirmed === "boolean"
              ? body.email_confirmed
              : null,
        email_seen_at: new Date().toISOString(),
      };
    }
    const now = state.accountEmails[actor];
    return reply(200, {
      email_recorded: Boolean(now?.email),
      email_confirmed: now?.email_confirmed ?? null,
      email_seen_at: now?.email_seen_at ?? null,
    });
  }

  // The contact-email routes (HAP-463): addresses are proven, never kept as
  // the account's, and no reply names one.
  if (resource === "account" && parts[2] === "preferences-space" && req.method === "PUT") {
    const uri = typeof body?.uri === "string" ? body.uri.trim() : "";
    if (!uri.startsWith("at://")) return error(400, "InvalidUri", "uri must be an at:// space uri");
    const held = state.preferencesSpaces[actor];
    if (held && held !== uri) {
      return error(409, "PreferencesSpaceRecorded", "this account already has a preferences space");
    }
    state.preferencesSpaces[actor] = uri;
    return reply(200, { preferences_space: uri });
  }
  // The dashboard's notifications: those not yet marked copied, oldest first.
  if (resource === "account" && parts[2] === "notifications" && parts.length === 4) {
    const delivered = state.notificationsDelivered[actor] ?? [];
    if (parts[3] === "pending" && req.method === "GET") {
      return reply(200, {
        notifications: (state.notifications[actor] ?? []).filter((n: Json) => !delivered.includes(n.id)),
        preferences_space: state.preferencesSpaces[actor] ?? null,
      });
    }
    if (parts[3] === "delivered" && req.method === "POST") {
      const ids: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
      if (ids.length < 1 || ids.length > 100) return error(400, "InvalidIds", "ids must name 1 to 100 notifications");
      const mine = new Set((state.notifications[actor] ?? []).map((n: Json) => n.id));
      const marked = ids.filter((id): id is string => typeof id === "string" && mine.has(id) && !delivered.includes(id));
      state.notificationsDelivered[actor] = [...delivered, ...marked];
      return reply(200, { delivered: marked.length });
    }
  }
  // DELETE /v1/account/maintenance-unsubscribe: clears the caller's one-click
  // unsubscribe; the same answer when there is none.
  if (resource === "account" && parts[2] === "maintenance-unsubscribe" && parts.length === 3 && req.method === "DELETE") {
    state.maintenanceUnsubscribed = state.maintenanceUnsubscribed.filter((d) => d !== actor);
    return reply(200, { maintenance_unsubscribed: false });
  }
  if (resource === "account" && parts[2] === "email-proofs") {
    if (req.method === "DELETE" && parts.length === 3) {
      delete state.emailProofs[actor];
      for (const link of state.emailLinks) if (link.did === actor) link.used = true;
      return reply(200, { removed: true });
    }
    if (req.method === "POST" && parts[3] === "check") {
      const emails: unknown[] = Array.isArray(body?.emails) ? body.emails : [];
      if (emails.length < 1 || emails.length > 4) return error(400, "InvalidRequest", "emails must list 1 to 4 addresses");
      const proofs = state.emailProofs[actor] ?? [];
      return reply(200, {
        results: emails.map((e) => ({ verified: typeof e === "string" && proofs.includes(e.trim().toLowerCase()) })),
      });
    }
  }
  if (resource === "account" && parts[2] === "contact-email" && req.method === "POST") {
    if (parts[3] === "verification") {
      const email = typeof body?.email === "string" ? body.email.trim() : "";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return error(400, "InvalidEmail", "email must be an email address");
      for (const link of state.emailLinks) if (link.did === actor) link.used = true;
      const token = crypto.randomUUID();
      state.emailLinks.push({ did: actor, email: email.toLowerCase(), token, used: false });
      return reply(200, { expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    }
    if (parts[3] === "confirm") {
      const link = state.emailLinks.find((l) => l.token === body?.token);
      if (!link || link.did !== actor || link.used) return error(400, "InvalidLink", "this link is not valid");
      link.used = true;
      state.emailProofs[actor] = [...(state.emailProofs[actor] ?? []), link.email];
      return reply(200, { confirmed: true });
    }
  }

  if (req.method === "GET" && resource === "slugs" && parts.length === 3) {
    const slug = decodeURIComponent(id);
    if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug) || slug.includes("--")) {
      return reply(200, { available: false, reason: "invalid" });
    }
    if (state.tenants.some((t) => t.slug === slug)) {
      return reply(200, { available: false, reason: "taken" });
    }
    return reply(200, { available: true });
  }

  if (req.method === "GET" && resource === "tenants" && parts.length === 2 && url.searchParams.has("member_did")) {
    const member = url.searchParams.get("member_did")!;
    if (!staff && member !== actor) return error(403, "Forbidden", "you can only list your own instances");
    const tenants = state.tenants
      .filter((t) => isMember(t, member))
      .map((t) => ({ ...listed(t, actor, staff), current_operation: compactOperation(activeOperation(t.id)) }));
    return reply(200, { tenants });
  }

  if (req.method === "GET" && resource === "tenants" && parts.length === 2) {
    const asked = url.searchParams.get("owner_did");
    const mine = url.searchParams.get("mine") === "true";
    let owner: string | null;
    if (staff && !mine) owner = asked;
    else if (asked === null || asked === actor) owner = actor;
    else return error(403, "Forbidden", "you can only list your own instances");
    // The caller's own, and every project of a group they're in.
    const theirs = (t: Json) => t.owner_did === owner || (owner === actor && !!state.groups[t.owner_did]?.[actor]);
    const tenants = state.tenants
      .filter((t) => !t.deleted_at && (owner === null || theirs(t)))
      .map((t) => ({
        ...listed(t, actor, staff),
        current_operation:
          "current_operation" in t ? t.current_operation : compactOperation(activeOperation(t.id)),
      }));
    return reply(200, { tenants });
  }

  if (req.method === "GET" && resource === "tenants" && parts.length === 3) {
    const tenant = state.tenants.find((t) => t.id === id);
    const s = tenant ? standing(tenant, actor, staff) : null;
    if (!tenant || !s) return error(404, "NotFound", "instance not found");
    const current =
      "current_operation" in tenant ? tenant.current_operation : activeOperation(tenant.id);
    return reply(200, { tenant: tenantRow(tenant), current_operation: current, role: s.role, grant: { roles: s.roles, staff } });
  }

  if (resource === "invites" && parts.length === 2 && (req.method === "GET" || req.method === "POST")) {
    if (!staff) return error(403, "Forbidden", "staff only");
    if (req.method === "GET") return reply(200, { invites: [...state.invites].reverse().map(inviteRow) });
    const batch = body?.invites;
    if (!Array.isArray(batch) || batch.length < 1 || batch.length > 50) {
      return error(400, "InvalidInvite", "invites must hold 1 to 50 invites");
    }
    const rows: Json[] = [];
    for (const i of batch) {
      if (typeof i?.email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(i.email.trim())) {
        return error(400, "InvalidInvite", "email must be an email address");
      }
      if (typeof i.token !== "string" || !/^[0-9a-f]{1,128}$/i.test(i.token)) {
        return error(400, "InvalidInvite", "token must be an invite token");
      }
      const hash = sha256(i.token);
      if (state.invites.some((x) => x.token_hash === hash) || rows.some((x) => x.token_hash === hash)) {
        return error(409, "InviteExists", "an invite in this batch is already recorded");
      }
      rows.push({
        id: crypto.randomUUID(),
        email: i.email.trim().toLowerCase(),
        token_hash: hash,
        created_by: actor,
        created_at: new Date().toISOString(),
        expires_at: i.expires_at,
        redeemed_did: null,
        redeemed_at: null,
      });
    }
    state.invites.push(...rows);
    return reply(201, { invites: rows.map(inviteRow) });
  }

  if (req.method === "POST" && resource === "invites" && id === "redeem" && parts.length === 3) {
    if (typeof body?.token !== "string" || !/^[0-9a-f]{1,128}$/i.test(body.token)) {
      return error(400, "InvalidInvite", "token must be an invite token");
    }
    const invite = state.invites.find((x) => x.token_hash === sha256(body.token));
    if (!invite) return error(404, "NotFound", "no invite has this token");
    if (invite.redeemed_did && invite.redeemed_did !== actor) {
      return error(409, "InviteUsed", "this invite was redeemed by another account");
    }
    if (!invite.redeemed_did) {
      invite.redeemed_did = actor;
      invite.redeemed_at = new Date().toISOString();
    }
    return reply(200, { invite: { id: invite.id, redeemed_at: invite.redeemed_at } });
  }

  if (resource === "autoscale" || resource === "host-requests") {
    if (!staff) return error(403, "Forbidden", "staff only");
    return scalerRoute(req, url, parts, body, actor);
  }

  if (req.method === "GET" && resource === "hosts" && parts.length === 2) {
    if (!staff) return error(403, "Forbidden", "staff only");
    return reply(200, hostsList());
  }

  // api/fleet.rs and api/capacity_notify.rs: the capacity queue. Every
  // waiting row counts as due here; there's no placement to ask.
  if (resource === "admin" && id === "capacity-waits") {
    if (!staff) return error(403, "Forbidden", "staff only");
    if (req.method === "GET" && parts.length === 3) {
      const due = url.searchParams.get("due") === "true";
      const waits = Object.entries(state.capacityWaits)
        .filter(([, w]) => !due || !w.notified_at)
        .map(([did, w]) => ({ did, ...w, preferences_space: state.preferencesSpaces[did] ?? null }));
      return reply(200, { waits, waiting: {} });
    }
    if (req.method === "POST" && parts[3] === "notify" && parts.length === 4) {
      const notices = Array.isArray(body?.notices) ? body.notices : [];
      if (notices.length < 1 || notices.length > 15) return error(400, "InvalidRequest", "notices must hold 1 to 15 notices");
      const results = notices.map((n: Json) => {
        const w = state.capacityWaits[n.did];
        if (!w || w.notified_at) return { did: n.did, outcome: "not_waiting" };
        const proven = (state.emailProofs[n.did] ?? []).includes(String(n.email).trim().toLowerCase());
        if (!proven) return { did: n.did, outcome: "not_verified" };
        w.notified_at = new Date().toISOString();
        return { did: n.did, outcome: "sent" };
      });
      return reply(200, { results });
    }
  }

  // api/suspension.rs: an account's cohort and suspension, and staff
  // suspending it or lifting that. Accounts here are any DID asked about.
  if (resource === "admin" && id === "accounts" && parts.length >= 4) {
    if (!staff) return error(403, "Forbidden", "staff only");
    const did = decodeURIComponent(parts[3]);
    if (!did.startsWith("did:")) return error(400, "InvalidRequest", "did must be a DID");
    const owned = state.tenants.filter((t) => t.owner_did === did && !t.deleted_at);
    if (req.method === "GET" && parts.length === 4) {
      if (!state.accountTerms[did] && !state.suspended[did] && owned.length === 0) {
        return error(404, "NotFound", "no account has this DID");
      }
      const reason = state.suspended[did];
      return reply(200, {
        account: {
          did,
          cohort: "closed_beta",
          created_at: "2026-11-01T00:00:00Z",
          instance_count: owned.length,
          suspension: reason ? { suspended_at: "2026-11-23T00:00:00Z", suspended_by: actor, reason } : null,
        },
      });
    }
    if (req.method === "POST" && parts[4] === "suspend" && parts.length === 5) {
      // provisioner#95: only an account it already knows.
      if (!state.accountTerms[did] && !state.suspended[did] && owned.length === 0) {
        return error(404, "NotFound", "no account has this DID");
      }
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      if (!reason) return error(400, "InvalidRequest", "reason must be 1 to 500 characters");
      state.suspended[did] ??= reason;
      let stopped = 0;
      for (const t of owned) {
        if (t.desired_state === "running") {
          t.desired_state = "stopped";
          t.stopped_by_suspension = true;
          stopped++;
        }
      }
      return reply(200, { suspended: true, stopped });
    }
    if (req.method === "POST" && parts[4] === "unsuspend" && parts.length === 5) {
      let started = 0;
      if (state.suspended[did]) {
        delete state.suspended[did];
        for (const t of owned) {
          if (t.stopped_by_suspension && t.desired_state === "stopped") {
            t.desired_state = "running";
            t.stopped_by_suspension = false;
            started++;
          }
        }
      }
      return reply(200, { suspended: false, started });
    }
  }

  if (req.method === "GET" && resource === "admin" && parts.length === 3) {
    if (!staff) return error(403, "Forbidden", "staff only");
    const bad = (m: string) => error(400, "InvalidRange", m);
    if (id === "capacity") {
      return reply(200, { latest: null, trend: [], collections: [], tenants: [] });
    }
    // api/fleet.rs: every live tenant with its plan, owner and latest
    // metered hour (seeded per tenant id in state.tenantUsage).
    if (id === "tenants") {
      const tenants = state.tenants
        .filter((t) => !t.deleted_at)
        .map((t) => {
          const plan = state.plans.find((p) => p.id === t.plan_id) ?? {};
          const held = state.accountEmails[t.owner_did];
          const email = held?.email || null;
          return {
            id: t.id,
            slug: t.slug,
            host_id: t.host_id ?? null,
            desired_state: t.desired_state,
            observed_state: t.observed_state,
            happyview_version: t.happyview_version,
            created_at: t.created_at,
            plan: { id: t.plan_id, name: plan.name, memory_mb: plan.memory_mb, disk_gb: plan.disk_gb },
            owner: {
              did: t.owner_did,
              email,
              email_confirmed: email ? held.email_confirmed === true : null,
            },
            usage: state.tenantUsage[t.id] ?? null,
          };
        });
      return reply(200, { tenants });
    }
    if (id === "usage") {
      const grain = url.searchParams.get("grain") ?? "hour";
      if (grain !== "hour" && grain !== "day") return bad("`grain` must be `hour` or `day`");
      const asked = url.searchParams.get("tenant");
      if (!state.tenants.some((t) => t.id === asked)) return error(404, "NotFound", "no such tenant");
      return reply(200, { tenant: asked, grain, rows: [], gaps: [] });
    }
  }

  if (req.method === "GET" && resource === "operations" && parts.length === 3) {
    const op = state.operations.find((o) => o.id === id);
    const tenant = op && state.tenants.find((t) => t.id === op.tenant_id);
    if (!op || !tenant || !(can(tenant.owner_did) || isMember(tenant, actor))) {
      return error(404, "NotFound", "operation not found");
    }
    const failed = advance(op);
    if (failed) {
      return error(failed.http, failed.error ?? "Internal", "SENTINEL-poll the fake was told to fail this read");
    }
    return reply(200, { operation: op });
  }

  // api/operations.rs `list`: newest first, keyset on (created_at, id), a
  // `before` from another tenant ends the list.
  if (req.method === "GET" && resource === "tenants" && id && parts[3] === "operations" && parts.length === 4) {
    const tenant = state.tenants.find((t) => t.id === id);
    if (!tenant || !(can(tenant.owner_did) || isMember(tenant, actor))) {
      return error(404, "NotFound", "instance not found");
    }
    const limit = Number(url.searchParams.get("limit") ?? "20");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return error(400, "InvalidRequest", "limit must be between 1 and 100");
    }
    const key = (o: Json) => `${o.created_at}\u0000${o.id}`;
    const mine = state.operations
      .filter((o) => o.tenant_id === id)
      .sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
    const before = url.searchParams.get("before");
    let rest = mine;
    if (before) {
      const at = mine.findIndex((o) => o.id === before);
      rest = at === -1 ? [] : mine.slice(at + 1);
    }
    const page = rest.slice(0, limit);
    const cursor = rest.length > limit ? page[page.length - 1].id : null;
    return reply(200, { operations: page, cursor });
  }

  // api/logs.rs `list`: owner-scoped, answering a seeded page per tenant
  // (state.logs[tenantId]) or an empty one. `operation` must be the
  // tenant's own; anything else about the window is the real one's business.
  if (req.method === "GET" && resource === "tenants" && id && parts[3] === "logs" && parts.length === 4) {
    const tenant = state.tenants.find((t) => t.id === id);
    if (!tenant || !can(tenant.owner_did)) return error(404, "NotFound", "instance not found");
    const opId = url.searchParams.get("operation");
    if (opId) {
      const op = state.operations.find((o) => o.id === opId && o.tenant_id === id);
      if (!op) return error(404, "NotFound", "operation not found");
      if (op.kind === "stop" || op.kind === "destroy") {
        return error(400, "NotADeployment", "this operation started no container, so it has no logs of its own");
      }
    }
    const page = state.logs[id] ?? { lines: [], cursor: null, more: false, oldest_available: null };
    return reply(200, { ...page, window: opId ? { since: "2026-10-20T12:00:00Z", until: null } : null });
  }

  if (req.method === "POST" && resource === "tenants" && parts.length === 2) {
    return createTenant(body, actor, staff);
  }

  // GET /v1/tenants/:id/usage: the owner's (or staff's) read of usage/admin.
  if (req.method === "GET" && resource === "tenants" && id && parts[3] === "usage" && parts.length === 4) {
    const tenant = state.tenants.find((t) => t.id === id);
    if (!tenant || !can(tenant.owner_did)) return error(404, "NotFound", "instance not found");
    const grain = url.searchParams.get("grain") ?? "hour";
    if (grain !== "hour" && grain !== "day") return error(400, "InvalidRange", "`grain` must be `hour` or `day`");
    return reply(200, { tenant: id, grain, rows: [], gaps: [] });
  }

  // The /metrics relay (api/metrics.rs): owner or staff, anyone else NotFound,
  // answering HappyView's own bodies (METRICS_FIXTURE) as the relay passes
  // them through. A window or step HappyView would refuse is InvalidRequest,
  // and a trigger with no runs is ScriptNotRun.
  if (req.method === "GET" && resource === "tenants" && id && parts[3] === "metrics" && parts.length >= 5) {
    const tenant = state.tenants.find((t) => t.id === id);
    if (!tenant || !can(tenant.owner_did)) return error(404, "NotFound", "instance not found");
    const window = url.searchParams.get("window") ?? "1h";
    if (!["1h", "24h", "7d", "30d"].includes(window)) {
      return error(400, "InvalidRequest", `window '${window}' is not one of 1h, 24h, 7d and 30d`);
    }
    const stored: Json = window === "7d" || window === "30d" ? { retention_days: 30, instances: 1 } : {};
    if (parts[4] === "ingest" && parts.length === 5) {
      return reply(200, { ...METRICS_FIXTURE.ingest, window, ...stored });
    }
    if (parts[4] === "scripts" && parts.length === 5) {
      return reply(200, { ...METRICS_FIXTURE.scripts, window, ...stored });
    }
    if (parts[4] === "scripts" && parts.length === 6) {
      const trigger = decodeURIComponent(parts[5]);
      const step = url.searchParams.get("step") ?? (stored.retention_days ? "1h" : "1m");
      if (!["1m", "30m", "1h", "1d"].includes(step)) {
        return error(400, "InvalidRequest", `step '${step}' is not one of 1m, 30m, 1h and 1d`);
      }
      if (trigger !== METRICS_FIXTURE.series.trigger) {
        return error(404, "ScriptNotRun", `'${trigger}' has not run in the last hour`);
      }
      return reply(200, { ...METRICS_FIXTURE.series, window, step, ...stored });
    }
  }

  // The encryption-key routes, staff only. A seeded blocked_by stands in for
  // the checks the real one makes (stopped, not live, the agent's answer);
  // an operation in progress is worked out here, as the real one does first.
  if (resource === "tenants" && id && parts[3] === "encryption-key") {
    if (!staff) return error(403, "Forbidden", "staff only");
    const tenant = state.tenants.find((t) => t.id === id && !t.deleted_at);
    if (!tenant) return error(404, "NotFound", "instance not found");
    const key = state.encryptionKeys[id] ?? { stage: "none" };
    const active = activeOperation(id);
    const blocked = active ? "OperationInProgress" : (key.blocked_by ?? null);
    if (req.method === "GET" && parts.length === 4) {
      return reply(200, {
        stage: key.stage,
        rotated_at: key.rotated_at ?? null,
        operation: active && (active.kind === "rotate_key" || active.kind === "retire_key") ? active : null,
        failure: key.failure ?? null,
        sealing: key.sealing ?? null,
        can_rotate: blocked === null,
        blocked_by: blocked,
      });
    }
    if (req.method === "POST" && parts[4] === "rotate" && parts.length === 5) {
      if (blocked === "OperationInProgress") {
        return reply(409, {
          error: blocked,
          message: "an operation is already in progress for this instance",
          details: { operation: active },
        });
      }
      // The live check's: the agent did not answer, so a 503 like the other
      // upstream failures, with its own code.
      if (blocked) return error(blocked === "AgentUnreachable" ? 503 : 409, blocked, `${blocked} said`);
      state.encryptionKeys[id] = { ...key, stage: "rotating" };
      return reply(202, { operation: enqueue(id, "rotate_key", {}, actor) });
    }
  }

  if (resource === "tenants" && id && (parts[3] === "domains" || parts[3] === "primary-domain")) {
    return domainsRoute(req, parts, body, actor, staff);
  }

  // tenants::retry: only a failed instance, or a create stranded in pending
  // (nothing active, its last operation failed). A never-routed one runs its
  // create again; a routed one re-applies as an update.
  if (resource === "tenants" && id && req.method === "POST" && parts.length === 4 && parts[3] === "retry") {
    const tenant = state.tenants.find((t) => t.id === id);
    if (!tenant || !can(tenant.owner_did)) return error(404, "NotFound", "instance not found");
    if (tenant.desired_state === "deleted") {
      return error(409, "TenantDeleted", "this instance has been deleted");
    }
    const last = state.operations
      .filter((o) => o.tenant_id === id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    const stranded = tenant.observed_state === "pending" && !activeOperation(id) && last?.status === "failed";
    if (tenant.observed_state !== "failed" && !stranded) {
      return error(409, "NotFailed", "only a failed instance can be retried");
    }
    if (activeOperation(id)) {
      return error(409, "OperationInProgress", "an operation is already in progress for this instance");
    }
    return reply(202, { operation: enqueue(id, tenant.routed ? "update" : "create", { reason: "retry" }, actor) });
  }

  if (resource === "tenants" && id) {
    const verb = parts[3];
    const known =
      (req.method === "PATCH" && parts.length === 3) ||
      (req.method === "DELETE" && parts.length === 3) ||
      (req.method === "POST" && parts.length === 4 && (verb === "start" || verb === "stop" || verb === "upgrade"));
    if (known) {
      // tenants::update and ::upgrade check entitlement before they load the tenant.
      if ((req.method === "PATCH" || verb === "upgrade") && !entitled(staff)) return notEntitled();
      const tenant = state.tenants.find((t) => t.id === id);
      if (!tenant || !can(tenant.owner_did)) return error(404, "NotFound", "instance not found");
      if (tenant.desired_state === "deleted") {
        return error(409, "TenantDeleted", "this instance has been deleted");
      }
      // tenants::require_live, ahead of ops::enqueue's in-progress check.
      if (req.method !== "DELETE" && !tenant.routed) {
        return error(409, "NotLive", "this instance has not gone live yet; retry its creation");
      }
      if (activeOperation(tenant.id)) {
        return error(409, "OperationInProgress", "an operation is already in progress for this instance");
      }
      if (req.method === "PATCH") return updateTenant(tenant, body, actor);
      if (verb === "upgrade") return upgradeTenant(tenant, body, actor);
      if (req.method === "DELETE") {
        tenant.desired_state = "deleted";
        tenant.deleted_at = new Date().toISOString();
        return reply(202, { operation: enqueue(tenant.id, "destroy", {}, actor) });
      }
      tenant.desired_state = verb === "start" ? "running" : "stopped";
      return reply(202, { operation: enqueue(tenant.id, verb, {}, actor) });
    }
  }

  return error(404, "NotFound", `the fake provisioner has no route for ${req.method} ${url.pathname}`);
}

async function control(req: Request, url: URL): Promise<Response> {
  switch (`${req.method} ${url.pathname}`) {
    case "GET /__health":
      return reply(200, { ok: true });
    case "GET /__requests":
      return reply(200, requests);
    case "GET /__links":
      return reply(200, state.emailLinks);
    case "POST /__reset":
      state = fresh();
      scripts = [];
      requests = [];
      queuedProgress = [];
      progress = new Map();
      idempotency = new Map();
      return reply(200, {});
    case "POST /__progress":
      queuedProgress.push((await req.json()) as Progress[]);
      return reply(200, {});
    case "POST /__state": {
      const body = (await req.json()) as Json;
      state = { ...state, ...body };
      return reply(200, {});
    }
    case "POST /__script": {
      const body = (await req.json()) as Scripted;
      scripts.push({ ...body, method: body.method.toUpperCase() });
      return reply(200, {});
    }
  }
  return error(404, "NotFound", "no such control route");
}

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__")) return control(req, url);

    const text = await req.text();
    let body: Json = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(req.headers),
      body,
    });

    // The real provisioner's Actor extractor: both or nothing. /v1/public
    // routes take the token alone (its Gateway extractor).
    if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
      return error(401, "Unauthorized", "missing or invalid bearer token");
    }
    const actor = req.headers.get("x-actor-did");
    if (!actor && !url.pathname.startsWith("/v1/public/")) {
      return error(401, "Unauthorized", "missing X-Actor-Did");
    }

    const i = scripts.findIndex((s) => s.method === req.method && s.path === url.pathname);
    if (i >= 0) {
      const [canned] = scripts.splice(i, 1);
      if (canned.drop) {
        // Close the connection with nothing sent: the caller sees no reply.
        server.timeout(req, 1);
        await Bun.sleep(2_000);
      }
      return reply(canned.status, canned.body);
    }
    if (req.method === "GET" || req.method === "HEAD") return route(req, url, actor ?? "", body);

    // The idempotency layer, around every mutating route.
    const key = req.headers.get("idempotency-key")?.trim();
    if (!key) {
      return error(400, "IdempotencyKeyRequired", "mutating requests need an Idempotency-Key header");
    }
    const slot = `${actor}\n${key}`;
    const fingerprint = `${req.method} ${url.pathname}${url.search}\n${text}`;
    const stored = idempotency.get(slot);
    if (stored) {
      if (stored.request !== fingerprint) {
        return error(422, "IdempotencyKeyReused", "this Idempotency-Key was already used for a different request");
      }
      return reply(stored.status, stored.body);
    }
    const res = await route(req, url, actor ?? "", body);
    if (res.ok) {
      idempotency.set(slot, { request: fingerprint, status: res.status, body: await res.clone().json() });
    }
    return res;
  },
});

console.log(`fake provisioner listening on ${server.port}`);
