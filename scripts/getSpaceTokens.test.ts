/**
 * internal.getSpaceTokens (HAP-694), executed: generated from source exactly
 * as `bun run gen` does and run under Lua behind a stubbed linked-repos
 * library. What it must never do: mint for anyone but the provisioner, mint a
 * service-auth token for a method other than requestJoin and leaveGroup, mint
 * as an account other than HAPPYPROTO_DID, or log a token.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { expand, parseDirective, parsePrelude, render } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);
const it = skipLua ? test.skip : test;

const PATH = "src/at/happyproto/internal/getSpaceTokens.lua";
const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
const text = await readFile(PATH, "utf8");
const SCRIPT = render(PATH, expand(parseDirective(text, PATH), [...prelude.keys()]).map((b) => prelude.get(b)!), text);

const PROV = "did:web:notices.happyproto.at";
const HP = "did:plc:hp";
const SPACE = "at:space/did:plc:group/org.atgrp.members/self";
const HOST = "did:web:groups.example.com";

/**
 * `__answer` is what the stubbed call returns; `__raise`, when set, is the
 * text it raises instead, as the library does for its refusals.
 */
const STUBS = String.raw`
__answer = { token = "minted.jwt" }
__raise = nil
package.preload["happyview.linked_repos"] = function()
  return {
    get = function(did)
      return {
        call = function(_, nsid, opts)
          __calls[#__calls + 1] = { fn = "call", did = did, nsid = nsid, params = opts and opts.params }
          if __raise then error(__raise) end
          return __answer
        end,
      }
    end,
  }
end
`;

const CTX = (caller = PROV, env = `PROVISIONER_DID = "${PROV}", HAPPYPROTO_DID = "${HP}"`) =>
  `{ caller_did = ${caller === "nil" ? "nil" : `"${caller}"`}, env = { ${env} } }`;

function run(input: string, { setup = "", ctx = CTX() } = {}): { out: any; calls: any[]; log: any[] } {
  if (!lua) {
    throw new Error("no lua on PATH, so getSpaceTokens was never executed. Install Lua, or set ALLOW_SKIP_LUA=1.");
  }
  const source = [
    HARNESS,
    STUBS,
    SCRIPT,
    setup,
    `local __out = handle(${input}, ${ctx})`,
    "io.write(__encode({ out = __out, calls = __calls, log = __log }))",
  ].join("\n\n");
  const result = Bun.spawnSync([lua!, "-"], { stdin: new TextEncoder().encode(source) });
  if (result.exitCode !== 0) {
    throw new Error(`lua exited ${result.exitCode}:\n${new TextDecoder().decode(result.stderr)}`);
  }
  const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
  const list = (x: unknown) => (Array.isArray(x) ? x : []);
  return { out: parsed.out, calls: list(parsed.calls), log: list(parsed.log) };
}

describe("internal.getSpaceTokens", () => {
  it("mints a delegation token for a members space as HAPPYPROTO_DID", () => {
    const { out, calls } = run(`{ space = "${SPACE}" }`);
    expect(out).toEqual({ token: "minted.jwt" });
    expect(calls).toEqual([
      { fn: "call", did: HP, nsid: "com.atproto.space.getDelegationToken", params: { space: SPACE } },
    ]);
  });

  it("takes a members space in each form space references have had, and passes it unchanged", () => {
    for (const space of [
      SPACE,
      "at://did:plc:group/space/org.atgrp.members/self",
      "ats://did:plc:group/org.atgrp.members/self",
    ]) {
      const { out, calls } = run(`{ space = "${space}" }`);
      expect([space, out.token, calls[0]?.params?.space]).toEqual([space, "minted.jwt", space]);
    }
  });

  it("mints a service-auth token for requestJoin and leaveGroup only", () => {
    for (const lxm of ["org.atgrp.requestJoin", "org.atgrp.leaveGroup"]) {
      for (const aud of [HOST, `${HOST}#atgrp_host`]) {
        const { out, calls } = run(`{ aud = "${aud}", lxm = "${lxm}" }`);
        expect(out).toEqual({ token: "minted.jwt" });
        expect(calls).toEqual([
          { fn: "call", did: HP, nsid: "com.atproto.server.getServiceAuth", params: { aud, lxm } },
        ]);
      }
    }
  });

  it("refuses everyone but the provisioner, before minting anything", () => {
    for (const ctx of [
      CTX("did:plc:alice"),
      CTX(HP),
      CTX("nil"),
      CTX(PROV, `HAPPYPROTO_DID = "${HP}"`),
      CTX(PROV, `PROVISIONER_DID = "${HP}", HAPPYPROTO_DID = "${HP}"`),
    ]) {
      const { out, calls } = run(`{ space = "${SPACE}" }`, { ctx });
      expect([ctx, out.error]).toEqual([ctx, "Forbidden"]);
      expect(calls).toEqual([]);
    }
  });

  it("refuses any other method, and any malformed input, before minting anything", () => {
    for (const input of [
      "{}",
      `{ space = "" }`,
      `{ space = "${SPACE}", aud = "${HOST}", lxm = "org.atgrp.requestJoin" }`,
      `{ space = "at:space/did:plc:group/org.atgrp.meta/self" }`,
      `{ space = "at:space/did:plc:group/at.happyproto.preferences/self" }`,
      `{ space = "at:space/not-a-did/org.atgrp.members/self" }`,
      `{ space = "at:space/did:plc:group/org.atgrp.members/self/extra" }`,
      `{ space = 5 }`,
      `{ aud = "${HOST}" }`,
      `{ lxm = "org.atgrp.requestJoin" }`,
      `{ aud = "not a did", lxm = "org.atgrp.requestJoin" }`,
      `{ aud = "${HOST}#", lxm = "org.atgrp.requestJoin" }`,
      `{ aud = "${HOST}", lxm = "org.atgrp.putRecord" }`,
      `{ aud = "${HOST}", lxm = "com.atproto.repo.createRecord" }`,
      `{ aud = "${HOST}", lxm = "com.atproto.server.getServiceAuth" }`,
      `{ aud = "${HOST}", lxm = "org.atgrp.*" }`,
    ]) {
      const { out, calls } = run(input);
      expect([input, out.error]).toEqual([input, "InvalidRequest"]);
      expect(calls).toEqual([]);
    }
  });

  it("answers NotLinked without HAPPYPROTO_DID, and never mints as anyone else", () => {
    const { out, calls } = run(`{ space = "${SPACE}" }`, { ctx: CTX(PROV, `PROVISIONER_DID = "${PROV}"`) });
    expect(out.error).toBe("NotLinked");
    expect(calls).toEqual([]);
  });

  it("answers a session that needs authorizing again as NeedsReauth, apart from every other failure", () => {
    const cases: [string, string][] = [
      ["NEEDS_REAUTH", "NeedsReauth"],
      ["NOT_LINKED", "NotLinked"],
      ["PDS_ERROR", "Upstream"],
      ["SCOPE", "Upstream"],
      ["HOST_ERROR", "Upstream"],
      ["FORBIDDEN", "Upstream"],
    ];
    for (const [code, error] of cases) {
      const setup = `__raise = "linked_repos: Plugin returned error: ${code} - stubbed"`;
      const { out } = run(`{ space = "${SPACE}" }`, { setup });
      expect([code, out.error]).toEqual([code, error]);
      expect(out.token).toBeUndefined();
    }
  });

  it("reads the code only where the library puts it, not from the message after it", () => {
    for (const text of [
      "linked_repos: Plugin returned error: PDS_ERROR - upstream said NEEDS_REAUTH",
      "linked_repos: Plugin returned error: PDS_ERROR - Plugin returned error: NOT_LINKED - nested",
      "NEEDS_REAUTH",
      "something NOT_LINKED happened",
    ]) {
      const { out } = run(`{ space = "${SPACE}" }`, { setup: `__raise = ${JSON.stringify(text)}` });
      expect([text, out.error]).toEqual([text, "Upstream"]);
    }
  });

  it("answers Upstream when the PDS answers no token, and logs no token", () => {
    for (const answer of ["{}", `{ token = "" }`, "nil", `"text"`]) {
      const { out, log } = run(`{ space = "${SPACE}" }`, { setup: `__answer = ${answer}` });
      expect([answer, out.error]).toEqual([answer, "Upstream"]);
      expect(log.length).toBe(1);
    }
    const { log } = run(`{ space = "${SPACE}" }`);
    expect(JSON.stringify(log)).not.toContain("minted.jwt");
  });
});
