/**
 * at.happyproto.store.listCollections, executed: the public read of the
 * network store's totals. It calls the provisioner on behalf of no one, and
 * passes on only collection totals.
 */
import { jsonToLex, Lexicons } from "@atproto/lexicon";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { expand, parseDirective, parsePrelude, render } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);
const it = skipLua ? test.skip : test;

const SOURCE = "src/at/happyproto/store/listCollections.lua";
const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
const text = await readFile(SOURCE, "utf8");
const SCRIPT = render(SOURCE, expand(parseDirective(text, SOURCE), [...prelude.keys()]).map((b) => prelude.get(b)!), text);

const lexicons = new Lexicons();
lexicons.add(JSON.parse(await readFile("lexicons/at/happyproto/store/listCollections.json", "utf8")));

const BASE = "http://provisioner:8080";
const URL = `${BASE}/v1/public/collections`;
const ENV = `{ PROVISIONER_URL = "${BASE}/", PROVISIONER_TOKEN = "tok" }`;

type Call = { url: string; opts: { headers: Record<string, string> } };

function lit(v: unknown): string {
  if (v === null) return "__null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `{ ${v.map(lit).join(", ")} }`;
  return `{ ${Object.entries(v as object)
    .map(([k, x]) => `[${JSON.stringify(k)}] = ${lit(x)}`)
    .join(", ")} }`;
}

function run(body: unknown, status = 200, caller?: string): { out: any; calls: Call[] } {
  if (!lua) throw new Error("no lua on PATH; set ALLOW_SKIP_LUA=1 to skip deliberately");
  const ctx = caller ? `{ caller_did = "${caller}", env = ${ENV} }` : `{ env = ${ENV} }`;
  const source = [
    HARNESS,
    SCRIPT,
    `__decoded[${JSON.stringify(URL)}] = ${lit(body)}`,
    `__reply = function(method, url, opts)
       if __decoded[url] == nil then return { status = 404, body = "", headers = {} } end
       return { status = ${status}, body = url, headers = {} }
     end`,
    `local out = handle({}, ${ctx})`,
    `io.write(__encode({ out = out, calls = __calls }))`,
  ].join("\n\n");
  const result = Bun.spawnSync([lua, "-"], { stdin: new TextEncoder().encode(source) });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
  return { out: parsed.out, calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
}

const BODY = {
  hour: "2026-12-30T10:00:00Z",
  total_records: 400000,
  min_records: 10000,
  collections: [
    {
      nsid: "app.bsky.graph.follow",
      records: 50000,
      subscribers: 3,
      crawl: "done",
      trend: [{ day: "2026-12-29", records: 49000, subscribers: 3 }, { day: "bad" }],
    },
  ],
};

describe("store.listCollections", () => {
  it("passes on only the totals, renamed", () => {
    const { out } = run(BODY);
    expect(() => lexicons.assertValidXrpcOutput("at.happyproto.store.listCollections", jsonToLex(out))).not.toThrow();
    expect(out).toEqual({
      hour: "2026-12-30T10:00:00Z",
      totalRecords: 400000,
      minRecords: 10000,
      collections: [{ nsid: "app.bsky.graph.follow", records: 50000, trend: [{ day: "2026-12-29", records: 49000 }] }],
    });
  });

  it("calls the public route with the token and no actor, signed in or not", () => {
    for (const caller of [undefined, "did:plc:alice"]) {
      const { calls } = run(BODY, 200, caller);
      expect(calls.map((c) => c.url)).toEqual([URL]);
      expect(calls[0].opts.headers).toEqual({ Authorization: "Bearer tok" });
    }
  });

  it("an empty store lists nothing", () => {
    const { out } = run({ hour: null, total_records: null, min_records: 10000, collections: [] });
    // The harness's json.to_array is the identity, so an empty list encodes as {}.
    expect(Object.keys(out.collections)).toHaveLength(0);
    expect(out.hour).toBeUndefined();
  });

  it("a provisioner failure is Upstream", () => {
    const { out } = run({ error: "Forbidden", message: "staff only" }, 403);
    expect(out).toEqual({ error: "Upstream", message: "The network store's figures are unavailable." });
  });
});
