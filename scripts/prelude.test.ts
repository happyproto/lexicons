/**
 * The prelude, executed. Every block is loaded into a real Lua interpreter
 * behind stub modules for what HappyView provides, and small snippets call
 * the helpers and report what they returned.
 *
 * The structure rules prove each script CALLS the gate; these prove the gate
 * does what a gate must, including failing closed on every misconfiguration
 * a live instance can have.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parsePrelude } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

// Same policy as luac in structure.test.ts: a deliberate opt-out is fine, an
// accidental one is not.
const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);


const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
// Every block, in file order: the emit order a script taking all of them gets.
const PRELUDE = [...prelude.values()].join("\n\n");

type Call = {
  fn: string;
  uri?: string;
  did?: string;
  url?: string;
  opts?: any;
  job_type?: string;
  input?: any;
};
type Run = { r1: any; r2: any; log: any[]; calls: Call[] };

const list = (x: unknown) => (Array.isArray(x) ? x : []);

/** Run `snippet` as a function body after the prelude; report what it returned. */
function run(snippet: string): Run {
  if (!lua) {
    // FAIL, do not skip: these are the only tests that execute the gate.
    throw new Error(
      "no lua on PATH, so the prelude was never executed. " +
        "Install Lua (macOS: brew install lua; Ubuntu: apt-get install -y lua5.4). " +
        "To run deliberately without it, set ALLOW_SKIP_LUA=1.",
    );
  }
  const source = [
    HARNESS,
    PRELUDE,
    `local __out = table.pack((function()\n${snippet}\nend)())`,
    "io.write(__encode({ r1 = __out[1], r2 = __out[2], log = __log, calls = __calls }))",
  ].join("\n\n");

  const result = Bun.spawnSync([lua, "-"], { stdin: new TextEncoder().encode(source) });
  const stdout = new TextDecoder().decode(result.stdout);
  if (result.exitCode !== 0) {
    throw new Error(`lua exited ${result.exitCode}:\n${new TextDecoder().decode(result.stderr)}`);
  }
  const out = JSON.parse(stdout);
  return { r1: out.r1 ?? null, r2: out.r2 ?? null, log: list(out.log), calls: list(out.calls) };
}

const it = skipLua ? test.skip : test;

const TOKEN = "tok-7f3a9c";
const HAPPYPROTO = "did:plc:hp";
const CUSTOMERS = `at://${HAPPYPROTO}/space/at.happyproto.customers/main`;
const ADMINS = `at://${HAPPYPROTO}/space/at.happyproto.admin/main`;
const ENV = `{
  HAPPYPROTO_DID = "${HAPPYPROTO}",
  PROVISIONER_URL = "http://provisioner:8080/",
  PROVISIONER_TOKEN = "${TOKEN}",
  HAPPYPROTO_CLICKHOUSE_URL = "http://clickhouse:8123",
  HAPPYPROTO_CLICKHOUSE_USER = "readonly",
  HAPPYPROTO_CLICKHOUSE_PASSWORD = "pw",
  HAPPYPROTO_CLICKHOUSE_DB = "telemetry",
}`;
const CTX = `{ caller_did = "did:plc:alice", env = ${ENV} }`;

describe("toolchain", () => {
  test("a Lua interpreter is installed", () => {
    if (skipLua) return;
    expect(lua).not.toBeNull();
  });
});

describe("open signup", () => {
  const OPEN = `{ HAPPYPROTO_DID = "${HAPPYPROTO}", HAPPYPROTO_SIGNUP = "open" }`;

  it("while open, the customer gate admits any signed-in caller without asking the space", () => {
    const { r1, calls } = run(`return gate_customer({ caller_did = "did:plc:stranger", env = ${OPEN} })`);
    expect(r1).toBeNull();
    expect(calls).toEqual([]);
  });

  it("while open, a signed-out caller is still AuthRequired, and staff still need the admin space", () => {
    expect(run(`return gate_customer({ caller_did = nil, env = ${OPEN} })`).r1.error).toBe("AuthRequired");
    expect(run(`return gate_admin({ caller_did = "did:plc:stranger", env = ${OPEN} })`).r1.error).toBe("Forbidden");
  });

  it("while open, a missing HAPPYPROTO_DID still fails closed", () => {
    const { r1 } = run(`return gate_customer({ caller_did = "did:plc:stranger", env = { HAPPYPROTO_SIGNUP = "open" } })`);
    expect(r1.error).toBe("Forbidden");
  });

  it("anything but exactly open keeps the gate to members", () => {
    for (const value of ['"Open"', '"true"', '""', "nil"]) {
      const env = `{ HAPPYPROTO_DID = "${HAPPYPROTO}", HAPPYPROTO_SIGNUP = ${value} }`;
      const { r1 } = run(`return gate_customer({ caller_did = "did:plc:stranger", env = ${env} })`);
      expect(r1.error).toBe("Forbidden");
    }
  });

  it("in_customers_space reports membership whatever signup says", () => {
    const member = `__access = function(uri, did) return uri == "${CUSTOMERS}" and "read" or nil end`;
    expect(run(`return in_customers_space({ caller_did = "did:plc:x", env = ${OPEN} })`).r1).toBe(false);
    expect(run(`${member}\nreturn in_customers_space({ caller_did = "did:plc:x", env = ${OPEN} })`).r1).toBe(true);
  });
});

describe("gate", () => {
  it("no caller is AuthRequired", () => {
    for (const caller of ["nil", '""']) {
      const { r1, calls } = run(`return gate_customer({ caller_did = ${caller}, env = ${ENV} })`);
      expect(r1.error).toBe("AuthRequired");
      expect(calls).toEqual([]);
    }
  });

  // Unset, empty, not a DID, and a DID with something after it that would
  // aim the derived uri somewhere else.
  const BAD_DIDS = [
    "{}",
    '{ HAPPYPROTO_DID = "" }',
    '{ HAPPYPROTO_DID = "hp" }',
    '{ HAPPYPROTO_DID = "did:plc:hp/space/x" }',
    "{ HAPPYPROTO_DID = 7 }",
    "nil",
  ];

  it("a missing, empty or malformed HAPPYPROTO_DID is Forbidden, without asking a space", () => {
    for (const env of BAD_DIDS) {
      for (const gate of ["gate_customer", "gate_admin"]) {
        const { r1, calls } = run(`return ${gate}({ caller_did = "did:plc:alice", env = ${env} })`);
        expect([env, gate, r1.error]).toEqual([env, gate, "Forbidden"]);
        expect(calls).toEqual([]);
      }
    }
  });

  it("a space variable names the space without HAPPYPROTO_DID", () => {
    const { r1, calls } = run(`
      __access = function() return "read" end
      return gate_admin({ caller_did = "did:plc:alice", env = { HAPPYPROTO_ADMIN_SPACE = "${ADMINS}" } })`);
    expect(r1).toBeNull();
    expect(calls).toEqual([{ fn: "access", uri: ADMINS, did: "did:plc:alice" }]);
  });

  it("a space variable that addresses no space of its type is Forbidden, without asking a space", () => {
    const { r1, calls } = run(`return gate_admin({ caller_did = "did:plc:alice", env = {
      HAPPYPROTO_DID = "${HAPPYPROTO}", HAPPYPROTO_ADMIN_SPACE = "${CUSTOMERS}",
    } })`);
    expect(r1.error).toBe("Forbidden");
    expect(calls).toEqual([]);
  });

  it("a space lookup that raises is Forbidden, not an error", () => {
    const { r1 } = run(`
      __access = function() error("happyview-spaces.access: SPACES_DISABLED") end
      return gate_customer(${CTX})`);
    expect(r1.error).toBe("Forbidden");
    expect(r1.message).not.toContain("SPACES_DISABLED");
  });

  it("no access, or any level not on the allowlist, is Forbidden", () => {
    for (const access of ["nil", '"none"', '""', '"bogus"', "true", "1"]) {
      const { r1 } = run(`
        __access = function() return ${access} end
        return gate_customer(${CTX})`);
      expect(r1).toEqual({ error: "Forbidden", message: "Customers only." });
    }
  });

  it("every allowlisted access level passes", () => {
    for (const access of ["read", "read_self", "write"]) {
      const { r1 } = run(`
        __access = function() return "${access}" end
        return gate_customer(${CTX})`);
      expect([access, r1]).toEqual([access, null]);
    }
  });

  it("read access passes, asking the customers space about the caller", () => {
    const { r1, calls } = run(`
      __access = function() return "read" end
      return gate_customer(${CTX})`);
    expect(r1).toBeNull();
    expect(calls).toEqual([{ fn: "access", uri: CUSTOMERS, did: "did:plc:alice" }]);
  });

  it("gate_admin asks the admin space, and only it", () => {
    const { r1, calls } = run(`
      __access = function(uri) if uri == "${ADMINS}" then return "write" end end
      return gate_admin(${CTX})`);
    expect(r1).toBeNull();
    expect(calls).toEqual([{ fn: "access", uri: ADMINS, did: "did:plc:alice" }]);

    const refused = run(`
      __access = function(uri) if uri == "${CUSTOMERS}" then return "read" end end
      return gate_admin(${CTX})`);
    expect(refused.r1).toEqual({ error: "Forbidden", message: "Admins only." });
  });
});

describe("authority", () => {
  it("derives both spaces from HAPPYPROTO_DID", () => {
    const { r1, r2 } = run(`return happyproto_space(${CTX}, ADMIN_SPACE_TYPE),
      happyproto_space(${CTX}, CUSTOMERS_SPACE_TYPE)`);
    expect([r1, r2]).toEqual([ADMINS, CUSTOMERS]);
  });

  it("reads each space from its variable when one is set", () => {
    const admin = "at://did:plc:spaceadmin/space/at.happyproto.admin/main";
    const customers = "at://did:plc:spacecustomers/space/at.happyproto.customers/main";
    const { r1, r2 } = run(`local ctx = { env = { HAPPYPROTO_DID = "${HAPPYPROTO}",
        HAPPYPROTO_ADMIN_SPACE = "${admin}", HAPPYPROTO_CUSTOMERS_SPACE = "${customers}" } }
      return happyproto_space(ctx, ADMIN_SPACE_TYPE), happyproto_space(ctx, CUSTOMERS_SPACE_TYPE)`);
    expect([r1, r2]).toEqual([admin, customers]);
  });

  it("an empty variable is unset, and the space is derived", () => {
    const { r1 } = run(`local ctx = { env = { HAPPYPROTO_DID = "${HAPPYPROTO}", HAPPYPROTO_ADMIN_SPACE = "" } }
      return happyproto_space(ctx, ADMIN_SPACE_TYPE)`);
    expect(r1).toBe(ADMINS);
  });

  it("a variable that addresses no space of its type configures nothing", () => {
    for (const value of [
      "not a uri",
      "at://did:plc:spaceadmin/space/at.happyproto.customers/main",
      "at://did:plc:spaceadmin/space/at.happyproto.admin",
      "at://notadid/space/at.happyproto.admin/main",
    ]) {
      const { r1 } = run(`local ctx = { env = { HAPPYPROTO_DID = "${HAPPYPROTO}", HAPPYPROTO_ADMIN_SPACE = "${value}" } }
        return happyproto_space(ctx, ADMIN_SPACE_TYPE)`);
      expect([value, r1]).toEqual([value, null]);
    }
  });

  it("a missing, empty or malformed HAPPYPROTO_DID derives nothing", () => {
    for (const env of ["{}", '{ HAPPYPROTO_DID = "" }', '{ HAPPYPROTO_DID = "did:plc:a/b" }', "nil"]) {
      const { r1, r2 } = run(`local ctx = { env = ${env} }
        return happyproto_did(ctx), happyproto_space(ctx, ADMIN_SPACE_TYPE)`);
      expect([env, r1, r2]).toEqual([env, null, null]);
    }
  });
});

describe("gate_owner", () => {
  it("admits exactly HAPPYPROTO_DID, without asking any space", () => {
    const { r1, calls } = run(`return gate_owner({ caller_did = "${HAPPYPROTO}", env = ${ENV} })`);
    expect(r1).toBeNull();
    expect(calls).toEqual([]);
  });

  it("refuses anyone else and a signed-out caller as Forbidden", () => {
    for (const caller of ['"did:plc:alice"', '"did:plc:hpx"', '""', "nil"]) {
      const { r1, calls } = run(`return gate_owner({ caller_did = ${caller}, env = ${ENV} })`);
      expect([caller, r1?.error]).toEqual([caller, "Forbidden"]);
      expect(calls).toEqual([]);
    }
  });

  it("refuses everyone when HAPPYPROTO_DID is missing, empty or malformed", () => {
    for (const env of ["{}", '{ HAPPYPROTO_DID = "" }', '{ HAPPYPROTO_DID = "hp" }', "nil"]) {
      for (const caller of ['"did:plc:hp"', '"hp"', '""', "nil"]) {
        const { r1 } = run(`return gate_owner({ caller_did = ${caller}, env = ${env} })`);
        expect([env, caller, r1?.error]).toEqual([env, caller, "Forbidden"]);
      }
    }
  });
});

describe("gate_provisioner", () => {
  const PROV = "did:web:notices.happyproto.at";
  const env = (v: string) => `{ HAPPYPROTO_DID = "${HAPPYPROTO}", PROVISIONER_DID = ${v} }`;

  it("admits exactly PROVISIONER_DID, without asking any space", () => {
    const { r1, calls } = run(`return gate_provisioner({ caller_did = "${PROV}", env = ${env(`"${PROV}"`)} })`);
    expect(r1).toBeNull();
    expect(calls).toEqual([]);
  });

  it("refuses anyone else, HappyProto's own account, and a signed-out caller", () => {
    for (const caller of ['"did:plc:alice"', `"${HAPPYPROTO}"`, `"${PROV}x"`, '""', "nil"]) {
      const { r1, calls } = run(`return gate_provisioner({ caller_did = ${caller}, env = ${env(`"${PROV}"`)} })`);
      expect([caller, r1?.error]).toEqual([caller, "Forbidden"]);
      expect(calls).toEqual([]);
    }
  });

  it("refuses everyone when PROVISIONER_DID is missing, empty, malformed or HAPPYPROTO_DID", () => {
    for (const v of ["nil", '""', '"notices"', `"${HAPPYPROTO}"`]) {
      for (const caller of [`"${PROV}"`, `"${HAPPYPROTO}"`, '"notices"', '""', "nil"]) {
        const { r1 } = run(`return gate_provisioner({ caller_did = ${caller}, env = ${env(v)} })`);
        expect([v, caller, r1?.error]).toEqual([v, caller, "Forbidden"]);
      }
    }
    const { r1 } = run(`return gate_provisioner({ caller_did = "${PROV}" })`);
    expect(r1?.error).toBe("Forbidden");
  });
});

describe("instance_state", () => {
  const state = (tenant: string, op: string) =>
    run(`return instance_state(${tenant}, ${op})`).r1;
  const RUNNING = '{ desired_state = "running", observed_state = "running" }';
  const STOPPED = '{ desired_state = "stopped", observed_state = "stopped" }';
  const BROKEN = '{ desired_state = "running", observed_state = "failed" }';

  it("create pending or running is provisioning, whatever the tenant says", () => {
    for (const status of ["pending", "running"]) {
      expect(state(BROKEN, `{ kind = "create", status = "${status}" }`)).toBe("provisioning");
      expect(state(RUNNING, `{ kind = "create", status = "${status}" }`)).toBe("provisioning");
    }
  });

  it("destroy pending or running is deleting", () => {
    for (const status of ["pending", "running"]) {
      expect(state(RUNNING, `{ kind = "destroy", status = "${status}" }`)).toBe("deleting");
      expect(state(STOPPED, `{ kind = "destroy", status = "${status}" }`)).toBe("deleting");
    }
  });

  it("observed and desired running is running", () => {
    expect(state(RUNNING, "nil")).toBe("running");
    // An operation of another kind, or one that has finished, decides nothing.
    expect(state(RUNNING, '{ kind = "update", status = "running" }')).toBe("running");
    expect(state(RUNNING, '{ kind = "create", status = "succeeded" }')).toBe("running");
  });

  it("a start, stop, update or upgrade in progress follows desired_state", () => {
    // The tenant is mid-change, so observed lags desired. Falling through to
    // "failed" would flash an error for every routine change; the operation
    // field already shows the progress.
    const UPDATING = '{ desired_state = "running", observed_state = "stopped" }';
    const STOPPING = '{ desired_state = "stopped", observed_state = "running" }';
    expect(state(UPDATING, '{ kind = "update", status = "running" }')).toBe("running");
    expect(state(STOPPING, '{ kind = "stop", status = "pending" }')).toBe("stopped");
    for (const kind of ["start", "stop", "update", "upgrade"]) {
      for (const status of ["pending", "running"]) {
        const op = `{ kind = "${kind}", status = "${status}" }`;
        expect([kind, status, state(UPDATING, op)]).toEqual([kind, status, "running"]);
        expect([kind, status, state(BROKEN, op)]).toEqual([kind, status, "running"]);
        expect([kind, status, state(STOPPING, op)]).toEqual([kind, status, "stopped"]);
      }
    }
    // Once the operation has finished, the tenant's own states decide again.
    expect(state(UPDATING, '{ kind = "update", status = "failed" }')).toBe("failed");
  });

  it("desired stopped is stopped", () => {
    expect(state(STOPPED, "nil")).toBe("stopped");
    expect(state('{ desired_state = "stopped", observed_state = "running" }', "nil")).toBe("stopped");
  });

  it("anything else is failed", () => {
    expect(state(BROKEN, "nil")).toBe("failed");
    expect(state('{ desired_state = "running", observed_state = "stopped" }', "nil")).toBe("failed");
    expect(state(BROKEN, '{ kind = "destroy", status = "failed" }')).toBe("failed");
  });
});

describe("instance shapes", () => {
  // Every field the provisioner's Tenant serialises, as GET /v1/tenants sends it.
  const TENANT = `{
    id = "7c6c1a1e-0000-4000-8000-000000000001", slug = "alice", owner_did = "did:plc:alice",
    plan_id = "small", host_id = "7c6c1a1e-0000-4000-8000-0000000000ff",
    happyview_version = "3.0.0-alpha.4", public_url = "https://alice.hpy.at",
    image = "ghcr.io/x/happyview:3.0.0-alpha.4", routed = true,
    desired_state = "running", observed_state = "running", spec_hash = "abc123",
    created_at = "2026-10-01T00:00:00Z", deleted_at = nil, purge_after = "2026-11-01T00:00:00Z",
    purged_at = nil, owner_confirmed_at = "2026-10-01T00:00:01Z",
  }`;
  const LIST_OP = '{ id = "op-1", kind = "create", status = "running", step = "apply" }';
  const FULL_OP = `{
    id = "op-2", tenant_id = "t", kind = "update", status = "failed",
    params = {}, steps = { { name = "plan" }, { name = "apply" } },
    error_code = "NoCapacity", error_message = "no host has room",
    requested_by = "did:plc:alice", created_at = "x",
  }`;

  it("public_instance is exactly the customer shape", () => {
    const { r1 } = run(`return public_instance(${TENANT}, ${LIST_OP})`);
    expect(r1).toEqual({
      id: "7c6c1a1e-0000-4000-8000-000000000001",
      slug: "alice",
      url: "https://alice.hpy.at",
      plan: "small",
      version: "3.0.0-alpha.4",
      state: "provisioning",
      createdAt: "2026-10-01T00:00:00Z",
      operation: { id: "op-1", kind: "create", status: "running", step: "apply" },
    });
  });

  it("public_instance carries the release label and the release on offer", () => {
    const t = TENANT.replace(
      "happyview_version = ",
      `version_label = "3.0.0-alpha.40", available_version = {
        version = "abc1234", label = "3.0.0-alpha.41", released_at = "2026-10-30T06:00:00Z",
      }, happyview_version = `,
    );
    const { r1 } = run(`return public_instance(${t}, nil)`);
    expect(r1.versionLabel).toBe("3.0.0-alpha.40");
    expect(r1.availableVersion).toEqual({
      version: "abc1234", label: "3.0.0-alpha.41", releasedAt: "2026-10-30T06:00:00Z",
    });
  });

  it("public_instance drops an empty label and a malformed offer", () => {
    for (const offer of [
      'nil', '"abc1234"', '{ version = "", released_at = "x" }', '{ version = "abc1234" }',
    ]) {
      const t = TENANT.replace(
        "happyview_version = ",
        `version_label = "", available_version = ${offer}, happyview_version = `,
      );
      const { r1 } = run(`return public_instance(${t}, nil)`);
      expect(r1.versionLabel).toBeUndefined();
      expect(r1.availableVersion).toBeUndefined();
    }
    const t = TENANT.replace(
      "happyview_version = ",
      `available_version = { version = "abc1234", label = "", released_at = "x" }, happyview_version = `,
    );
    expect(run(`return public_instance(${t}, nil)`).r1.availableVersion).toEqual({ version: "abc1234", releasedAt: "x" });
  });

  it("public_instance never carries a provisioner-internal field", () => {
    for (const op of ["nil", LIST_OP, FULL_OP]) {
      const json = JSON.stringify(run(`return public_instance(${TENANT}, ${op})`).r1);
      for (const banned of [
        "host_id", "hostId", "image", "spec_hash", "specHash", "routed",
        "owner_confirmed_at", "ownerConfirmedAt", "purge_after", "purged_at",
        "deleted_at", "owner_did", "ownerDid", "requested_by", "params",
        "error_message", "ghcr.io", "abc123",
      ]) {
        expect(json).not.toContain(banned);
      }
    }
  });

  it("public_operation reads both provisioner operation shapes", () => {
    expect(run(`return public_operation(${FULL_OP})`).r1).toEqual({
      id: "op-2", kind: "update", status: "failed", step: "apply", error: "NoCapacity",
    });
    expect(run("return public_operation(nil)").r1).toBeNull();
  });

  it("admin_instance adds ownership, placement and the raw states", () => {
    const { r1 } = run(`return admin_instance(${TENANT}, nil, "host-a")`);
    expect(r1).toMatchObject({
      id: "7c6c1a1e-0000-4000-8000-000000000001",
      state: "running",
      ownerDid: "did:plc:alice",
      hostId: "7c6c1a1e-0000-4000-8000-0000000000ff",
      hostName: "host-a",
      desiredState: "running",
      observedState: "running",
      routed: true,
    });
    expect(JSON.stringify(r1)).not.toContain("abc123");
  });
});

describe("deployment shapes", () => {
  // Every column the provisioner's Operation serialises.
  const OP = (extra: string) => `{
    id = "op-1", tenant_id = "t-1", kind = "upgrade", status = "succeeded",
    params = { version = { from = "3.0.0-alpha.40", to = "3.0.0-alpha.41" } },
    steps = {
      { name = "apply", status = "succeeded", at = "2026-10-30T01:00:01Z" },
      { name = "healthy", status = "succeeded", at = "2026-10-30T01:00:09Z" },
    },
    requested_by = "did:plc:alice", created_at = "2026-10-30T01:00:00Z",
    started_at = "2026-10-30T01:00:00Z", finished_at = "2026-10-30T01:00:10Z",
    host_id = "h-1", ${extra}
  }`;

  it("public_deployment is exactly the customer shape", () => {
    const { r1 } = run(`return public_deployment(${OP("")}, "did:plc:alice")`);
    expect(r1).toEqual({
      id: "op-1",
      kind: "upgrade",
      isDeployment: true,
      change: { version: { from: "3.0.0-alpha.40", to: "3.0.0-alpha.41" } },
      requestedBy: "owner",
      status: "succeeded",
      createdAt: "2026-10-30T01:00:00Z",
      startedAt: "2026-10-30T01:00:00Z",
      finishedAt: "2026-10-30T01:00:10Z",
    });
  });

  it("never names the host or a staff member", () => {
    const { r1 } = run(`return public_deployment(${OP('requested_by = "did:plc:staff"')}, "did:plc:alice")`);
    expect(r1.requestedBy).toBe("staff");
    expect(JSON.stringify(r1)).not.toContain("did:plc:staff");
    expect(JSON.stringify(r1)).not.toContain("h-1");
    const sys = run(`return public_deployment(${OP('requested_by = "system:reconciler"')}, "did:plc:alice")`);
    expect(sys.r1.requestedBy).toBe("system");
  });

  it("takes the provisioner's word on who is the owner's side", () => {
    const group = "did:plc:alicegroup";
    const asked = (extra: string) => run(`return public_deployment(${OP(extra)}, "${group}")`).r1.requestedBy;
    expect(asked("requested_by_owner = true")).toBe("owner");
    expect(asked('requested_by = "did:plc:staff", requested_by_owner = false')).toBe("staff");
    expect(asked(`requested_by = "${group}"`)).toBe("owner");
    expect(asked("")).toBe("staff");
    expect(JSON.stringify(run(`return public_deployment(${OP("requested_by_owner = true")}, "${group}")`).r1))
      .not.toContain("requested_by");
  });

  it("marks what started the container", () => {
    const cases: [string, string, boolean][] = [
      ["create", "{}", true],
      ["start", "{}", true],
      ["upgrade", "{}", true],
      ["update", '{ plan = { from = "small", to = "large" } }', true],
      ["update", '{ reason = "retry" }', true],
      ["update", '{ reason = "drift" }', true],
      ["update", '{ reason = "domains" }', false],
      ["update", '{ reason = "primary" }', false],
      ["update", '{ reason = "primary_forced" }', false],
      ["stop", "{}", false],
      ["destroy", "{}", false],
    ];
    for (const [kind, params, want] of cases) {
      const { r1 } = run(`return public_deployment(${OP(`kind = "${kind}", params = ${params}`)}, "did:plc:alice")`);
      expect([kind, params, r1.isDeployment]).toEqual([kind, params, want]);
    }
  });

  it("shows an error message only for codes written for the owner", () => {
    const rolled = run(
      `return public_deployment(${OP('status = "failed", error_code = "UpgradeRolledBack", error_message = "apply: the new release did not come up healthy"')}, "did:plc:alice")`,
    );
    expect(rolled.r1.error).toEqual({ code: "UpgradeRolledBack", message: "the new release did not come up healthy" });
    const internal = run(
      `return public_deployment(${OP('status = "failed", error_code = "AgentError", error_message = "apply: host 10.0.1.10 refused"')}, "did:plc:alice")`,
    );
    expect(internal.r1.error).toEqual({ code: "AgentError" });
  });

  it("public_steps keeps the order and withholds detail unless the code is the owner's", () => {
    const steps = `steps = {
      { name = "apply", status = "failed", at = "a", detail = "the new release did not come up healthy" },
      { name = "rollback", status = "succeeded", at = "b", detail = { restored = true, reason = "unhealthy after 120s" } },
    }`;
    const hidden = run(`return public_steps(${OP(`${steps}, error_code = "AgentError"`)})`);
    expect(hidden.r1).toEqual([
      { name: "apply", status: "failed", at: "a" },
      { name: "rollback", status: "succeeded", at: "b" },
    ]);
    const shown = run(`return public_steps(${OP(`${steps}, error_code = "UpgradeRolledBack"`)})`);
    expect(shown.r1).toEqual([
      { name: "apply", status: "failed", at: "a", detail: "the new release did not come up healthy" },
      { name: "rollback", status: "succeeded", at: "b", detail: "unhealthy after 120s" },
    ]);
  });
});

describe("log page shape", () => {
  it("public_log_page keeps what a reader needs and nothing else", () => {
    const { r1 } = run(`return public_log_page({
      lines = {
        { at = "2026-10-30T01:00:00Z", cursor = "s=a;i=1", level = "info", stream = "stdout", message = "up" },
        { at = "2026-10-30T01:00:01Z", cursor = "s=a;i=2", stream = "weird", message = "no level" },
        { at = "2026-10-30T01:00:02Z", message = 7 },
        "not a line",
      },
      cursor = "s=a;i=2", more = true, oldest_available = "2026-10-01T00:00:00Z",
      window = { since = "2026-10-29T00:00:00Z" },
    })`);
    expect(r1).toEqual({
      lines: [
        { at: "2026-10-30T01:00:00Z", level: "info", stream: "stdout", message: "up" },
        { at: "2026-10-30T01:00:01Z", stream: "stdout", message: "no level" },
      ],
      cursor: "s=a;i=2",
      more: true,
      oldestAvailable: "2026-10-01T00:00:00Z",
      window: { since: "2026-10-29T00:00:00Z" },
    });
  });

  it("an empty page has no cursor, no window, and more is false", () => {
    const { r1 } = run(`return public_log_page({ lines = {}, more = "yes" })`);
    expect(r1.cursor).toBeUndefined();
    expect(r1.window).toBeUndefined();
    expect(r1.more).toBe(false);
  });
});

describe("provisioner", () => {
  it("sends the token, the actor, the key and JSON to the configured URL", () => {
    const { r1, r2, calls } = run(`
      __decoded['{"tenant":1}'] = { tenant = { id = "t1" } }
      __reply = function() return { status = 201, body = '{"tenant":1}', headers = {} } end
      return provisioner(${CTX}, "POST", "/v1/tenants", { slug = "alice" }, "key-1")`);
    expect(r1).toBe(201);
    expect(r2).toEqual({ tenant: { id: "t1" } });
    expect(calls).toHaveLength(1);
    expect(calls[0].fn).toBe("post");
    expect(calls[0].url).toBe("http://provisioner:8080/v1/tenants");
    expect(calls[0].opts.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "X-Actor-Did": "did:plc:alice",
      "Idempotency-Key": "key-1",
      "Content-Type": "application/json",
    });
    expect(calls[0].opts.body).toBe('{"slug":"alice"}');
  });

  it("a read sends no key, no body and no content type", () => {
    const { calls } = run(`return provisioner(${CTX}, "GET", "/v1/plans")`);
    expect(calls[0].fn).toBe("get");
    expect(calls[0].opts.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "X-Actor-Did": "did:plc:alice",
    });
    expect(calls[0].opts.body).toBeUndefined();
  });

  it("caller_did false sends no actor; any other value raises before anything is sent", () => {
    const { calls } = run(`return provisioner(${CTX}, "GET", "/v1/public/collections", nil, nil, nil, false)`);
    expect(calls[0].opts.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    for (const value of ['"did:plc:mallory"', "true", '""', "0"]) {
      const { r1, calls } = run(`
        local ok, err = pcall(provisioner, ${CTX}, "GET", "/v1/plans", nil, nil, nil, ${value})
        return { ok = ok, err = tostring(err) }`);
      expect(r1.ok).toBe(false);
      expect(r1.err).toContain("caller_did must be nil or false");
      expect(calls).toEqual([]);
    }
  });

  it("a missing URL or token is a transport failure, and nothing is sent", () => {
    for (const env of ['{ PROVISIONER_TOKEN = "tok" }', '{ PROVISIONER_URL = "http://p", PROVISIONER_TOKEN = "" }', "nil"]) {
      const { r1, r2, calls } = run(
        `return provisioner({ caller_did = "did:plc:alice", env = ${env} }, "GET", "/v1/plans")`,
      );
      expect(r1).toBeNull();
      expect(r2).toBe("provisioner not configured");
      expect(calls).toEqual([]);
    }
  });

  it("no reply at all is nil and a fixed message; the cause is only logged", () => {
    const { r1, r2, log } = run(`
      __reply = function() error("happyview-http.get: HTTP_ERROR: connect to 10.0.0.5 refused") end
      return provisioner(${CTX}, "GET", "/v1/plans")`);
    expect(r1).toBeNull();
    expect(r2).toBe("provisioner unreachable");
    expect(JSON.stringify(log)).toContain("10.0.0.5");
  });

  it("no caller is a transport failure, and nothing is sent", () => {
    for (const caller of ["nil", '""']) {
      const { r1, r2, calls } = run(
        `return provisioner({ caller_did = ${caller}, env = ${ENV} }, "GET", "/v1/plans")`,
      );
      expect(r1).toBeNull();
      expect(r2).toBe("no caller to act as");
      expect(calls).toEqual([]);
    }
  });

  it("the token never reaches the log", () => {
    const unreachable = run(`
      __reply = function() error("happyview-http.post: HTTP_ERROR: connection reset") end
      return provisioner(${CTX}, "POST", "/v1/tenants", { slug = "alice" }, "key-1")`);
    expect(unreachable.log).not.toEqual([]);
    expect(JSON.stringify(unreachable.log)).not.toContain(TOKEN);

    const refused = run(`
      __decoded["BOOM"] = { error = "Internal", message = "boom" }
      __reply = function() return { status = 500, body = "BOOM", headers = {} } end
      local status, body = provisioner(${CTX}, "POST", "/v1/tenants", { slug = "alice" }, "key-1")
      return provisioner_failure(status, body)`);
    expect(refused.r1.error).toBe("Upstream");
    expect(refused.log).not.toEqual([]);
    expect(JSON.stringify(refused.log)).not.toContain(TOKEN);
  });

  it("a body that is not JSON comes back as text", () => {
    const { r1, r2 } = run(`
      __reply = function() return { status = 502, body = "Bad Gateway", headers = {} } end
      return provisioner(${CTX}, "GET", "/v1/plans")`);
    expect(r1).toBe(502);
    expect(r2).toBe("Bad Gateway");
  });
});

describe("provisioner_failure", () => {
  it("a 5xx is Upstream, and the provisioner's text is logged, never returned", () => {
    const { r1, log } = run('return provisioner_failure(503, { error = "X", message = "SECRET" })');
    expect(r1.error).toBe("Upstream");
    expect(JSON.stringify(r1)).not.toContain("SECRET");
    expect(log.map((l) => l.level)).toEqual(["warn"]);
    expect(JSON.stringify(log)).toContain("SECRET");
  });

  it("logs the code and message, never the rest of the body", () => {
    const { log } = run('return provisioner_failure(500, { error = "X", message = "m", extra = "PRIVATE" })');
    expect(JSON.stringify(log)).not.toContain("PRIVATE");
    expect(log[0].fields).toEqual({ status: 500, error: "X", message: "m" });
  });

  it("a known code passes through with its message", () => {
    expect(run('return provisioner_failure(409, { error = "SlugTaken", message = "m" })').r1).toEqual({
      error: "SlugTaken",
      message: "m",
    });
  });

  it("every passthrough code passes, at the status the provisioner sends it", () => {
    const cases: [number, string][] = [
      [403, "Forbidden"], [404, "NotFound"], [400, "InvalidSlug"], [409, "SlugTaken"],
      [403, "NotEntitled"], [409, "InstanceLimit"], [503, "NoCapacity"], [409, "OperationInProgress"],
    ];
    for (const [status, code] of cases) {
      const { r1 } = run(`return provisioner_failure(${status}, { error = "${code}", message = "m" })`);
      expect(r1).toEqual({ error: code, message: "m" });
    }
  });

  it("a key still in flight is OperationInProgress, with a fixed message", () => {
    const { r1 } = run(
      'return provisioner_failure(409, { error = "IdempotencyKeyInFlight", message = "SECRET" })',
    );
    expect(r1.error).toBe("OperationInProgress");
    expect(r1.message).not.toContain("SECRET");
    expect(r1.message.length).toBeGreaterThan(0);
  });

  it("a refusal of the request itself is InvalidRequest, with the provisioner's fixed text", () => {
    for (const [status, code] of [
      [400, "UnknownPlan"], [400, "InvalidVersion"], [400, "NoChange"], [400, "EmptyUpdate"],
      [422, "IdempotencyKeyReused"],
    ] as const) {
      const { r1 } = run(`return provisioner_failure(${status}, { error = "${code}", message = "said ${code}" })`);
      expect(r1).toEqual({ error: "InvalidRequest", message: `said ${code}` });
    }
  });

  it("a deleted instance is NotFound, in the same words as a missing one", () => {
    const { r1 } = run('return provisioner_failure(409, { error = "TenantDeleted", message = "SECRET" })');
    expect(r1).toEqual({ error: "NotFound", message: "instance not found" });
  });

  it("an instance not yet live is OperationInProgress, with a fixed message", () => {
    const { r1 } = run('return provisioner_failure(409, { error = "NotLive", message = "SECRET" })');
    expect(r1).toEqual({
      error: "OperationInProgress",
      message: "This instance has not finished setting up yet.",
    });
  });

  it("anything else is Upstream", () => {
    for (const [status, body] of [
      ["401", '{ error = "Unauthorized", message = "SECRET" }'],
      ["400", '{ error = "Weird", message = "SECRET" }'],
      ["200", '{ error = "UnknownPlan", message = "SECRET" }'],
      ["500", '{ error = "Internal", message = "SECRET" }'],
      ["502", '"SECRET gateway"'],
      ["nil", '"provisioner unreachable"'],
      ["200", '{ error = "SlugTaken", message = "SECRET" }'],
    ]) {
      const { r1 } = run(`return provisioner_failure(${status}, ${body})`);
      expect(r1.error).toBe("Upstream");
      expect(JSON.stringify(r1)).not.toContain("SECRET");
    }
  });
});

describe("clickhouse", () => {
  it("sends credentials as headers and params as sorted, encoded arguments", () => {
    const { r1, calls } = run(`
      __decoded["ROWS"] = { data = { { n = 1 } } }
      __reply = function() return { status = 200, body = "ROWS", headers = {} } end
      return query(${CTX}, "SELECT {b:String}, {a:String}", { b = "x y", a = "1&2" })`);
    expect(r1).toEqual([{ n: 1 }]);
    expect(calls[0].url).toBe("http://clickhouse:8123?param_a=1%262&param_b=x%20y");
    expect(calls[0].opts.headers).toEqual({
      "x-clickhouse-user": "readonly",
      "x-clickhouse-key": "pw",
      "x-clickhouse-database": "telemetry",
    });
    expect(calls[0].url).not.toContain("pw");
  });

  it("names every missing variable, and sends nothing", () => {
    const { r1, r2, calls } = run(
      `return query({ env = { HAPPYPROTO_CLICKHOUSE_URL = "http://c" } }, "SELECT 1")`,
    );
    expect(r1).toBeNull();
    expect(r2).toBe(
      "missing script variable(s): HAPPYPROTO_CLICKHOUSE_USER, HAPPYPROTO_CLICKHOUSE_PASSWORD, HAPPYPROTO_CLICKHOUSE_DB",
    );
    expect(calls).toEqual([]);
  });

  it("no reply at all is nil and a message, not an error", () => {
    const { r1, r2 } = run(`
      __reply = function() error("HTTP_ERROR") end
      return query(${CTX}, "SELECT 1")`);
    expect(r1).toBeNull();
    expect(r2).toBe("telemetry store unreachable");
  });
});

describe("urlencode", () => {
  it("encodes a did:web with %, : and # into one opaque query value", () => {
    const { r1 } = run(`return url_encode("did:web:example.com%3A8080:u#frag")`);
    expect(r1).toBe("did%3Aweb%3Aexample.com%253A8080%3Au%23frag");
    // Decoding gives back exactly the DID, which is what the provisioner sees.
    expect(decodeURIComponent(r1)).toBe("did:web:example.com%3A8080:u#frag");
  });

  it("leaves RFC 3986 unreserved characters alone", () => {
    const { r1 } = run(`return url_encode("did:plc:abc-DEF_1.2~3")`);
    expect(r1).toBe("did%3Aplc%3Aabc-DEF_1.2~3");
  });

  it("encodes &, = and spaces, so a value cannot add a parameter", () => {
    const { r1 } = run(`return url_encode("a&owner_did=b c")`);
    expect(r1).toBe("a%26owner_did%3Db%20c");
  });
});

describe("validate", () => {
  // Copied from the provisioner's slug.rs tests.
  const VALID = ["abc", "alice", "a1b", "my-app", "a2345678901234567890123456789012"];
  const INVALID: [string, "invalid" | "reserved"][] = [
    ["ab", "invalid"],
    ["a23456789012345678901234567890123", "invalid"],
    ["Alice", "invalid"],
    ["ünïcode", "invalid"],
    ["a_b", "invalid"],
    ["1abc", "invalid"],
    ["-abc", "invalid"],
    ["abc-", "invalid"],
    ["a--b", "invalid"],
    ["admin", "reserved"],
    ["happyview", "reserved"],
    ["hpy", "reserved"],
    ["instance", "reserved"],
  ];
  const lit = (s: string) => JSON.stringify(s);

  it("is_slug accepts what slug.rs accepts", () => {
    for (const s of VALID) {
      expect([s, run(`return is_slug(${lit(s)})`).r1]).toEqual([s, true]);
    }
  });

  it("is_slug rejects what slug.rs rejects, with the provisioner's reason", () => {
    for (const [s, reason] of INVALID) {
      const { r1, r2 } = run(`return is_slug(${lit(s)})`);
      expect([s, r1, r2]).toEqual([s, false, reason]);
    }
    expect(run("return is_slug(nil)").r1).toBe(false);
    expect(run("return is_slug(123)").r1).toBe(false);
  });

  it("is_slug cannot see the provisioner's configured reservations", () => {
    // slug.rs's test also rejects "trezy", from the extra_reserved set its
    // test passes in. That set is provisioner configuration a script cannot
    // read, so the provisioner stays the authority and answers InvalidSlug.
    expect(run('return is_slug("trezy")').r1).toBe(true);
  });

  it("is_uuid", () => {
    expect(run('return is_uuid("7c6c1a1e-0000-4000-8000-000000000001")').r1).toBe(true);
    expect(run('return is_uuid("7C6C1A1E-0000-4000-8000-00000000000A")').r1).toBe(true);
    for (const bad of ["", "7c6c1a1e00004000800000000000001", "7c6c1a1e-0000-4000-8000-00000000000", "x7c6c1a1e-0000-4000-8000-000000000001", "7c6c1a1e-0000-4000-8000-00000000000g"]) {
      expect([bad, run(`return is_uuid(${lit(bad)})`).r1]).toEqual([bad, false]);
    }
    expect(run("return is_uuid(nil)").r1).toBe(false);
  });

  it("is_did", () => {
    for (const good of ["did:plc:4jrld6fwpnwqehtce56qshzv", "did:web:example.com", "did:web:localhost%3A3000"]) {
      expect([good, run(`return is_did(${lit(good)})`).r1]).toEqual([good, true]);
    }
    for (const bad of ["", "plc:abc", "did:PLC:abc", "did:plc:", "did:plc:abc:", "did:plc:abc%", "did:plc:a b", `did:plc:${"a".repeat(2048)}`]) {
      expect([bad.slice(0, 20), run(`return is_did(${lit(bad)})`).r1]).toEqual([bad.slice(0, 20), false]);
    }
  });
});

describe("owned_tenant", () => {
  const ID = "7c6c1a1e-0000-4000-8000-000000000001";
  const reply = (owner: string, deleted = "nil", role = owner === "did:plc:alice" ? "owner" : "staff", roles = "") => `
    __decoded["T"] = { tenant = { id = "${ID}", owner_did = "${owner}", deleted_at = ${deleted} }, current_operation = { id = "op" },
      role = "${role}", grant = { roles = { ${roles} }, staff = false } }
    __reply = function() return { status = 200, body = "T", headers = {} } end`;

  it("the caller's own live tenant comes back with its operation", () => {
    const { r1, r2, calls } = run(`${reply("did:plc:alice")}
      return owned_tenant(${CTX}, "${ID}", "member")`);
    expect(r1.tenant.id).toBe(ID);
    expect(r1.current_operation).toEqual({ id: "op" });
    expect(r2).toBe("owner");
    expect(calls.map((c) => `${c.fn} ${c.url}`)).toEqual([`get http://provisioner:8080/v1/tenants/${ID}`]);
  });

  it("a group member's role decides, and a short one is InsufficientRole", () => {
    const group = "did:plc:group";
    for (const [roles, need, ok] of [
      ['"deployer", "member"', "deployer", true],
      ['"billing", "member"', "billing", true],
      ['"member"', "member", true],
      ['"member"', "deployer", false],
      ['"billing"', "admin", false],
    ] as const) {
      const { r1, r2 } = run(`${reply(group, "nil", "member", roles)}
        return owned_tenant(${CTX}, "${ID}", "${need}")`);
      if (ok) {
        expect([need, r1?.tenant?.id, r2]).toEqual([need, ID, "member"]);
      } else {
        expect([need, r1, r2]).toEqual([need, null, { error: "InsufficientRole", message: `This needs the ${need} role in the project's group.` }]);
      }
    }
    const { r1, r2 } = run(`${reply(group, "nil", "owner", '"admin"')}
      return owned_tenant(${CTX}, "${ID}", "admin")`);
    expect([r1.tenant.id, r2]).toEqual([ID, "owner"]);
  });

  it("its team alone may read it, and anything more is NotFound", () => {
    const read = run(`${reply("did:plc:someone", "nil", "member", "")}
      return owned_tenant(${CTX}, "${ID}", "member")`);
    expect(read.r1.tenant.id).toBe(ID);
    const start = run(`${reply("did:plc:someone", "nil", "member", "")}
      return owned_tenant(${CTX}, "${ID}", "deployer")`);
    expect([start.r1, start.r2]).toEqual([null, { error: "NotFound", message: "instance not found" }]);
  });

  it("another owner's tenant is NotFound, though the provisioner returned it", () => {
    const { r1, r2 } = run(`${reply("did:plc:mallory")}
      return owned_tenant(${CTX}, "${ID}", "member")`);
    expect(r1).toBeNull();
    expect(r2).toEqual({ error: "NotFound", message: "instance not found" });
  });

  it("a deleted tenant is NotFound, in the same words", () => {
    const { r1, r2 } = run(`${reply("did:plc:alice", '"2026-10-02T09:00:00Z"')}
      return owned_tenant(${CTX}, "${ID}", "member")`);
    expect(r1).toBeNull();
    expect(r2).toEqual({ error: "NotFound", message: "instance not found" });
  });

  it("with include_deleted, the caller's own deleted tenant comes back", () => {
    const { r1, r2 } = run(`${reply("did:plc:alice", '"2026-10-02T09:00:00Z"')}
      return owned_tenant(${CTX}, "${ID}", "admin", true)`);
    expect(r1.tenant.id).toBe(ID);
    expect(r2).toBe("owner");
  });

  it("with include_deleted, another owner's tenant is still NotFound", () => {
    for (const deleted of ["nil", '"2026-10-02T09:00:00Z"']) {
      const { r1, r2 } = run(`${reply("did:plc:mallory", deleted)}
        return owned_tenant(${CTX}, "${ID}", "admin", true)`);
      expect(r1).toBeNull();
      expect(r2).toEqual({ error: "NotFound", message: "instance not found" });
    }
  });

  it("MEMBER_ACCESS admits exactly the gate's levels", () => {
    const { r1 } = run(`local out = {}
      for k in pairs(MEMBER_ACCESS) do out[#out + 1] = k end
      table.sort(out)
      return out`);
    expect(r1).toEqual(["read", "read_self", "write"]);
  });

  it("a provisioner failure is mapped as any other", () => {
    const { r1, r2 } = run(`
      __decoded["E"] = { error = "Internal", message = "SECRET" }
      __reply = function() return { status = 500, body = "E", headers = {} } end
      return owned_tenant(${CTX}, "${ID}", "member")`);
    expect(r1).toBeNull();
    expect(r2.error).toBe("Upstream");
    expect(JSON.stringify(r2)).not.toContain("SECRET");
  });
});

describe("follow_operation", () => {
  it("starts an instance.operation job for the operation, as the caller", () => {
    const { r1, r2, calls } = run('return follow_operation({ id = "op-1", kind = "create" })');
    expect(r1).toBe("job-0001");
    expect(r2).toBeNull();
    // No opts: the job polls the provisioner, so it needs no PDS session.
    expect(calls).toEqual([{ fn: "create", job_type: "instance.operation", input: { operationId: "op-1" } }]);
  });

  it("a create that raises is Upstream, logged, and never echoed", () => {
    const { r1, r2, log } = run(`
      __job = function() error("happyview-jobs.create: HOST_ERROR SENTINEL-db") end
      return follow_operation({ id = "op-1" })`);
    expect(r1).toBeNull();
    expect(r2.error).toBe("Upstream");
    expect(r2.message).not.toContain("SENTINEL");
    expect(log.map((l) => l.level)).toEqual(["warn"]);
  });

  it("a create that answers no id is Upstream", () => {
    const { r1, r2 } = run(`
      __job = function() return nil end
      return follow_operation({ id = "op-1" })`);
    expect(r1).toBeNull();
    expect(r2.error).toBe("Upstream");
  });

  it("no operation to follow is Upstream, and no job is made", () => {
    for (const op of ["nil", "{}", "{ id = 7 }"]) {
      const { r1, r2, calls } = run(`return follow_operation(${op})`);
      expect(r1).toBeNull();
      expect(r2.error).toBe("Upstream");
      expect(calls).toEqual([]);
    }
  });
});

describe("records", () => {
  it("records.public leaves nulls absent, rounds dollars to cents, and drops what it doesn't know", () => {
    const { r1 } = run(`
      local null = setmetatable({}, { __name = "null" })
      return records.public({
        period = { start = "2026-12-01", ["end"] = "2027-01-01" },
        tier = null, included = null, trial_cap = null, overage = { live = 5, backfill = null },
        overage_usd = { live = 0.125, backfill = 2.004 },
        totals = { live_actual = 9, live_billable = 7, backfill = 3, store_pass = 1, retry = null, unknown = 0, extra = 1 },
        capped_days = { "2026-12-02", null }, projected_month_end = null,
        days = { { day = "2026-12-02", live = 9, backfill = 3, store_pass = 1, retry = 0, unknown = 0,
                   billable_live = 7, capped = true, gap = null, extra = "x" } },
        source = "tenant_ingest", extra = "never passed on",
      })
    `);
    expect(r1).toEqual({
      period: { start: "2026-12-01", end: "2027-01-01" },
      totals: { liveActual: 9, liveBillable: 7, backfill: 3, storePass: 1, retry: 0, unknown: 0 },
      overageCents: { live: 13, backfill: 200 },
      cappedDays: ["2026-12-02"],
      days: [{ day: "2026-12-02", live: 9, backfill: 3, storePass: 1, retry: 0, unknown: 0, billableLive: 7, capped: true, gap: false }],
      source: "tenant_ingest",
    });
  });

  it("records.public passes a card-free trial's cap through", () => {
    const { r1 } = run(`
      return records.public({ totals = {}, trial_cap = { live = 100000, backfill = 1000000 } })
    `);
    expect(r1.trialCap).toEqual({ live: 100000, backfill: 1000000 });
  });

  it("records.account keeps each instance's own nulls absent", () => {
    const { r1 } = run(`
      local null = setmetatable({}, { __name = "null" })
      return records.account({
        period = { start = "2026-12-01", ["end"] = "2027-01-01" },
        totals = {}, overage = { live = 0, backfill = 0 }, overage_usd = { live = 0, backfill = 0 },
        instances = { { id = "i-1", slug = "one", tier = null, included = null, totals = {},
                        overage = null, overage_usd = null, projected_month_end = null, gap_days = 2 } },
      })
    `);
    expect(r1.instances).toEqual([
      { id: "i-1", slug: "one", totals: { liveActual: 0, liveBillable: 0, backfill: 0, storePass: 0, retry: 0, unknown: 0 }, gapDays: 2 },
    ]);
    expect(r1.overageCents).toEqual({ live: 0, backfill: 0 });
  });
});

describe("metrics", () => {
  const ZERO = {
    ok: 0, syntax: 0, runtime: 0, missingHandle: 0, timeout: 0,
    memory: 0, trap: 0, noInterpreter: 0, error: 0,
  };
  // Records which tables went through json.to_array, which the harness's
  // stub otherwise passes through unmarked.
  const MARK = `
    local __arrays = {}
    json.to_array = function(t) __arrays[t] = true; return t end
  `;

  it("public_script_list turns float ms into rounded whole µs, and leaves a null absent", () => {
    const { r1, r2 } = run(`${MARK}
      local null = setmetatable({}, { __name = "null" })
      local out = public_script_list({
        window = "1h", enabled = true, overflow = false, retention_days = null,
        scripts = {
          { trigger = "xrpc.query:com.example.get", kind = "xrpc_query", layer = "project", runs = 12,
            outcomes = { ok = 10, runtime = 2 },
            wall_ms = { p50 = 1.2344, p95 = 2.0005, p99 = null, max = 3, mean = 0.0004 },
            guest_ms = { p50 = 1 }, host_imports = {}, memory_peak_bytes = { max = 2048, mean = 1024.5 },
            instructions_mean = 9.5, module_cache = { hits = 1, misses = 0 } },
        },
      })
      local s = out.scripts[1]
      return out, { math.type(s.wallUs.p50), math.type(s.wallUs.p95), math.type(s.wallUs.max), math.type(s.runs) }
    `);
    expect(r1).toEqual({
      window: "1h",
      enabled: true,
      scripts: [
        {
          trigger: "xrpc.query:com.example.get",
          kind: "xrpc_query",
          layer: "project",
          runs: 12,
          outcomes: { ...ZERO, ok: 10, runtime: 2 },
          wallUs: { p50: 1234, p95: 2001, max: 3000, mean: 0 },
          memoryPeakBytes: 2048,
        },
      ],
    });
    expect(r2).toEqual(["integer", "integer", "integer", "integer"]);
  });

  it("every outcome is present at 0 when HappyView leaves it out, and an unknown one is dropped", () => {
    const { r1 } = run(`
      return public_script_list({ window = "1h", enabled = true, scripts = {
        { trigger = "t", kind = "job", layer = "dashboard", runs = 1, outcomes = { brand_new = 4, missing_handle = 1, no_interpreter = 2 } },
        { trigger = "u", kind = "job", layer = "dashboard", runs = 0 },
      } }).scripts
    `);
    expect(r1[0].outcomes).toEqual({ ...ZERO, missingHandle: 1, noInterpreter: 2 });
    expect(r1[1].outcomes).toEqual(ZERO);
    expect(r1[1].wallUs).toEqual({});
    expect(r1[1].memoryPeakBytes).toBeUndefined();
  });

  it("an empty list, series or ingest body still goes out with arrays", () => {
    const { r1 } = run(`${MARK}
      local list = public_script_list({ window = "7d", enabled = false, retention_days = 30, scripts = {} })
      local series = public_script_series({ window = "1h", step = "1m", enabled = true, trigger = "t", kind = "job", runs = 0, points = {} })
      local ingest = public_ingest({ window = "1h", enabled = true })
      return {
        list = __arrays[list.scripts] == true,
        series = __arrays[series.points] == true,
        ingest = __arrays[ingest.collections] == true,
        retention = list.retentionDays,
      }
    `);
    expect(r1).toEqual({ list: true, series: true, ingest: true, retention: 30 });
  });

  it("public_script_series maps the flattened stats and each point", () => {
    const { r1 } = run(`
      return public_script_series({
        trigger = "xrpc.query:com.example.get", kind = "xrpc_query", layers = { "project" },
        window = "24h", step = "30m", enabled = true, retention_days = 30, instances = 2,
        runs = 3, outcomes = { ok = 3 }, wall_ms = { p50 = 0.5, p95 = 1, p99 = 1, max = 1.5, mean = 0.75 },
        guest_ms = { p50 = 0.1 }, host_imports = {}, memory_peak_bytes = { max = 1 },
        points = {
          { start = "2026-11-05T10:00:00+00:00", runs = 3, outcomes = { ok = 3 },
            wall_ms = { p50 = 0.5, p95 = 1, max = 1.5 }, guest_ms = { p50 = 0.1 }, host_ms_mean = 0.2 },
          "not a point",
        },
      })
    `);
    expect(r1).toEqual({
      window: "24h",
      step: "30m",
      enabled: true,
      retentionDays: 30,
      script: {
        trigger: "xrpc.query:com.example.get",
        kind: "xrpc_query",
        runs: 3,
        outcomes: { ...ZERO, ok: 3 },
        wallUs: { p50: 500, p95: 1000, p99: 1000, max: 1500, mean: 750 },
      },
      points: [
        {
          start: "2026-11-05T10:00:00+00:00",
          runs: 3,
          outcomes: { ...ZERO, ok: 3 },
          wallUs: { p50: 500, p95: 1000, max: 1500 },
        },
      ],
    });
  });

  it("public_ingest keeps the counts and record time, and drops the rate, stages and shares", () => {
    const { r1 } = run(`
      return public_ingest({
        window = "1h", enabled = true, overflow = false, scripts_table_reads = 4,
        collections = {
          { collection = "com.example.post", action = "create", records = 120, records_per_s = 0.0333,
            record_ms = { p50 = 0.25, p95 = 2.5, p99 = 3, max = 4, mean = 0.5 },
            stages = { decode = { mean = 1 } }, outcomes = { ok = 120 }, failed = 1, timeouts = 2,
            dead_lettered = 3, script_ms_mean = 0.1, script_share = 0.2, platform_share = 0.8 },
        },
      })
    `);
    expect(r1).toEqual({
      window: "1h",
      enabled: true,
      collections: [
        {
          collection: "com.example.post",
          action: "create",
          records: 120,
          failed: 1,
          timeouts: 2,
          deadLettered: 3,
          recordUs: { p50: 250, p95: 2500, p99: 3000, max: 4000, mean: 500 },
        },
      ],
    });
  });

  it("metrics_params builds the query and encodes the trigger", () => {
    expect(run("return metrics_params({})").r1).toEqual({ query: "" });
    expect(run('return metrics_params({ window = "7d", step = "1h" })').r1).toEqual({ query: "?window=7d" });
    expect(
      run('return metrics_params({ window = "24h", step = "30m", trigger = "xrpc.query:com.example.get-thing_2" })').r1,
    ).toEqual({ query: "?window=24h&step=30m", trigger: "xrpc.query%3Acom.example.get-thing_2" });
    expect(run(`return metrics_params({ trigger = "${"a".repeat(400)}" })`).r1.trigger).toHaveLength(400);
    // The longest NSID HappyView takes is 317 characters, behind a prefix.
    const long = `xrpc.procedure:${"a".repeat(317)}`;
    expect(run(`return metrics_params({ trigger = "${long}" })`).r1.trigger).toBe(long.replace(":", "%3A"));
  });

  it("metrics_params refuses a bad window, step or trigger before anything is called", () => {
    const bad = [
      '{ window = "2h" }',
      '{ window = 1 }',
      '{ step = "5m" }',
      '{ trigger = "../x" }',
      '{ trigger = "a/b" }',
      '{ trigger = "a..b" }',
      '{ trigger = "" }',
      '{ trigger = "a b" }',
      '{ trigger = "a?b" }',
      '{ trigger = 7 }',
      `{ trigger = "${"a".repeat(401)}" }`,
    ];
    for (const input of bad) {
      const { r1, r2, calls } = run(`return metrics_params(${input})`);
      expect([input.slice(0, 30), r1, r2?.error]).toEqual([input.slice(0, 30), null, "InvalidRequest"]);
      expect(calls).toEqual([]);
    }
  });

  it("metrics_failure passes the metrics codes through with the provisioner's words", () => {
    for (const [status, code] of [[503, "MetricsUnavailable"], [504, "MetricsTimeout"], [409, "NotSupported"], [429, "MetricsBusy"], [400, "InvalidRequest"]] as const) {
      const { r1 } = run(`return metrics_failure(${status}, { error = "${code}", message = "said ${code}" })`);
      expect(r1).toEqual({ error: code, message: `said ${code}` });
    }
    // Only a one-script read can be ScriptNotRun.
    expect(run('return metrics_failure(404, { error = "ScriptNotRun", message = "m" })').r1.error).toBe("Upstream");
    expect(run('return script_metrics_failure(404, { error = "ScriptNotRun", message = "m" })').r1).toEqual({
      error: "ScriptNotRun",
      message: "m",
    });
    expect(run('return script_metrics_failure(503, { error = "MetricsUnavailable", message = "m" })').r1).toEqual({
      error: "MetricsUnavailable",
      message: "m",
    });
  });

  it("metrics_failure hands everything else to provisioner_failure", () => {
    expect(run('return metrics_failure(404, { error = "NotFound", message = "instance not found" })').r1).toEqual({
      error: "NotFound",
      message: "instance not found",
    });
    const { r1 } = run('return metrics_failure(500, { error = "Internal", message = "SECRET" })');
    expect(r1.error).toBe("Upstream");
    expect(JSON.stringify(r1)).not.toContain("SECRET");
    expect(run('return script_metrics_failure(nil, "provisioner unreachable")').r1.error).toBe("Upstream");
  });
});
