/**
 * at.happyproto.server.getStorage and setStorageLimit, executed: generated
 * from source as `bun run gen` does and run under Lua 5.4 against stub
 * modules.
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
const SCRIPTS: Record<string, string> = {
  get: await generated("src/at/happyproto/server/getStorage.lua"),
  set: await generated("src/at/happyproto/server/setStorageLimit.lua"),
};

const HP = "did:plc:hp";
const CUSTOMERS = `at://${HP}/space/at.happyproto.customers/main`;
const KEY = "4f0c2e3a-1b2c-4d5e-8f90-123456789abc";
const ID = "11111111-1111-4111-8111-111111111111";
const ENV = `{ HAPPYPROTO_DID = "${HP}", PROVISIONER_URL = "http://provisioner:8080/", PROVISIONER_TOKEN = "tok" }`;

function run(
  script: "get" | "set",
  input: string,
  replies: Record<string, { status: number; body: string }>,
): { out: any; calls: any[] } {
  if (!lua) {
    throw new Error(
      "no lua on PATH, so the storage scripts were never executed. " +
        "Install Lua (macOS: brew install lua; Ubuntu: apt-get install -y lua5.4). " +
        "To run deliberately without it, set ALLOW_SKIP_LUA=1.",
    );
  }
  const entries = Object.entries(replies);
  const decoded = entries.map(([, r], i) => `__decoded['{"r":${i}}'] = ${r.body}`);
  const routes = entries
    .map(([route, r], i) => {
      const [, method, suffix] = route.match(/^(?:(get|put) )?(.*)$/)!;
      const when = method ? `method == "${method}" and ` : "";
      return `if ${when}url:sub(-${suffix.length}) == "${suffix}" then return { status = ${r.status}, body = '{"r":${i}}', headers = {} } end`;
    })
    .join("\n  ");
  const source = [
    HARNESS,
    SCRIPTS[script],
    `__access = function(uri, did) return uri == "${CUSTOMERS}" and "read" or nil end`,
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

const OWNED = { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:alice" }, role = "owner" }` };
const GROUP = (roles: string) => ({
  status: 200,
  body: `{ tenant = { id = "${ID}", owner_did = "did:plc:team" }, role = "member", grant = { roles = { ${roles} } } }`,
});
const STORAGE = `{
  included_gb = 5, limit = { mode = "custom", gb = 12 }, max_gb = 250,
  used_bytes = 7516192768, used_at = "2027-03-04T10:00:00Z",
  price_usd_per_gb_second = "0.00000006",
  overage = {
    enabled = true, charged_from = "2027-02-01T00:00:00Z",
    period = { start = "2027-03-01T00:00:00Z", ["end"] = "2027-04-01T00:00:00Z" },
    gb_seconds = 1000000, billable_gb_seconds = 900000, cents = 5, charged_cents = 5,
    host_id = "internal",
  },
  tenant_owner = "internal",
}`;
const PUBLIC = {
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
};
const bodyOf = (call: any) => JSON.parse(call?.opts?.body ?? "null");

describe("server.getStorage", () => {
  it("maps the provisioner's answer field by field, dollars to cents", () => {
    const { out } = run("get", `{ id = "${ID}" }`, {
      [`get /v1/tenants/${ID}/storage`]: { status: 200, body: STORAGE },
      [`get /v1/tenants/${ID}`]: OWNED,
    });
    expect(out).toEqual(PUBLIC);
  });

  it("any member of the project's group reads it", () => {
    const { out } = run("get", `{ id = "${ID}" }`, {
      [`get /v1/tenants/${ID}/storage`]: { status: 200, body: STORAGE },
      [`get /v1/tenants/${ID}`]: GROUP(`"member"`),
    });
    expect(out).toEqual(PUBLIC);
  });

  it("an unset charge date stays unset", () => {
    const { out } = run("get", `{ id = "${ID}" }`, {
      [`get /v1/tenants/${ID}/storage`]: {
        status: 200,
        body: STORAGE.replace(`charged_from = "2027-02-01T00:00:00Z"`, `charged_from = __null`),
      },
      [`get /v1/tenants/${ID}`]: OWNED,
    });
    expect(out.overage.chargedFrom).toBeUndefined();
  });

  it("another owner's instance is NotFound, and its storage is never read", () => {
    const { out, calls } = run("get", `{ id = "${ID}" }`, {
      [`get /v1/tenants/${ID}`]: { status: 200, body: `{ tenant = { id = "${ID}", owner_did = "did:plc:bob" } }` },
    });
    expect(out.error).toBe("NotFound");
    expect(calls.some((c) => c.url?.endsWith("/storage"))).toBe(false);
  });

  it("refuses an id that isn't a UUID", () => {
    expect(run("get", `{ id = "../plans" }`, {}).out.error).toBe("InvalidRequest");
  });
});

describe("server.setStorageLimit", () => {
  const set = (fields: string, reply = { status: 200, body: STORAGE }) =>
    run("set", `{ id = "${ID}", idempotencyKey = "${KEY}", ${fields} }`, {
      [`put /v1/tenants/${ID}/storage`]: reply,
      [`get /v1/tenants/${ID}`]: OWNED,
    });

  it("sends a custom limit with the price agreed to, under the idempotency key", () => {
    const { out, calls } = set(`mode = "custom", gb = 12, pricePerGbSecondUsd = "0.00000006"`);
    expect(out).toEqual(PUBLIC);
    const put = calls.find((c) => c.fn === "put");
    expect(put.url).toBe(`http://provisioner:8080/v1/tenants/${ID}/storage`);
    expect(put.opts.headers["Idempotency-Key"]).toBe(KEY);
    expect(bodyOf(put)).toEqual({ limit: 12, price: "0.00000006" });
  });

  it("sends plan and uncapped by name", () => {
    const plan = set(`mode = "plan"`);
    expect(bodyOf(plan.calls.find((c) => c.fn === "put"))).toEqual({ limit: "plan" });
    const uncapped = set(`mode = "uncapped", pricePerGbSecondUsd = "0.00000006"`);
    expect(bodyOf(uncapped.calls.find((c) => c.fn === "put"))).toEqual({ limit: "uncapped", price: "0.00000006" });
  });

  it("refuses an unknown mode, a custom limit without whole GB, and a bad key", () => {
    expect(set(`mode = "lots"`).out.error).toBe("InvalidRequest");
    expect(set(`mode = "custom"`).out.error).toBe("InvalidRequest");
    expect(set(`mode = "custom", gb = 7.5`).out.error).toBe("InvalidRequest");
    const badKey = run("set", `{ id = "${ID}", idempotencyKey = "nope", mode = "plan" }`, {});
    expect(badKey.out.error).toBe("InvalidRequest");
  });

  it("passes the storage refusals through with their messages", () => {
    for (const code of ["InvalidLimit", "PriceChanged", "StorageBelowUsage", "OverageOff"]) {
      const { out } = set(`mode = "custom", gb = 12, pricePerGbSecondUsd = "0.00000006"`, {
        status: code === "InvalidLimit" ? 400 : 409,
        body: `{ error = "${code}", message = "said by the provisioner" }`,
      });
      expect(out).toEqual({ error: code, message: "said by the provisioner" });
    }
  });

  it("a group member needs the billing role, and nothing is sent without it", () => {
    const run2 = (roles: string) =>
      run("set", `{ id = "${ID}", idempotencyKey = "${KEY}", mode = "plan" }`, {
        [`put /v1/tenants/${ID}/storage`]: { status: 200, body: STORAGE },
        [`get /v1/tenants/${ID}`]: GROUP(roles),
      });
    const refused = run2(`"member"`);
    expect(refused.out.error).toBe("InsufficientRole");
    expect(refused.calls.some((c) => c.fn === "put")).toBe(false);
    expect(run2(`"billing"`).out).toEqual(PUBLIC);
  });

  it("anything else is Upstream", () => {
    const { out } = set(`mode = "plan"`, { status: 500, body: `{ error = "Internal", message = "secret detail" }` });
    expect(out.error).toBe("Upstream");
  });
});
