/**
 * The staff dashboard's reads, executed: admin.getOverview, getStoreStatus,
 * search, matchAccounts, listAccounts, listOrgs, getCustomer, getOrg, getInstance,
 * listCollections, getCollection and getFleet's new fields, and the staff
 * actions on a project (stop, start, retry, upgrade, move, and following an
 * operation). Each runs under Lua against the provisioner's shapes, and every
 * full answer is checked against its lexicon.
 */
import { jsonToLex, Lexicons } from "@atproto/lexicon";
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expand, parseDirective, parsePrelude, render } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);
const it = skipLua ? test.skip : test;

const NAMES = [
  "getOverview",
  "getStoreStatus",
  "search",
  "matchAccounts",
  "listAccounts",
  "listOrgs",
  "getCustomer",
  "getOrg",
  "getInstance",
  "listCollections",
  "getCollection",
  "getFleet",
  "stopInstance",
  "startInstance",
  "retryInstance",
  "upgradeInstance",
  "moveInstance",
  "getOperation",
] as const;
type Name = (typeof NAMES)[number];

const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
const SCRIPTS = Object.fromEntries(
  await Promise.all(
    NAMES.map(async (name) => {
      const source = `src/at/happyproto/admin/${name}.lua`;
      const text = await readFile(source, "utf8");
      const blocks = expand(parseDirective(text, source), [...prelude.keys()]);
      return [name, render(source, blocks.map((b) => prelude.get(b)!), text)];
    }),
  ),
) as Record<Name, string>;

const lexicons = new Lexicons();
for (const entry of await readdir("lexicons", { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".json")) {
    lexicons.add(JSON.parse(await readFile(join(entry.parentPath, entry.name), "utf8")));
  }
}

const HP = "did:plc:hp";
const ADMINS = `at://${HP}/space/at.happyproto.admin/main`;
const BASE = "http://provisioner:8080";
const ENV = `{ HAPPYPROTO_DID = "${HP}", PROVISIONER_URL = "${BASE}/", PROVISIONER_TOKEN = "tok" }`;

/** `v` as a Lua literal; JSON null as the decoder's sentinel. */
function lit(v: unknown): string {
  if (v === null) return "__null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `{ ${v.map(lit).join(", ")} }`;
  return `{ ${Object.entries(v as object)
    .map(([k, x]) => `[${JSON.stringify(k)}] = ${lit(x)}`)
    .join(", ")} }`;
}

type Replies = Record<string, { status?: number; body: unknown }>;

/** Runs `name` with `input`; the provisioner answers each path from `replies`. */
function run(name: Name, input: unknown, replies: Replies, staff = true): { out: any; urls: string[]; sent: { fn: string; url: string; body?: unknown }[] } {
  if (!lua) throw new Error("no lua on PATH; set ALLOW_SKIP_LUA=1 to skip deliberately");
  const setup = Object.entries(replies).map(
    ([path, r]) => `__decoded[${JSON.stringify(BASE + path)}] = ${lit(r.body)}\n__status[${JSON.stringify(BASE + path)}] = ${r.status ?? 200}`,
  );
  const source = [
    HARNESS,
    SCRIPTS[name],
    `__status = {}`,
    ...setup,
    `__access = function(uri, did) return (${staff} and uri == "${ADMINS}") and "write" or nil end`,
    `__reply = function(method, url, opts)
       if __decoded[url] == nil then return { status = 404, body = "", headers = {} } end
       return { status = __status[url], body = url, headers = {} }
     end`,
    `local out = handle(${lit(input)}, { caller_did = "did:plc:staff", env = ${ENV} })`,
    `io.write(__encode({ out = out, calls = __calls }))`,
  ].join("\n\n");
  const result = Bun.spawnSync([lua, "-"], { stdin: new TextEncoder().encode(source) });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
  const calls = Array.isArray(parsed.calls) ? parsed.calls : [];
  const http = calls.filter((c: any) => c.fn !== "access");
  return {
    out: parsed.out,
    urls: http.map((c: any) => c.url),
    sent: http.map((c: any) => ({ fn: c.fn, url: c.url, body: c.opts?.body === undefined ? undefined : JSON.parse(c.opts.body) })),
  };
}

function valid(name: Name, out: unknown) {
  expect(() => lexicons.assertValidXrpcOutput(`at.happyproto.admin.${name}`, jsonToLex(out))).not.toThrow();
}

const ID = "a0000000-0000-4000-8000-000000000001";
const KEY = "b0000000-0000-4000-8000-000000000001";
const HOST = "c0000000-0000-4000-8000-000000000001";
const OP = "d0000000-0000-4000-8000-000000000001";
const OPERATION = { id: OP, tenant_id: ID, kind: "stop", status: "pending", steps: [], requested_by: "did:plc:staff" };
const ORG = "did:plc:orgteam";

const OVERVIEW = {
  projects: {
    total: 3,
    created_7d: 1,
    deleted_7d: 0,
    comped: 1,
    by_state: [{ state: "running", count: 3 }],
    by_plan: [{ plan: "small", count: 3 }],
  },
  customers: { total: 2, created_7d: 1, suspended: 0, by_cohort: [{ cohort: "closed_beta", count: 2 }, { cohort: null, count: 1 }] },
  billing: { projects: [{ status: "none", count: 3 }], accounts: [{ status: "trialing", count: 2 }] },
  capacity_waits: [{ plan: "small", count: 1 }],
  collections: { hour: "2026-12-27T10:00:00Z", total: 2, by_crawl: [{ crawl: "done", count: 2 }] },
  attention: {
    failed: { count: 1, projects: [{ slug: "broken", kind: "update", error_code: "Timeout", at: "2026-12-27T09:00:00Z" }] },
    unreported: { count: 1, projects: [{ slug: "quiet", hours: 5 }] },
    billing: {
      count: 2,
      projects: [{ slug: "late", status: "past_due", hold_reason: null }],
      accounts: [{ did: "did:plc:late", status: "unpaid", hold_reason: "dispute" }],
    },
  },
};

const STORE = {
  reachable: true,
  jetstream: { connected: true, lag_ms: 1200 },
  records: 2000,
  feed_head: 99,
  pinned: ["app.example.post"],
  denied: ["app.example.spam"],
  disk_guard: { crawls_allowed: true, open: false, reason: null, free_pct: 41.6, days_to_full: 88.2, checked_at: 1766829600, paused_jobs: 0 },
  collections: [{ nsid: "app.example.post", tracked: true, configured: true, crawl: "done", crawl_retry_at: null }],
};

const PROJECT = {
  id: ID,
  slug: "alice-app",
  observed_state: "running",
  plan: "small",
  host: "tenant-1",
  org: null,
};

const ACCOUNT = {
  did: "did:plc:alice",
  cohort: "closed_beta",
  created_at: "2026-11-01T12:00:00Z",
  instance_count: 1,
  email: "alice@example.com",
  email_confirmed: true,
  billing: {
    status: "trialing",
    exempt: false,
    provider: "stripe",
    livemode: false,
    customer_id: "cus_test",
    subscription_id: null,
    has_payment_method: false,
    trial_ends_at: "2027-01-01T00:00:00Z",
    billing_starts_at: null,
    current_period_end: null,
    cancel_at_period_end: false,
    hold: null,
    discount_stage: null,
  },
  billing_status: "active",
  billing_model: "project",
  billing_lapsed: true,
  billing_profile: { provider: "stripe_mp", livemode: false, customer_id: "cus_profile" },
  suspension: null,
  orgs: [{ did: ORG, handle: "team.example", name: "Team", status: "connected", roles: ["admin"], confirmed: true, projects: 1 }],
  projects: [
    { ...PROJECT, owner_did: "did:plc:alicegroup", billing_status: "none", comped: false, created_at: "2026-11-01T12:00:00Z" },
    { ...PROJECT, id: "a0000000-0000-4000-8000-000000000002", slug: "team-app", owner_did: ORG, org: ORG, org_handle: "team.example", member_only: true, billing_status: "active", comped: true, created_at: null },
  ],
  deleted_projects: [{ id: "a0000000-0000-4000-8000-000000000003", slug: "old-app", deleted_at: "2026-12-20T00:00:00Z", purge_after: "2027-01-19T00:00:00Z" }],
  capacity_wait: { plan: "large", kind: "create", queued_at: "2026-12-26T00:00:00Z", notified: false },
};

const TENANT = {
  id: ID,
  slug: "team-app",
  public_url: "https://team-app.hpy.at",
  platform_hostname: "team-app.hpy.at",
  happyview_version: "0123456789abcdef0123456789abcdef01234567",
  version_label: "3.0.0-alpha.59",
  desired_state: "running",
  observed_state: "running",
  routed: true,
  created_at: "2026-11-01T12:00:00Z",
  deleted_at: null,
  purge_after: null,
  stopped_by_billing: false,
  stopped_by_trial_idle: false,
  trial_capped_at: null,
  trial_cap_reason: null,
  ingest_stopped: { since: "2026-12-27T00:00:00Z", reason: "storage" },
  clamp_waiting_for_room: false,
  storage: { limit_gb: null, uncapped: false },
  plan: { id: "small", name: "Small", memory_mb: 1024, cpu_millis: 1000, disk_gb: 10 },
  served_plan: null,
  host: { id: "h0000000-0000-4000-8000-000000000001", name: "tenant-1", state: "active", memory_mb: 16384, disk_gb: 200, last_seen_at: "2026-12-27T10:00:00Z" },
  owner: { did: ORG, kind: "org", handle: "team.example", name: "Team" },
  payer: { did: "did:plc:alice", email: "alice@example.com", email_confirmed: true, billing_model: "account", suspended: false },
  usage: {
    latest: {
      hour: "2026-12-27T10:00:00Z",
      cpu_usec: 5,
      mem_avg_bytes: 2000,
      mem_peak_bytes: 3000,
      egress_bytes: 10,
      ingress_bytes: 20,
      disk_avg_bytes: 800,
      disk_peak_bytes: 900,
      seats: 2,
      api_clients: 1,
      partial: false,
    },
    gaps_7d: 3,
    xrpc_24h: { query: 10, procedure: 2, other: 0 },
  },
  billing: {
    status: "active",
    comped: true,
    subscription_id: "sub_test",
    customer_id: "cus_test",
    provider: "stripe",
    livemode: false,
    items: [],
    trial_ends_at: null,
    current_period_end: "2027-01-01T00:00:00Z",
    cancel_at_period_end: false,
    pending_plan: { plan: "medium", at: "2027-01-01T00:00:00Z" },
    hold: null,
    unsubscribed_at: null,
    discounted: false,
  },
  domains: [{ hostname: "app.example.com", state: "verified", created_at: "2026-11-02T00:00:00Z", verified_at: "2026-11-02T01:00:00Z", last_check_error: null }],
  operations: [
    { id: "o0000000-0000-4000-8000-000000000001", kind: "update", status: "succeeded", step: "done", error_code: null, error_message: null, requested_by: "staff", created_at: "2026-12-27T09:00:00Z", finished_at: "2026-12-27T09:01:00Z" },
  ],
  collections: { hour: "2026-12-27T10:00:00Z", items: [{ nsid: "app.example.post", records: 1600, crawl: "done", subscribers: 2 }] },
  encryption_stage: "settled",
  records: {
    period: { start: "2026-12-01", end: "2026-12-31" },
    tier: "hobby",
    included: { live: 100000, backfill: 100000 },
    trial_cap: null,
    totals: { live_actual: 10, live_billable: 10, backfill: 5, store_pass: 0, retry: 0, unknown: 0 },
    overage: null,
    overage_usd: null,
    capped_days: ["2026-12-03"],
    projected_month_end: { live: 20, backfill: 10 },
    days: [{ day: "2026-12-01", live: 10, backfill: 5, store_pass: 0, retry: 0, unknown: 0, billable_live: 10, capped: false, gap: false }],
    history: [{ day: "2026-11-30", live: 7, backfill: 0, store_pass: 0, retry: 0, unknown: 0, billable_live: 6, capped: true, gap: false }],
    source: "tenant_ingest",
  },
};

const COLLECTION = {
  nsid: "app.example.post",
  hour: "2026-12-27T10:00:00Z",
  records: 1600,
  repos: 160,
  subscribers: 2,
  crawl: "done",
  configured: true,
  current: true,
  share: 0.8,
  estimated_bytes: 1600000,
  growth_per_day: 85.5,
  trend: [
    { day: "2026-12-20", records: 1000 },
    { day: "2026-12-27", records: 1600, repos: 160, subscribers: 2, crawl: "done" },
  ],
  projects: {
    hour: "2026-12-27T10:00:00Z",
    items: [
      { id: ID, slug: "team-app", owner_did: ORG, payer_did: "did:plc:alice", org: { handle: "team.example", name: "Team" }, plan: "small", observed_state: "running", host: "tenant-1", deleted: false, since: "2026-12-20T10:00:00Z" },
    ],
  },
};

describe("staff dashboard scripts", () => {
  it("refuse anyone not staff before calling the provisioner", () => {
    const inputs: Record<Name, unknown> = {
      getOverview: {},
      getStoreStatus: {},
      search: { q: "alice" },
      matchAccounts: { dids: ["did:plc:alice"] },
      listAccounts: {},
      listOrgs: {},
      getCustomer: { did: "did:plc:alice" },
      getOrg: { did: ORG },
      getInstance: { instance: "team-app" },
      listCollections: {},
      getCollection: { nsid: "app.example.post" },
      getFleet: {},
      stopInstance: { id: ID, idempotencyKey: KEY },
      startInstance: { id: ID, idempotencyKey: KEY },
      retryInstance: { id: ID, idempotencyKey: KEY },
      upgradeInstance: { id: ID, version: "3.0.0", idempotencyKey: KEY },
      moveInstance: { id: ID, hostId: HOST, idempotencyKey: KEY },
      getOperation: { id: OP },
    };
    for (const name of NAMES) {
      const { out, urls } = run(name, inputs[name], {}, false);
      expect(out.error).toBe("Forbidden");
      expect(urls).toEqual([]);
    }
  });

  it("getOverview maps every count and list", () => {
    const { out } = run("getOverview", {}, { "/v1/admin/overview": { body: OVERVIEW } });
    valid("getOverview", out);
    expect(out.projects.byState).toEqual([{ key: "running", count: 3 }]);
    expect(out.customers.byCohort).toEqual([{ key: "closed_beta", count: 2 }]);
    expect(out.attention.failed.projects[0]).toEqual({ slug: "broken", kind: "update", errorCode: "Timeout", at: "2026-12-27T09:00:00Z" });
    expect(out.attention.billing.accounts[0]).toEqual({ did: "did:plc:late", status: "unpaid", holdReason: "dispute" });
  });

  it("getStoreStatus keeps what the writer said, and leaves out what it didn't", () => {
    const full = run("getStoreStatus", {}, { "/v1/admin/store": { body: STORE } }).out;
    valid("getStoreStatus", full);
    expect(full.jetstream).toEqual({ connected: true, lagMs: 1200 });
    expect(full.diskGuard.freePct).toBe(42);

    const sparse = run("getStoreStatus", {}, {
      "/v1/admin/store": { body: { ...STORE, jetstream: { connected: true, lag_ms: null }, records: null, pinned: null } },
    }).out;
    expect(sparse.jetstream).toEqual({ connected: true });
    expect(sparse.records).toBeUndefined();
    expect(sparse.pinned).toBeUndefined();
  });

  it("getStoreStatus says why the store couldn't be read", () => {
    for (const reason of ["not_configured", "unreachable"]) {
      const { out } = run("getStoreStatus", {}, { "/v1/admin/store": { body: { reachable: false, reason } } });
      expect(out.reachable).toBe(false);
      expect(out.reason).toBe(reason);
      expect(out.jetstream).toBeUndefined();
    }
  });

  it("search trims and encodes q, and refuses an empty or long one", () => {
    const body = {
      matched: "text",
      customers: { hits: [{ did: "did:plc:alice", email: "a@example.com", email_confirmed: true, cohort: "closed_beta", billing_status: "none", suspended: false, projects: 1 }], more: false },
      orgs: { hits: [{ did: ORG, handle: "team.example", name: "Team", status: "connected", projects: 1 }], more: false },
      projects: { hits: [{ id: ID, slug: "team-app", owner_did: ORG, payer_did: "did:plc:alice", plan: "small", observed_state: "running", deleted: false }], more: true },
      hosts: { hits: [{ id: "h1", name: "tenant-1", state: "active" }], more: false },
      collections: { hits: [{ nsid: "app.example.post", records: 1600, subscribers: 2 }], more: false },
    };
    const { out, urls } = run("search", { q: "  team app  " }, { "/v1/admin/search?q=team%20app": { body } });
    valid("search", out);
    expect(urls).toEqual([`${BASE}/v1/admin/search?q=team%20app`]);
    expect(out.q).toBe("team app");
    expect(out.projects.more).toBe(true);
    for (const q of ["   ", "x".repeat(257)]) {
      const bad = run("search", { q }, {});
      expect(bad.out.error).toBe("InvalidRequest");
      expect(bad.urls).toEqual([]);
    }
  });

  it("matchAccounts maps the customers and orgs among the DIDs, and refuses no DIDs, too many, or a non-DID", () => {
    const body = {
      customers: { hits: [{ did: "did:plc:bob", email: "b@example.com", email_confirmed: true, cohort: "open_beta", billing_status: "none", suspended: false, projects: 0 }], more: false },
      orgs: { hits: [{ did: ORG, handle: "team.example", name: "Team", status: "connected", projects: 1 }], more: false },
    };
    const { out, urls } = run("matchAccounts", { dids: ["did:plc:bob", ORG] }, { "/v1/admin/search/dids?dids=did%3Aplc%3Abob,did%3Aplc%3Aorgteam": { body } });
    valid("matchAccounts", out);
    expect(urls).toEqual([`${BASE}/v1/admin/search/dids?dids=did%3Aplc%3Abob,did%3Aplc%3Aorgteam`]);
    expect(out.customers.hits[0]).toEqual({ did: "did:plc:bob", email: "b@example.com", emailConfirmed: true, cohort: "open_beta", billingStatus: "none", suspended: false, projects: 0 });
    expect(out.orgs.hits[0].handle).toBe("team.example");
    const many = Array.from({ length: 101 }, (_, i) => `did:plc:n${i}`);
    for (const dids of [[], many, ["alice"]]) {
      const bad = run("matchAccounts", { dids }, {});
      expect(bad.out.error).toBe("InvalidRequest");
      expect(bad.urls).toEqual([]);
    }
  });

  it("listAccounts maps each customer and their projects", () => {
    const body = {
      accounts: [{ did: "did:plc:alice", email: null, email_confirmed: null, cohort: "closed_beta", created_at: "2026-11-01T12:00:00Z", suspended: false, billing_status: null, billing_model: "account", billing_lapsed: false, hold_reason: null, orgs: 1, projects: [PROJECT, { ...PROJECT, slug: "team-app", billing_status: "past_due", org: ORG, org_name: "Team", org_handle: "team.example", member_only: true }] }],
      truncated: false,
    };
    const { out } = run("listAccounts", {}, { "/v1/admin/accounts": { body } });
    valid("listAccounts", out);
    expect(out.accounts[0].billingStatus).toBe("none");
    expect(out.accounts[0].email).toBeUndefined();
    expect(out.accounts[0].billingLapsed).toBe(false);
    expect(out.accounts[0].projects[0]).toEqual({ id: ID, slug: "alice-app", observedState: "running", plan: "small", host: "tenant-1", memberOnly: false });
    expect(out.accounts[0].projects[1]).toMatchObject({ billingStatus: "past_due", org: ORG, orgName: "Team", orgHandle: "team.example", memberOnly: true });
  });

  it("listOrgs maps each organization and drops malformed ones", () => {
    const body = {
      orgs: [
        { did: ORG, handle: "team.example", name: "Team", status: "connected", host_kind: "ours", created_at: "2026-11-01T12:00:00Z", connected_at: null, members: 2, confirmed_members: 1, projects: 1, plans: ["small", 3], billing_status: "past_due", billing_lapsed: true },
        { did: "did:plc:broken", status: "connected" },
      ],
      truncated: false,
    };
    const { out, urls } = run("listOrgs", {}, { "/v1/admin/orgs": { body } });
    valid("listOrgs", out);
    expect(urls).toEqual([BASE + "/v1/admin/orgs"]);
    expect(out.orgs).toEqual([{ did: ORG, handle: "team.example", name: "Team", status: "connected", hostKind: "ours", createdAt: "2026-11-01T12:00:00Z", members: 2, confirmedMembers: 1, projects: 1, plans: ["small"], billingStatus: "past_due", billingLapsed: true }]);
    expect(out.truncated).toBe(false);
  });

  it("getCustomer maps the account, billing, orgs and projects, and encodes the DID", () => {
    const path = "/v1/admin/accounts/did%3Aplc%3Aalice";
    const { out, urls } = run("getCustomer", { did: "did:plc:alice" }, { [path]: { body: { account: ACCOUNT } } });
    valid("getCustomer", out);
    expect(urls).toEqual([BASE + path]);
    expect(out.billing.customerId).toBe("cus_test");
    expect(out.billingStatus).toBe("active");
    expect(out.billingModel).toBe("project");
    expect(out.billingLapsed).toBe(true);
    expect(out.billingProfile).toEqual({ provider: "stripe_mp", livemode: false, customerId: "cus_profile" });
    const { billing_status: _s, billing_lapsed: _l, billing_profile: _p, ...older } = ACCOUNT;
    const before = run("getCustomer", { did: "did:plc:alice" }, { [path]: { body: { account: older } } }).out;
    valid("getCustomer", before);
    expect([before.billingStatus, before.billingLapsed, before.billingProfile]).toEqual([undefined, undefined, undefined]);
    expect(out.projects[1]).toMatchObject({ org: ORG, orgHandle: "team.example" });
    expect(out.projects.map((p: { memberOnly: boolean }) => p.memberOnly)).toEqual([false, true]);
    expect(out.capacityWait).toEqual({ plan: "large", kind: "create", queuedAt: "2026-12-26T00:00:00Z", notified: false });
    expect(run("getCustomer", { did: "nope" }, {}).out.error).toBe("InvalidRequest");
    expect(run("getCustomer", { did: "did:plc:alice" }, { [path]: { body: { account: { did: "did:plc:alice" } } } }).out.error).toBe("Upstream");
  });

  it("getOrg reads any group's roster for staff", () => {
    const path = `/v1/groups/${encodeURIComponent(ORG)}`;
    const body = {
      did: ORG,
      handle: "team.example",
      name: "Team",
      status: "connected",
      status_reason: null,
      personal: false,
      host_kind: "pds",
      join_policy: "invite",
      connected_at: "2026-11-01T12:00:00Z",
      last_sync_at: "2026-12-27T10:00:00Z",
      disconnected_at: null,
      roles: [],
      member: false,
      asked: false,
      members: [{ did: "did:plc:alice", roles: ["admin"], confirmed: true }],
      projects: [{ id: ID, slug: "team-app", public_url: "https://team-app.hpy.at", observed_state: "running" }],
      deleted_projects: [{ id: "a0000000-0000-4000-8000-000000000004", slug: "gone", deleted_at: "2026-12-20T00:00:00Z", purge_after: "2027-01-19T00:00:00Z" }],
    };
    const { out } = run("getOrg", { did: ORG }, { [path]: { body } });
    valid("getOrg", out);
    expect(out.org.members).toEqual([{ did: "did:plc:alice", roles: ["admin"], confirmed: true }]);
    const missing = run("getOrg", { did: ORG }, { [path]: { status: 404, body: { error: "GroupNotFound", message: "no" } } });
    expect(missing.out.error).toBe("GroupNotFound");
  });

  it("getInstance maps one project by slug or id", () => {
    const { out, urls } = run("getInstance", { instance: "team-app" }, { "/v1/admin/tenants/team-app": { body: { tenant: TENANT } } });
    valid("getInstance", out);
    expect(urls).toEqual([`${BASE}/v1/admin/tenants/team-app`]);
    expect(out.instance.owner).toEqual({ did: ORG, kind: "org", handle: "team.example", name: "Team" });
    expect(out.instance.billing.pendingPlan).toEqual({ plan: "medium", at: "2027-01-01T00:00:00Z" });
    expect(out.instance.records.cappedDays).toEqual(["2026-12-03"]);
    expect(out.instance.records.days[0]).toMatchObject({ day: "2026-12-01", live: 10, billableLive: 10 });
    expect(out.instance.records.history).toEqual([expect.objectContaining({ day: "2026-11-30", live: 7, billableLive: 6, capped: true })]);
    expect(out.instance.versionLabel).toBe("3.0.0-alpha.59");
    expect(out.instance.servedPlan).toBeUndefined();
    expect(out.instance.storage).toEqual({ uncapped: false });
    expect(out.instance.availableVersion).toBeUndefined();
    const offered = run("getInstance", { instance: "team-app" }, { "/v1/admin/tenants/team-app": { body: { tenant: { ...TENANT, available_version: { version: "3.0.0", label: "Three", released_at: "2026-12-30T00:00:00Z" } } } } }).out;
    valid("getInstance", offered);
    expect(offered.instance.availableVersion).toEqual({ version: "3.0.0", label: "Three", releasedAt: "2026-12-30T00:00:00Z" });

    expect(run("getInstance", { instance: ID }, { [`/v1/admin/tenants/${ID}`]: { body: { tenant: TENANT } } }).out.instance.id).toBe(ID);
    for (const instance of ["../hosts", "Team App", ""]) {
      const bad = run("getInstance", { instance }, {});
      expect(bad.out.error).toBe("InvalidRequest");
      expect(bad.urls).toEqual([]);
    }
  });

  it("getInstance names the payer's billing hold and an unsubscribed reason", () => {
    const tenant = { ...TENANT, payer: { ...TENANT.payer, billing_hold_reason: "payment_failed" }, billing: { ...TENANT.billing, unsubscribed_at: "2026-12-30T00:00:00Z", unsubscribed_reason: "move_unbilled" } };
    const { out } = run("getInstance", { instance: "team-app" }, { "/v1/admin/tenants/team-app": { body: { tenant } } });
    valid("getInstance", out);
    expect(out.instance.payer.billingHoldReason).toBe("payment_failed");
    expect(out.instance.billing.unsubscribedReason).toBe("move_unbilled");
    expect(run("getInstance", { instance: "team-app" }, { "/v1/admin/tenants/team-app": { body: { tenant: TENANT } } }).out.instance.payer.billingHoldReason).toBeUndefined();
  });

  it("getInstance leaves out a usage hour it doesn't have", () => {
    const tenant = { ...TENANT, usage: { latest: null, gaps_7d: 0, xrpc_24h: null }, records: null, billing: null };
    const { out } = run("getInstance", { instance: "team-app" }, { "/v1/admin/tenants/team-app": { body: { tenant } } });
    expect(out.instance.usage).toEqual({ gaps7d: 0 });
    expect(out.instance.records).toBeUndefined();
    expect(out.instance.billing).toBeUndefined();
  });

  it("listCollections maps each collection", () => {
    const body = {
      hour: "2026-12-27T10:00:00Z",
      total_records: 2000,
      database_bytes: 2000000,
      collections: [{ nsid: "app.example.post", records: 1600, repos: 160, subscribers: 2, crawl: "done", configured: true, growth_7d: 600, estimated_bytes: 1600000, trend: [{ day: "2026-12-20", records: 1000 }, { day: "bad" }] }],
    };
    const { out } = run("listCollections", {}, { "/v1/admin/collections": { body } });
    valid("listCollections", out);
    expect(out.collections[0].growth7d).toBe(600);
    expect(out.collections[0].repos).toBe(160);
    expect(out.collections[0].trend).toEqual([{ day: "2026-12-20", records: 1000 }]);
  });

  it("getCollection rounds its share and growth to whole numbers", () => {
    const path = "/v1/admin/collections/app.example.post";
    const { out } = run("getCollection", { nsid: "app.example.post" }, { [path]: { body: { collection: COLLECTION } } });
    valid("getCollection", out);
    expect(out.collection.shareBasisPoints).toBe(8000);
    expect(out.collection.growthPerDay).toBe(86);
    expect(out.collection.repos).toBe(160);
    expect(out.collection.trend[1]).toEqual({ day: "2026-12-27", records: 1600, repos: 160, subscribers: 2, crawl: "done" });
    expect(out.collection.projects.items[0].org).toEqual({ handle: "team.example", name: "Team" });
    expect(run("getCollection", { nsid: "not an nsid" }, {}).out.error).toBe("InvalidRequest");
  });

  it("getFleet passes on each tenant's billing, records this month and owning org", () => {
    const tenant = {
      id: ID,
      slug: "team-app",
      host_id: null,
      desired_state: "running",
      observed_state: "running",
      happyview_version: "3.0.0",
      created_at: "2026-11-01T12:00:00Z",
      public_url: "https://team-app.hpy.at",
      plan: { id: "small", name: "Small", memory_mb: 1024, disk_gb: 10 },
      owner: { did: ORG, payer: "did:plc:alice", email: null, email_confirmed: null, kind: "org", org_handle: "team.example", org_name: "Team" },
      usage: null,
      billing: { status: "active", comped: false },
      records_month: { live: 10, backfill: 5 },
    };
    const { out } = run("getFleet", {}, {
      "/v1/hosts": { body: { hosts: [{ id: "h1", name: "tenant-1", state: "active", memory_mb: 1, disk_gb: 1, tenant_count: 1, reserved_memory_mb: 0, reserved_disk_gb: 0 }] } },
      "/v1/admin/tenants": { body: { tenants: [tenant, { ...tenant, id: "a0000000-0000-4000-8000-000000000009", slug: "old", records_month: null, billing: null }] } },
    });
    valid("getFleet", out);
    expect(out.tenants[0].owner).toMatchObject({ payer: "did:plc:alice", kind: "org", orgHandle: "team.example", orgName: "Team" });
    expect(out.tenants[0].billing).toEqual({ status: "active", comped: false });
    expect(out.tenants[0].recordsMonth).toEqual({ live: 10, backfill: 5 });
    expect(out.tenants[1].recordsMonth).toBeUndefined();
    expect(out.tenants[1].billing).toBeUndefined();
  });
  it("stop, start and retry post to the tenant's own route and answer its operation", () => {
    for (const [name, action] of [["stopInstance", "stop"], ["startInstance", "start"], ["retryInstance", "retry"]] as const) {
      const path = `/v1/tenants/${ID}/${action}`;
      const { out, sent } = run(name, { id: ID, idempotencyKey: KEY }, { [path]: { status: 202, body: { operation: { ...OPERATION, kind: action } } } });
      valid(name, out);
      expect(sent).toEqual([{ fn: "post", url: BASE + path, body: undefined }]);
      expect(out.operation).toEqual({ id: OP, kind: action, status: "pending" });
    }
  });

  it("staff actions check their ids before calling anything", () => {
    for (const input of [{ id: "x", idempotencyKey: KEY }, { id: ID, idempotencyKey: "x" }, { id: `${ID}/../x`, idempotencyKey: KEY }]) {
      const { out, urls } = run("stopInstance", input, {});
      expect(out.error).toBe("InvalidRequest");
      expect(urls).toEqual([]);
    }
    for (const input of [{ id: ID, idempotencyKey: KEY }, { id: ID, idempotencyKey: KEY, hostId: "x" }, { id: ID, idempotencyKey: KEY, hostId: HOST, allowAPointed: "yes" }]) {
      const { out, urls } = run("moveInstance", input, {});
      expect(out.error).toBe("InvalidRequest");
      expect(urls).toEqual([]);
    }
    expect(run("upgradeInstance", { id: ID, idempotencyKey: KEY, version: "" }, {}).out.error).toBe("InvalidRequest");
    expect(run("getOperation", { id: "nope" }, {}).out.error).toBe("InvalidRequest");
  });

  it("a refusal the routes chose to say comes through with its message, anything else is Upstream", () => {
    const path = `/v1/tenants/${ID}/retry`;
    const notFailed = run("retryInstance", { id: ID, idempotencyKey: KEY }, { [path]: { status: 409, body: { error: "NotFailed", message: "only a failed instance can be retried" } } });
    expect(notFailed.out).toEqual({ error: "NotFailed", message: "only a failed instance can be retried" });
    const start = `/v1/tenants/${ID}/start`;
    expect(run("startInstance", { id: ID, idempotencyKey: KEY }, { [start]: { status: 409, body: { error: "TrialPoolFull", message: "x" } } }).out.error).toBe("TrialPoolFull");
    const odd = run("stopInstance", { id: ID, idempotencyKey: KEY }, { [`/v1/tenants/${ID}/stop`]: { status: 500, body: { error: "Internal", message: "secret detail" } } });
    expect(odd.out).toEqual({ error: "Upstream", message: "The provisioner could not complete the request." });
  });

  it("upgradeInstance sends the version on offer", () => {
    const path = `/v1/tenants/${ID}/upgrade`;
    const { out, sent } = run("upgradeInstance", { id: ID, version: "3.0.0", idempotencyKey: KEY }, { [path]: { status: 202, body: { operation: { ...OPERATION, kind: "upgrade" } } } });
    valid("upgradeInstance", out);
    expect(sent[0]!.body).toEqual({ version: "3.0.0" });
    const gone = run("upgradeInstance", { id: ID, version: "3.0.0", idempotencyKey: KEY }, { [path]: { status: 409, body: { error: "UpgradeUnavailable", message: "that release is not on offer for this instance" } } });
    expect(gone.out.error).toBe("UpgradeUnavailable");
  });

  it("moveInstance sends the host and answers the operation and the move", () => {
    const path = `/v1/tenants/${ID}/move`;
    const move = { id: "e0000000-0000-4000-8000-000000000001", phase: "queued" };
    const { out, sent } = run("moveInstance", { id: ID, hostId: HOST, idempotencyKey: KEY }, { [path]: { status: 202, body: { operation: { ...OPERATION, kind: "move" }, move } } });
    valid("moveInstance", out);
    expect(sent[0]!.body).toEqual({ host_id: HOST, allow_a_pointed: false });
    expect(out).toEqual({ operation: { id: OP, kind: "move", status: "pending" }, moveId: move.id });
    const full = run("moveInstance", { id: ID, hostId: HOST, idempotencyKey: KEY }, { [path]: { status: 409, body: { error: "NoRoom", message: "the host lacks room for the instance" } } });
    expect(full.out).toEqual({ error: "NoRoom", message: "the host lacks room for the instance" });
  });

  it("moveInstance names the A-pointed domains it refused over", () => {
    const path = `/v1/tenants/${ID}/move`;
    const refused = { error: "APointedDomain", message: "some custom domains point at the old host's address", details: { hostnames: ["a.example.com", 7, "b.example.com"] } };
    const { out } = run("moveInstance", { id: ID, hostId: HOST, idempotencyKey: KEY }, { [path]: { status: 409, body: refused } });
    expect(out).toEqual({ error: "APointedDomain", message: "Domains: a.example.com, b.example.com." });
  });

  it("getOperation follows one operation", () => {
    const path = `/v1/operations/${OP}`;
    const { out, urls } = run("getOperation", { id: OP }, { [path]: { body: { operation: { ...OPERATION, status: "failed", error_code: "AgentError", steps: [{ name: "stop" }] } } } });
    valid("getOperation", out);
    expect(urls).toEqual([BASE + path]);
    expect(out.operation).toEqual({ id: OP, kind: "stop", status: "failed", step: "stop", error: "AgentError" });
  });

  it("getOperation says NotFound for an unknown operation and Upstream for anything else", () => {
    const path = `/v1/operations/${OP}`;
    expect(run("getOperation", { id: OP }, { [path]: { status: 404, body: { error: "NotFound", message: "m" } } }).out.error).toBe("NotFound");
    expect(run("getOperation", { id: OP }, { [path]: { status: 409, body: { error: "SlugTaken", message: "m" } } }).out.error).toBe("Upstream");
  });
});
