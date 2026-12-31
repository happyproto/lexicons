/**
 * The staff dashboard's reads on a real HappyView: what JSON nulls and empty
 * lists from the provisioner come back as, and that each method is staff
 * only. The fake provisioner's canned replies stand in for the
 * /v1/admin/overview, store, search, accounts, tenants/:key and collections
 * routes; scripts/staffDashboard.test.ts covers the full shapes.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { provisioner } from "./fakes";
import { ensureTestUser } from "./session";
import { stack, type Stack } from "./setup";
import { fails, ok } from "./xrpc";

const admin = (name: string) => `at.happyproto.admin.${name}`;
const ID = "c0000000-0000-4000-8000-000000000001";

let s: Stack;

beforeAll(async () => {
  s = await stack();
  await ensureTestUser(s.accounts.staff.did, true);
}, 180_000);

beforeEach(async () => {
  await provisioner.reset();
  await provisioner.state({ staff: [s.accounts.staff.did] });
});

describe("staff dashboard reads", () => {
  test("are Forbidden to a customer, and ask the provisioner nothing", async () => {
    await fails(admin("getOverview"), "customer", "Forbidden");
    await fails(admin("getStoreStatus"), "customer", "Forbidden");
    await fails(admin("search"), "customer", "Forbidden", { params: { q: "x" } });
    await fails(admin("matchAccounts"), "customer", "Forbidden", { input: { dids: ["did:plc:x"] } });
    await fails(admin("listAccounts"), "customer", "Forbidden");
    await fails(admin("listCollections"), "customer", "Forbidden");
    await fails(admin("getInstance"), "customer", "Forbidden", { params: { instance: "app" } });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("getOverview with nothing to show is zeros and empty lists", async () => {
    await provisioner.script("GET", "/v1/admin/overview", 200, {
      projects: { total: 0, created_7d: 0, deleted_7d: 0, comped: 0, by_state: [], by_plan: [] },
      customers: { total: 0, created_7d: 0, suspended: 0, by_cohort: [] },
      billing: { projects: [], accounts: [] },
      capacity_waits: [],
      collections: { hour: null, total: 0, by_crawl: [] },
      attention: {
        failed: { count: 0, projects: [] },
        unreported: { count: 0, projects: [] },
        billing: { count: 0, projects: [], accounts: [] },
      },
    });
    const out = await ok(admin("getOverview"), "staff");
    expect(out.projects.byState).toEqual([]);
    expect(out.collections.hour).toBeUndefined();
  });

  test("getStoreStatus leaves out the writer's nulls", async () => {
    await provisioner.script("GET", "/v1/admin/store", 200, {
      reachable: true,
      jetstream: { connected: false, lag_ms: null },
      records: null,
      feed_head: 7,
      pinned: [],
      denied: null,
      disk_guard: null,
      collections: [],
    });
    const out = await ok(admin("getStoreStatus"), "staff");
    expect(out.jetstream).toEqual({ connected: false });
    expect(out.records).toBeUndefined();
    expect(out.feedHead).toBe(7);
    expect(out.pinned).toEqual([]);
    expect(out.collections).toEqual([]);

    await provisioner.script("GET", "/v1/admin/store", 200, { reachable: false, reason: "unreachable" });
    expect(await ok(admin("getStoreStatus"), "staff")).toEqual({ reachable: false, reason: "unreachable", collections: [] });
  });

  test("search with no hits is empty groups", async () => {
    const none = { hits: [], more: false };
    await provisioner.script("GET", "/v1/admin/search", 200, {
      q: "nobody",
      matched: "text",
      customers: none,
      orgs: none,
      projects: none,
      hosts: none,
      collections: none,
    });
    const out = await ok(admin("search"), "staff", { params: { q: "nobody" } });
    expect(out.customers).toEqual(none);
    const [req] = await provisioner.requests();
    expect(req.query).toEqual({ q: "nobody" });
  });

  test("matchAccounts asks for the DIDs in one read", async () => {
    const none = { hits: [], more: false };
    await provisioner.script("GET", "/v1/admin/search/dids", 200, { customers: none, orgs: none });
    const out = await ok(admin("matchAccounts"), "staff", { input: { dids: ["did:plc:a", "did:plc:b"] } });
    expect(out).toEqual({ customers: none, orgs: none });
    const [req] = await provisioner.requests();
    expect(req.query).toEqual({ dids: "did:plc:a,did:plc:b" });
  });

  test("getInstance with nothing metered or billed leaves those out", async () => {
    await provisioner.script("GET", "/v1/admin/tenants/fresh-app", 200, {
      tenant: {
        id: ID,
        slug: "fresh-app",
        public_url: "https://fresh-app.hpy.at",
        happyview_version: "3.0.0",
        desired_state: "running",
        observed_state: "creating",
        routed: false,
        created_at: "2026-12-27T10:00:00Z",
        deleted_at: null,
        stopped_by_billing: false,
        stopped_by_trial_idle: false,
        ingest_stopped: null,
        clamp_waiting_for_room: false,
        storage: { limit_gb: null, uncapped: false },
        plan: { id: "small", name: "Small", memory_mb: 1024, cpu_millis: 1000, disk_gb: 10 },
        served_plan: null,
        host: null,
        owner: { did: s.accounts.customer.did, kind: "person", handle: null, name: null },
        payer: { did: s.accounts.customer.did, email: null, email_confirmed: null, billing_model: "account", suspended: false },
        usage: { latest: null, gaps_7d: 0, xrpc_24h: null },
        billing: null,
        domains: [],
        operations: [],
        collections: { hour: null, items: [] },
        encryption_stage: "settled",
        records: null,
      },
    });
    const out = await ok(admin("getInstance"), "staff", { params: { instance: "fresh-app" } });
    expect(out.instance.host).toBeUndefined();
    expect(out.instance.usage).toEqual({ gaps7d: 0 });
    expect(out.instance.domains).toEqual([]);
  });

  test("getInstance passes the provisioner's NotFound on", async () => {
    await provisioner.script("GET", "/v1/admin/tenants/nope", 404, { error: "NotFound", message: "instance not found" });
    await fails(admin("getInstance"), "staff", "NotFound", { params: { instance: "nope" } });
  });

  test("listAccounts and listCollections with nothing yet are empty", async () => {
    await provisioner.script("GET", "/v1/admin/accounts", 200, { accounts: [], truncated: false });
    expect(await ok(admin("listAccounts"), "staff")).toEqual({ accounts: [], truncated: false });
    await provisioner.script("GET", "/v1/admin/collections", 200, {
      hour: null,
      total_records: null,
      database_bytes: null,
      collections: [],
    });
    expect(await ok(admin("listCollections"), "staff")).toEqual({ collections: [] });
  });
});

describe("staff actions on a project", () => {
  const KEY = "d0000000-0000-4000-8000-000000000001";
  const HOST = "e0000000-0000-4000-8000-000000000001";
  const calls: [string, unknown][] = [
    ["stopInstance", { id: ID, idempotencyKey: KEY }],
    ["startInstance", { id: ID, idempotencyKey: KEY }],
    ["retryInstance", { id: ID, idempotencyKey: KEY }],
    ["upgradeInstance", { id: ID, version: "3.0.0", idempotencyKey: KEY }],
    ["moveInstance", { id: ID, hostId: HOST, idempotencyKey: KEY }],
  ];
  for (const [name, input] of calls) {
    test(`${name} is Forbidden to a customer and an outsider, and sends nothing`, async () => {
      await fails(admin(name), "customer", "Forbidden", { input });
      await fails(admin(name), "outsider", "Forbidden", { input });
      expect(await provisioner.requests()).toEqual([]);
    });
  }

  test("getOperation is Forbidden to a customer and an outsider, and sends nothing", async () => {
    await fails(admin("getOperation"), "customer", "Forbidden", { params: { id: KEY } });
    await fails(admin("getOperation"), "outsider", "Forbidden", { params: { id: KEY } });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("stopInstance posts to the tenant's stop route as the staff member", async () => {
    await provisioner.script("POST", `/v1/tenants/${ID}/stop`, 202, {
      operation: { id: KEY, tenant_id: ID, kind: "stop", status: "pending", steps: [] },
    });
    const { operation } = await ok(admin("stopInstance"), "staff", { input: { id: ID, idempotencyKey: KEY } });
    expect(operation).toEqual({ id: KEY, kind: "stop", status: "pending" });
    const [sent] = await provisioner.requests();
    expect(sent.method).toBe("POST");
    expect(sent.path).toBe(`/v1/tenants/${ID}/stop`);
    expect(sent.headers["x-actor-did"]).toBe(s.accounts.staff.did);
    expect(sent.headers["idempotency-key"]).toBe(KEY);
  });
});
