/**
 * The billing scripts, executed: billing.createCheckout, billing.confirmCheckout
 * and billing.createPortalSession, the billing fields on actor.getAccount and
 * the instance shape, and the billing refusals a create passes through.
 * Generated from source as `bun run gen` does and run under Lua 5.4 against
 * stub modules.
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
  "billing/createCheckout",
  "billing/confirmCheckout",
  "billing/createPortalSession",
  "billing/resume",
  "billing/recover",
  "billing/subscribeProject",
  "billing/recoverProject",
  "billing/cancelReservation",
  "billing/getProjectOverage",
  "billing/setProjectOverage",
  "actor/getAccount",
  "server/createInstance",
  "server/startInstance",
  "server/updateInstance",
  "server/getInstance",
  "server/listPlans",
]) {
  SCRIPTS[name] = await generated(`src/at/happyproto/${name}.lua`);
}

const HP = "did:plc:hp";
const CUSTOMERS = `at://${HP}/space/at.happyproto.customers/main`;
const KEY = "4f0c2e3a-1b2c-4d5e-8f90-123456789abc";
const ID = "11111111-1111-4111-8111-111111111111";
const envOf = (extra = "") => `{ HAPPYPROTO_DID = "${HP}", PROVISIONER_URL = "http://provisioner:8080/", PROVISIONER_TOKEN = "tok"${extra} }`;

/**
 * Run `script` with `input` (a Lua table literal). `replies` maps a URL
 * suffix to `{status, body}`, where body is a Lua table literal the stub JSON
 * decoder hands back; anything unmatched is a 500.
 */
function run(
  script: string,
  input: string,
  replies: Record<string, { status: number; body: string }> = {},
  { customer = true, env = "" }: { customer?: boolean; env?: string } = {},
): { out: any; calls: any[] } {
  if (!lua) {
    throw new Error(
      "no lua on PATH, so the billing scripts were never executed. " +
        "Install Lua (macOS: brew install lua; Ubuntu: apt-get install -y lua5.4). " +
        "To run deliberately without it, set ALLOW_SKIP_LUA=1.",
    );
  }
  const entries = Object.entries(replies);
  const decoded = entries.map(([, r], i) => `__decoded['{"r":${i}}'] = ${r.body}`);
  // A key is a URL suffix, optionally after a method: "patch /v1/tenants/x".
  const routes = entries
    .map(([route, r], i) => {
      const [, method, suffix] = route.match(/^(?:(get|post|patch|delete) )?(.*)$/)!;
      const when = method ? `method == "${method}" and ` : "";
      return `if ${when}url:sub(-${suffix.length}) == "${suffix}" then return { status = ${r.status}, body = '{"r":${i}}', headers = {} } end`;
    })
    .join("\n  ");
  const source = [
    HARNESS,
    SCRIPTS[script],
    `__access = function(uri, did) return ${customer ? `uri == "${CUSTOMERS}" and "read" or nil` : "nil"} end`,
    ...decoded,
    `__reply = function(method, url, opts)\n  ${routes}\n  return { status = 500, body = "", headers = {} }\nend`,
    `local out = handle(${input}, { caller_did = "did:plc:alice", env = ${envOf(env)} })`,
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
  calls.filter((c) => c.fn !== "get" || !c.url.includes("/space")).map((c) => `${c.fn} ${c.url}`);
const bodyOf = (call: any) => JSON.parse(call?.opts?.body ?? "null");
const refusal = (error: string, message = "said by the provisioner") =>
  `{ error = "${error}", message = "${message}" }`;

const BILLING = `{
  status = "trialing", clamped = true, provider = "stripe_mp", exempt = false, hold = "null", has_payment_method = false,
  cancel_at_period_end = false, trial_ends_at = "2026-12-21T15:00:00Z",
  current_period_end = "2026-12-21T15:00:00Z", discount_stage = "",
  credit_code = { reserved = true, applied = false },
  plans_on_subscription = { { plan = "pro", quantity = 1 } },
  customer_id = "cus_secret",
}`;
const PUBLIC_BILLING = {
  status: "trialing",
  cardOnSubscription: false,
  recoveryAvailable: false,
  clamped: true,
  exempt: false,
  hasPaymentMethod: false,
  cancelAtPeriodEnd: false,
  trialEndsAt: "2026-12-21T15:00:00Z",
  currentPeriodEnd: "2026-12-21T15:00:00Z",
  creditCode: { reserved: true, applied: false },
  plans: [{ plan: "pro", quantity: 1 }],
  billingModel: "account",
  projects: {},
  reservations: {},
};

describe("billing.createCheckout", () => {
  const input = (extra = "") => `{ plan = "pro", idempotencyKey = "${KEY}"${extra} }`;
  const checkout = {
    "/v1/billing/checkout": {
      status: 200,
      body: `{ url = "https://checkout.stripe.com/c/pay/cs_test_1", session_id = "cs_test_1", expires_at = "2026-11-26T15:00:00Z" }`,
    },
  };

  it("asks the provisioner for a Checkout and returns only its URL", () => {
    const { out, calls } = run("billing/createCheckout", input(`, code = "WL-12345678"`), checkout);
    expect(out).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      sessionId: "cs_test_1",
      expiresAt: "2026-11-26T15:00:00Z",
    });
    const post = calls.find((c) => c.fn === "post");
    expect(post.url).toBe("http://provisioner:8080/v1/billing/checkout");
    expect(post.opts.headers["Idempotency-Key"]).toBe(KEY);
    expect(bodyOf(post)).toEqual({ plan: "pro", code: "WL-12345678", with_card: false });
  });

  it("withCard asks for a card now", () => {
    const { calls } = run("billing/createCheckout", input(", withCard = true"), checkout);
    expect(bodyOf(calls.find((c) => c.fn === "post"))).toEqual({ plan: "pro", with_card: true });
  });

  it("a free trial may leave the plan out: it is on Hobby", () => {
    const { calls } = run("billing/createCheckout", `{ idempotencyKey = "${KEY}" }`, checkout);
    expect(bodyOf(calls.find((c) => c.fn === "post"))).toEqual({ with_card: false });
  });

  it("refuses a bad plan, code, withCard or key before asking the provisioner", () => {
    for (const bad of [
      `{ plan = "", idempotencyKey = "${KEY}" }`,
      `{ plan = "${"p".repeat(65)}", idempotencyKey = "${KEY}" }`,
      `{ plan = "pro", withCard = "yes", idempotencyKey = "${KEY}" }`,
      `{ plan = "pro", idempotencyKey = "nope" }`,
      `{ plan = "pro", code = "${"x".repeat(65)}", idempotencyKey = "${KEY}" }`,
    ]) {
      const { out, calls } = run("billing/createCheckout", bad, checkout);
      expect(out.error).toBe("InvalidRequest");
      expect(calls.filter((c) => c.fn === "post")).toEqual([]);
    }
  });

  it("hands back only an https URL on a Stripe host", () => {
    for (const url of [
      "http://checkout.stripe.com/x",
      "javascript:alert(1)//",
      "https://user@checkout.stripe.com/x",
      "https://checkout.stripe.com.example.net/x",
      "https://checkout.stripe.com\\@example.net/x",
      "https://checkout.stripe.com/x\\y",
      "https://checkout.stripe.com:443/x",
      "https://CHECKOUT.stripe.com/x",
      "https://example.com/x",
    ]) {
      const { out } = run("billing/createCheckout", input(), {
        // A Lua string literal: its backslashes escaped.
        "/v1/billing/checkout": { status: 200, body: `{ url = "${url.replace(/\\/g, "\\\\")}" }` },
      });
      expect(out.error).toBe("Upstream");
    }
  });

  it("HAPPYPROTO_BILLING_URL_HOSTS replaces the allowed hosts", () => {
    const reply = { "/v1/billing/checkout": { status: 200, body: `{ url = "https://pay.happyproto.at/c/1" }` } };
    expect(run("billing/createCheckout", input(), reply, { env: `, HAPPYPROTO_BILLING_URL_HOSTS = "pay.happyproto.at"` }).out.url).toBe(
      "https://pay.happyproto.at/c/1",
    );
    expect(run("billing/createCheckout", input(), reply).out.error).toBe("Upstream");
    const stripe = run("billing/createCheckout", input(), checkout, { env: `, HAPPYPROTO_BILLING_URL_HOSTS = "pay.happyproto.at"` });
    expect(stripe.out.error).toBe("Upstream");
  });

  it("passes the billing refusals through in its own words, and is customers only", () => {
    for (const [status, code] of [
      [409, "AlreadySubscribed"],
      [400, "InvalidCode"],
      [400, "CodeUsed"],
      [400, "CodeExpired"],
      [409, "TrialPoolFull"],
      [409, "PlanNeedsCard"],
      [400, "PlanRequired"],
      [503, "BillingUnavailable"],
      [409, "ClosedBetaNotBilling"],
    ] as const) {
      const { out } = run("billing/createCheckout", input(), {
        "/v1/billing/checkout": { status, body: refusal(code, "provisioner detail") },
      });
      expect(out.error).toBe(code);
      expect(out.message).not.toContain("provisioner detail");
    }
    const teams = (tenants: string) => ({
      ...checkout,
      "?member_did=did%3Aplc%3Aalice": { status: 200, body: `{ tenants = ${tenants} }` },
    });
    const outsider = run("billing/createCheckout", input(), teams("{}"), { customer: false });
    expect(outsider.out.error).toBe("Forbidden");
    expect(outsider.calls.filter((c) => c.fn === "post")).toEqual([]);
    const member = run("billing/createCheckout", input(), teams(`{ { id = "t1" } }`), { customer: false });
    expect(member.out.error).toBe("InviteRequired");
    expect(member.calls.filter((c) => c.fn === "post")).toEqual([]);
  });

  it("tells the provisioner the caller has full access", () => {
    const { calls } = run("billing/createCheckout", input(), checkout);
    const post = calls.find((c) => c.fn === "post");
    expect(post.opts.headers["X-Actor-Access"]).toBe("full");
  });

  it("an unknown provisioner code is Upstream, with nothing of its body", () => {
    const { out } = run("billing/createCheckout", input(), {
      "/v1/billing/checkout": { status: 500, body: refusal("SomethingInternal", "internal detail") },
    });
    expect(out).toEqual({ error: "Upstream", message: "The provisioner could not complete the request." });
  });
});

describe("billing.confirmCheckout", () => {
  const input = (id = "cs_test_a1B2") => `{ sessionId = "${id}", idempotencyKey = "${KEY}" }`;

  it("confirms the session and returns the account's billing, field by field", () => {
    const { out, calls } = run("billing/confirmCheckout", input(), {
      "/v1/billing/checkout/confirm": { status: 200, body: BILLING },
    });
    expect(out).toEqual({ billing: PUBLIC_BILLING });
    expect(bodyOf(calls.find((c) => c.fn === "post"))).toEqual({ session_id: "cs_test_a1B2" });
  });

  it("refuses anything that isn't a Checkout Session id", () => {
    for (const id of ["", "pi_123", "cs_../../admin", `cs_${"a".repeat(260)}`]) {
      const { out, calls } = run("billing/confirmCheckout", input(id));
      expect(out.error).toBe("InvalidRequest");
      expect(calls.filter((c) => c.fn === "post")).toEqual([]);
    }
  });

  it("someone else's session is refused in the provisioner's terms", () => {
    const { out } = run("billing/confirmCheckout", input(), {
      "/v1/billing/checkout/confirm": { status: 403, body: refusal("Forbidden", "not yours") },
    });
    expect(out.error).toBe("Forbidden");
  });

  it("passes CheckoutNotComplete, CheckoutExpired and RecoveryRefunded through", () => {
    for (const code of ["CheckoutNotComplete", "CheckoutExpired", "RecoveryRefunded"]) {
      const { out } = run("billing/confirmCheckout", input(), {
        "/v1/billing/checkout/confirm": { status: 400, body: refusal(code) },
      });
      expect(out.error).toBe(code);
    }
  });

  it("says a second Checkout for a subscribed project is refunded", () => {
    const { out } = run("billing/confirmCheckout", input(), {
      "/v1/billing/checkout/confirm": { status: 409, body: refusal("AlreadySubscribed", "duplicate") },
    });
    expect(out.error).toBe("AlreadySubscribed");
    expect(out.message).toContain("refunded in full");
  });
});

describe("billing.createPortalSession", () => {
  const portal = { "/v1/billing/portal": { status: 200, body: `{ url = "https://billing.stripe.com/p/session/x" }` } };

  it("asks for the card form, or the Portal home", () => {
    const card = run("billing/createPortalSession", `{ flow = "paymentMethod", idempotencyKey = "${KEY}" }`, portal);
    expect(card.out).toEqual({ url: "https://billing.stripe.com/p/session/x" });
    expect(bodyOf(card.calls.find((c) => c.fn === "post"))).toEqual({ flow: "payment_method_update" });
    const home = run("billing/createPortalSession", `{ idempotencyKey = "${KEY}" }`, portal);
    expect(home.out.url).toBe("https://billing.stripe.com/p/session/x");
    expect(bodyOf(home.calls.find((c) => c.fn === "post"))).toEqual({});
  });

  it("cancel goes straight to the Portal's cancel flow", () => {
    const { out, calls } = run("billing/createPortalSession", `{ flow = "cancel", idempotencyKey = "${KEY}" }`, portal);
    expect(out.url).toBe("https://billing.stripe.com/p/session/x");
    expect(bodyOf(calls.find((c) => c.fn === "post"))).toEqual({ flow: "subscription_cancel" });
  });

  it("refuses an unknown flow before asking the provisioner", () => {
    const { out, calls } = run("billing/createPortalSession", `{ flow = "manage", idempotencyKey = "${KEY}" }`, portal);
    expect(out.error).toBe("InvalidRequest");
    expect(calls.filter((c) => c.fn === "post")).toEqual([]);
  });

  it("cancelling with no plan running is NoSubscription", () => {
    const { out } = run("billing/createPortalSession", `{ flow = "cancel", idempotencyKey = "${KEY}" }`, {
      "/v1/billing/portal": { status: 409, body: refusal("NoSubscription") },
    });
    expect(out.error).toBe("NoSubscription");
  });

  it("an account without a billing account is NoBillingAccount", () => {
    const { out } = run("billing/createPortalSession", `{ idempotencyKey = "${KEY}" }`, {
      "/v1/billing/portal": { status: 409, body: refusal("NoBillingAccount") },
    });
    expect(out.error).toBe("NoBillingAccount");
  });
});

describe("actor.getAccount", () => {
  const account = (extra: string) => ({
    "/v1/account": { status: 200, body: `{ instance_count = 1${extra} }` },
  });

  it("carries the account's billing and whether the trial pool is full", () => {
    const { out } = run("actor/getAccount", "{}", account(`, billing = ${BILLING}, trial = { card_free = true, instance_limit = 1, resource_plan = "small", pool_full = true }`));
    expect(out.billing).toEqual(PUBLIC_BILLING);
    expect(out.trialPoolFull).toBe(true);
  });

  it("carries a hold's reason, and drops one it doesn't know", () => {
    const held = run("actor/getAccount", "{}", account(`, billing = { status = "paused", hold = { at = "2026-12-21T15:00:00Z", reason = "trial_paused" } }`));
    expect(held.out.billing.hold).toEqual({ reason: "trial_paused", at: "2026-12-21T15:00:00Z" });
    const odd = run("actor/getAccount", "{}", account(`, billing = { status = "paused", hold = { reason = "other" } }`));
    expect(odd.out.billing.hold).toBeUndefined();
  });

  it("names the group that owns each deleted project", () => {
    const { out } = run(
      "actor/getAccount",
      "{}",
      account(`, deleted_instance_count = 2, deleted_instances = {
        { id = "t-1", slug = "gone", owner_did = "did:plc:personal", deleted_at = "2026-12-17T00:00:00Z", purge_after = "2026-12-24T00:00:00Z" },
        { id = "t-2", slug = "older", deleted_at = "2026-12-16T00:00:00Z", purge_after = "2026-12-23T00:00:00Z" } }`),
    );
    expect(out.deletedInstances).toEqual([
      { id: "t-1", slug: "gone", ownerDid: "did:plc:personal", deletedAt: "2026-12-17T00:00:00Z", purgeAfter: "2026-12-24T00:00:00Z" },
      { id: "t-2", slug: "older", deletedAt: "2026-12-16T00:00:00Z", purgeAfter: "2026-12-23T00:00:00Z" },
    ]);
  });

  it("leaves a staff unclamp wait out, and names a trial wait", () => {
    const wait = (kind: string) =>
      run("actor/getAccount", "{}", account(`, capacity_wait = { plan = "pro", queued_at = "2026-12-08T00:00:00Z", kind = "${kind}" }`)).out
        .capacityWait;
    expect(wait("unclamp")).toBeUndefined();
    expect(wait("trial")).toMatchObject({ plan: "pro", kind: "trial" });
  });

  it("carries a payment to confirm, only on a Stripe host", () => {
    const ok = run("actor/getAccount", "{}", account(`, billing = { status = "paused", action_required = { invoice_url = "https://invoice.stripe.com/i/acct_1/x" } }`));
    expect(ok.out.billing.actionRequired).toEqual({ invoiceUrl: "https://invoice.stripe.com/i/acct_1/x" });
    const link = run("actor/getAccount", "{}", account(`, billing = { status = "paused", action_required = { invoice_url = "https://invoice.link.com/i/x" } }`));
    expect(link.out.billing.actionRequired).toBeUndefined();
    const odd = run("actor/getAccount", "{}", account(`, billing = { status = "paused", action_required = { invoice_url = "https://example.com/x" } }`));
    expect(odd.out.billing.actionRequired).toBeUndefined();
  });

  it("carries the cohort and the closed-beta start, and a closed_beta_ended hold", () => {
    const { out } = run(
      "actor/getAccount",
      "{}",
      account(`, billing = { status = "none", cohort = "closed_beta", closed_beta_billing_starts = "2027-01-06T06:00:00Z", hold = { reason = "closed_beta_ended", at = "2027-01-06T06:00:00Z" } }`),
    );
    expect(out.billing).toMatchObject({
      cohort: "closed_beta",
      closedBetaBillingStarts: "2027-01-06T06:00:00Z",
      hold: { reason: "closed_beta_ended" },
    });
    const odd = run("actor/getAccount", "{}", account(`, billing = { status = "none", cohort = "staff", closed_beta_billing_starts = "null" }`));
    expect(odd.out.billing.cohort).toBeUndefined();
    expect(odd.out.billing.closedBetaBillingStarts).toBeUndefined();
  });

  it("says when the card is pinned on the subscription", () => {
    const { out } = run("actor/getAccount", "{}", account(`, billing = { status = "unpaid", card_on_subscription = true }`));
    expect(out.billing.cardOnSubscription).toBe(true);
  });

  it("says when a new Checkout can recover a failed payment", () => {
    const yes = run("actor/getAccount", "{}", account(`, billing = { status = "unpaid", card_on_subscription = true, recovery = { available = true } }`));
    expect(yes.out.billing.recoveryAvailable).toBe(true);
    const no = run("actor/getAccount", "{}", account(`, billing = { status = "unpaid", recovery = { available = false } }`));
    expect(no.out.billing.recoveryAvailable).toBe(false);
  });

  it("carries a canceled hold", () => {
    const { out } = run("actor/getAccount", "{}", account(`, billing = { status = "canceled", hold = { at = "2026-12-21T15:00:00Z", reason = "canceled" } }`));
    expect(out.billing.hold).toEqual({ reason: "canceled", at: "2026-12-21T15:00:00Z" });
  });

  it("leaves billing out while billing is off", () => {
    const { out } = run("actor/getAccount", "{}", account(""));
    expect(out.billing).toBeUndefined();
    expect(out.trialPoolFull).toBe(false);
  });

  it("keeps only well-formed billed plans and timestamps", () => {
    const { out } = run(
      "actor/getAccount",
      "{}",
      account(
        `, billing = { status = "active", trial_ends_at = "soon", plans_on_subscription = { { plan = "pro" }, { plan = "x", quantity = -1 }, { plan = "y", quantity = 1.5 }, { plan = "hobby", quantity = 2 }, { plan = "pro", quantity = 3.0 } } }`,
      ),
    );
    expect(out.billing.plans).toEqual([
      { plan: "hobby", quantity: 2 },
      { plan: "pro", quantity: 3 },
    ]);
    expect(out.billing.trialEndsAt).toBeUndefined();
  });

  it("passes only whole RFC 3339 timestamps, and no discount stage of none", () => {
    for (const [at, kept] of [
      ["2026-12-21T15:00:00Z", true],
      ["2026-12-21T15:00:00.123+01:00", true],
      ["2026-12-21T15:00:00junk", false],
      ["2026-12-21T15:00:00", false],
    ] as const) {
      const { out } = run("actor/getAccount", "{}", account(`, billing = { status = "trialing", trial_ends_at = "${at}", discount_stage = "none" }`));
      expect(out.billing.trialEndsAt).toBe(kept ? at : undefined);
      expect(out.billing.discountStage).toBeUndefined();
    }
  });
});

describe("the instance shape", () => {
  const tenant = (extra: string) => `{ tenant = {
    id = "${ID}", slug = "app", owner_did = "did:plc:alice", plan_id = "pro",
    happyview_version = "v", public_url = "https://app.hpy.at", created_at = "2026-11-25T00:00:00Z",
    desired_state = "stopped", observed_state = "stopped"${extra}
  }, role = "owner" }`;

  it("reports the plan a trial runs at, why it was stopped, and a wait for room", () => {
    const { out } = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: {
        status: 200,
        body: tenant(`, resource_plan_id = "small", stopped_by_trial_idle = true, stopped_by_billing = false, clamp_waiting_for_room = true`),
      },
    });
    expect(out.instance).toMatchObject({ plan: "pro", servedPlan: "small", stoppedFor: "trialIdle", waitingForRoom: true });
  });

  it("reports a trial stopped at its allowance, and which one", () => {
    const { out } = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: {
        status: 200,
        body: tenant(`, resource_plan_id = "hobby", plan_id = "hobby", stopped_by_billing = true, trial_capped_at = "2026-12-09T20:00:00Z", trial_cap_reason = "backfill"`),
      },
    });
    expect(out.instance).toMatchObject({ stoppedFor: "trialCap", trialCapReason: "backfill" });
  });

  it("reports stoppedFor only while the instance is stopped", () => {
    const { out } = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: {
        status: 200,
        body: tenant(`, stopped_by_billing = true`).replace('desired_state = "stopped", observed_state = "stopped"', 'desired_state = "running", observed_state = "running"'),
      },
    });
    expect(out.instance.stoppedFor).toBeUndefined();
  });

  it("leaves them out when the instance runs its own plan and the owner stopped it", () => {
    const { out } = run("server/getInstance", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: tenant(`, resource_plan_id = "pro", stopped_by_billing = false, stopped_by_trial_idle = false`) },
    });
    expect(out.instance.servedPlan).toBeUndefined();
    expect(out.instance.stoppedFor).toBeUndefined();
    expect(out.instance.waitingForRoom).toBeUndefined();
  });
});

describe("billing refusals on instance changes", () => {
  it("a create passes PaymentRequired, CardRequired and TrialPoolFull through", () => {
    for (const [status, code] of [
      [402, "PaymentRequired"],
      [403, "CardRequired"],
      [409, "TrialPoolFull"],
      [403, "BillingHold"],
    ] as const) {
      const { out } = run("server/createInstance", `{ slug = "my-app", plan = "pro", idempotencyKey = "${KEY}" }`, {
        "/v1/tenants": { status, body: refusal(code) },
      });
      expect(out.error).toBe(code);
    }
  });

  it("a start of a trial stopped at its allowance needs a card", () => {
    const { out } = run("server/startInstance", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/tenants/${ID}`]: {
        status: 200,
        body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }`,
      },
      [`/v1/tenants/${ID}/start`]: { status: 402, body: refusal("TrialCapReached") },
    });
    expect(out.error).toBe("TrialCapReached");
  });

  it("a free trial's create and plan change need a card for a plan other than Hobby", () => {
    const create = run("server/createInstance", `{ slug = "my-app", plan = "pro", idempotencyKey = "${KEY}" }`, {
      "/v1/tenants": { status: 409, body: refusal("PlanNeedsCard") },
    });
    expect(create.out.error).toBe("PlanNeedsCard");
    const update = run("server/updateInstance", `{ id = "${ID}", plan = "pro", idempotencyKey = "${KEY}" }`, {
      [`patch /v1/tenants/${ID}`]: { status: 409, body: refusal("PlanNeedsCard") },
      [`get /v1/tenants/${ID}`]: { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }` },
    });
    expect(update.out.error).toBe("PlanNeedsCard");
  });

  it("a start after a trial's idle stop can find the pool full", () => {
    const { out } = run("server/startInstance", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/tenants/${ID}`]: {
        status: 200,
        body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }`,
      },
      [`/v1/tenants/${ID}/start`]: { status: 409, body: refusal("TrialPoolFull") },
    });
    expect(out.error).toBe("TrialPoolFull");
  });

  it("a plan change passes PaymentRequired and CardRequired through", () => {
    for (const [status, code] of [
      [402, "PaymentRequired"],
      [403, "CardRequired"],
    ] as const) {
      const { out } = run("server/updateInstance", `{ id = "${ID}", plan = "pro", idempotencyKey = "${KEY}" }`, {
        [`patch /v1/tenants/${ID}`]: { status, body: refusal(code) },
        [`get /v1/tenants/${ID}`]: { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }` },
      });
      expect(out.error).toBe(code);
    }
  });

  it("a downgrade that waits for the period end answers its plan and date, and starts no job", () => {
    const owned = { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner", grant = { roles = {}, staff = false } }` };
    const change = (status: number, body: string, extra = "") =>
      run("server/updateInstance", `{ id = "${ID}", plan = "starter"${extra}, idempotencyKey = "${KEY}" }`, {
        [`patch /v1/tenants/${ID}`]: { status, body },
        [`get /v1/tenants/${ID}`]: owned,
      });
    const waits = change(200, `{ pending_plan = { plan = "starter", at = "2027-01-16T15:00:00Z" } }`);
    expect(waits.out).toEqual({ pendingPlan: { plan: "starter", at: "2027-01-16T15:00:00Z" } });
    expect(waits.calls.filter((c) => c.fn === "job")).toEqual([]);

    expect(change(200, `{ pending_plan = __null }`).out).toEqual({ cancelled: true });

    const both = change(
      202,
      `{ operation = { id = "op-1" }, pending_plan = { plan = "starter", at = "2027-01-16T15:00:00Z" } }`,
      `, version = "3.1.0"`,
    );
    expect(both.out).toEqual({ jobId: "job-0001", pendingPlan: { plan: "starter", at: "2027-01-16T15:00:00Z" } });
    expect(change(202, `{ operation = { id = "op-1" }, pending_plan = __null }`).out).toEqual({ jobId: "job-0001", cancelled: true });
    expect(change(202, `{ operation = { id = "op-1" } }`).out).toEqual({ jobId: "job-0001" });

    for (const body of [`{}`, `{ pending_plan = { plan = "starter", at = "soon" } }`, `{ pending_plan = "starter" }`]) {
      expect(change(200, body).out.error).toBe("Upstream");
    }
  });

  it("a project's pending plan is carried only whole", () => {
    const read = (pending: string) =>
      run(
        "actor/getAccount",
        "{}",
        {
          "/v1/account": {
            status: 200,
            body: `{ instance_count = 1, billing = { status = "none", billing_model = "project", projects = {
              { tenant_id = "${ID}", slug = "my-app", status = "active", plan = "pro", pending_plan = ${pending} } } } }`,
          },
        },
      ).out.billing.projects[0].pendingPlan;
    expect(read(`{ plan = "starter", at = "2027-01-16T15:00:00Z" }`)).toEqual({ plan: "starter", at: "2027-01-16T15:00:00Z" });
    expect(read("__null")).toBeUndefined();
    expect(read(`{ plan = "starter" }`)).toBeUndefined();
    expect(read(`{ plan = "starter", at = "soon" }`)).toBeUndefined();
  });

  it("a plan change on a project whose payment failed asks for the payment to be fixed", () => {
    const { out } = run("server/updateInstance", `{ id = "${ID}", plan = "pro", idempotencyKey = "${KEY}" }`, {
      [`patch /v1/tenants/${ID}`]: {
        status: 402,
        body: `{ error = "PaymentRequired", message = "x", details = { checkout = false, project = "${ID}", status = "past_due" } }`,
      },
      [`get /v1/tenants/${ID}`]: { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }` },
    });
    expect(out.error).toBe("PaymentRequired");
    expect(out.message).toBe("Fix this project's payment before changing its plan.");
  });

  it("a create passes TrialPoolFull and InstanceLimit through", () => {
    for (const code of ["TrialPoolFull", "InstanceLimit"]) {
      const { out } = run("server/createInstance", `{ slug = "my-app", plan = "hobby", idempotencyKey = "${KEY}" }`, {
        "/v1/tenants": { status: 409, body: refusal(code) },
      });
      expect(out.error).toBe(code);
    }
  });
});

describe("server.listPlans", () => {
  it("carries a priced plan's tier, price and allowances, and leaves them out of an unpriced one", () => {
    const { out } = run("server/listPlans", "{}", {
      "/v1/plans": {
        status: 200,
        body: `{ plans = {
          { id = "pro", name = "Pro", memory_mb = 1024, cpu_millis = 1000, disk_gb = 10, tier = "pro",
            price_cents = 4000, currency = "usd", included_live_records = 25000000,
            included_backfill_records = 250000000, limit_seats = 5, limit_log_retention_days = 7, hook_workers = 4, job_worker_concurrency = 2, stripe_price_id = "price_x" },
          { id = "small", name = "Small", memory_mb = 512, cpu_millis = 500, disk_gb = 5, tier = "", price_cents = -1 },
        } }`,
      },
    });
    expect(out.plans).toEqual([
      {
        id: "pro",
        name: "Pro",
        memoryMb: 1024,
        cpuMillis: 1000,
        diskGb: 10,
        tier: "pro",
        priceCents: 4000,
        currency: "usd",
        includedLiveRecords: 25000000,
        includedBackfillRecords: 250000000,
        logRetentionDays: 7,
        hookWorkers: 4,
        jobWorkers: 2,
      },
      { id: "small", name: "Small", memoryMb: 512, cpuMillis: 500, diskGb: 5 },
    ]);
  });
});

describe("billing.resume", () => {
  it("asks the provisioner to resume, and returns billing as it stands", () => {
    const { out, calls } = run("billing/resume", `{ idempotencyKey = "${KEY}" }`, {
      "/v1/billing/resume": { status: 200, body: `{ status = "paused", hold = { reason = "trial_paused", at = "2026-12-21T15:00:00Z" }, has_payment_method = true }` },
    });
    expect(out.billing).toMatchObject({ status: "paused", hasPaymentMethod: true, hold: { reason: "trial_paused" } });
    const post = calls.find((c) => c.fn === "post");
    expect(post.url).toBe("http://provisioner:8080/v1/billing/resume");
    expect(post.opts.headers["Idempotency-Key"]).toBe(KEY);
  });

  it("no card yet is CardRequired, and a bad key asks nothing", () => {
    expect(
      run("billing/resume", `{ idempotencyKey = "${KEY}" }`, {
        "/v1/billing/resume": { status: 409, body: refusal("CardRequired") },
      }).out,
    ).toEqual({ error: "CardRequired", message: "Add a card first, then retry." });
    for (const [status, code] of [
      [402, "PaymentFailed"],
      [402, "PaymentActionRequired"],
      [409, "BillingInProgress"],
      [409, "CardChanged"],
      [403, "AccountSuspended"],
    ] as const) {
      expect(
        run("billing/resume", `{ idempotencyKey = "${KEY}" }`, {
          "/v1/billing/resume": { status, body: refusal(code) },
        }).out.error,
      ).toBe(code);
    }
    const bad = run("billing/resume", `{ idempotencyKey = "nope" }`);
    expect(bad.out.error).toBe("InvalidRequest");
    expect(bad.calls.filter((c) => c.fn === "post")).toEqual([]);
  });
});

describe("billing.recover", () => {
  it("starts the recovery Checkout and returns only its URL", () => {
    const { out, calls } = run("billing/recover", `{ idempotencyKey = "${KEY}" }`, {
      "/v1/billing/recover": {
        status: 200,
        body: `{ url = "https://checkout.stripe.com/c/pay/cs_test_r", session_id = "cs_test_r", expires_at = "2026-12-22T15:00:00Z" }`,
      },
    });
    expect(out).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_r", sessionId: "cs_test_r", expiresAt: "2026-12-22T15:00:00Z" });
    const post = calls.find((c) => c.fn === "post");
    expect(post.url).toBe("http://provisioner:8080/v1/billing/recover");
    expect(post.opts.headers["Idempotency-Key"]).toBe(KEY);
    expect(post.opts.body).toBeUndefined();
  });

  it("passes its refusals through, and refuses a foreign URL", () => {
    for (const [status, code] of [
      [409, "RecoveryNotAvailable"],
      [409, "CheckoutInProgress"],
      [403, "AccountSuspended"],
      [503, "BillingUnavailable"],
      [502, "BillingProviderError"],
      [409, "RecoveryPending"],
      [409, "RecoveryNeedsSupport"],
      [409, "ProjectBilling"],
    ] as const) {
      expect(
        run("billing/recover", `{ idempotencyKey = "${KEY}" }`, { "/v1/billing/recover": { status, body: refusal(code) } }).out.error,
      ).toBe(code);
    }
    expect(
      run("billing/recover", `{ idempotencyKey = "${KEY}" }`, {
        "/v1/billing/recover": { status: 200, body: `{ url = "https://example.com/x" }` },
      }).out.error,
    ).toBe("Upstream");
    const bad = run("billing/recover", `{ idempotencyKey = "nope" }`);
    expect(bad.out.error).toBe("InvalidRequest");
    expect(bad.calls.filter((c) => c.fn === "post")).toEqual([]);
  });
});

const OTHER = "22222222-2222-4222-8222-222222222222";

describe("per-project billing on actor.getAccount", () => {
  const account = (extra: string) => ({
    "/v1/account": { status: 200, body: `{ instance_count = 1${extra} }` },
  });

  it("carries each project's subscription and each reservation, field by field", () => {
    const { out } = run(
      "actor/getAccount",
      "{}",
      account(`, billing = { status = "none", billing_model = "project", trial_available = false, projects = {
        { tenant_id = "${ID}", slug = "my-app", status = "past_due", plan = "pro", trial_ends_at = "nope",
          current_period_end = "2026-12-21T15:00:00Z", cancel_at_period_end = true,
          pending_plan = { plan = "starter", at = "2026-12-21T15:00:00Z" },
          action_required = { invoice_url = "https://invoice.stripe.com/i/x" }, recovery = { available = true },
          replace_card = { available = true },
          hold = { reason = "payment_failed", at = "2026-12-10T15:00:00Z", data_kept_until = "2027-01-09T15:00:00Z" },
          comped = false, discounted = true, subscription_id = "sub_secret" },
        { tenant_id = "${OTHER}", slug = "cb", status = "none", plan = "starter", unsubscribed_at = "2027-02-01T00:00:00Z",
          hold = { reason = "closed_beta_ended", at = "2027-02-01T00:00:00Z" }, comped = false, discounted = false },
        { tenant_id = "not-an-id", slug = "bad" },
      }, reservations = {
        { id = "${OTHER}", slug = "next", plan = "starter", expires_at = "2026-12-12T15:00:00Z", closing = false,
          checkout_url = "https://checkout.stripe.com/c/pay/cs_test_n", checkout_session = "cs_secret" },
        { id = "${ID}", slug = "late", plan = "pro", expires_at = "2026-12-12T15:00:00Z", closing = true,
          checkout_url = "https://checkout.stripe.com/c/pay/cs_test_l" },
        { id = "${ID}", slug = "elsewhere", plan = "pro", expires_at = "2026-12-12T15:00:00Z",
          checkout_url = "https://example.com/x" },
      } }`),
    );
    expect(out.billing.projects).toEqual([
      {
        id: ID,
        slug: "my-app",
        status: "past_due",
        plan: "pro",
        currentPeriodEnd: "2026-12-21T15:00:00Z",
        cancelAtPeriodEnd: true,
        pendingPlan: { plan: "starter", at: "2026-12-21T15:00:00Z" },
        actionRequired: { invoiceUrl: "https://invoice.stripe.com/i/x" },
        recoveryAvailable: true,
        replaceCardAvailable: true,
        hold: { reason: "payment_failed", at: "2026-12-10T15:00:00Z", dataKeptUntil: "2027-01-09T15:00:00Z" },
        comped: false,
        discounted: true,
      },
      {
        id: OTHER,
        slug: "cb",
        status: "none",
        plan: "starter",
        cancelAtPeriodEnd: false,
        recoveryAvailable: false,
        replaceCardAvailable: false,
        hold: { reason: "closed_beta_ended", at: "2027-02-01T00:00:00Z" },
        unsubscribedAt: "2027-02-01T00:00:00Z",
        comped: false,
        discounted: false,
      },
    ]);
    expect(out.billing.billingModel).toBe("project");
    expect(out.billing.trialAvailable).toBe(false);
    expect(out.billing.reservations).toEqual([
      { id: OTHER, slug: "next", plan: "starter", expiresAt: "2026-12-12T15:00:00Z", closing: false, checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_n" },
      { id: ID, slug: "late", plan: "pro", expiresAt: "2026-12-12T15:00:00Z", closing: true },
      { id: ID, slug: "elsewhere", plan: "pro", expiresAt: "2026-12-12T15:00:00Z", closing: false },
    ]);
  });

  it("passes trial_available through as a boolean, and leaves anything else out", () => {
    const read = (v: string) => run("actor/getAccount", "{}", account(`, billing = { status = "none", billing_model = "project"${v} }`)).out.billing;
    expect(read(", trial_available = true").trialAvailable).toBe(true);
    expect(read(", trial_available = false").trialAvailable).toBe(false);
    expect(read(', trial_available = "yes"').trialAvailable).toBeUndefined();
    expect(read("").trialAvailable).toBeUndefined();
  });
});

describe("server.createInstance on per-project billing", () => {
  it("hands back the reservation and its Checkout when the project waits on one", () => {
    const { out, calls } = run("server/createInstance", `{ slug = "my-app", plan = "pro", withCard = false, idempotencyKey = "${KEY}" }`, {
      "/v1/tenants": {
        status: 202,
        body: `{ reservation = { id = "${ID}", slug = "my-app", plan = "pro", expires_at = "2026-12-12T15:00:00Z" },
          checkout = { url = "https://checkout.stripe.com/c/pay/cs_test_p", session_id = "cs_test_p", expires_at = "2026-12-12T14:45:00Z" } }`,
      },
    });
    expect(out).toEqual({
      reservation: { id: ID, slug: "my-app", plan: "pro", expiresAt: "2026-12-12T15:00:00Z" },
      checkout: { url: "https://checkout.stripe.com/c/pay/cs_test_p", sessionId: "cs_test_p", expiresAt: "2026-12-12T14:45:00Z" },
    });
    const post = calls.find((c) => c.fn === "post");
    expect(bodyOf(post).with_card).toBe(false);
  });

  it("leaves the card to the provisioner unless asked, and refuses a Checkout off Stripe", () => {
    const { calls } = run("server/createInstance", `{ slug = "my-app", plan = "pro", idempotencyKey = "${KEY}" }`);
    expect(bodyOf(calls.find((c) => c.fn === "post")).with_card).toBeUndefined();
    const foreign = run("server/createInstance", `{ slug = "my-app", plan = "pro", idempotencyKey = "${KEY}" }`, {
      "/v1/tenants": {
        status: 202,
        body: `{ reservation = { id = "${ID}", slug = "my-app", plan = "pro" }, checkout = { url = "https://example.com/x", session_id = "cs_test_p" } }`,
      },
    });
    expect(foreign.out.error).toBe("Upstream");
    const bad = run("server/createInstance", `{ slug = "my-app", plan = "pro", withCard = "yes", idempotencyKey = "${KEY}" }`);
    expect(bad.out.error).toBe("InvalidRequest");
  });

  it("passes the reservation refusals through", () => {
    for (const [status, code] of [
      [409, "TooManyReservations"],
      [503, "NoCapacity"],
      [409, "TrialPoolFull"],
      [503, "BillingUnavailable"],
    ] as const) {
      const { out } = run("server/createInstance", `{ slug = "my-app", plan = "pro", idempotencyKey = "${KEY}" }`, {
        "/v1/tenants": { status, body: refusal(code) },
      });
      expect(out.error).toBe(code);
    }
  });
});

describe("billing.subscribeProject", () => {
  it("starts the project's Checkout and returns only its URL", () => {
    const { out, calls } = run("billing/subscribeProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/billing/projects/${ID}/subscribe`]: {
        status: 200,
        body: `{ url = "https://checkout.stripe.com/c/pay/cs_test_s", session_id = "cs_test_s", expires_at = "2026-12-22T15:00:00Z" }`,
      },
    });
    expect(out).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_s", sessionId: "cs_test_s", expiresAt: "2026-12-22T15:00:00Z" });
    const post = calls.find((c) => c.fn === "post");
    expect(post.opts.headers["X-Actor-Access"]).toBe("full");
  });

  it("passes its refusals through and checks its input", () => {
    for (const [status, code] of [
      [409, "AlreadySubscribed"],
      [403, "InviteRequired"],
      [409, "TooEarly"],
      [409, "NotRequired"],
      [409, "CheckoutInProgress"],
      [409, "RecoveryInProgress"],
      [400, "PlanNotOffered"],
      [403, "AccountSuspended"],
      [404, "NotFound"],
    ] as const) {
      expect(
        run("billing/subscribeProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
          [`/v1/billing/projects/${ID}/subscribe`]: { status, body: refusal(code) },
        }).out.error,
      ).toBe(code);
    }
    const twice = run("billing/subscribeProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/billing/projects/${ID}/subscribe`]: { status: 409, body: refusal("AlreadySubscribed") },
    });
    expect(twice.out.message).toBe("This project already has a subscription.");
    const member = run("billing/subscribeProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      "?member_did=did%3Aplc%3Aalice": { status: 200, body: `{ tenants = { { id = "t1" } } }` },
    }, { customer: false });
    expect(member.out.error).toBe("InviteRequired");
    const uninvited = run("billing/subscribeProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/billing/projects/${ID}/subscribe`]: { status: 403, body: refusal("InviteRequired") },
    });
    expect(uninvited.out.message).toBe("Subscribing a project needs a beta invite.");
    const bad = run("billing/subscribeProject", `{ id = "../x", idempotencyKey = "${KEY}" }`);
    expect(bad.out.error).toBe("InvalidRequest");
    expect(bad.calls.filter((c) => c.fn === "post")).toEqual([]);
  });
});

describe("billing.recoverProject", () => {
  it("starts the project's recovery Checkout", () => {
    const { out, calls } = run("billing/recoverProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`/v1/billing/projects/${ID}/recover`]: {
        status: 200,
        body: `{ url = "https://checkout.stripe.com/c/pay/cs_test_r", session_id = "cs_test_r", expires_at = "2026-12-22T15:00:00Z" }`,
      },
    });
    expect(out.url).toBe("https://checkout.stripe.com/c/pay/cs_test_r");
    expect(calls.find((c) => c.fn === "post").url).toBe(`http://provisioner:8080/v1/billing/projects/${ID}/recover`);
    expect(
      run("billing/recoverProject", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
        [`/v1/billing/projects/${ID}/recover`]: { status: 409, body: refusal("RecoveryNotAvailable") },
      }).out.error,
    ).toBe("RecoveryNotAvailable");
  });
});

describe("billing.cancelReservation", () => {
  it("releases the reservation, or says it was paid", () => {
    const { out, calls } = run("billing/cancelReservation", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
      [`delete /v1/billing/reservations/${ID}`]: { status: 200, body: `{ released = true }` },
    });
    expect(out).toEqual({});
    expect(calls.find((c) => c.fn === "delete").url).toBe(`http://provisioner:8080/v1/billing/reservations/${ID}`);
    expect(
      run("billing/cancelReservation", `{ id = "${ID}", idempotencyKey = "${KEY}" }`, {
        [`delete /v1/billing/reservations/${ID}`]: { status: 409, body: refusal("ReservationPaid") },
      }).out.error,
    ).toBe("ReservationPaid");
  });
});

describe("billing.createPortalSession per project", () => {
  it("cancels one project's subscription", () => {
    const { out, calls } = run("billing/createPortalSession", `{ flow = "cancel", project = "${ID}", idempotencyKey = "${KEY}" }`, {
      "/v1/billing/portal": { status: 200, body: `{ url = "https://billing.stripe.com/p/session/x" }` },
    });
    expect(out).toEqual({ url: "https://billing.stripe.com/p/session/x" });
    expect(bodyOf(calls.find((c) => c.fn === "post"))).toEqual({ flow: "subscription_cancel", project: ID });
  });

  it("takes a project only with the cancel flow, and passes ProjectBilling through", () => {
    for (const input of [`{ project = "${ID}", idempotencyKey = "${KEY}" }`, `{ flow = "cancel", project = "x", idempotencyKey = "${KEY}" }`]) {
      const bad = run("billing/createPortalSession", input);
      expect(bad.out.error).toBe("InvalidRequest");
      expect(bad.calls.filter((c) => c.fn === "post")).toEqual([]);
    }
    expect(
      run("billing/createPortalSession", `{ flow = "cancel", idempotencyKey = "${KEY}" }`, {
        "/v1/billing/portal": { status: 409, body: refusal("ProjectBilling") },
      }).out.error,
    ).toBe("ProjectBilling");
  });
});

describe("project overage", () => {
  const OWNED = { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }` };
  const GROUP = (roles: string) => ({
    status: 200,
    body: `{ tenant = { id = "${ID}", owner_did = "did:plc:team" }, role = "member", grant = { roles = { ${roles} } } }`,
  });
  const OVERAGE = `{
    enabled = true, cap_cents = 500, enabled_at = "2026-12-16T20:00:00Z", spent_cents = 120, storage_cents = 20,
    period = { start = "2026-12-01", ["end"] = "2027-01-01" }, can_enable = true, exempt = false,
    exempt_until = __null, ingest_stopped = { since = "2026-12-16T21:00:00Z", reason = "spend_cap" },
    enabled_by = "did:plc:alice",
  }`;
  const PUBLIC = {
    enabled: true,
    capCents: 500,
    enabledAt: "2026-12-16T20:00:00Z",
    spentCents: 120,
    storageCents: 20,
    period: { start: "2026-12-01", end: "2027-01-01" },
    canEnable: true,
    exempt: false,
    ingestStopped: { since: "2026-12-16T21:00:00Z", reason: "spendCap" },
  };

  it("reads the owner's project, and only the fields the lexicon names", () => {
    const { out, calls } = run("billing/getProjectOverage", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: OWNED,
      [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
    });
    expect(out).toEqual(PUBLIC);
    expect(calls.filter((c) => c.fn === "get").map((c) => c.url)).toEqual([
      `http://provisioner:8080/v1/tenants/${ID}`,
      `http://provisioner:8080/v1/tenants/${ID}/overage`,
    ]);
  });

  it("names each stop reason, and drops one it doesn't know", () => {
    for (const [reason, named] of [
      ["allowance_live", "allowanceLive"],
      ["allowance_backfill", "allowanceBackfill"],
      ["spend_cap", "spendCap"],
      ["someday", undefined],
    ] as const) {
      const { out } = run("billing/getProjectOverage", `{ id = "${ID}" }`, {
        [`/v1/tenants/${ID}`]: OWNED,
        [`/v1/tenants/${ID}/overage`]: {
          status: 200,
          body: `{ enabled = false, spent_cents = 0, period = { start = "2026-12-01", ["end"] = "2027-01-01" },
                   can_enable = true, exempt = false, ingest_stopped = { since = "2026-12-16T21:00:00Z", reason = "${reason}" } }`,
        },
      });
      expect(out.ingestStopped?.reason).toBe(named);
    }
  });

  it("refuses another owner's project before asking for its overage", () => {
    const { out, calls } = run("billing/getProjectOverage", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:bob" } }` },
    });
    expect(out.error).toBe("NotFound");
    expect(calls.filter((c) => c.fn === "get").map((c) => c.url)).toEqual([`http://provisioner:8080/v1/tenants/${ID}`]);
  });

  it("turns overage on with the cap, keyed", () => {
    const { out, calls } = run(
      "billing/setProjectOverage",
      `{ id = "${ID}", enabled = true, capCents = 500, idempotencyKey = "${KEY}" }`,
      {
        [`/v1/tenants/${ID}`]: OWNED,
        [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
      },
    );
    expect(out).toEqual(PUBLIC);
    const put = calls.find((c) => c.fn === "put");
    expect(put.url).toBe(`http://provisioner:8080/v1/tenants/${ID}/overage`);
    expect(bodyOf(put)).toEqual({ enabled: true, cap_cents: 500 });
    expect(put.opts.headers["Idempotency-Key"]).toBe(KEY);
  });

  it("turns it off without a cap", () => {
    const { calls } = run(
      "billing/setProjectOverage",
      `{ id = "${ID}", enabled = false, capCents = 500, idempotencyKey = "${KEY}" }`,
      {
        [`/v1/tenants/${ID}`]: OWNED,
        [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
      },
    );
    expect(bodyOf(calls.find((c) => c.fn === "put"))).toEqual({ enabled: false });
  });

  it("takes a whole-number cap the host hands over as a float", () => {
    const { calls } = run(
      "billing/setProjectOverage",
      `{ id = "${ID}", enabled = true, capCents = 500.0, idempotencyKey = "${KEY}" }`,
      {
        [`/v1/tenants/${ID}`]: OWNED,
        [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
      },
    );
    const put = calls.find((c) => c.fn === "put");
    expect(put.opts.body).toMatch(/"cap_cents":500[,}]/);
  });

  it("checks its input before calling the provisioner", () => {
    for (const [input, code] of [
      [`{ id = "${ID}", enabled = true, idempotencyKey = "${KEY}" }`, "CapRequired"],
      [`{ id = "${ID}", enabled = true, capCents = 99, idempotencyKey = "${KEY}" }`, "CapOutOfRange"],
      [`{ id = "${ID}", enabled = true, capCents = 10000001, idempotencyKey = "${KEY}" }`, "CapOutOfRange"],
      [`{ id = "${ID}", enabled = true, capCents = 150.5, idempotencyKey = "${KEY}" }`, "CapOutOfRange"],
      [`{ id = "${ID}", enabled = true, capCents = "500", idempotencyKey = "${KEY}" }`, "CapOutOfRange"],
      [`{ id = "${ID}", enabled = "yes", capCents = 500, idempotencyKey = "${KEY}" }`, "InvalidRequest"],
      [`{ id = "../x", enabled = false, idempotencyKey = "${KEY}" }`, "InvalidRequest"],
      [`{ id = "${ID}", enabled = false }`, "InvalidRequest"],
    ] as const) {
      const { out, calls } = run("billing/setProjectOverage", input, { [`/v1/tenants/${ID}`]: OWNED });
      expect(out.error).toBe(code);
      expect(calls.filter((c) => c.fn === "put")).toEqual([]);
    }
  });

  it("passes the provisioner's refusals through", () => {
    for (const [status, code] of [
      [403, "CardRequired"],
      [403, "BillingHold"],
      [402, "PaymentRequired"],
      [400, "CapOutOfRange"],
      [404, "NotFound"],
      [403, "AccountSuspended"],
    ] as const) {
      const { out } = run(
        "billing/setProjectOverage",
        `{ id = "${ID}", enabled = true, capCents = 500, idempotencyKey = "${KEY}" }`,
        {
          [`/v1/tenants/${ID}`]: OWNED,
          [`/v1/tenants/${ID}/overage`]: { status, body: refusal(code) },
        },
      );
      expect(out.error).toBe(code);
    }
  });

  it("lets any member of the project's group read it, and only billing members change it", () => {
    const read = run("billing/getProjectOverage", `{ id = "${ID}" }`, {
      [`/v1/tenants/${ID}`]: GROUP(`"deployer"`),
      [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
    });
    expect(read.out).toEqual(PUBLIC);
    const set = (roles: string) =>
      run(
        "billing/setProjectOverage",
        `{ id = "${ID}", enabled = true, capCents = 500, idempotencyKey = "${KEY}" }`,
        {
          [`/v1/tenants/${ID}`]: GROUP(roles),
          [`/v1/tenants/${ID}/overage`]: { status: 200, body: OVERAGE },
        },
      );
    const refused = set(`"deployer"`);
    expect(refused.out.error).toBe("InsufficientRole");
    expect(refused.calls.some((c) => c.url?.endsWith("/overage"))).toBe(false);
    const allowed = set(`"billing"`);
    expect(allowed.out).toEqual(PUBLIC);
    expect(allowed.calls.some((c) => c.url?.endsWith("/overage"))).toBe(true);
  });
});
