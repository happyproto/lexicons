/**
 * Notifications, executed: actor.listNotifications and markNotificationsRead,
 * generated from source exactly as `bun run gen` does and run under Lua 5.4
 * behind a stateful preferences space and a stateful fake provisioner.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { expand, parseDirective, parsePrelude, render } from "./gen";
import { HARNESS } from "./harness";
import { findLua } from "./lua";

const lua = findLua();
const skipLua = !lua && Boolean(process.env.ALLOW_SKIP_LUA);
const it = skipLua ? test.skip : test;

async function generated(name: string): Promise<string> {
  const path = `src/at/happyproto/actor/${name}.lua`;
  const prelude = parsePrelude(await readFile("src/shared/prelude.lua", "utf8"));
  const text = await readFile(path, "utf8");
  const blocks = expand(parseDirective(text, path), [...prelude.keys()]);
  return render(path, blocks.map((block) => prelude.get(block)!), text);
}

const SCRIPTS = Object.fromEntries(
  await Promise.all(["listNotifications", "markNotificationsRead"].map(async (n) => [n, await generated(n)] as const)),
);

const SPACE = "at://did:plc:prefs/space/at.happyproto.preferences/self";
const NOTIFICATION = "at.happyproto.preferences.notification";
const STATE = "at.happyproto.preferences.notificationState";

/**
 * Stubs with state, steered through `__` globals:
 * - spaces: `__store[collection][rkey]` is `{author, record}`; `__put_fails`
 *   refuses every write.
 * - provisioner: `__space` (the recorded uri or nil), `__pending` (what
 *   /notifications/pending answers), `__delivered` (ids marked copied),
 *   `__fail[method .. " " .. path]`.
 */
const STUBS = String.raw`
__space = "${SPACE}"
__pending = {}
__delivered = {}
__fail = {}
__store = {}
__put_fails = false
__customer = true
__staff = false
__actors = {}
__reply_n = 0

local function respond(status, body)
  __reply_n = __reply_n + 1
  local key = "reply-" .. __reply_n
  __decoded[key] = body
  return { status = status, body = key, headers = {} }
end

__reply = function(method, url, opts)
  local path = url:gsub("^http://provisioner", "")
  __actors[#__actors + 1] = opts.headers["X-Actor-Did"]
  local failing = __fail[method .. " " .. path]
  if failing then return respond(failing[1], { error = failing[2], message = "stubbed" }) end
  if method == "get" and path == "/v1/account" then
    return respond(200, { preferences_space = __space, contact_email = true })
  elseif method == "get" and path == "/v1/account/notifications/pending" then
    local out = {}
    for _, n in ipairs(__pending) do
      if not __delivered[n.id] then out[#out + 1] = n end
    end
    return respond(200, { notifications = out, preferences_space = __space })
  elseif method == "post" and path == "/v1/account/notifications/delivered" then
    for id in opts.body:gmatch('"([%w%-]+)"') do
      if id ~= "ids" then __delivered[id] = true end
    end
    return respond(200, { delivered = 1 })
  end
  return respond(404, { error = "NotFound", message = "no stub for " .. method .. " " .. path })
end

local function rows(collection)
  __store[collection] = __store[collection] or {}
  return __store[collection]
end

package.preload["happyview.spaces"] = function()
  return {
    get = function(uri)
      return {
        access = function(_, did)
          if uri:find("customers", 1, true) and __customer then return "read" end
          if uri:find("admin", 1, true) and __staff then return "read" end
          return nil
        end,
        records = function(_, q)
          __calls[#__calls + 1] = { fn = "records", collection = q.collection }
          local keys = {}
          for rkey in pairs(rows(q.collection)) do keys[#keys + 1] = rkey end
          table.sort(keys)
          local start = tonumber(q.cursor) or 0
          local out = {}
          for i = start + 1, math.min(#keys, start + q.limit) do
            local row = rows(q.collection)[keys[i]]
            out[#out + 1] = { rkey = keys[i], author_did = row.author, record = row.record }
          end
          local cursor = nil
          if start + q.limit < #keys then cursor = tostring(start + q.limit) end
          return { records = out, cursor = cursor }
        end,
        put_record = function(_, spec)
          __calls[#__calls + 1] = { fn = "put_record", collection = spec.collection, rkey = spec.rkey }
          if __put_fails then error("stubbed write failure") end
          rows(spec.collection)[spec.rkey] = { author = "did:plc:alice", record = spec.record }
          return { uri = uri, cid = "cid" }
        end,
        delete_record = function(_, spec)
          __calls[#__calls + 1] = { fn = "delete_record", collection = spec.collection, rkey = spec.rkey }
          rows(spec.collection)[spec.rkey] = nil
          return true
        end,
      }
    end,
  }
end
`;

const CTX = `{ caller_did = "did:plc:alice", env = { HAPPYPROTO_DID = "did:plc:hp", PROVISIONER_URL = "http://provisioner", PROVISIONER_TOKEN = "t", HAPPYPROTO_APP = "did:plc:hp#happyproto_app" } }`;
const KEY = "11111111-2222-3333-4444-555555555555";

type Run = { out: any; calls: any[]; store: any; delivered: Record<string, boolean>; actors: string[] };
const asList = (x: unknown) => (Array.isArray(x) ? x : x && typeof x === "object" && Object.keys(x).length === 0 ? [] : x);

function run(script: string, input: string, setup = ""): Run {
  if (!lua) {
    throw new Error(
      "no lua on PATH, so the notification scripts were never executed. " +
        "Install Lua (macOS: brew install lua; Ubuntu: apt-get install -y lua5.4). " +
        "To run deliberately without it, set ALLOW_SKIP_LUA=1.",
    );
  }
  const source = [
    HARNESS,
    STUBS,
    SCRIPTS[script],
    setup,
    `local __out = handle(${input}, ${CTX})`,
    "io.write(__encode({ out = __out, calls = __calls, store = __store, delivered = __delivered, actors = __actors }))",
  ].join("\n\n");
  const result = Bun.spawnSync([lua!, "-"], { stdin: new TextEncoder().encode(source) });
  if (result.exitCode !== 0) {
    throw new Error(`lua exited ${result.exitCode}:\n${new TextDecoder().decode(result.stderr)}`);
  }
  const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
  return {
    out: parsed.out,
    calls: asList(parsed.calls) as any[],
    store: parsed.store ?? {},
    delivered: asList(parsed.delivered) as any,
    actors: asList(parsed.actors) as string[],
  };
}

const pending = (id: string, at: string, extra = "") =>
  `__pending[#__pending + 1] = { id = "${id}", kind = "trial_capped", title = "${id} is stopped", created_at = "${at}", project = { slug = "${id}", id = "t-${id}" }, link = "/projects/${id}/billing"${extra ? ", " + extra : ""} }`;
const stored = (id: string, at: string, extra = "") =>
  `__store["${NOTIFICATION}"] = __store["${NOTIFICATION}"] or {}; __store["${NOTIFICATION}"]["${id}"] = { author = "did:plc:alice", record = { kind = "trial_capped", title = "${id}", createdAt = "${at}"${extra ? ", " + extra : ""} } }`;
/** The clock reads `iso` now; anything else it formats is long past. */
const clock = (iso: string) =>
  `package.loaded["internal.time"] = { now = function() return 0 end, to_iso8601 = function(ms) if ms == 0 then return "${iso}" end return "2000-01-01T00:00:00.000Z" end }`;
const seen = (at: string) => `__store["${STATE}"] = { self = { author = "did:plc:alice", record = { seenAt = "${at}" } } }`;

describe("listNotifications", () => {
  it("copies new notifications into the space, marks them copied, and answers newest first", () => {
    const { out, store, delivered } = run(
      "listNotifications",
      "{}",
      [pending("o-1", "2026-12-16T10:00:00.000Z"), pending("o-2", "2026-12-16T11:00:00.000Z")].join("\n"),
    );
    expect(out.notifications.map((n: any) => n.id)).toEqual(["o-2", "o-1"]);
    expect(out.unreadCount).toBe(2);
    expect(out.notifications[0]).toEqual({
      id: "o-2",
      kind: "trial_capped",
      title: "o-2 is stopped",
      createdAt: "2026-12-16T11:00:00.000Z",
      read: false,
      project: { slug: "o-2", id: "t-o-2" },
      link: "/projects/o-2/billing",
    });
    expect(Object.keys(store[NOTIFICATION]).sort()).toEqual(["o-1", "o-2"]);
    expect(store[NOTIFICATION]["o-1"].record.$type).toBe(NOTIFICATION);
    expect(delivered).toEqual({ "o-1": true, "o-2": true });
  });

  it("never rewrites one already in the space, so a lost mark can't undo its readAt", () => {
    const { out, calls, delivered } = run(
      "listNotifications",
      "{}",
      [pending("o-1", "2026-12-16T10:00:00.000Z"), stored("o-1", "2026-12-16T10:00:00.000Z", `readAt = "2026-12-16T12:00:00.000Z"`)].join("\n"),
    );
    expect(calls.filter((c) => c.fn === "put_record")).toEqual([]);
    expect(delivered).toEqual({ "o-1": true });
    expect(out.notifications[0].read).toBe(true);
    expect(out.unreadCount).toBe(0);
  });

  it("reads seenAt: what was copied at or before it is read", () => {
    const { out } = run(
      "listNotifications",
      "{}",
      [stored("a", "2026-12-16T10:00:00.000Z"), stored("b", "2026-12-16T11:00:00.000Z"), seen("2026-12-16T10:00:00.000Z")].join("\n"),
    );
    expect(out.notifications.map((n: any) => [n.id, n.read])).toEqual([
      ["b", false],
      ["a", true],
    ]);
    expect(out.unreadCount).toBe(1);
  });

  it("stamps copiedAt, so one copied after seenAt is unread however old it is", () => {
    const { out, store } = run(
      "listNotifications",
      "{}",
      [
        clock("2026-12-16T13:00:00.000Z"),
        stored("a", "2026-12-16T10:00:00.000Z", `copiedAt = "2026-12-16T12:00:00.000Z"`),
        seen("2026-12-16T12:00:00.000Z"),
        pending("o-late", "2026-12-16T09:00:00.000Z"),
      ].join("\n"),
    );
    expect(store[NOTIFICATION]["o-late"].record.copiedAt).toBe("2026-12-16T13:00:00.000Z");
    expect(out.notifications.map((n: any) => [n.id, n.read])).toEqual([
      ["a", true],
      ["o-late", false],
    ]);
    expect(out.unreadCount).toBe(1);
  });

  it("pages with a cursor, and unreadOnly leaves out what's read", () => {
    const setup = [
      stored("a", "2026-12-16T10:00:00.000Z"),
      stored("b", "2026-12-16T11:00:00.000Z"),
      stored("c", "2026-12-16T12:00:00.000Z", `readAt = "2026-12-16T13:00:00.000Z"`),
    ].join("\n");
    const first = run("listNotifications", "{ limit = 2 }", setup).out;
    expect(first.notifications.map((n: any) => n.id)).toEqual(["c", "b"]);
    expect(first.cursor).toBe("2026-12-16T11:00:00.000Z|b");
    const second = run("listNotifications", `{ limit = 2, cursor = "${first.cursor}" }`, setup).out;
    expect(second.notifications.map((n: any) => n.id)).toEqual(["a"]);
    expect(second.cursor).toBeUndefined();
    const unread = run("listNotifications", `{ unreadOnly = "true" }`, setup).out;
    expect(unread.notifications.map((n: any) => n.id)).toEqual(["b", "a"]);
    expect(unread.unreadCount).toBe(2);
  });

  it("keeps the newest hundred and drops what's older than ninety days", () => {
    const many = Array.from({ length: 101 }, (_, i) =>
      stored(`n${String(i).padStart(3, "0")}`, `2026-12-16T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`),
    );
    const { out, store } = run("listNotifications", "{ limit = 1 }", [...many, stored("ancient", "2025-01-01T00:00:00.000Z")].join("\n"));
    expect(out.unreadCount).toBe(100);
    expect(store[NOTIFICATION]["n000"]).toBeUndefined();
    expect(store[NOTIFICATION]["ancient"]).toBeUndefined();
    expect(store[NOTIFICATION]["n100"]).toBeDefined();
  });

  it("never links off the dashboard, and ignores records someone else wrote", () => {
    const { out } = run(
      "listNotifications",
      "{}",
      [
        stored("a", "2026-12-16T10:00:00.000Z", `link = "https://evil.example"`),
        stored("b", "2026-12-16T11:00:00.000Z", `link = "//evil.example/x"`),
        `__store["${NOTIFICATION}"]["c"] = { author = "did:plc:mallory", record = { kind = "x", title = "c", createdAt = "2026-12-16T12:00:00.000Z" } }`,
      ].join("\n"),
    );
    expect(out.notifications.map((n: any) => [n.id, n.link])).toEqual([
      ["b", undefined],
      ["a", undefined],
    ]);
  });

  it("without a space answers the provisioner's list as it is, and marks nothing", () => {
    const { out, calls, delivered } = run(
      "listNotifications",
      "{}",
      ["__space = nil", pending("o-1", "2026-12-16T10:00:00.000Z")].join("\n"),
    );
    expect(out.notifications.map((n: any) => [n.id, n.read])).toEqual([["o-1", false]]);
    expect(out.unreadCount).toBe(1);
    expect(calls.filter((c) => c.fn === "put_record")).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it("a write that fails leaves the notification uncopied, to try again", () => {
    const { out, delivered } = run(
      "listNotifications",
      "{}",
      ["__put_fails = true", pending("o-1", "2026-12-16T10:00:00.000Z")].join("\n"),
    );
    expect(asList(out.notifications)).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it("refuses a bad limit", () => {
    expect(run("listNotifications", "{ limit = 51 }").out.error).toBe("InvalidRequest");
  });
});

describe("notifications for every signed-in account (Trezy, Dec 18)", () => {
  const one = pending("o-1", "2026-12-16T10:00:00.000Z");
  const who = {
    customer: "__customer = true",
    staff: "__customer = false; __staff = true",
    member: "__customer = false",
  };

  for (const [name, setup] of Object.entries(who)) {
    it(`a ${name} reads and marks their own`, () => {
      const listed = run("listNotifications", "{}", [setup, one].join("\n"));
      expect(listed.out.notifications.map((n: any) => n.id)).toEqual(["o-1"]);
      expect(listed.out.unreadCount).toBe(1);
      const marked = run("markNotificationsRead", `{ ids = { "o-1" }, idempotencyKey = "${KEY}" }`, [setup, one, stored("o-1", "2026-12-16T10:00:00.000Z")].join("\n"));
      expect(marked.out).toEqual({ unreadCount: 0 });
    });
  }

  it("a member with no account at the provisioner gets an empty list, not an error", () => {
    const { out } = run("listNotifications", "{}", [who.member, "__space = nil"].join("\n"));
    expect(asList(out.notifications)).toEqual([]);
    expect(out.unreadCount).toBe(0);
    const marked = run("markNotificationsRead", `{ all = true, idempotencyKey = "${KEY}" }`, [who.member, "__space = nil"].join("\n"));
    expect(marked.out).toEqual({ unreadCount: 0 });
  });

  it("asks the provisioner only as the signed-in caller, whatever the input names", () => {
    const listed = run("listNotifications", `{ did = "did:plc:bob", actor = "did:plc:bob" }`, [who.member, one].join("\n"));
    expect(listed.actors.length).toBeGreaterThan(0);
    expect(new Set(listed.actors)).toEqual(new Set(["did:plc:alice"]));
    const marked = run("markNotificationsRead", `{ all = true, did = "did:plc:bob", idempotencyKey = "${KEY}" }`, [who.member, "__space = nil", one].join("\n"));
    expect(new Set(marked.actors)).toEqual(new Set(["did:plc:alice"]));
  });

  it("still needs a signed-in caller", () => {
    const source = SCRIPTS.listNotifications!;
    expect(source).toContain('failure("AuthRequired"');
  });
});

describe("markNotificationsRead", () => {
  it("marks the ones named", () => {
    const { out, store } = run(
      "markNotificationsRead",
      `{ ids = { "a" }, idempotencyKey = "${KEY}" }`,
      [stored("a", "2026-12-16T10:00:00.000Z"), stored("b", "2026-12-16T11:00:00.000Z")].join("\n"),
    );
    expect(out).toEqual({ unreadCount: 1 });
    expect(store[NOTIFICATION]["a"].record.readAt).toBe("2025-11-16T00:00:00.000Z");
    expect(store[NOTIFICATION]["b"].record.readAt).toBeUndefined();
  });

  it("all sets seenAt to the newest copy held", () => {
    const { out, store } = run(
      "markNotificationsRead",
      `{ all = true, idempotencyKey = "${KEY}" }`,
      [
        stored("a", "2026-12-16T10:00:00.000Z", `copiedAt = "2026-12-16T12:00:00.000Z"`),
        stored("b", "2026-12-16T11:00:00.000Z", `copiedAt = "2026-12-16T11:00:00.000Z"`),
      ].join("\n"),
    );
    expect(out).toEqual({ unreadCount: 0 });
    expect(store[STATE].self.record.seenAt).toBe("2026-12-16T12:00:00.000Z");
  });

  it("all leaves a notification another tab copies afterwards unread", () => {
    const marked = run(
      "markNotificationsRead",
      `{ all = true, idempotencyKey = "${KEY}" }`,
      stored("a", "2026-12-16T10:00:00.000Z", `copiedAt = "2026-12-16T12:00:00.000Z"`),
    );
    const seenAt = marked.store[STATE].self.record.seenAt;
    expect(seenAt).toBe("2026-12-16T12:00:00.000Z");
    const { out } = run(
      "listNotifications",
      "{}",
      [
        clock("2026-12-16T12:00:01.000Z"),
        stored("a", "2026-12-16T10:00:00.000Z", `copiedAt = "2026-12-16T12:00:00.000Z"`),
        seen(seenAt),
        pending("o-new", "2026-12-16T11:00:00.000Z"),
      ].join("\n"),
    );
    expect(out.notifications.map((n: any) => [n.id, n.read])).toEqual([
      ["o-new", false],
      ["a", true],
    ]);
    expect(out.unreadCount).toBe(1);
  });

  it("without a space, marks them copied at the provisioner", () => {
    const { out, delivered } = run(
      "markNotificationsRead",
      `{ ids = { "o-1" }, idempotencyKey = "${KEY}" }`,
      ["__space = nil", pending("o-1", "2026-12-16T10:00:00.000Z"), pending("o-2", "2026-12-16T11:00:00.000Z")].join("\n"),
    );
    expect(out).toEqual({ unreadCount: 1 });
    expect(delivered).toEqual({ "o-1": true });
  });

  it("refuses neither ids nor all, and a missing key", () => {
    expect(run("markNotificationsRead", `{ idempotencyKey = "${KEY}" }`).out.error).toBe("InvalidRequest");
    expect(run("markNotificationsRead", `{ all = true }`).out.error).toBe("InvalidRequest");
  });
});
