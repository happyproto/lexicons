/**
 * Project members (HAP-746) on a real HappyView v3, against the fake
 * provisioner: someone the customer gate refuses, but who is on an
 * instance's team, may list and open those instances and nothing else.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { provisioner, TERMS } from "./fakes";
import { stack, type Stack } from "./setup";
import { fails, ok } from "./xrpc";

const server = (name: string) => `at.happyproto.server.${name}`;

const TEAM_ID = "a1111111-1111-4111-8111-111111111111";
const OTHER_ID = "a2222222-2222-4222-8222-222222222222";
const OWN_ID = "a3333333-3333-4333-8333-333333333333";
const GONE_ID = "a4444444-4444-4444-8444-444444444444";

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

let s: Stack;
beforeAll(async () => {
  s = await stack();
}, 180_000);

/** `outsider` is on TEAM_ID's team; the customer owns it and is on OTHER_ID's. */
async function seed(outsiderTeams = [TEAM_ID, GONE_ID]) {
  const { customer, outsider } = s.accounts;
  await provisioner.reset();
  await provisioner.state({
    instanceLimit: 3,
    tenants: [
      tenant(TEAM_ID, "team", customer.did, { members: outsiderTeams.includes(TEAM_ID) ? [outsider.did] : [] }),
      tenant(OTHER_ID, "other", "did:plc:someoneelseentirely", { members: [customer.did] }),
      tenant(OWN_ID, "outsiders-own", outsider.did),
      tenant(GONE_ID, "gone", customer.did, {
        members: [outsider.did],
        desired_state: "stopped",
        deleted_at: "2026-10-02T09:00:00Z",
      }),
    ],
  });
}

beforeEach(() => seed());

describe("actor.getProfile's projectAccess", () => {
  test("full for a customer, without asking the provisioner", async () => {
    const out = await ok("at.happyproto.actor.getProfile", "customer");
    expect(out).toMatchObject({ isCustomer: true, projectAccess: "full" });
    expect(await provisioner.requests()).toEqual([]);
  });

  test("membersOnly for someone on a team, none once they're off it", async () => {
    expect(await ok("at.happyproto.actor.getProfile", "outsider")).toMatchObject({
      isCustomer: false,
      projectAccess: "membersOnly",
    });
    await seed([]);
    expect(await ok("at.happyproto.actor.getProfile", "outsider")).toMatchObject({
      isCustomer: false,
      projectAccess: "none",
    });
  });

  test("absent when the teams can't be read", async () => {
    await provisioner.script("GET", "/v1/tenants", 500, {});
    const out = await ok("at.happyproto.actor.getProfile", "outsider");
    expect(out.isCustomer).toBe(false);
    expect(out).not.toHaveProperty("projectAccess");
  });
});

describe("a project member", () => {
  test("lists only the instances whose team they're on, as a member", async () => {
    const out = await ok(server("listInstances"), "outsider");
    expect(out.instances.map((i: any) => [i.id, i.role])).toEqual([[TEAM_ID, "member"]]);
  });

  test("opens them, and their deployments", async () => {
    const out = await ok(server("getInstance"), "outsider", { params: { id: TEAM_ID } });
    expect(out.instance).toMatchObject({ id: TEAM_ID, role: "member" });
    expect(out.instance).not.toHaveProperty("ownerDid");
    await ok(server("listDeployments"), "outsider", { params: { id: TEAM_ID } });
  });

  test("can't open another instance, a deleted one, or their own", async () => {
    for (const id of [OTHER_ID, GONE_ID, OWN_ID]) {
      await fails(server("getInstance"), "outsider", "NotFound", { params: { id } });
    }
  });

  test("can't create, start a Checkout, or change an instance", async () => {
    const before = (await provisioner.requests()).length;
    await fails(server("createInstance"), "outsider", "InviteRequired", {
      input: { slug: "fresh-one", plan: "small", idempotencyKey: crypto.randomUUID() },
    });
    await fails("at.happyproto.billing.createCheckout", "outsider", "InviteRequired", {
      input: { idempotencyKey: crypto.randomUUID() },
    });
    await fails(server("stopInstance"), "outsider", "Forbidden", {
      input: { id: TEAM_ID, idempotencyKey: crypto.randomUUID() },
    });
    const sent = (await provisioner.requests()).slice(before);
    expect(sent.filter((r) => r.method !== "GET")).toEqual([]);
  });

  test("reads and accepts the terms", async () => {
    expect(await ok("at.happyproto.actor.getTerms", "outsider")).toMatchObject({ accepted: false });
    expect(
      (await ok("at.happyproto.actor.acceptTerms", "outsider", { input: { ...TERMS, idempotencyKey: crypto.randomUUID() } }))
        .accepted,
    ).toBe(true);
    const sent = (await provisioner.requests()).filter((r) => r.method === "POST");
    expect(sent.map((r) => r.path)).toEqual(["/v1/account/terms"]);
  });

  test("loses the instance at the next request once off its team", async () => {
    await ok(server("getInstance"), "outsider", { params: { id: TEAM_ID } });
    await seed([GONE_ID]);
    await fails(server("listInstances"), "outsider", "Forbidden");
    await fails(server("getInstance"), "outsider", "Forbidden", { params: { id: TEAM_ID } });
  });
});

describe("a customer on someone else's team", () => {
  test("lists their own instances, then the team's", async () => {
    const out = await ok(server("listInstances"), "customer");
    expect(out.instances.map((i: any) => [i.id, i.role])).toEqual([
      [TEAM_ID, "owner"],
      [OTHER_ID, "member"],
    ]);
  });

  test("tells the provisioner they have full access when creating", async () => {
    await ok(server("createInstance"), "customer", {
      input: { slug: "fresh-one", plan: "small", idempotencyKey: crypto.randomUUID(), terms: TERMS },
    });
    const [create] = (await provisioner.requests()).filter((r) => r.method === "POST" && r.path === "/v1/tenants");
    expect(create.headers["x-actor-access"]).toBe("full");
  });
});

describe("someone on no team", () => {
  test("is refused as before", async () => {
    await seed([]);
    await fails(server("listInstances"), "outsider", "Forbidden");
    await fails(server("createInstance"), "outsider", "Forbidden", {
      input: { slug: "fresh-one", plan: "small", idempotencyKey: crypto.randomUUID() },
    });
  });
});

describe("server.setInstanceMembers", () => {
  const report = (id: string, dids: string[]) => ({ input: { id, dids, idempotencyKey: crypto.randomUUID() } });

  test("the owner's report makes and unmakes members", async () => {
    const { outsider } = s.accounts;
    await seed([]);
    await fails(server("getInstance"), "outsider", "Forbidden", { params: { id: TEAM_ID } });
    expect(await ok(server("setInstanceMembers"), "customer", report(TEAM_ID, [outsider.did]))).toEqual({
      added: 1,
      removed: 0,
    });
    await ok(server("getInstance"), "outsider", { params: { id: TEAM_ID } });
    expect(await ok(server("setInstanceMembers"), "customer", report(TEAM_ID, []))).toEqual({
      added: 0,
      removed: 1,
    });
    await fails(server("getInstance"), "outsider", "Forbidden", { params: { id: TEAM_ID } });
  });

  test("only the owner reports, for a live instance", async () => {
    const { outsider } = s.accounts;
    await fails(server("setInstanceMembers"), "outsider", "Forbidden", report(TEAM_ID, [outsider.did]));
    await fails(server("setInstanceMembers"), "customer", "NotFound", report(OTHER_ID, [outsider.did]));
    await fails(server("setInstanceMembers"), "customer", "NotFound", report(GONE_ID, [outsider.did]));
    const writes = (await provisioner.requests()).filter((r) => r.method === "PUT");
    expect(writes).toEqual([]);
  });

  test("refuses anything but DIDs", async () => {
    await fails(server("setInstanceMembers"), "customer", "InvalidRequest", report(TEAM_ID, ["bob"]));
    const many = Array.from({ length: 501 }, (_, i) => `did:plc:m${i}`);
    await fails(server("setInstanceMembers"), "customer", "InvalidRequest", report(TEAM_ID, many));
  });
});
