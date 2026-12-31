/**
 * Groups (HAP-705): the at.happyproto.group.* scripts, and the instance
 * scripts that read the caller's standing from the provisioner instead of
 * comparing owner_did. Generated from source as `bun run gen` does and run
 * under Lua 5.4 against stub modules.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { expand, parseDirective, parsePrelude, render } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);
const it = skipLua ? test.skip : test;

const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
async function generated(source: string): Promise<string> {
  const text = await readFile(source, "utf8");
  const blocks = expand(parseDirective(text, source), [...prelude.keys()]);
  return render(source, blocks.map((name) => prelude.get(name)!), text);
}
const SCRIPTS: Record<string, string> = {};
for (const name of [
  "group/list",
  "group/discover",
  "group/getAvatar",
  "group/listInvites",
  "group/acceptInvite",
  "group/acceptMove",
  "group/declineMove",
  "server/cancelMove",
  "group/get",
  "group/grant",
  "group/confirmGrant",
  "group/check",
  "group/request",
  "group/create",
  "group/disconnect",
  "server/listInstances",
  "server/getInstance",
  "server/startInstance",
  "server/createInstance",
  "server/moveInstance",
  "billing/replaceCard",
  "billing/createPortalSession",
  "group/getBilling",
  "admin/getServiceAccount",
]) {
  SCRIPTS[name] = await generated(`src/at/happyproto/${name}.lua`);
}

const HP = "did:plc:hp";
const CUSTOMERS = `at://${HP}/space/at.happyproto.customers/main`;
const ADMINS = `at://${HP}/space/at.happyproto.admin/main`;
const KEY = "4f0c2e3a-1b2c-4d5e-8f90-123456789abc";
const ID = "11111111-1111-4111-8111-111111111111";
const GONE = "22222222-2222-4222-8222-222222222222";
const GROUP = "did:plc:group";
const TERMS = `{ termsVersion = "2026-12", textVersion = "1", text = "The terms." }`;
const ENV = `{ HAPPYPROTO_DID = "${HP}", PROVISIONER_URL = "http://provisioner:8080/", PROVISIONER_TOKEN = "tok" }`;

/**
 * Run `script` as Alice with `input` (a Lua table literal). `replies` maps
 * an optional method and a URL suffix to `{status, body}`, body a Lua table
 * literal the stub JSON decoder hands back; anything unmatched is a 500.
 */
function run(
  script: string,
  input: string,
  replies: Record<string, { status: number; body: string }> = {},
  setup = "",
): { out: any; calls: any[] } {
  if (!lua) throw new Error("no lua on PATH, so the group scripts were never executed.");
  const entries = Object.entries(replies);
  const decoded = entries.map(([, r], i) => `__decoded['{"r":${i}}'] = ${r.body}`);
  const routes = entries
    .map(([route, r], i) => {
      const [, method, suffix] = route.match(/^(?:(get|post|patch|delete) )?(.*)$/)!;
      const when = method ? `method == "${method}" and ` : "";
      return `if ${when}url:sub(-${suffix.length}) == "${suffix}" then return { status = ${r.status}, body = '{"r":${i}}', headers = {} } end`;
    })
    .join("\n  ");
  const source = [
    HARNESS,
    setup,
    SCRIPTS[script],
    `__access = function(uri, did) return (uri == "${CUSTOMERS}" or uri == "${ADMINS}") and "read" or nil end`,
    ...decoded,
    `__reply = function(method, url, opts)\n  ${routes}\n  return { status = 500, body = "", headers = {} }\nend`,
    `local out = handle(${input}, { caller_did = "did:plc:alice", env = ${ENV} })`,
    `io.write(__encode({ out = out, calls = __calls }))`,
  ].join("\n\n");
  const result = Bun.spawnSync([lua, "-"], { stdin: new TextEncoder().encode(source) });
  if (result.exitCode !== 0) {
    throw new Error(`lua exited ${result.exitCode}:\n${new TextDecoder().decode(result.stderr)}`);
  }
  const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
  return { out: parsed.out, calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
}

const sent = (calls: any[]) =>
  calls.filter((c) => typeof c.url === "string").map((c) => `${c.fn} ${c.url.replace("http://provisioner:8080", "")}`);
const bodyOf = (call: any) => JSON.parse(call?.opts?.body ?? "null");
const posted = (calls: any[]) => calls.find((c) => c.fn === "post");

const tenant = (owner: string, role: string, roles: string) => `{
  tenant = { id = "${ID}", slug = "app", owner_did = "${owner}", plan_id = "small", happyview_version = "v",
    public_url = "https://app.hpy.at", created_at = "2026-12-01T00:00:00Z", desired_state = "running", observed_state = "running" },
  role = "${role}", grant = { roles = { ${roles} }, staff = false } }`;

describe("projects in groups", () => {
  it("a group's project lists for a read-only member, with their roles and the group", () => {
    const { out, calls } = run("server/listInstances", "{}", {
      "/v1/tenants?mine=true": {
        status: 200,
        body: `{ tenants = {
          { id = "${ID}", slug = "app", owner_did = "${GROUP}", plan_id = "small", desired_state = "running", observed_state = "running",
            role = "member", grant = { roles = { "member" }, staff = false } },
          { id = "x", slug = "theirs", owner_did = "did:plc:mallory", role = "staff", grant = { roles = {}, staff = true } },
          { id = "y", slug = "bare", owner_did = "did:plc:mallory" },
        } }`,
      },
      "/v1/tenants?member_did=did%3Aplc%3Aalice": { status: 200, body: "{ tenants = {} }" },
    });
    expect(sent(calls)).toContain("get /v1/tenants?mine=true");
    expect(out.instances.map((i: any) => i.slug)).toEqual(["app"]);
    expect(out.instances[0]).toMatchObject({ role: "member", roles: ["member"], ownerDid: GROUP });
  });

  it("getInstance gives a group admin owner, and the team no owner DID", () => {
    const admin = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin", "member"') },
    });
    expect(admin.out.instance).toMatchObject({ role: "owner", roles: ["admin", "member"], ownerDid: GROUP });
    const team = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", "") },
    });
    expect(team.out.instance.role).toBe("member");
    expect(team.out.instance.ownerDid).toBeUndefined();
    const staff = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "staff", "") },
    });
    expect(staff.out.error).toBe("NotFound");
  });

  it("getInstance shows a group member the move waiting on another group, and the team nothing", () => {
    const waiting = (roles: string) =>
      tenant(GROUP, "owner", roles).replace(
        / }$/,
        `, move = { to = "did:plc:other", requested_at = "2026-12-21T00:00:00Z", expires_at = "2027-01-04T00:00:00Z" } }`,
      );
    const admin = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: waiting('"admin", "member"') },
    });
    expect(admin.out.instance.move).toEqual({ to: "did:plc:other", requestedAt: "2026-12-21T00:00:00Z", expiresAt: "2027-01-04T00:00:00Z" });
    const team = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: waiting("").replace('role = "owner"', 'role = "member"') },
    });
    expect(team.out.instance.move).toBeUndefined();
  });

  it("a start needs deployer, and changes nothing without it", () => {
    const short = run("server/startInstance", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"billing", "member"') },
    });
    expect(short.out).toEqual({ error: "InsufficientRole", message: "This needs the deployer role in the project's group." });
    expect(posted(short.calls)).toBeUndefined();
    const ok = run("server/startInstance", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"deployer", "member"') },
      [`post /v1/tenants/${ID}/start`]: { status: 202, body: `{ operation = { id = "op", kind = "start", status = "pending" } }` },
    });
    expect(ok.out.jobId).toBeString();
  });

  it("passes the provisioner's group refusals through", () => {
    for (const code of ["GroupStale", "GroupUnreachable", "GroupDisconnected", "InsufficientRole"]) {
      const { out } = run("server/startInstance", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
        [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin"') },
        [`post /v1/tenants/${ID}/start`]: { status: 503, body: `{ error = "${code}", message = "said by the provisioner" }` },
      });
      expect(out).toEqual({ error: code, message: "said by the provisioner" });
    }
  });

  it("createInstance names the group, and passes GroupTermsRequired through", () => {
    const { out, calls } = run("server/createInstance", `{ slug = "my-app", plan = "small", group = "${GROUP}", idempotencyKey = "${KEY}" }`, {
      "/v1/tenants": { status: 403, body: `{ error = "GroupTermsRequired", message = "an admin has to accept the terms" }` },
    });
    expect(bodyOf(posted(calls))).toMatchObject({ owner_did: "did:plc:alice", group: GROUP });
    expect(out.error).toBe("GroupTermsRequired");
    const bad = run("server/createInstance", `{ slug = "my-app", plan = "small", group = "acme", idempotencyKey = "${KEY}" }`);
    expect(bad.out.error).toBe("InvalidRequest");
    expect(posted(bad.calls)).toBeUndefined();
  });
});

const card = (member: boolean, asked: boolean, roles: string) => `{
  did = "${GROUP}", handle = "acme.example", status = "connected", personal = false, host_kind = "external",
  join_policy = "approval", join_policy_warned = false, default_roles = {}, terms_accepted = true,
  roles = { ${roles} }, member = ${member}, asked = ${asked},
  members = { { did = "did:plc:alice", roles = { ${roles} }, confirmed = true } },
  projects = { { id = "${ID}", slug = "app", public_url = "https://app.hpy.at", observed_state = "running" } },
  move_requests = { { id = "${ID}", slug = "app", from = "did:plc:other", from_name = "Other",
    requested_by = "did:plc:bob", requested_at = "2026-12-16T00:00:00Z", expires_at = "2026-12-30T00:00:00Z" } },
  needs_billing = { { id = "${ID}", slug = "app", moved_at = "2026-12-16T00:00:00Z", subscribe_by = "2026-12-23T00:00:00Z" } },
  deleted_projects = { { id = "${GONE}", slug = "old-app", owner_did = "${GROUP}", deleted_at = "2026-12-17T00:00:00Z",
    purge_after = "2026-12-24T00:00:00Z" } } }`;
const G = encodeURIComponent(GROUP);

describe("group methods", () => {
  it("list maps the caller's groups and asks about the dids given", () => {
    const { out, calls } = run("group/list", `{ dids = "${GROUP},did:plc:other" }`, {
      [`/v1/groups?dids=${G},did%3Aplc%3Aother`]: {
        status: 200,
        body: `{ groups = { { did = "${GROUP}", handle = "acme.example", status = "connected", personal = false,
          roles = { "admin" }, projects = 2, move_requests = 1 } }, statuses = { ["${GROUP}"] = "connected" } }`,
      },
    });
    expect(sent(calls)).toContain(`get /v1/groups?dids=${G},did%3Aplc%3Aother`);
    expect(out).toEqual({
      groups: [
        {
          did: GROUP,
          handle: "acme.example",
          status: "connected",
          personal: false,
          roles: ["admin"],
          projects: 2,
          moveRequests: 1,
          needsBilling: 0,
        },
      ],
      statuses: [{ did: GROUP, status: "connected" }],
    });
    expect(run("group/list", `{ dids = "acme" }`).out.error).toBe("InvalidRequest");
  });

  it("get shows a member the roster and projects, and staff nothing", () => {
    const { out } = run("group/get", `{ did = "${GROUP}" }`, { [`/v1/groups/${G}`]: { status: 200, body: card(true, false, '"admin"') } });
    expect(out.group).toMatchObject({ did: GROUP, roles: ["admin"], termsAccepted: true });
    expect(out.group.members).toEqual([{ did: "did:plc:alice", roles: ["admin"], confirmed: true }]);
    expect(out.group.projects).toEqual([{ id: ID, slug: "app", url: "https://app.hpy.at", state: "running" }]);
    expect(out.group.moveRequests).toEqual([
      {
        id: ID,
        slug: "app",
        from: "did:plc:other",
        fromName: "Other",
        requestedBy: "did:plc:bob",
        requestedAt: "2026-12-16T00:00:00Z",
        expiresAt: "2026-12-30T00:00:00Z",
      },
    ]);
    expect(out.group.needsBilling).toEqual([
      { id: ID, slug: "app", movedAt: "2026-12-16T00:00:00Z", subscribeBy: "2026-12-23T00:00:00Z" },
    ]);
    expect(out.group.deletedProjects).toEqual([
      { id: GONE, slug: "old-app", deletedAt: "2026-12-17T00:00:00Z", purgeAfter: "2026-12-24T00:00:00Z" },
    ]);
    const staff = run("group/get", `{ did = "${GROUP}" }`, { [`/v1/groups/${G}`]: { status: 200, body: card(false, false, "") } });
    expect(staff.out.error).toBe("NotFound");
  });

  it("grant sends the terms and says what to write as the group", () => {
    const { out, calls } = run("group/grant", `{ did = "${GROUP}", terms = ${TERMS}, idempotencyKey = "${KEY}" }`, {
      [`post /v1/groups/${G}/grant`]: {
        status: 200,
        body: `{ status = "approving", service_did = "${HP}", roles = { "member" }, join_policy = "approval" }`,
      },
    });
    expect(bodyOf(posted(calls))).toEqual({ terms: { terms_version: "2026-12", text_version: "1", text: "The terms." } });
    expect(posted(calls).opts.headers["Idempotency-Key"]).toBe(KEY);
    expect(out).toEqual({ status: "approving", serviceDid: HP, roles: ["member"], joinPolicy: "approval" });
    const refused = run("group/grant", `{ did = "${GROUP}", terms = ${TERMS}, idempotencyKey = "${KEY}" }`, {
      [`post /v1/groups/${G}/grant`]: { status: 502, body: `{ error = "GroupNotFound", message = "internal words" }` },
    });
    expect(refused.out).toEqual({ error: "GroupNotFound", message: "That isn't a group, or its host doesn't say where it lives." });
    expect(run("group/grant", `{ did = "${GROUP}", idempotencyKey = "${KEY}" }`).out.error).toBe("InvalidRequest");
  });

  it("confirmGrant and check act only on a group the caller can see", () => {
    for (const [script, route] of [["group/confirmGrant", "grant/confirm"], ["group/check", "check"]]) {
      const { out, calls } = run(script, `{ did = "${GROUP}", idempotencyKey = "${KEY}" }`, {
        [`get /v1/groups/${G}`]: { status: 200, body: card(false, true, "") },
        [`post /v1/groups/${G}/${route}`]: {
          status: 200,
          body: `{ status = "connected", warnings = { "open_join_policy" }, missing_roles = { "deployer" }, admin = true, members = 3 }`,
        },
      });
      expect(out).toEqual({ status: "connected", warnings: ["open_join_policy"], missingRoles: ["deployer"] });
      expect(sent(calls)).toContain(`post /v1/groups/${G}/${route}`);
      const hidden = run(script, `{ did = "${GROUP}", idempotencyKey = "${KEY}" }`, {
        [`get /v1/groups/${G}`]: { status: 200, body: card(false, false, "") },
      });
      expect(hidden.out.error).toBe("NotFound");
      expect(posted(hidden.calls)).toBeUndefined();
    }
  });

  it("request sends the message", () => {
    const { out, calls } = run("group/request", `{ did = "${GROUP}", message = "please", idempotencyKey = "${KEY}" }`, {
      [`post /v1/groups/${G}/request`]: { status: 200, body: `{ status = "requested" }` },
    });
    expect(bodyOf(posted(calls))).toEqual({ message: "please" });
    expect(out).toEqual({ status: "requested" });
  });

  it("create makes a group, and HandleTaken is ours to word", () => {
    const { out, calls } = run("group/create", `{ handle = "acme", name = "Acme", terms = ${TERMS}, idempotencyKey = "${KEY}" }`, {
      "post /v1/groups": { status: 201, body: `{ did = "${GROUP}", handle = "acme.groups.hpy.camp", status = "connected", warnings = {}, missing_roles = {} }` },
    });
    expect(bodyOf(posted(calls))).toMatchObject({ handle: "acme", name: "Acme" });
    expect(out).toMatchObject({ did: GROUP, handle: "acme.groups.hpy.camp", status: "connected" });
    const taken = run("group/create", `{ handle = "acme", name = "Acme", terms = ${TERMS}, idempotencyKey = "${KEY}" }`, {
      "post /v1/groups": { status: 409, body: `{ error = "HandleTaken", message = "x" }` },
    });
    expect(taken.out).toEqual({ error: "HandleTaken", message: "That handle is taken." });
  });

  it("disconnect needs an admin, or whoever started connecting it", () => {
    const route = `post /v1/groups/${G}/disconnect`;
    const ok = run("group/disconnect", `{ did = "${GROUP}", confirm = "acme.example", idempotencyKey = "${KEY}" }`, {
      [`get /v1/groups/${G}`]: { status: 200, body: card(true, false, '"admin"') },
      [route]: { status: 200, body: `{ status = "disconnected", left = true }` },
    });
    expect(ok.out).toEqual({ status: "disconnected", left: true });
    expect(bodyOf(posted(ok.calls))).toEqual({ confirm: "acme.example" });
    const member = run("group/disconnect", `{ did = "${GROUP}", confirm = "acme.example", idempotencyKey = "${KEY}" }`, {
      [`get /v1/groups/${G}`]: { status: 200, body: card(true, false, '"deployer"') },
    });
    expect(member.out.error).toBe("InsufficientRole");
    expect(posted(member.calls)).toBeUndefined();
    const asker = run("group/disconnect", `{ did = "${GROUP}", confirm = "acme.example", idempotencyKey = "${KEY}" }`, {
      [`get /v1/groups/${G}`]: { status: 200, body: card(false, true, "") },
      [route]: { status: 200, body: `{ status = "disconnected" }` },
    });
    expect(asker.out).toEqual({ status: "disconnected", left: false });
  });
});

const OTHER = "did:plc:other";
const O = encodeURIComponent(OTHER);
const MOVE = `{ id = "${ID}", group = "${OTHER}", idempotencyKey = "${KEY}" }`;
const otherCard = (roles: string) => card(true, false, roles).replace(`did = "${GROUP}"`, `did = "${OTHER}"`);

describe("moves, cards, and a group's billing (HAP-704, HAP-706)", () => {
  it("get passes the name and a waiting request through", () => {
    const body = card(true, false, '"admin"').replace(
      "terms_accepted = true,",
      `terms_accepted = true, name = "Acme",
      request = { requested_by = "did:plc:bob", requested_at = "2026-12-16T00:00:00Z", message = "Please" },`,
    );
    const { out } = run("group/get", `{ did = "${GROUP}" }`, { [`/v1/groups/${G}`]: { status: 200, body } });
    expect(out.group.name).toBe("Acme");
    expect(out.group.request).toEqual({ requestedBy: "did:plc:bob", requestedAt: "2026-12-16T00:00:00Z", message: "Please" });
  });

  it("list passes the name, a waiting request, and the handle domain through", () => {
    const { out } = run("group/list", "{}", {
      "/v1/groups": {
        status: 200,
        body: `{ handle_domain = "groups.happyproto.at", groups = { { did = "${GROUP}", name = "Acme", status = "requested",
          personal = false, roles = { "admin" }, projects = 0,
          request = { requested_by = "did:plc:bob", requested_at = "2026-12-16T00:00:00Z" } } } }`,
      },
    });
    expect(out.handleDomain).toBe("groups.happyproto.at");
    expect(out.groups[0]).toMatchObject({ name: "Acme", request: { requestedBy: "did:plc:bob", requestedAt: "2026-12-16T00:00:00Z" } });
  });

  it("moveInstance moves for an admin of both, and otherwise asks the new group's admins", () => {
    const route = `post /v1/tenants/${ID}/group`;
    const ok = run("server/moveInstance", MOVE, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin", "member"') },
      [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"admin"') },
      [route]: { status: 200, body: `{ moved = true }` },
    });
    expect(ok.out).toEqual({ moved: true });
    expect(bodyOf(posted(ok.calls))).toEqual({ group: OTHER, ask: false });
    const asked = run("server/moveInstance", MOVE, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin"') },
      [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"member"') },
      [route]: {
        status: 200,
        body: `{ moved = false, move = { to = "${OTHER}", requested_at = "2026-12-16T00:00:00Z", expires_at = "2026-12-30T00:00:00Z" } }`,
      },
    });
    expect(asked.out).toEqual({
      moved: false,
      move: { to: OTHER, requestedAt: "2026-12-16T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z" },
    });
    expect(bodyOf(posted(asked.calls))).toEqual({ group: OTHER, ask: true });
    const notHere = run("server/moveInstance", MOVE, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"deployer"') },
    });
    expect(notHere.out.error).toBe("InsufficientRole");
    for (const other of [
      { status: 404, body: `{ error = "NotFound" }` },
      { status: 200, body: card(false, true, "").replace(`did = "${GROUP}"`, `did = "${OTHER}"`) },
    ]) {
      const outside = run("server/moveInstance", MOVE, {
        [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin"') },
        [`get /v1/groups/${O}`]: other,
      });
      expect(outside.out.error).toBe("NotFound");
      expect(posted(outside.calls)).toBeUndefined();
    }
    for (const code of ["SameGroup", "ProjectChanged", "TrialProject", "PastDue", "BillingClosed", "GroupDisconnected"]) {
      const { out } = run("server/moveInstance", MOVE, {
        [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin"') },
        [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"admin"') },
        [route]: { status: 409, body: `{ error = "${code}" }` },
      });
      expect(out.error).toBe(code);
    }
  });

  it("a group's admins accept or decline a move, and its project's admins withdraw it", () => {
    const answer = (verb: string) => `post /v1/groups/${O}/moves/${ID}/${verb}`;
    const args = `{ did = "${OTHER}", id = "${ID}", idempotencyKey = "${KEY}" }`;
    const accepted = run("group/acceptMove", args, {
      [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"admin"') },
      [answer("accept")]: { status: 200, body: `{ moved = true }` },
    });
    expect(accepted.out).toEqual({ moved: true });
    const billing = run("group/acceptMove", args, {
      [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"billing"') },
    });
    expect(billing.out.error).toBe("InsufficientRole");
    expect(posted(billing.calls)).toBeUndefined();
    for (const code of ["ProjectChanged", "TrialProject", "PastDue", "BillingClosed", "BillingUnavailable"]) {
      const { out } = run("group/acceptMove", args, {
        [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"admin"') },
        [answer("accept")]: { status: 409, body: `{ error = "${code}" }` },
      });
      expect(out.error).toBe(code);
    }
    const declined = run("group/declineMove", args, {
      [`get /v1/groups/${O}`]: { status: 200, body: otherCard('"admin"') },
      [answer("decline")]: { status: 200, body: `{}` },
    });
    expect(declined.out).toEqual({});
    const withdrawn = run("server/cancelMove", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "owner", '"admin"') },
      [`delete /v1/tenants/${ID}/group`]: { status: 200, body: `{}` },
    });
    expect(withdrawn.out).toEqual({});
  });

  it("replaceCard opens a Checkout, and words its own refusals", () => {
    const checkout = `{ url = "https://checkout.stripe.com/c/pay/cs_test_m", session_id = "cs_test_m", expires_at = "2026-12-20T00:00:00Z" }`;
    const replaced = run("billing/replaceCard", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"billing", "member"') },
      [`post /v1/billing/projects/${ID}/replace-card`]: { status: 200, body: checkout },
    });
    expect(replaced.out.sessionId).toBe("cs_test_m");
    const deployer = run("billing/replaceCard", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"deployer", "member"') },
    });
    expect(deployer.out.error).toBe("InsufficientRole");
    expect(posted(deployer.calls)).toBeUndefined();
    for (const code of ["ReplaceCardNotAvailable", "PeriodEnding"]) {
      const { out } = run("billing/replaceCard", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
        [`get /v1/tenants/${ID}`]: { status: 200, body: tenant(GROUP, "member", '"billing"') },
        [`post /v1/billing/projects/${ID}/replace-card`]: { status: 409, body: `{ error = "${code}" }` },
      });
      expect(out.error).toBe(code);
    }
  });

  it("the Portal opens for a group, never with a project too", () => {
    const { out, calls } = run("billing/createPortalSession", `{ group = "${GROUP}", idempotencyKey = "${KEY}" }`, {
      "post /v1/billing/portal": { status: 200, body: `{ url = "https://billing.stripe.com/p/session/x" }` },
    });
    expect(out.url).toBe("https://billing.stripe.com/p/session/x");
    expect(bodyOf(posted(calls))).toEqual({ group: GROUP });
    const both = run("billing/createPortalSession", `{ group = "${GROUP}", project = "${ID}", flow = "cancel", idempotencyKey = "${KEY}" }`);
    expect(both.out.error).toBe("InvalidRequest");
    expect(run("billing/createPortalSession", `{ group = "acme", idempotencyKey = "${KEY}" }`).out.error).toBe("InvalidRequest");
  });

  it("getBilling is for billing members and admins", () => {
    const reply = `{ projects = { { tenant_id = "${ID}", slug = "app", status = "active", plan = "pro",
      replace_card = { available = true }, recovery = { available = false } } } }`;
    for (const roles of ['"billing"', '"admin"']) {
      const { out } = run("group/getBilling", `{ did = "${GROUP}" }`, {
        [`get /v1/groups/${G}`]: { status: 200, body: card(true, false, roles) },
        [`get /v1/groups/${G}/billing`]: { status: 200, body: reply },
      });
      expect(out.projects).toEqual([
        { id: ID, slug: "app", status: "active", plan: "pro", cancelAtPeriodEnd: false, recoveryAvailable: false,
          replaceCardAvailable: true, comped: false, discounted: false },
      ]);
    }
    const deployer = run("group/getBilling", `{ did = "${GROUP}" }`, {
      [`get /v1/groups/${G}`]: { status: 200, body: card(true, false, '"deployer"') },
    });
    expect(deployer.out.error).toBe("InsufficientRole");
    expect(sent(deployer.calls)).not.toContain(`get /v1/groups/${G}/billing`);
  });

  it("getServiceAccount says whether minting tokens works, for staff", () => {
    const { out } = run("admin/getServiceAccount", "{}", {
      "/v1/admin/service-account": {
        status: 200,
        body: `{ did = "${HP}", status = "failing", healthy = false, ok_at = "2026-12-16T00:00:00Z", failing_since = "2026-12-16T01:00:00Z",
          last_error = "HappyProto's linked repo needs authorizing again" }`,
      },
    });
    expect(out).toEqual({
      did: HP,
      status: "failing",
      healthy: false,
      okAt: "2026-12-16T00:00:00Z",
      failingSince: "2026-12-16T01:00:00Z",
      lastError: "HappyProto's linked repo needs authorizing again",
    });
    const untried = run("admin/getServiceAccount", "{}", {
      "/v1/admin/service-account": { status: 200, body: `{ did = "${HP}", status = "untried", healthy = true }` },
    });
    expect(untried.out).toEqual({ did: HP, status: "untried", healthy: true });
  });

  it("list says when a group disconnected", () => {
    const { out } = run("group/list", "{}", {
      "/v1/groups": {
        status: 200,
        body: `{ groups = { { did = "${GROUP}", status = "disconnected", disconnected_at = "2026-12-16T00:00:00Z",
          personal = false, roles = { "admin" }, projects = 1 } } }`,
      },
    });
    expect(out.groups[0].disconnectedAt).toBe("2026-12-16T00:00:00Z");
  });
});

const KNOWN = "did:plc:known";
const NEW = "did:plc:new";
const DOWN = "did:plc:down";
const AVATAR = `{ ["$type"] = "blob", mimeType = "image/png", size = 1 }`;
const stub = (cards: string) => `
package.preload["happyview.groups"] = function()
  return {
    list_groups = function()
      __calls[#__calls + 1] = { fn = "list_groups" }
      return ${cards}
    end,
    resolve = function(did)
      __calls[#__calls + 1] = { fn = "resolve", did = did }
      return { did = did, handle = "new.example" }
    end,
  }
end`;
const resolved = (calls: any[]) => calls.filter((c) => c.fn === "resolve").map((c) => c.did);

describe("group.discover", () => {
  it("lists the caller's groups with their cards, handles and HappyProto's status", () => {
    const cards = `{
      { did = "${KNOWN}", display_name = "Known", description = "We do things", avatar = ${AVATAR}, join_policy = "open" },
      { did = "${NEW}", display_name = "New" },
      { did = "${DOWN}", unreachable = true },
    }`;
    const dids = [KNOWN, NEW, DOWN].map(encodeURIComponent).join(",");
    const { out, calls } = run(
      "group/discover",
      "{}",
      {
        [`/v1/groups?dids=${dids}`]: {
          status: 200,
          body: `{ groups = { { did = "${KNOWN}", handle = "known.example", status = "connected" } },
            statuses = { ["${KNOWN}"] = "connected" } }`,
        },
      },
      stub(cards),
    );
    expect(sent(calls)).toEqual([`get /v1/groups?dids=${dids}`]);
    expect(resolved(calls)).toEqual([NEW]);
    expect(out).toEqual({
      groups: [
        {
          did: KNOWN,
          handle: "known.example",
          displayName: "Known",
          description: "We do things",
          avatar: { $type: "blob", mimeType: "image/png", size: 1 },
          status: "connected",
        },
        { did: NEW, handle: "new.example", displayName: "New" },
        { did: DOWN, unreachable: true },
      ],
    });
  });

  it("asks about at most 50 groups", () => {
    const cards = `(function() local t = {} for i = 1, 60 do t[i] = { did = "did:plc:g" .. i } end return t end)()`;
    const dids = Array.from({ length: 50 }, (_, i) => encodeURIComponent(`did:plc:g${i + 1}`)).join(",");
    const { out, calls } = run(
      "group/discover",
      "{}",
      { [`/v1/groups?dids=${dids}`]: { status: 200, body: "{ groups = {}, statuses = {} }" } },
      stub(cards),
    );
    expect(sent(calls)).toEqual([`get /v1/groups?dids=${dids}`]);
    expect(out.groups).toHaveLength(50);
  });

  it("answers no groups without asking the provisioner", () => {
    const { out, calls } = run("group/discover", "{}", {}, stub("{}"));
    expect(sent(calls)).toEqual([]);
    expect(Object.keys(out.groups)).toEqual([]);
  });

  it("is GroupsUnavailable while the groups plugin isn't installed", () => {
    const { out, calls } = run("group/discover", "{}");
    expect(out.error).toBe("GroupsUnavailable");
    expect(sent(calls)).toEqual([]);
  });

  it("is DiscoveryFailed when the caller's PDS won't list their groups", () => {
    const { out, calls } = run("group/discover", "{}", {}, stub(`error("NOT_AUTHORIZED: scope")`));
    expect(out.error).toBe("DiscoveryFailed");
    expect(sent(calls)).toEqual([]);
  });

  it("passes the provisioner's refusals through", () => {
    const { out } = run(
      "group/discover",
      "{}",
      { [`/v1/groups?dids=${encodeURIComponent(KNOWN)}`]: { status: 503, body: `{ error = "GroupsUnavailable" }` } },
      stub(`{ { did = "${KNOWN}" } }`),
    );
    expect(out.error).toBe("GroupsUnavailable");
  });
});

const AVATAR_CID = "bafkreiavatar";
const avatarStub = ({
  member = "true",
  card = `{ did = "${GROUP}", avatar = { ["$type"] = "blob", ref = { ["$link"] = "${AVATAR_CID}" }, mimeType = "image/png", size = 4 } }`,
  avatar = `{ cid = "${AVATAR_CID}", mime_type = "image/png", size = 4, bytes = { ["$bytes"] = "iVBORw" } }`,
  held = "nil",
} = {}) => `
package.preload["happyview.groups"] = function()
  return {
    is_member = function(group, did)
      __calls[#__calls + 1] = { fn = "is_member", group = group, did = did }
      return ${member}
    end,
    group = function(group)
      __calls[#__calls + 1] = { fn = "group", group = group }
      return ${card}
    end,
    avatar = function(group)
      __calls[#__calls + 1] = { fn = "avatar", group = group }
      return ${avatar}
    end,
  }
end
package.preload["happyview.blobs"] = function()
  return {
    stat = function(cid)
      __calls[#__calls + 1] = { fn = "stat", cid = cid }
      return ${held}
    end,
    put = function(bytes, mime_type)
      __calls[#__calls + 1] = { fn = "put", mime_type = mime_type }
      return "${AVATAR_CID}"
    end,
  }
end`;
const AVATAR_FNS = ["is_member", "group", "avatar", "stat", "put"];
const called = (calls: any[]) => calls.map((c) => c.fn).filter((fn) => AVATAR_FNS.includes(fn));
const AVATAR_REF = { $type: "blob", ref: { $link: AVATAR_CID }, mimeType: "image/png", size: 4 };

describe("group.getAvatar", () => {
  it("reads a member's group avatar as them and keeps it by CID", () => {
    const { out, calls } = run("group/getAvatar", `{ did = "${GROUP}" }`, {}, avatarStub());
    expect(out).toEqual(AVATAR_REF);
    expect(called(calls)).toEqual(["is_member", "group", "stat", "avatar", "put"]);
    expect(calls.find((c) => c.fn === "is_member")).toMatchObject({ group: GROUP, did: "did:plc:alice" });
  });

  it("serves a kept avatar without reading it again, after checking membership", () => {
    const { out, calls } = run(
      "group/getAvatar",
      `{ did = "${GROUP}" }`,
      {},
      avatarStub({ held: `{ cid = "${AVATAR_CID}", mime_type = "image/png", size = 4 }` }),
    );
    expect(out).toEqual(AVATAR_REF);
    expect(called(calls)).toEqual(["is_member", "group", "stat"]);
  });

  it("reads again when what's kept under the CID isn't a raster image", () => {
    const { out, calls } = run(
      "group/getAvatar",
      `{ did = "${GROUP}" }`,
      {},
      avatarStub({ held: `{ cid = "${AVATAR_CID}", mime_type = "application/octet-stream", size = 4 }` }),
    );
    expect(out).toEqual(AVATAR_REF);
    expect(called(calls)).toContain("avatar");
  });

  it("is NotFound for a non-member, without touching the avatar or the store", () => {
    for (const member of ["false", `error("NOT_AUTHORIZED: refused")`]) {
      const { out, calls } = run("group/getAvatar", `{ did = "${GROUP}" }`, {}, avatarStub({ member }));
      expect(out.error).toBe("NotFound");
      expect(called(calls)).toEqual(["is_member"]);
    }
  });

  it("is NotFound without an avatar, or when the host's differs from the card's", () => {
    const none = run("group/getAvatar", `{ did = "${GROUP}" }`, {}, avatarStub({ card: `{ did = "${GROUP}" }` }));
    expect(none.out.error).toBe("NotFound");
    expect(called(none.calls)).not.toContain("avatar");
    for (const avatar of [
      "nil",
      `{ cid = "bafkreiother", mime_type = "image/png", size = 4, bytes = "x" }`,
      `{ cid = "${AVATAR_CID}", mime_type = "image/svg+xml", size = 4, bytes = "x" }`,
    ]) {
      const { out, calls } = run("group/getAvatar", `{ did = "${GROUP}" }`, {}, avatarStub({ avatar }));
      expect(out.error).toBe("NotFound");
      expect(called(calls)).not.toContain("put");
    }
  });

  it("refuses a bad DID and a missing plugin", () => {
    expect(run("group/getAvatar", `{ did = "nope" }`, {}, avatarStub()).out.error).toBe("InvalidRequest");
    expect(run("group/getAvatar", `{ did = "${GROUP}" }`).out.error).toBe("GroupsUnavailable");
  });
});

const INVITER = "did:plc:inviter";
const STRANGER = "did:plc:stranger";
const invitesStub = (invites: string, joined = `{ status = "admitted" }`, confirm = `{ uri = "at://x", cid = "c" }`) => `
package.preload["happyview.groups"] = function()
  return {
    invites = function()
      __calls[#__calls + 1] = { fn = "invites" }
      return ${invites}
    end,
    group = function(did)
      __calls[#__calls + 1] = { fn = "group", did = did }
      return { did = did, display_name = "Inviter" }
    end,
    resolve = function(did)
      __calls[#__calls + 1] = { fn = "resolve", did = did }
      return { did = did, handle = "inviter.example" }
    end,
    join = function(did, options)
      __calls[#__calls + 1] = { fn = "join", did = did, invite = options and options.invite }
      return ${joined}
    end,
    confirm = function(did, created_at)
      __calls[#__calls + 1] = { fn = "confirm", did = did, created_at = created_at }
      return ${confirm}
    end,
  }
end`;
const fns = (calls: any[], fn: string) => calls.filter((c) => c.fn === fn);

describe("group.listInvites", () => {
  const inbox = `{
    { uri = "at://inbox/${INVITER}/1", group = "${INVITER}", created_at = "2025-11-10T00:00:00Z", expires_at = "2026-01-01T00:00:00Z", message = "Join us" },
    { uri = "at://inbox/${STRANGER}/1", group = "${STRANGER}", created_at = "2025-11-10T00:00:00Z" },
    { uri = "at://inbox/${GROUP}/1", group = "${GROUP}", created_at = "2025-11-10T00:00:00Z" },
    { uri = "at://inbox/${INVITER}/old", group = "${INVITER}", created_at = "2025-01-01T00:00:00Z", expires_at = "2025-02-01T00:00:00Z" },
  }`;
  const dids = [INVITER, STRANGER, GROUP].map(encodeURIComponent).join(",");

  it("lists invites from known groups, and memberships waiting on a confirmation", () => {
    const { out, calls } = run(
      "group/listInvites",
      "{}",
      {
        [`/v1/groups?dids=${dids}`]: {
          status: 200,
          body: `{ groups = {
              { did = "${GROUP}", handle = "acme.example", name = "Acme", status = "connected", confirmed = false },
              { did = "did:plc:done", status = "connected", confirmed = true },
              { did = "did:plc:asked", status = "requested" },
            },
            statuses = { ["${INVITER}"] = "connected", ["${GROUP}"] = "connected" } }`,
        },
      },
      invitesStub(inbox),
    );
    expect(sent(calls)).toEqual([`get /v1/groups?dids=${dids}`]);
    expect(out).toEqual({
      invites: [
        { kind: "confirm", group: GROUP, handle: "acme.example", displayName: "Acme", status: "connected" },
        {
          kind: "invite",
          group: INVITER,
          uri: `at://inbox/${INVITER}/1`,
          handle: "inviter.example",
          displayName: "Inviter",
          createdAt: "2025-11-10T00:00:00Z",
          expiresAt: "2026-01-01T00:00:00Z",
          message: "Join us",
          status: "connected",
        },
      ],
    });
  });

  it("still lists unconfirmed memberships without the groups plugin", () => {
    const { out, calls } = run("group/listInvites", "{}", {
      "/v1/groups": {
        status: 200,
        body: `{ groups = { { did = "${GROUP}", status = "connected", confirmed = false } } }`,
      },
    });
    expect(sent(calls)).toEqual(["get /v1/groups"]);
    expect(out.invites).toEqual([{ kind: "confirm", group: GROUP, status: "connected" }]);
  });

  it("lists no invites when the inbox can't be read", () => {
    const { out } = run(
      "group/listInvites",
      "{}",
      { "/v1/groups": { status: 200, body: "{ groups = {} }" } },
      invitesStub(`error("NOT_AUTHORIZED: scope")`),
    );
    expect(Object.keys(out.invites)).toEqual([]);
  });
});

describe("group.acceptInvite", () => {
  const input = (extra = "") => `{ group = "${INVITER}", idempotencyKey = "${KEY}"${extra} }`;
  const check = `/v1/groups/${encodeURIComponent(INVITER)}/check`;

  it("redeems the invite, confirms, and asks the provisioner to sync the group", () => {
    const { out, calls } = run(
      "group/acceptInvite",
      input(`, invite = "at://inbox/${INVITER}/1"`),
      { [`post ${check}`]: { status: 200, body: `{ status = "connected" }` } },
      invitesStub("{}"),
    );
    expect(out).toEqual({ status: "confirmed" });
    expect(fns(calls, "join")).toEqual([{ fn: "join", did: INVITER, invite: `at://inbox/${INVITER}/1` }]);
    expect(fns(calls, "confirm").map((c) => c.did)).toEqual([INVITER]);
    expect(sent(calls)).toEqual([`post ${check}`]);
  });

  it("confirms a membership without an invite", () => {
    const { out, calls } = run("group/acceptInvite", input(), {}, invitesStub("{}"));
    expect(out).toEqual({ status: "confirmed" });
    expect(fns(calls, "join")).toEqual([]);
    expect(fns(calls, "confirm")).toHaveLength(1);
  });

  it("waits on a host that's still deciding, without confirming", () => {
    const { out, calls } = run(
      "group/acceptInvite",
      input(`, invite = "at://inbox/${INVITER}/1"`),
      {},
      invitesStub("{}", `{ status = "pending" }`),
    );
    expect(out).toEqual({ status: "pending" });
    expect(fns(calls, "confirm")).toEqual([]);
  });

  it("refuses a bad input, and reports a refused invite or confirmation", () => {
    expect(run("group/acceptInvite", `{ group = "${INVITER}" }`).out.error).toBe("InvalidRequest");
    expect(run("group/acceptInvite", input(`, invite = "at://inbox/someone-else/1"`), {}, invitesStub("{}")).out.error).toBe(
      "InvalidRequest",
    );
    expect(run("group/acceptInvite", input()).out.error).toBe("GroupsUnavailable");
    expect(
      run("group/acceptInvite", input(`, invite = "at://inbox/${INVITER}/1"`), {}, invitesStub("{}", `error("InvalidInvite")`)).out.error,
    ).toBe("InviteRefused");
    expect(run("group/acceptInvite", input(), {}, invitesStub("{}", undefined, `error("NOT_AUTHORIZED")`)).out.error).toBe(
      "ConfirmFailed",
    );
  });
});
