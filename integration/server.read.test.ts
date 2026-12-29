/**
 * The customer read endpoints -- plans, slugs, instances and the account --
 * on a real HappyView v3, against the fake provisioner.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { provisioner, TERMS } from "./fakes";
import { PROVISIONER_TOKEN, putMember, removeMember, setVariable, stack, type Stack } from "./setup";
import { call, fails, ok } from "./xrpc";

const server = (name: string) => `at.happyproto.server.${name}`;
const GET_ACCOUNT = "at.happyproto.actor.getAccount";

/** Fields the provisioner sends that a customer must never see. */
const INTERNAL = ["host_id", "image", "spec_hash", "routed", "owner_confirmed_at", "purge_after", "purged_at"];

const RUNNING_ID = "11111111-1111-4111-8111-111111111111";
const PROVISIONING_ID = "22222222-2222-4222-8222-222222222222";
const STAFF_OWN_ID = "33333333-3333-4333-8333-333333333333";
const SOMEONE_ELSES_ID = "44444444-4444-4444-8444-444444444444";
const DELETED_ID = "77777777-7777-4777-8777-777777777777";
const CREATE_OP_ID = "55555555-5555-4555-8555-555555555555";
const GROUP_PROJECT_ID = "66666666-6666-4666-8666-666666666666";
const GROUP = "did:plc:acmegroup";
const ALL_ROLES = ["admin", "billing", "deployer", "member"];

/** A tenant row with every column the provisioner's Tenant serialises. */
function tenant(id: string, slug: string, owner: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    slug,
    owner_did: owner,
    plan_id: "small",
    host_id: "99999999-9999-4999-8999-999999999999",
    happyview_version: "3.0.0-alpha.3",
    public_url: `https://${slug}.happyview.app`,
    image: "ghcr.io/gamesgamesgamesgamesgames/happyview",
    routed: true,
    desired_state: "running",
    observed_state: "running",
    spec_hash: "sha256:abc",
    created_at: "2026-10-01T12:00:00Z",
    deleted_at: null,
    purge_after: null,
    purged_at: null,
    owner_confirmed_at: "2026-10-01T12:05:00Z",
    ...extra,
  };
}

/** Every object key anywhere in `value`. */
function keys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keys(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keys(v, out);
    }
  }
  return out;
}

let s: Stack;

beforeAll(async () => {
  s = await stack();
}, 180_000);

beforeEach(async () => {
  await provisioner.reset();
  const { customer, staff } = s.accounts;
  await provisioner.state({
    staff: [staff.did],
    instanceLimit: 3,
    tenants: [
      tenant(RUNNING_ID, "alpha", customer.did),
      tenant(PROVISIONING_ID, "beta", customer.did, {
        routed: false,
        observed_state: "absent",
        host_id: null,
        owner_confirmed_at: null,
      }),
      tenant(STAFF_OWN_ID, "staffs-own", staff.did),
      tenant(SOMEONE_ELSES_ID, "gamma", "did:plc:someoneelseentirely"),
      // Deleted but not yet purged: the provisioner still returns it by id.
      tenant(DELETED_ID, "delta", customer.did, {
        desired_state: "stopped",
        deleted_at: "2026-10-02T09:00:00Z",
        purge_after: "2026-11-01T09:00:00Z",
      }),
    ],
    operations: [
      {
        id: CREATE_OP_ID,
        tenant_id: PROVISIONING_ID,
        kind: "create",
        status: "pending",
        params: {},
        steps: [{ name: "pull_image", at: "2026-10-01T12:00:01Z" }],
        error_code: null,
        error_message: null,
        requested_by: customer.did,
        created_at: "2026-10-01T12:00:00Z",
        started_at: null,
        finished_at: null,
      },
    ],
  });
});

/** Requests other than the team lookup a non-customer costs (HAP-746). */
async function beyondTeams() {
  return (await provisioner.requests()).filter((r) => !(r.method === "GET" && r.query.member_did !== undefined));
}

describe("outsiders are refused before anything but their teams are asked about", () => {
  const cases: [string, Record<string, string> | undefined][] = [
    ["listPlans", undefined],
    ["checkSlug", { slug: "fresh-slug" }],
    ["listInstances", undefined],
    ["getInstance", { id: RUNNING_ID }],
  ];
  for (const [name, params] of cases) {
    test(name, async () => {
      await fails(server(name), "outsider", "Forbidden", { params });
      await fails(server(name), null, "AuthRequired", { params });
      // Staff are not customers either, until they are added.
      await fails(server(name), "staff", "Forbidden", { params });
      expect(await beyondTeams()).toEqual([]);
    });
  }
});

describe("server.listPlans", () => {
  test("maps the provisioner's plans", async () => {
    const out = await ok(server("listPlans"), "customer");
    expect(out).toEqual({
      plans: [
        { id: "small", name: "Small", memoryMb: 512, cpuMillis: 500, diskGb: 5 },
        { id: "medium", name: "Medium", memoryMb: 1024, cpuMillis: 1000, diskGb: 10 },
      ],
    });
  });

  test("no plans is an empty array, not an object", async () => {
    await provisioner.state({ plans: [] });
    expect(await ok(server("listPlans"), "customer")).toEqual({ plans: [] });
  });

  test("Review Focus 4: a 5xx is Upstream, and its body is never echoed", async () => {
    await provisioner.script("GET", "/v1/plans", 503, { error: "Boom", message: "SENTINEL-123" });
    const reply = await fails(server("listPlans"), "customer", "Upstream");
    expect(reply.text).not.toContain("SENTINEL-123");
    expect(reply.text).not.toContain("Boom");
  });

  test("a code the provisioner chose to say passes through with its message", async () => {
    await provisioner.script("GET", "/v1/plans", 403, { error: "Forbidden", message: "not today" });
    const reply = await fails(server("listPlans"), "customer", "Forbidden");
    expect(reply.body.message).toBe("not today");
  });

  describe("Review Focus 3: a missing script variable fails closed", () => {
    afterEach(async () => {
      for (const key of ["HAPPYPROTO_DID", "HAPPYPROTO_CUSTOMERS_SPACE", "PROVISIONER_URL", "PROVISIONER_TOKEN"]) {
        await setVariable(s.apiKey, key, s.variables[key]);
      }
    });

    test("no customers space configured: Forbidden, and nothing is sent", async () => {
      // Neither the space's variable nor a HAPPYPROTO_DID to derive it from.
      await setVariable(s.apiKey, "HAPPYPROTO_CUSTOMERS_SPACE", "");
      for (const value of ["", "happyproto"]) {
        await setVariable(s.apiKey, "HAPPYPROTO_DID", value);
        await fails(server("listPlans"), "customer", "Forbidden");
      }
      expect(await provisioner.requests()).toEqual([]);
    });

    test("no provisioner URL or token: a legible Upstream, and nothing is sent", async () => {
      await setVariable(s.apiKey, "PROVISIONER_URL", "");
      await fails(server("listPlans"), "customer", "Upstream");
      await setVariable(s.apiKey, "PROVISIONER_URL", s.variables.PROVISIONER_URL);
      await setVariable(s.apiKey, "PROVISIONER_TOKEN", "");
      await fails(server("listPlans"), "customer", "Upstream");
      expect(await provisioner.requests()).toEqual([]);
    });
  });
});

describe("server.checkSlug", () => {
  test("a free slug is available", async () => {
    expect(await ok(server("checkSlug"), "customer", { params: { slug: "fresh-slug" } })).toEqual({
      available: true,
    });
    const [request] = await provisioner.requests();
    expect(request.path).toBe("/v1/slugs/fresh-slug");
  });

  test("a held slug is taken", async () => {
    expect(await ok(server("checkSlug"), "customer", { params: { slug: "alpha" } })).toEqual({
      available: false,
      reason: "taken",
    });
  });

  test("an invalid slug is answered locally", async () => {
    expect(await ok(server("checkSlug"), "customer", { params: { slug: "Bad Slug" } })).toEqual({
      available: false,
      reason: "invalid",
    });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("no slug is InvalidRequest, and nothing is sent", async () => {
    await fails(server("checkSlug"), "customer", "InvalidRequest");
    await fails(server("checkSlug"), "customer", "InvalidRequest", { params: { slug: "" } });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("a reserved slug is answered locally", async () => {
    expect(await ok(server("checkSlug"), "customer", { params: { slug: "www" } })).toEqual({
      available: false,
      reason: "reserved",
    });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("a 5xx is Upstream", async () => {
    await provisioner.script("GET", "/v1/slugs/fresh-slug", 500, { error: "Internal", message: "SENTINEL-456" });
    const reply = await fails(server("checkSlug"), "customer", "Upstream", {
      params: { slug: "fresh-slug" },
    });
    expect(reply.text).not.toContain("SENTINEL-456");
  });
});

describe("server.listInstances", () => {
  test("lists the caller's own instances, with state derived and internals left out", async () => {
    const out = await ok(server("listInstances"), "customer");
    expect(out.instances).toEqual([
      {
        id: RUNNING_ID,
        slug: "alpha",
        url: "https://alpha.happyview.app",
        plan: "small",
        role: "owner",
        roles: ALL_ROLES,
        ownerDid: s.accounts.customer.did,
        version: "3.0.0-alpha.3",
        state: "running",
        createdAt: "2026-10-01T12:00:00Z",
      },
      {
        id: PROVISIONING_ID,
        slug: "beta",
        url: "https://beta.happyview.app",
        plan: "small",
        role: "owner",
        roles: ALL_ROLES,
        ownerDid: s.accounts.customer.did,
        version: "3.0.0-alpha.3",
        state: "provisioning",
        createdAt: "2026-10-01T12:00:00Z",
        operation: { id: CREATE_OP_ID, kind: "create", status: "pending", step: "pull_image" },
      },
    ]);
    const seen = keys(out);
    for (const field of [...INTERNAL, "owner_did"]) expect(seen.has(field)).toBe(false);
  });

  test("always asks for the caller's own, with mine", async () => {
    await ok(server("listInstances"), "customer");
    const [request] = await provisioner.requests();
    expect(request.path).toBe("/v1/tenants");
    expect(request.query).toEqual({ mine: "true" });
  });

  test("lists a group's project for a member who can only read it", async () => {
    await provisioner.state({
      tenants: [tenant(GROUP_PROJECT_ID, "acme-app", GROUP)],
      groups: { [GROUP]: { [s.accounts.customer.did]: ["member"] } },
      operations: [],
    });
    const out = await ok(server("listInstances"), "customer");
    expect(out.instances).toEqual([
      expect.objectContaining({ id: GROUP_PROJECT_ID, role: "member", roles: ["member"], ownerDid: GROUP }),
    ]);
    await fails(server("startInstance"), "customer", "InsufficientRole", {
      input: { id: GROUP_PROJECT_ID, idempotencyKey: crypto.randomUUID() },
    });
  });

  test("drops a row without the caller's standing, whatever the provisioner sent", async () => {
    await provisioner.script("GET", "/v1/tenants", 200, {
      tenants: [{ ...tenant(SOMEONE_ELSES_ID, "gamma", "did:plc:someoneelseentirely"), role: "staff", grant: { roles: [], staff: true } }],
    });
    expect(await ok(server("listInstances"), "customer")).toEqual({ instances: [] });
  });

  test("no instances is an empty array, not an object", async () => {
    await provisioner.state({ tenants: [], operations: [] });
    expect(await ok(server("listInstances"), "customer")).toEqual({ instances: [] });
  });
});

describe("server.getInstance", () => {
  test("returns the caller's instance", async () => {
    const out = await ok(server("getInstance"), "customer", { params: { id: PROVISIONING_ID } });
    expect(out).toEqual({
      instance: {
        id: PROVISIONING_ID,
        slug: "beta",
        url: "https://beta.happyview.app",
        plan: "small",
        role: "owner",
        roles: ALL_ROLES,
        ownerDid: s.accounts.customer.did,
        version: "3.0.0-alpha.3",
        state: "provisioning",
        createdAt: "2026-10-01T12:00:00Z",
        // The full operation, as GET /v1/tenants/:id sends it, mapped down.
        operation: { id: CREATE_OP_ID, kind: "create", status: "pending", step: "pull_image" },
      },
    });
    const seen = keys(out);
    for (const field of [...INTERNAL, "owner_did", "requested_by", "params", "steps"]) {
      expect(seen.has(field)).toBe(false);
    }
  });

  test("a non-UUID id is InvalidRequest, and nothing is sent", async () => {
    await fails(server("getInstance"), "customer", "InvalidRequest", { params: { id: "../plans" } });
    await fails(server("getInstance"), "customer", "InvalidRequest", { params: { id: "alpha" } });
    await fails(server("getInstance"), "customer", "InvalidRequest");
    expect(await provisioner.requests()).toEqual([]);
  });

  test("someone else's instance, or none at all, is NotFound", async () => {
    await fails(server("getInstance"), "customer", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
    await fails(server("getInstance"), "customer", "NotFound", {
      params: { id: "66666666-6666-4666-8666-666666666666" },
    });
  });
});

describe("deleted instances", () => {
  test("are not listed", async () => {
    const out = await ok(server("listInstances"), "customer");
    expect(out.instances.map((i: { id: string }) => i.id)).not.toContain(DELETED_ID);
  });

  test("are NotFound by id, though the provisioner still returns them", async () => {
    const reply = await fails(server("getInstance"), "customer", "NotFound", {
      params: { id: DELETED_ID },
    });
    // The same words as any other missing instance.
    expect(reply.body.message).toBe("instance not found");
    const [request] = await provisioner.requests();
    expect(request.path).toBe(`/v1/tenants/${DELETED_ID}`);
  });
});

describe("staff using the customer endpoints see only their own", () => {
  beforeEach(async () => {
    await putMember(s.accounts.happyproto, s.client.key, s.spaces.customers, s.accounts.staff.did);
  });
  afterEach(async () => {
    await removeMember(s.accounts.happyproto, s.client.key, s.spaces.customers, s.accounts.staff.did);
  });

  test("listInstances asks for and returns only the caller's", async () => {
    const out = await ok(server("listInstances"), "staff");
    expect(out.instances.map((i: { id: string }) => i.id)).toEqual([STAFF_OWN_ID]);
    const [request] = await provisioner.requests();
    expect(request.query).toEqual({ mine: "true" });
  });

  test("getInstance refuses another owner's instance even though the provisioner returned it", async () => {
    await fails(server("getInstance"), "staff", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
    // The provisioner did answer: staff may read any tenant there.
    const [request] = await provisioner.requests();
    expect(request.path).toBe(`/v1/tenants/${SOMEONE_ELSES_ID}`);
    expect(await ok(server("getInstance"), "staff", { params: { id: STAFF_OWN_ID } })).toMatchObject({
      instance: { id: STAFF_OWN_ID },
    });
  });
});

describe("server.getUsage", () => {
  const usagePath = `/v1/tenants/${RUNNING_ID}/usage`;

  test("reads the caller's own instance's usage, in the shared shape", async () => {
    await provisioner.script("GET", usagePath, 200, {
      tenant: RUNNING_ID,
      grain: "day",
      rows: [
        {
          day: "2026-10-26",
          running_seconds: 86400,
          cpu_usec: 1,
          mem_byte_seconds: 2,
          mem_peak_bytes: 3,
          egress_bytes: 4,
          ingress_bytes: 5,
          disk_avg_bytes: 8,
          disk_peak_bytes: null,
          seats: 2,
          api_clients: null,
          partial: true,
          extra: "never passed on",
        },
      ],
      gaps: [{ hour: "2026-10-26T03:00:00Z", reason: "agent_unreachable" }],
    });
    const out = await ok(server("getUsage"), "customer", {
      params: { id: RUNNING_ID, grain: "day", from: "2026-10-01T00:00:00Z", to: "2026-10-31T00:00:00Z" },
    });
    expect(out).toEqual({
      tenant: RUNNING_ID,
      grain: "day",
      rows: [
        {
          day: "2026-10-26",
          runningSeconds: 86400,
          cpuUsec: 1,
          memByteSeconds: 2,
          memPeakBytes: 3,
          egressBytes: 4,
          ingressBytes: 5,
          diskAvgBytes: 8,
          seats: 2,
          partial: true,
        },
      ],
      gaps: [{ hour: "2026-10-26T03:00:00Z", reason: "agent_unreachable" }],
    });
    const sent = (await provisioner.requests()).filter((r) => r.path === usagePath);
    expect(sent).toHaveLength(1);
    expect(sent[0].query).toEqual({ grain: "day", from: "2026-10-01T00:00:00Z", to: "2026-10-31T00:00:00Z" });
    expect(sent[0].headers["x-actor-did"]).toBe(s.accounts.customer.did);
  });

  test("someone else's instance is NotFound, and their usage is never read", async () => {
    await fails(server("getUsage"), "customer", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
    const reads = (await provisioner.requests()).filter((r) => r.path.endsWith("/usage"));
    expect(reads).toEqual([]);
  });

  test("a bad id or range is InvalidRequest", async () => {
    await fails(server("getUsage"), "customer", "InvalidRequest", { params: { id: "../plans" } });
    await fails(server("getUsage"), "customer", "InvalidRequest", { params: { id: RUNNING_ID, grain: "week" } });
  });

  test("is Forbidden to non-customers", async () => {
    await fails(server("getUsage"), "outsider", "Forbidden", { params: { id: RUNNING_ID } });
  });
});

describe("server.getRecordsUsage", () => {
  const path = `/v1/tenants/${RUNNING_ID}/records-usage`;

  test("reads the caller's own instance's period, in the lexicon's shape", async () => {
    await provisioner.script("GET", path, 200, {
      period: { start: "2026-12-01", end: "2027-01-01" },
      tier: "starter",
      included: { live: 2000000, backfill: 20000000 },
      totals: { live_actual: 50, live_billable: 40, backfill: 15, store_pass: 5, retry: 1, unknown: 0 },
      overage: { live: 0, backfill: 0 },
      overage_usd: { live: 1.234, backfill: 0 },
      capped_days: ["2026-12-01"],
      projected_month_end: null,
      days: [
        {
          day: "2026-12-01", live: 50, backfill: 15, store_pass: 5, retry: 1, unknown: 0,
          billable_live: 40, capped: true, gap: false, extra: "never passed on",
        },
      ],
      source: "tenant_ingest",
    });
    const out = await ok(server("getRecordsUsage"), "customer", { params: { id: RUNNING_ID } });
    expect(out).toEqual({
      period: { start: "2026-12-01", end: "2027-01-01" },
      tier: "starter",
      included: { live: 2000000, backfill: 20000000 },
      totals: { liveActual: 50, liveBillable: 40, backfill: 15, storePass: 5, retry: 1, unknown: 0 },
      overage: { live: 0, backfill: 0 },
      overageCents: { live: 123, backfill: 0 },
      cappedDays: ["2026-12-01"],
      days: [
        { day: "2026-12-01", live: 50, backfill: 15, storePass: 5, retry: 1, unknown: 0, billableLive: 40, capped: true, gap: false },
      ],
      source: "tenant_ingest",
    });
    const sent = (await provisioner.requests()).filter((r) => r.path === path);
    expect(sent).toHaveLength(1);
    expect(sent[0].query).toEqual({ period: "current" });
  });

  test("carries a card-free trial's cap", async () => {
    await provisioner.script("GET", path, 200, {
      period: { start: "2026-12-01", end: "2027-01-01" },
      tier: "hobby",
      included: { live: 100000, backfill: 1000000 },
      trial_cap: { live: 100000, backfill: 1000000 },
      totals: { live_actual: 150000, live_billable: 3333, backfill: 0, store_pass: 0, retry: 0, unknown: 0 },
      capped_days: [],
      days: [],
      source: "tenant_ingest",
    });
    const out = await ok(server("getRecordsUsage"), "customer", { params: { id: RUNNING_ID } });
    expect(out.trialCap).toEqual({ live: 100000, backfill: 1000000 });
    expect(out.totals.liveActual).toBe(150000);
  });

  test("a bad id is InvalidRequest", async () => {
    await fails(server("getRecordsUsage"), "customer", "InvalidRequest", { params: { id: "../plans" } });
  });

  test("someone else's instance is NotFound, and its records are never read", async () => {
    await fails(server("getRecordsUsage"), "customer", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
    const reads = (await provisioner.requests()).filter((r) => r.path.endsWith("/records-usage"));
    expect(reads).toEqual([]);
  });

  test("is Forbidden to non-customers", async () => {
    await fails(server("getRecordsUsage"), "outsider", "Forbidden", { params: { id: RUNNING_ID } });
  });

  describe("for staff who are customers too", () => {
    beforeEach(async () => {
      await putMember(s.accounts.happyproto, s.client.key, s.spaces.customers, s.accounts.staff.did);
    });
    afterEach(async () => {
      await removeMember(s.accounts.happyproto, s.client.key, s.spaces.customers, s.accounts.staff.did);
    });

    test("only their own instances, though the provisioner would answer for any", async () => {
      await fails(server("getRecordsUsage"), "staff", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
      const reads = (await provisioner.requests()).filter((r) => r.path.endsWith("/records-usage"));
      expect(reads).toEqual([]);
    });
  });
});

describe("server.getStorage", () => {
  const path = `/v1/tenants/${RUNNING_ID}/storage`;

  test("reads the caller's own instance's storage, in the lexicon's shape", async () => {
    await provisioner.script("GET", path, 200, {
      included_gb: 5,
      limit: { mode: "custom", gb: 12 },
      max_gb: 250,
      used_bytes: 7516192768,
      used_at: "2027-03-04T10:00:00Z",
      price_usd_per_gb_second: "0.00000006",
      overage: {
        enabled: true,
        charged_from: "2027-02-01T00:00:00Z",
        period: { start: "2027-03-01T00:00:00Z", end: "2027-04-01T00:00:00Z" },
        gb_seconds: 1000000,
        billable_gb_seconds: 900000,
        cents: 5,
        charged_cents: 5,
        extra: "never passed on",
      },
    });
    const out = await ok(server("getStorage"), "customer", { params: { id: RUNNING_ID } });
    expect(out).toEqual({
      includedGb: 5,
      limit: { mode: "custom", gb: 12 },
      maxGb: 250,
      usedBytes: 7516192768,
      usedAt: "2027-03-04T10:00:00Z",
      pricePerGbSecondUsd: "0.00000006",
      overage: {
        enabled: true,
        chargedFrom: "2027-02-01T00:00:00Z",
        period: { start: "2027-03-01T00:00:00Z", end: "2027-04-01T00:00:00Z" },
        gbSeconds: 1000000,
        billableGbSeconds: 900000,
        cents: 5,
        chargedCents: 5,
      },
    });
  });

  test("someone else's instance is NotFound, and its storage is never read", async () => {
    await fails(server("getStorage"), "customer", "NotFound", { params: { id: SOMEONE_ELSES_ID } });
    const reads = (await provisioner.requests()).filter((r) => r.path.endsWith("/storage"));
    expect(reads).toEqual([]);
  });

  test("is Forbidden to non-customers", async () => {
    await fails(server("getStorage"), "outsider", "Forbidden", { params: { id: RUNNING_ID } });
  });
});

describe("server.getAccountRecordsUsage", () => {
  test("reads the caller's instances' totals, as the caller", async () => {
    await provisioner.script("GET", "/v1/account/records-usage", 200, {
      period: { start: "2026-12-01", end: "2027-01-01" },
      totals: { live_actual: 30, live_billable: 30, backfill: 0, store_pass: 0, retry: 0, unknown: 0 },
      overage: { live: 0, backfill: 0 },
      overage_usd: { live: 0, backfill: 0 },
      instances: [
        {
          id: RUNNING_ID, slug: "running", tier: "pro", included: { live: 25000000, backfill: 250000000 },
          totals: { live_actual: 30, live_billable: 30, backfill: 0, store_pass: 0, retry: 0, unknown: 0 },
          overage: { live: 0, backfill: 0 }, overage_usd: { live: 0, backfill: 0 },
          projected_month_end: { live: 900, backfill: 0 }, gap_days: 2,
        },
      ],
      source: "tenant_ingest",
    });
    const out = await ok(server("getAccountRecordsUsage"), "customer");
    expect(out.totals.liveActual).toBe(30);
    expect(out.instances).toEqual([
      {
        id: RUNNING_ID, slug: "running", tier: "pro", included: { live: 25000000, backfill: 250000000 },
        totals: { liveActual: 30, liveBillable: 30, backfill: 0, storePass: 0, retry: 0, unknown: 0 },
        overage: { live: 0, backfill: 0 }, overageCents: { live: 0, backfill: 0 },
        projectedMonthEnd: { live: 900, backfill: 0 }, gapDays: 2,
      },
    ]);
    const [request] = (await provisioner.requests()).filter((r) => r.path === "/v1/account/records-usage");
    expect(request.headers["x-actor-did"]).toBe(s.accounts.customer.did);
  });

  test("is Forbidden to non-customers", async () => {
    await fails(server("getAccountRecordsUsage"), "outsider", "Forbidden");
  });
});

describe("actor.getAccount", () => {
  test("a customer gets their count from the provisioner", async () => {
    expect(await ok(GET_ACCOUNT, "customer")).toEqual({
      isCustomer: true,
      instanceCount: 2,
      deletedInstanceCount: 0,
      deletedInstances: [],
      suspended: false,
      trialPoolFull: false,
    });
    const [request] = await provisioner.requests();
    expect(request.path).toBe("/v1/account");
  });

  test("anyone else gets zeros, without a provisioner call", async () => {
    expect(await ok(GET_ACCOUNT, "outsider")).toEqual({ isCustomer: false, instanceCount: 0 });
    expect(await ok(GET_ACCOUNT, "staff")).toEqual({ isCustomer: false, instanceCount: 0 });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("anonymous callers are refused", async () => {
    await fails(GET_ACCOUNT, null, "AuthRequired");
  });

  test("a provisioner failure is Upstream", async () => {
    await provisioner.script("GET", "/v1/account", 502, { error: "Bad", message: "SENTINEL-789" });
    const reply = await fails(GET_ACCOUNT, "customer", "Upstream");
    expect(reply.text).not.toContain("SENTINEL-789");
  });
});

describe("actor.getTerms", () => {
  const GET_TERMS = "at.happyproto.actor.getTerms";

  test("a customer who hasn't accepted is told so, with the terms in force", async () => {
    expect(await ok(GET_TERMS, "customer")).toEqual({ termsVersion: TERMS.termsVersion, accepted: false, signedUp: false });
    const [request, ...rest] = await provisioner.requests();
    expect(rest).toEqual([]);
    expect(`${request.method} ${request.path}`).toBe("GET /v1/account");
    expect(request.headers["x-actor-did"]).toBe(s.accounts.customer.did);
  });

  test("an account that accepted, and staff who did, are told so", async () => {
    await provisioner.state({
      accountTerms: { [s.accounts.customer.did]: TERMS.termsVersion, [s.accounts.staff.did]: TERMS.termsVersion },
    });
    expect((await ok(GET_TERMS, "customer")).accepted).toBe(true);
    expect((await ok(GET_TERMS, "staff")).accepted).toBe(true);
  });

  test("older terms are not the ones in force", async () => {
    await provisioner.state({ accountTerms: { [s.accounts.customer.did]: "beta-2026-10" } });
    expect((await ok(GET_TERMS, "customer")).accepted).toBe(false);
  });

  test("during a terms change, an account on the previous terms is accepted and told what comes next", async () => {
    // Whole seconds, as the provisioner writes them.
    const until = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    await provisioner.state({
      accountTerms: { [s.accounts.customer.did]: "beta-2026-10", [s.accounts.staff.did]: TERMS.termsVersion },
      termsPrevious: { version: "beta-2026-10", until },
    });
    expect(await ok(GET_TERMS, "customer")).toEqual({
      termsVersion: TERMS.termsVersion,
      accepted: true,
      signedUp: false,
      acceptedVersion: "beta-2026-10",
      upcoming: { termsVersion: TERMS.termsVersion, effectiveAt: until },
    });
    // On the new terms already: nothing to announce.
    expect((await ok(GET_TERMS, "staff")).upcoming).toBeUndefined();
  });

  test("once the previous terms stop counting, the account must accept again", async () => {
    await provisioner.state({
      accountTerms: { [s.accounts.customer.did]: "beta-2026-10" },
      termsPrevious: { version: "beta-2026-10", until: new Date(Date.now() - 1000).toISOString() },
    });
    const out = await ok(GET_TERMS, "customer");
    expect(out.accepted).toBe(false);
    expect(out.upcoming).toBeUndefined();
  });

  test("the account's latest acceptance is passed on, whichever version it was", async () => {
    await provisioner.state({
      accountTerms: { [s.accounts.customer.did]: "beta-2026-10" },
      accountTermsAt: { [s.accounts.customer.did]: "2026-10-02T15:04:05Z" },
    });
    expect(await ok(GET_TERMS, "customer")).toEqual({
      termsVersion: TERMS.termsVersion,
      accepted: false,
      signedUp: false,
      acceptedVersion: "beta-2026-10",
      acceptedAt: "2026-10-02T15:04:05Z",
    });
  });

  test("a malformed acceptance version or time is never passed on", async () => {
    const did = s.accounts.customer.did;
    for (const version of ["", 12, null]) {
      await provisioner.state({ accountTerms: { [did]: version as string }, accountTermsAt: { [did]: "2026-10-02T15:04:05Z" } });
      const out = await ok(GET_TERMS, "customer");
      expect([version, "acceptedVersion" in out, out.acceptedAt]).toEqual([version, false, "2026-10-02T15:04:05Z"]);
    }
    for (const at of ["2026-10-02T15:04:05.000Z", "2026-10-02T10:04:05-05:00", "yesterday", "", 12]) {
      await provisioner.state({ accountTerms: { [did]: "beta-2026-10" }, accountTermsAt: { [did]: at } });
      const out = await ok(GET_TERMS, "customer");
      expect([at, out.acceptedVersion, "acceptedAt" in out]).toEqual([at, "beta-2026-10", false]);
    }
  });

  test("a malformed terms_upcoming is never passed on", async () => {
    const bad: unknown[] = [
      null,
      "2026-12-12T06:00:00Z",
      { terms_version: "beta-2026-12" },
      { effective_at: "2026-12-12T06:00:00Z" },
      { terms_version: "", effective_at: "2026-12-12T06:00:00Z" },
      { terms_version: 12, effective_at: "2026-12-12T06:00:00Z" },
      { terms_version: "beta-2026-12", effective_at: "" },
      { terms_version: "beta-2026-12", effective_at: "soon" },
      { terms_version: "beta-2026-12", effective_at: "2026-12-12T06:00:00.000Z" },
      { terms_version: "beta-2026-12", effective_at: "2026-12-12T00:00:00-06:00" },
    ];
    for (const raw of bad) {
      await provisioner.state({
        accountTerms: { [s.accounts.customer.did]: TERMS.termsVersion },
        termsUpcomingRaw: { [s.accounts.customer.did]: raw },
      });
      const out = await ok(GET_TERMS, "customer");
      expect([raw, out.upcoming]).toEqual([raw, undefined]);
      expect(out.accepted).toBe(true);
    }
  });

  test("anyone neither customer, project member nor staff is refused, with only their teams asked about", async () => {
    await fails(GET_TERMS, "outsider", "Forbidden");
    await fails(GET_TERMS, null, "AuthRequired");
    expect(await beyondTeams()).toEqual([]);
  });

  test("a provisioner without the terms fields, or failing, is Upstream", async () => {
    await provisioner.script("GET", "/v1/account", 200, { instance_count: 0 });
    await fails(GET_TERMS, "customer", "Upstream");
    await provisioner.script("GET", "/v1/account", 502, { error: "Bad", message: "SENTINEL-790" });
    const reply = await fails(GET_TERMS, "customer", "Upstream");
    expect(reply.text).not.toContain("SENTINEL-790");
  });
});

test("every request reaching the provisioner carries the caller and the token", async () => {
  await ok(server("listPlans"), "customer");
  await ok(server("checkSlug"), "customer", { params: { slug: "fresh-slug" } });
  await ok(server("listInstances"), "customer");
  await ok(server("getInstance"), "customer", { params: { id: RUNNING_ID } });
  await ok(GET_ACCOUNT, "customer");

  const requests = await provisioner.requests();
  expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
    "GET /v1/plans",
    "GET /v1/slugs/fresh-slug",
    "GET /v1/tenants",
    "GET /v1/tenants",
    `GET /v1/tenants/${RUNNING_ID}`,
    "GET /v1/account",
  ]);
  for (const r of requests) {
    expect(r.headers["x-actor-did"]).toBe(s.accounts.customer.did);
    expect(r.headers.authorization).toBe(`Bearer ${PROVISIONER_TOKEN}`);
    // Reads are never idempotent writes.
    expect(r.headers["idempotency-key"]).toBeUndefined();
  }
});
