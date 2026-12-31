/**
 * The record.index scripts for software.release.* and the
 * at.happyproto.registry.project sidecar, executed against an index held in a
 * Lua table. Each case feeds one Jetstream event and reads back what the
 * script answered (true stores the record, nil skips it) and what it asked
 * HappyView to do: local state writes, jobs and log lines.
 */
import { describe, expect } from "bun:test";
import { generated, it, run as runScript } from "./procedure";

const SIDECAR_SCRIPT = await generated("src/at/happyproto/registry/project.lua");
const PROJECT_SCRIPT = await generated("src/software/release/project.lua");
const MANIFEST_SCRIPT = await generated("src/software/release/manifest.lua");
const VERSION_SCRIPT = await generated("src/software/release/version.lua");
const CHANNEL_SCRIPT = await generated("src/software/release/channel.lua");
const STATUS_SCRIPT = await generated("src/software/release/status.lua");
const TEMPLATE_SCRIPT = await generated("src/at/happyproto/registry/template.lua");

const DID = "did:plc:pub";
const EVE = "did:plc:eve";
const HP = "did:plc:hp";
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";

const at = (did: string, collection: string, rkey: string) => `at://${did}/${collection}/${rkey}`;
const PROJECT_URI = at(DID, "software.release.project", "probe");
const OTHER_PROJECT_URI = at(DID, "software.release.project", "other");
const SIDECAR_URI = at(DID, "at.happyproto.registry.project", "probe");
const MANIFEST_URI = at(DID, "software.release.manifest", "3kmanifest");
const OTHER_MANIFEST_URI = at(DID, "software.release.manifest", "3kother");
const EVE_MANIFEST_URI = at(EVE, "software.release.manifest", "3keve");
const VERSION_URI = at(DID, "software.release.version", "probe.1.0.0");
const OTHER_VERSION_URI = at(DID, "software.release.version", "other.1.0.0");
const EVE_VERSION_URI = at(EVE, "software.release.version", "probe.1.0.0");
const STATUS_URI = at(DID, "software.release.status", "3kstatus");
const STATE_URI = (rkey: string) => at(HP, "at.happyproto.registry.versionState", rkey);

const blob = (mimeType: string, size: number) =>
  `{ ["$type"] = "blob", ref = { ["$link"] = "${CID}" }, mimeType = "${mimeType}", size = ${size} }`;

const ARTIFACT = `{
  ["$type"] = "at.happyproto.plugin.v1",
  package = ${blob("application/wasm", 1234)},
  manifest = ${blob("application/json", 456)},
  pluginType = "interpreter",
  apiVersion = "2",
  capabilities = { "library:call" },
  languageId = "lua",
  fileExtensions = { "lua" },
  license = "MIT",
  sections = { description = "Runs Lua." },
}`;

const manifest = (project = PROJECT_URI, artifact = ARTIFACT) =>
  `{ ["$type"] = "software.release.manifest", project = "${project}", artifacts = { ${artifact} } }`;

const sidecar = (did: string, name: string, pluginType = "interpreter") => `{
  ["$type"] = "at.happyproto.registry.project",
  project = "${at(did, "software.release.project", name)}",
  publication = { uri = "${at(did, "site.standard.publication", name)}", cid = "bafypub" },
  pluginType = "${pluginType}",
  authors = { { name = "Trezy" } },
  security = { { email = "security@example.com" } },
}`;

const versionRecord = ({
  version = "1.0.0",
  project = PROJECT_URI,
  manifestUri = MANIFEST_URI,
  manifestCid = "bafymanifest",
  extra = "",
} = {}) => `{
  ["$type"] = "software.release.version",
  project = "${project}",
  version = "${version}",
  manifest = { uri = "${manifestUri}", cid = "${manifestCid}" },
  ${extra}
}`;

/**
 * The index before each event: a publisher `did:plc:pub` with two plugin
 * projects, `probe` and `other`, each with a sidecar and a manifest, and
 * `probe` at 1.0.0; `did:plc:eve` with her own `probe`; and the registry's
 * state for probe 1.0.0 and other 1.0.0. `__indexed` maps a uri to its
 * envelope, as `db.get` answers it.
 */
const STUBS = String.raw`
__calls = {}
__indexed = {}
-- Rows the network delivered carry an indexed_at; a row the gateway's own
-- write mirrored has none until its echo arrives.
local function put(uri, cid, record)
  __indexed[uri] = { uri = uri, cid = cid, record = record, indexed_at = "2026-10-23T00:00:00Z" }
end

put("${SIDECAR_URI}", "bafysidecar", ${sidecar(DID, "probe")})
put("${at(DID, "at.happyproto.registry.project", "other")}", "bafysidecar2", ${sidecar(DID, "other")})
put("${at(EVE, "at.happyproto.registry.project", "probe")}", "bafyevesidecar", ${sidecar(EVE, "probe")})
put("${PROJECT_URI}", "bafyproject", { ["$type"] = "software.release.project", name = "probe" })
put("${OTHER_PROJECT_URI}", "bafyproject2", { ["$type"] = "software.release.project", name = "other" })
put("${at(EVE, "software.release.project", "probe")}", "bafyeveproject", { ["$type"] = "software.release.project", name = "probe" })
put("${MANIFEST_URI}", "bafymanifest", ${manifest()})
put("${OTHER_MANIFEST_URI}", "bafyother", ${manifest(OTHER_PROJECT_URI)})
put("${EVE_MANIFEST_URI}", "bafyeve", ${manifest(at(EVE, "software.release.project", "probe"))})
put("${VERSION_URI}", "bafyversion", ${versionRecord()})
put("${OTHER_VERSION_URI}", "bafyversion2", ${versionRecord({ project: OTHER_PROJECT_URI, manifestUri: OTHER_MANIFEST_URI, manifestCid: "bafyother" })})
put("${EVE_VERSION_URI}", "bafyeveversion", ${versionRecord({ project: at(EVE, "software.release.project", "probe"), manifestUri: EVE_MANIFEST_URI, manifestCid: "bafyeve" })})
put("${STATUS_URI}", "bafystatus", { subject = "${VERSION_URI}", status = "endOfSupport" })
put("${at(EVE, "software.release.status", "3keve")}", "bafyevestatus", { subject = "${EVE_VERSION_URI}", status = "endOfSupport" })
put("${STATE_URI(`${DID}:probe:1.0.0`)}", nil, {
  did = "${DID}", name = "probe", version = "1.0.0", uri = "${VERSION_URI}",
  manifestUri = "${MANIFEST_URI}", manifestCid = "bafymanifest",
  availability = "available", suspect = false,
})
put("${STATE_URI(`${DID}:other:1.0.0`)}", nil, {
  did = "${DID}", name = "other", version = "1.0.0", uri = "${OTHER_VERSION_URI}",
  manifestUri = "${OTHER_MANIFEST_URI}", manifestCid = "bafyother",
  availability = "available", suspect = false,
})

package.preload["happyview.db"] = function()
  local function parts(uri) return uri:match("^at://([^/]+)/([^/]+)/(.+)$") end
  return {
    get = function(uri) return __indexed[uri] end,
    records = function(collection)
      local q = { filters = {} }
      function q:did(d) self.owner = d; return self end
      function q:where(path, op, value) self.filters[#self.filters + 1] = { path, op, value }; return self end
      function q:sort() return self end
      function q:limit() return self end
      function q:cursor() return self end
      function q:run()
        local uris = {}
        for uri in pairs(__indexed) do uris[#uris + 1] = uri end
        table.sort(uris)
        local out = {}
        for _, uri in ipairs(uris) do
          local did, c = parts(uri)
          local e = __indexed[uri]
          local keep = c == collection and (self.owner == nil or did == self.owner)
          for _, f in ipairs(self.filters) do
            if f[2] ~= "=" or e.record[f[1]] ~= f[3] then keep = false end
          end
          if keep then out[#out + 1] = e end
        end
        return { records = out }
      end
      return q
    end,
  }
end

package.preload["happyview.record"] = function()
  return {
    save_local = function(collection, rkey, body, did)
      __calls[#__calls + 1] = { fn = "save_local", collection = collection, rkey = rkey, body = body, did = did }
      local uri = "at://" .. did .. "/" .. collection .. "/" .. rkey
      __indexed[uri] = { uri = uri, record = body }
      return { uri = uri }
    end,
  }
end

package.preload["internal.logging"] = function()
  local function at(level)
    return function(message, fields)
      __calls[#__calls + 1] = { fn = "log", level = level, message = message }
    end
  end
  return { debug = at("debug"), info = at("info"), warn = at("warn"), error = at("error") }
end
`;

const CTX = `{ env = { HAPPYPROTO_DID = "${HP}" } }`;

type Event = { action?: string; did?: string; collection: string; rkey: string; record?: string };

function index(script: string, e: Event, { setup = "", ctx = CTX } = {}) {
  const did = e.did ?? DID;
  const input = `{
    action = "${e.action ?? "create"}",
    uri = "${at(did, e.collection, e.rkey)}",
    did = "${did}",
    collection = "${e.collection}",
    rkey = "${e.rkey}",
    record = ${e.record ?? "nil"},
  }`;
  const { out, calls } = runScript(script, STUBS + setup, input, ctx);
  return { out: out ?? null, calls };
}

const writes = (calls: any[]) => calls.filter((c) => c.fn === "save_local");
const jobs = (calls: any[]) => calls.filter((c) => c.fn === "create");
const logs = (calls: any[]) => calls.filter((c) => c.fn === "log");
const noSidecar = (did: string, name: string) =>
  `__indexed["${at(did, "at.happyproto.registry.project", name)}"] = nil`;
const unindex = (uri: string) => `__indexed["${uri}"] = nil`;

const PROJECT_STATE_URI = at(HP, "at.happyproto.registry.projectState", `${DID}:probe`);
/** A projectState for probe holding a cached publication, with `fields` spliced in. */
const projectState = (fields = "") => `__indexed["${PROJECT_STATE_URI}"] = { uri = "${PROJECT_STATE_URI}", record = {
  did = "${DID}", name = "probe", publication = { uri = "pub", cid = "bafypub", name = "Probe", url = "https://x" },
  ${fields}
} }`;
const sidecarDeleted = projectState("sidecarDeleted = true,");

describe("every index script", () => {
  const scripts: [string, string, Event, string?][] = [
    ["sidecar", SIDECAR_SCRIPT, { collection: "at.happyproto.registry.project", rkey: "probe", record: sidecar(DID, "probe") }, unindex(SIDECAR_URI)],
    ["project", PROJECT_SCRIPT, { collection: "software.release.project", rkey: "probe", record: `{ name = "probe" }` }, unindex(PROJECT_URI)],
    ["manifest", MANIFEST_SCRIPT, { collection: "software.release.manifest", rkey: "3knew", record: manifest() }],
    ["version", VERSION_SCRIPT, { collection: "software.release.version", rkey: "probe.1.1.0", record: versionRecord({ version: "1.1.0" }) }],
    ["channel", CHANNEL_SCRIPT, { collection: "software.release.channel", rkey: "probe.latest", record: `{ project = "${PROJECT_URI}", channel = "latest", version = { uri = "${VERSION_URI}", cid = "bafyversion" } }` }],
    ["status", STATUS_SCRIPT, { collection: "software.release.status", rkey: "3knew", record: `{ subject = "${VERSION_URI}", status = "endOfLife" }` }],
  ];
  for (const [name, script, event, setup = ""] of scripts) {
    it(`${name}: raises without HAPPYPROTO_DID, so the event retries instead of being lost`, () => {
      expect(() => index(script, event, { ctx: `{ env = {} }` })).toThrow(/HAPPYPROTO_DID/);
    });
    it(`${name}: stores the well-formed record of a project with a sidecar`, () => {
      expect(index(script, event, { setup }).out).toBe(true);
    });
    it(`${name}: keeps the row on delete`, () => {
      expect(index(script, { ...event, action: "delete", record: undefined }).out).toBeNull();
    });
  }

  // Versions indexed before the delete stay served; nothing new is taken.
  for (const [name, script, event, setup = ""] of scripts.slice(1)) {
    it(`${name}: skips a record of a project whose sidecar was deleted`, () => {
      const { out, calls } = index(script, event, { setup: setup + "\n" + sidecarDeleted });
      expect(out).toBeNull();
      expect(jobs(calls)).toEqual([]);
      expect(writes(calls)).toEqual([]);
    });
  }
});

describe("the sidecar (at.happyproto.registry.project)", () => {
  const event = { collection: "at.happyproto.registry.project", rkey: "probe", record: sidecar(DID, "probe") };
  const fresh = unindex(SIDECAR_URI);

  it("stores it, fetches its pinned publication, and backfills the project's records", () => {
    const { out, calls } = index(SIDECAR_SCRIPT, event, { setup: fresh });
    expect(out).toBe(true);
    expect(jobs(calls)).toEqual([
      {
        fn: "create",
        job_type: "registry.fetch-publication",
        input: { did: DID, name: "probe", uri: at(DID, "site.standard.publication", "probe"), cid: "bafypub" },
      },
      { fn: "create", job_type: "registry.backfill-project", input: { did: DID, name: "probe" } },
    ]);
  });

  it("queues no backfill for an edit of a live sidecar, since nothing was skipped meanwhile", () => {
    const record = sidecar(DID, "probe").replace(`"bafypub"`, `"bafypub2"`);
    const { calls } = index(SIDECAR_SCRIPT, { ...event, action: "update", record });
    expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.fetch-publication"]);
  });

  it("queues no backfill for a replayed sidecar", () => {
    const { calls } = index(SIDECAR_SCRIPT, event);
    expect(jobs(calls)).toEqual([]);
  });

  it("marks nothing for a delete of a sidecar it never stored", () => {
    const { calls } = index(SIDECAR_SCRIPT, { ...event, action: "delete", record: undefined }, { setup: fresh });
    expect(writes(calls)).toEqual([]);
  });

  it("stores it before its project exists, since the gateway writes it first", () => {
    const { out } = index(SIDECAR_SCRIPT, event, { setup: fresh + "\n" + unindex(PROJECT_URI) });
    expect(out).toBe(true);
  });

  it("refetches the publication on an update, the event that says it moved", () => {
    const record = sidecar(DID, "probe").replace(`"bafypub"`, `"bafypub2"`);
    const { out, calls } = index(SIDECAR_SCRIPT, { ...event, action: "update", record });
    expect(out).toBe(true);
    expect(jobs(calls).map((j) => j.input.cid)).toEqual(["bafypub2"]);
  });

  it("skips a replayed create without fetching again", () => {
    const stamped = projectState(`type = "plugin", pluginType = "interpreter",`);
    const { out, calls } = index(SIDECAR_SCRIPT, event, { setup: stamped });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  const stateWrites = (calls: any[]) =>
    writes(calls).filter((w) => w.collection === "at.happyproto.registry.projectState").map((w) => w.body);

  it("writes the project's type and plugin type onto its state once its project is stored", () => {
    const { calls } = index(SIDECAR_SCRIPT, event, { setup: fresh + "\n" + projectState() });
    expect(stateWrites(calls)).toEqual([expect.objectContaining({ type: "plugin", pluginType: "interpreter" })]);
    // A replay onto a state row written before the type was kept writes it then.
    const replay = index(SIDECAR_SCRIPT, event, { setup: projectState() });
    expect(stateWrites(replay.calls)).toEqual([expect.objectContaining({ type: "plugin", pluginType: "interpreter" })]);
  });

  it("writes no type for a sidecar whose project isn't stored", () => {
    const { calls } = index(SIDECAR_SCRIPT, event, { setup: fresh + "\n" + unindex(PROJECT_URI) });
    expect(stateWrites(calls).filter((b) => b.type !== undefined)).toEqual([]);
  });

  it("clears the type when the sidecar is deleted", () => {
    const stamped = projectState(`type = "plugin", pluginType = "interpreter",`);
    const { calls } = index(SIDECAR_SCRIPT, { ...event, action: "delete", record: undefined }, { setup: stamped });
    const last = stateWrites(calls).at(-1);
    expect(last).toEqual(expect.objectContaining({ sidecarDeleted: true }));
    expect(last.type).toBeUndefined();
    expect(last.pluginType).toBeUndefined();
  });

  it("refuses an update that changes the plugin type, keeping the first", () => {
    const record = sidecar(DID, "probe", "auth");
    const { out, calls } = index(SIDECAR_SCRIPT, { ...event, action: "update", record });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(logs(calls)).toHaveLength(1);
  });

  it("skips a sidecar that describes another project, and fetches nothing", () => {
    const { out, calls } = index(SIDECAR_SCRIPT, { ...event, rkey: "other" });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(logs(calls)).toHaveLength(1);
  });

  it("skips one with no security contact", () => {
    const record = sidecar(DID, "probe").replace(`security = { { email = "security@example.com" } }`, "security = {}");
    expect(index(SIDECAR_SCRIPT, { ...event, record }, { setup: fresh }).out).toBeNull();
  });

  it("marks the project's state on delete, keeping the row and the state's other fields", () => {
    const { out, calls } = index(SIDECAR_SCRIPT, { ...event, action: "delete", record: undefined }, { setup: projectState() });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(writes(calls)).toEqual([
      {
        fn: "save_local",
        collection: "at.happyproto.registry.projectState",
        rkey: `${DID}:probe`,
        did: HP,
        body: expect.objectContaining({ did: DID, name: "probe", sidecarDeleted: true, publication: expect.objectContaining({ cid: "bafypub" }) }),
      },
    ]);
  });

  it("marks it on delete when the project has no state yet", () => {
    const { calls } = index(SIDECAR_SCRIPT, { ...event, action: "delete", record: undefined });
    expect(writes(calls).map((w) => w.body)).toEqual([{ did: DID, name: "probe", sidecarDeleted: true }]);
  });

  it("clears the mark when the sidecar is written again, and fetches its publication", () => {
    const { out, calls } = index(SIDECAR_SCRIPT, event, { setup: sidecarDeleted });
    expect(out).toBe(true);
    const body = writes(calls)[0].body;
    expect(body.sidecarDeleted).toBeUndefined();
    expect(body.publication).toMatchObject({ cid: "bafypub" });
    // What arrived while it was deleted was skipped, so it is backfilled.
    expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.fetch-publication", "registry.backfill-project"]);
  });
});

describe("software.release.project", () => {
  const event = { collection: "software.release.project", rkey: "probe", record: `{ ["$type"] = "software.release.project", name = "probe" }` };
  const renamed = `"${at(DID, "software.release.project", "probe-2")}"`;

  it("skips a project with no sidecar", () => {
    const { out, calls } = index(PROJECT_SCRIPT, event, { setup: noSidecar(DID, "probe") });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
  });

  it("writes the project's type onto its state when it stores the project", () => {
    const { out, calls } = index(PROJECT_SCRIPT, event, { setup: unindex(PROJECT_URI) });
    expect(out).toBe(true);
    const state = writes(calls).filter((w) => w.collection === "at.happyproto.registry.projectState");
    expect(state.map((w) => w.body)).toEqual([expect.objectContaining({ type: "plugin", pluginType: "interpreter" })]);
  });

  it("skips a record whose name is not its key", () => {
    expect(index(PROJECT_SCRIPT, { ...event, record: `{ ["$type"] = "software.release.project", name = "other" }` }).out).toBeNull();
  });

  it("skips a key that is not a project name", () => {
    expect(index(PROJECT_SCRIPT, { ...event, rkey: "Probe", record: `{ name = "Probe" }` }).out).toBeNull();
  });

  it("accepts an update that only adds renamedTo", () => {
    const { out } = index(PROJECT_SCRIPT, { ...event, action: "update", record: `{ ["$type"] = "software.release.project", name = "probe", renamedTo = ${renamed} }` });
    expect(out).toBe(true);
  });

  it("refuses a renamedTo that is not a project", () => {
    const { out } = index(PROJECT_SCRIPT, { ...event, action: "update", record: `{ ["$type"] = "software.release.project", name = "probe", renamedTo = "${MANIFEST_URI}" }` });
    expect(out).toBeNull();
  });

  it("refuses a renamedTo naming another DID's project", () => {
    const record = `{ ["$type"] = "software.release.project", name = "probe", renamedTo = "${at(EVE, "software.release.project", "probe")}" }`;
    expect(index(PROJECT_SCRIPT, { ...event, action: "update", record }).out).toBeNull();
  });

  it("refuses and logs any other update", () => {
    const { out, calls } = index(PROJECT_SCRIPT, {
      ...event,
      action: "update",
      record: `{ ["$type"] = "software.release.project", name = "probe", parent = "${OTHER_PROJECT_URI}" }`,
    });
    expect(out).toBeNull();
    expect(logs(calls)).toHaveLength(1);
  });

  it("refuses an update that changes or drops renamedTo once set", () => {
    const setup = `__indexed["${PROJECT_URI}"].record.renamedTo = ${renamed}`;
    const changed = index(PROJECT_SCRIPT, {
      ...event,
      action: "update",
      record: `{ ["$type"] = "software.release.project", name = "probe", renamedTo = "${OTHER_PROJECT_URI}" }`,
    }, { setup });
    expect(changed.out).toBeNull();
    const dropped = index(PROJECT_SCRIPT, { ...event, action: "update" }, { setup });
    expect(dropped.out).toBeNull();
  });

  it("stores an update of a project it never saw, as the first record", () => {
    const { out } = index(PROJECT_SCRIPT, { ...event, action: "update" }, { setup: unindex(PROJECT_URI) });
    expect(out).toBe(true);
  });

  it("skips a replayed create quietly", () => {
    const { out, calls } = index(PROJECT_SCRIPT, event);
    expect(out).toBeNull();
    expect(logs(calls)).toEqual([]);
  });
});

describe("software.release.manifest", () => {
  const event = { collection: "software.release.manifest", rkey: "3knew", record: manifest() };

  it("stores a manifest with a valid artifact and enqueues nothing", () => {
    const { out, calls } = index(MANIFEST_SCRIPT, event);
    expect(out).toBe(true);
    expect(jobs(calls)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  it("skips one whose project has no sidecar", () => {
    const { out, calls } = index(MANIFEST_SCRIPT, event, { setup: noSidecar(DID, "probe") });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
  });

  it("skips one naming a project of another DID", () => {
    const record = manifest(at(EVE, "software.release.project", "probe"));
    expect(index(MANIFEST_SCRIPT, { ...event, record }).out).toBeNull();
  });

  it("skips one whose project is not indexed", () => {
    expect(index(MANIFEST_SCRIPT, event, { setup: unindex(PROJECT_URI) }).out).toBeNull();
  });

  it("skips one with no plugin artifact", () => {
    const record = `{ project = "${PROJECT_URI}", artifacts = { { ["$type"] = "something.else" } } }`;
    expect(index(MANIFEST_SCRIPT, { ...event, record }).out).toBeNull();
  });

  it("skips one whose artifact breaks the artifact rules", () => {
    const record = manifest(PROJECT_URI, ARTIFACT.replace(`license = "MIT",`, ""));
    expect(index(MANIFEST_SCRIPT, { ...event, record }).out).toBeNull();
  });

  it("skips one of another plugin type than the sidecar declares", () => {
    const setup = `__indexed["${SIDECAR_URI}"].record.pluginType = "auth"`;
    expect(index(MANIFEST_SCRIPT, event, { setup }).out).toBeNull();
  });

  it("keeps the first record on update and marks the versions using it suspect", () => {
    const { out, calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest", action: "update" });
    expect(out).toBeNull();
    expect(writes(calls).filter((w) => w.collection === "at.happyproto.registry.versionState")).toEqual([
      expect.objectContaining({
        rkey: `${DID}:probe:1.0.0`,
        did: HP,
        body: expect.objectContaining({ suspect: true, availability: "available" }),
      }),
    ]);
    expect(logs(calls).some((l) => l.level === "warn")).toBe(true);
  });

  it("records the rewrite on the project's state, for versions indexed later", () => {
    const { calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest", action: "update" }, { setup: projectState() });
    const state = writes(calls).find((w) => w.collection === "at.happyproto.registry.projectState");
    expect(state.body.suspectManifests).toEqual({ [MANIFEST_URI]: true });
    expect(state.body.publication).toMatchObject({ cid: "bafypub" });
  });

  it("records a delete on the project's state, for versions indexed later", () => {
    const { calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest", action: "delete", record: undefined });
    const state = writes(calls).find((w) => w.collection === "at.happyproto.registry.projectState");
    expect(state.body.deletedManifests).toEqual({ [MANIFEST_URI]: true });
  });

  it("skips a replayed create quietly", () => {
    const { out, calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest" });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  it("treats a different create at a stored key as a rewrite", () => {
    const record = manifest(PROJECT_URI, ARTIFACT.replace(`"MIT"`, `"Apache-2.0"`));
    const { out, calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest", record });
    expect(out).toBeNull();
    expect(writes(calls).filter((w) => w.collection === "at.happyproto.registry.versionState").map((w) => w.body.suspect)).toEqual([true]);
  });

  it("marks the versions using it deleted at source on delete, and keeps the row", () => {
    const { out, calls } = index(MANIFEST_SCRIPT, { ...event, rkey: "3kmanifest", action: "delete", record: undefined });
    expect(out).toBeNull();
    expect(writes(calls).filter((w) => w.collection === "at.happyproto.registry.versionState")).toEqual([
      expect.objectContaining({
        rkey: `${DID}:probe:1.0.0`,
        body: expect.objectContaining({ availability: "deletedAtSource", suspect: false }),
      }),
    ]);
  });
});

describe("software.release.version", () => {
  const event = { collection: "software.release.version", rkey: "probe.1.1.0", record: versionRecord({ version: "1.1.0" }) };
  const NEW_STATE = `${DID}:probe:1.1.0`;

  it("stores it, starts its state pending and enqueues the copy", () => {
    const { out, calls } = index(VERSION_SCRIPT, event);
    expect(out).toBe(true);
    expect(writes(calls)).toEqual([
      {
        fn: "save_local",
        collection: "at.happyproto.registry.versionState",
        rkey: NEW_STATE,
        did: HP,
        body: {
          did: DID,
          name: "probe",
          version: "1.1.0",
          uri: at(DID, "software.release.version", "probe.1.1.0"),
          manifestUri: MANIFEST_URI,
          manifestCid: "bafymanifest",
          availability: "pending",
          suspect: false,
        },
      },
    ]);
    expect(jobs(calls)).toEqual([
      { fn: "create", job_type: "registry.copy-version", input: { did: DID, name: "probe", version: "1.1.0" } },
    ]);
  });

  it("keeps a suspect mark already on its state", () => {
    const setup = `__indexed["${STATE_URI(NEW_STATE)}"] = { record = { suspect = true, availability = "deletedAtSource" } }`;
    const { calls } = index(VERSION_SCRIPT, event, { setup });
    expect(writes(calls)[0].body).toMatchObject({ suspect: true, availability: "pending" });
  });

  it("keeps the bytes already held when its state is rewritten", () => {
    const setup = `__indexed["${STATE_URI(NEW_STATE)}"] = { record = { suspect = false, held = { package = { cid = "bafyheld", size = 1 } } } }`;
    const { calls } = index(VERSION_SCRIPT, event, { setup });
    expect(writes(calls)[0].body.held).toEqual({ package: { cid: "bafyheld", size: 1 } });
  });

  it("starts suspect when its manifest was rewritten before it arrived", () => {
    const { out, calls } = index(VERSION_SCRIPT, event, { setup: projectState(`suspectManifests = { ["${MANIFEST_URI}"] = true },`) });
    expect(out).toBe(true);
    expect(writes(calls)[0].body.suspect).toBe(true);
  });

  it("starts deleted at source, with nothing to copy, when its manifest was deleted first", () => {
    const { out, calls } = index(VERSION_SCRIPT, event, { setup: projectState(`deletedManifests = { ["${MANIFEST_URI}"] = true },`) });
    expect(out).toBe(true);
    expect(writes(calls)[0].body.availability).toBe("deletedAtSource");
    expect(jobs(calls)).toEqual([]);
  });

  it("fetches a changelog that is a document in the publisher's repo", () => {
    const doc = at(DID, "site.standard.document", "3kdoc");
    const record = versionRecord({ version: "1.1.0", extra: `changelog = "${doc}",` });
    const { calls } = index(VERSION_SCRIPT, { ...event, record });
    expect(jobs(calls)).toContainEqual({
      fn: "create",
      job_type: "registry.fetch-changelog",
      input: { did: DID, name: "probe", version: "1.1.0", uri: doc },
    });
  });

  for (const [what, changelog] of [
    ["a web page", "https://example.com/changelog"],
    ["a document in another repo", at(EVE, "site.standard.document", "3kdoc")],
    ["another kind of record", at(DID, "app.bsky.feed.post", "3kpost")],
  ]) {
    it(`does not fetch a changelog that is ${what}`, () => {
      const record = versionRecord({ version: "1.1.0", extra: `changelog = "${changelog}",` });
      const { out, calls } = index(VERSION_SCRIPT, { ...event, record });
      expect(out).toBe(true);
      expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.copy-version"]);
    });
  }

  it("skips a version whose project has no sidecar, with no state and no job", () => {
    const { out, calls } = index(VERSION_SCRIPT, event, { setup: noSidecar(DID, "probe") });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([]);
    expect(jobs(calls)).toEqual([]);
  });

  it("takes a colon key", () => {
    expect(index(VERSION_SCRIPT, { ...event, rkey: "probe:1.1.0" }).out).not.toBeNull();
  });

  for (const rkey of ["probe", "probe:1.1.0:x", "probe.1.1.0:x", "Probe.1.1.0", "probe.v1.1.0", ".1.1.0", "probe."]) {
    it(`skips the key ${rkey}`, () => {
      const { out, calls } = index(VERSION_SCRIPT, { ...event, rkey });
      expect(out).toBeNull();
      expect(writes(calls)).toEqual([]);
    });
  }

  it("skips one whose version is not its key's", () => {
    expect(index(VERSION_SCRIPT, { ...event, record: versionRecord({ version: "1.2.0" }) }).out).toBeNull();
  });

  it("skips one whose project is not its key's", () => {
    const record = versionRecord({ version: "1.1.0", project: OTHER_PROJECT_URI });
    expect(index(VERSION_SCRIPT, { ...event, record }).out).toBeNull();
  });

  const refused: [string, Parameters<typeof versionRecord>[0]][] = [
    ["a manifest of another DID", { manifestUri: EVE_MANIFEST_URI, manifestCid: "bafyeve" }],
    ["a manifest of another project", { manifestUri: OTHER_MANIFEST_URI, manifestCid: "bafyother" }],
    ["a manifest not indexed", { manifestUri: at(DID, "software.release.manifest", "3kmissing") }],
    ["a manifest at another CID", { manifestCid: "bafystale" }],
    ["a manifest that is another kind of record", { manifestUri: OTHER_PROJECT_URI, manifestCid: "bafyproject2" }],
  ];
  for (const [what, fields] of refused) {
    it(`skips one pointing at ${what}`, () => {
      const { out, calls } = index(VERSION_SCRIPT, { ...event, record: versionRecord({ version: "1.1.0", ...fields }) });
      expect(out).toBeNull();
      expect(writes(calls)).toEqual([]);
      expect(jobs(calls)).toEqual([]);
    });
  }

  it("skips one pointing at another DID's manifest even when that manifest claims this project", () => {
    const setup = `__indexed["${EVE_MANIFEST_URI}"].record.project = "${PROJECT_URI}"`;
    const record = versionRecord({ version: "1.1.0", manifestUri: EVE_MANIFEST_URI, manifestCid: "bafyeve" });
    expect(index(VERSION_SCRIPT, { ...event, record }, { setup }).out).toBeNull();
  });

  it("skips one with no manifest reference", () => {
    const record = `{ project = "${PROJECT_URI}", version = "1.1.0" }`;
    expect(index(VERSION_SCRIPT, { ...event, record }).out).toBeNull();
  });

  it("keeps the first record on update and marks it suspect", () => {
    const record = versionRecord({ manifestUri: OTHER_MANIFEST_URI, manifestCid: "bafyother" });
    const { out, calls } = index(VERSION_SCRIPT, { ...event, rkey: "probe.1.0.0", action: "update", record });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        rkey: `${DID}:probe:1.0.0`,
        body: expect.objectContaining({ suspect: true, availability: "available", manifestUri: MANIFEST_URI }),
      }),
    ]);
    expect(logs(calls).some((l) => l.level === "warn")).toBe(true);
  });

  it("skips a replayed create quietly", () => {
    const { out, calls } = index(VERSION_SCRIPT, { ...event, rkey: "probe.1.0.0", record: versionRecord() });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([]);
    expect(jobs(calls)).toEqual([]);
  });

  it("treats a different create at a stored key as a rewrite", () => {
    const record = versionRecord({ extra: `changelog = "https://example.com",` });
    const { out, calls } = index(VERSION_SCRIPT, { ...event, rkey: "probe.1.0.0", record });
    expect(out).toBeNull();
    expect(writes(calls).map((w) => w.body.suspect)).toEqual([true]);
    expect(jobs(calls)).toEqual([]);
  });

  it("marks its state deleted at source on delete, and keeps the row", () => {
    const { out, calls } = index(VERSION_SCRIPT, { ...event, rkey: "probe.1.0.0", action: "delete", record: undefined });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        rkey: `${DID}:probe:1.0.0`,
        body: expect.objectContaining({ availability: "deletedAtSource", manifestCid: "bafymanifest" }),
      }),
    ]);
  });
});

describe("software.release.channel", () => {
  const channel = ({ name = "latest", project = PROJECT_URI, uri = VERSION_URI, cid = "bafyversion" } = {}) =>
    `{ project = "${project}", channel = "${name}", version = { uri = "${uri}", cid = "${cid}" } }`;
  const event = { collection: "software.release.channel", rkey: "probe.latest", record: channel() };

  it("stores an update, because channels move", () => {
    expect(index(CHANNEL_SCRIPT, { ...event, action: "update" }).out).toBe(true);
  });

  const CHANNEL_URI = at(DID, "software.release.channel", "probe.latest");
  const stored = `__indexed["${CHANNEL_URI}"] = { uri = "${CHANNEL_URI}", cid = "bafychannel", record = ${channel()} }`;

  it("marks a deleted channel on the project's state, keeping the row and the state's other fields", () => {
    const { out, calls } = index(CHANNEL_SCRIPT, { ...event, action: "delete", record: undefined }, {
      setup: stored + "\n" + projectState(),
    });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([
      {
        fn: "save_local",
        collection: "at.happyproto.registry.projectState",
        rkey: `${DID}:probe`,
        did: HP,
        body: expect.objectContaining({
          deletedChannels: { latest: true },
          publication: expect.objectContaining({ cid: "bafypub" }),
        }),
      },
    ]);
  });

  it("marks nothing for a delete of a channel it never stored", () => {
    const { calls } = index(CHANNEL_SCRIPT, { ...event, action: "delete", record: undefined });
    expect(writes(calls)).toEqual([]);
  });

  it("clears the mark when the channel is written again and indexed", () => {
    const { out, calls } = index(CHANNEL_SCRIPT, event, {
      setup: stored + "\n" + projectState("deletedChannels = { latest = true, beta = true },"),
    });
    expect(out).toBe(true);
    expect(writes(calls).map((w) => w.body.deletedChannels)).toEqual([{ beta: true }]);
  });

  it("keeps the mark when the channel written again is refused", () => {
    const { out, calls } = index(CHANNEL_SCRIPT, { ...event, record: channel({ cid: "bafystale" }) }, {
      setup: projectState("deletedChannels = { latest = true },"),
    });
    expect(out).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  it("writes no state for a channel that was never marked", () => {
    expect(writes(index(CHANNEL_SCRIPT, event, { setup: projectState() }).calls)).toEqual([]);
  });

  it("skips a channel whose project has no sidecar", () => {
    expect(index(CHANNEL_SCRIPT, event, { setup: noSidecar(DID, "probe") }).out).toBeNull();
  });

  it("skips one whose channel is not its key's", () => {
    expect(index(CHANNEL_SCRIPT, { ...event, record: channel({ name: "beta" }) }).out).toBeNull();
  });

  it("takes one that names its channel in the published lexicon's name field", () => {
    const record = `{ project = "${PROJECT_URI}", name = "latest", version = { uri = "${VERSION_URI}", cid = "bafyversion" } }`;
    expect(index(CHANNEL_SCRIPT, { ...event, record }).out).toBe(true);
  });

  it("takes a colon key", () => {
    expect(index(CHANNEL_SCRIPT, { ...event, rkey: "probe:latest" }).out).toBe(true);
  });

  it("skips a key that is not name:channel or name.channel", () => {
    expect(index(CHANNEL_SCRIPT, { ...event, rkey: "probe" }).out).toBeNull();
    expect(index(CHANNEL_SCRIPT, { ...event, rkey: "probe:latest:x" }).out).toBeNull();
  });

  it("skips one whose project is not its key's", () => {
    expect(index(CHANNEL_SCRIPT, { ...event, record: channel({ project: OTHER_PROJECT_URI }) }).out).toBeNull();
  });

  const refused: [string, Parameters<typeof channel>[0]][] = [
    ["a version of another DID", { uri: EVE_VERSION_URI, cid: "bafyeveversion" }],
    ["a version of another project", { uri: OTHER_VERSION_URI, cid: "bafyversion2" }],
    ["a version not indexed", { uri: at(DID, "software.release.version", "probe.9.9.9") }],
    ["a version at another CID", { cid: "bafystale" }],
    ["a record that is not a version", { uri: MANIFEST_URI, cid: "bafymanifest" }],
  ];
  for (const [what, fields] of refused) {
    it(`skips one pointing at ${what}`, () => {
      expect(index(CHANNEL_SCRIPT, { ...event, record: channel(fields) }).out).toBeNull();
    });
  }

  it("skips one pointing at another DID's version even when that version claims this project", () => {
    const setup = `__indexed["${EVE_VERSION_URI}"].record.project = "${PROJECT_URI}"`;
    const record = channel({ uri: EVE_VERSION_URI, cid: "bafyeveversion" });
    expect(index(CHANNEL_SCRIPT, { ...event, record }, { setup }).out).toBeNull();
  });
});

describe("software.release.status", () => {
  const status = (fields: string) => `{ subject = "${VERSION_URI}", ${fields} }`;
  const event = { collection: "software.release.status", rkey: "3knew", record: status(`status = "endOfLife"`) };

  it("stores a status about the project itself", () => {
    const record = `{ subject = "${PROJECT_URI}", status = "endOfLife" }`;
    expect(index(STATUS_SCRIPT, { ...event, record }).out).toBe(true);
  });

  it("stores a status of a type it does not act on", () => {
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "yanked"`) }).out).toBe(true);
  });

  it("skips one whose project has no sidecar", () => {
    expect(index(STATUS_SCRIPT, event, { setup: noSidecar(DID, "probe") }).out).toBeNull();
  });

  for (const [what, subject] of [
    ["of another DID", EVE_VERSION_URI],
    ["not indexed", at(DID, "software.release.version", "probe.9.9.9")],
    ["that is neither a version nor a project", MANIFEST_URI],
    ["that is not an at-uri", "https://example.com"],
  ]) {
    it(`skips one about a subject ${what}`, () => {
      const record = `{ subject = "${subject}", status = "endOfLife" }`;
      expect(index(STATUS_SCRIPT, { ...event, record }).out).toBeNull();
    });
  }

  it("skips one whose kind or reason exceeds the status lexicon's limits", () => {
    const fits = status(`status = "endOfLife", kind = "${"k".repeat(64)}", reason = "${"r".repeat(300)}"`);
    expect(index(STATUS_SCRIPT, { ...event, record: fits }).out).toBe(true);
    // 150 characters, each a letter under ten combining accents: within the
    // grapheme limit, over the byte limit.
    const heavy = ("e" + "́".repeat(10)).repeat(150);
    for (const fields of [
      `kind = "${"k".repeat(65)}"`,
      `kind = 7`,
      `reason = "${"r".repeat(301)}"`,
      `reason = "${heavy}"`,
      `reason = { "not text" }`,
    ]) {
      expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "endOfLife", ${fields}`) }).out).toBeNull();
    }
  });

  it("skips one with no status string", () => {
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = 7`) }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = ""`) }).out).toBeNull();
  });

  it("requires a valid supersededBy version for supersededBy", () => {
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "supersededBy"`) }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "supersededBy", supersededBy = "v2"`) }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "supersededBy", supersededBy = "2.0.0"`) }).out).toBe(true);
  });

  it("requires withdraws to name a stored status of the same DID about the same subject", () => {
    const withdraw = (target: string) => status(`status = "withdrawn", withdraws = "${target}"`);
    expect(index(STATUS_SCRIPT, { ...event, record: status(`status = "withdrawn"`) }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(at(EVE, "software.release.status", "3keve")) }).out).toBeNull();
    // Even one claiming this subject: another repo cannot cancel this one's statements.
    const forged = `__indexed["${at(EVE, "software.release.status", "3keve")}"].record.subject = "${VERSION_URI}"`;
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(at(EVE, "software.release.status", "3keve")) }, { setup: forged }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(at(DID, "software.release.status", "3kmissing")) }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(VERSION_URI) }).out).toBeNull();
    const elsewhere = `__indexed["${STATUS_URI}"].record.subject = "${PROJECT_URI}"`;
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(STATUS_URI) }, { setup: elsewhere }).out).toBeNull();
    expect(index(STATUS_SCRIPT, { ...event, record: withdraw(STATUS_URI) }).out).toBe(true);
  });

  it("refuses an update, since statuses are append-only", () => {
    const { out, calls } = index(STATUS_SCRIPT, { ...event, rkey: "3kstatus", action: "update" });
    expect(out).toBeNull();
    expect(logs(calls)).toHaveLength(1);
  });

  it("skips a replayed create quietly", () => {
    const record = `{ subject = "${VERSION_URI}", status = "endOfSupport" }`;
    const { out, calls } = index(STATUS_SCRIPT, { ...event, rkey: "3kstatus", record });
    expect(out).toBeNull();
    expect(logs(calls)).toEqual([]);
  });
});

describe("the echo of a record the gateway wrote", () => {
  // HappyView mirrors a caller's write into the index as soon as their PDS
  // accepts it, without running the index script, and leaves indexed_at
  // empty. The Jetstream echo is the record's first arrival as far as the
  // registry's state goes, so it is not a replay of the identical row.
  const mirrored = (uri: string) => `__indexed["${uri}"].indexed_at = nil`;
  const cases: [string, string, Event, string, (calls: any[]) => void][] = [
    [
      "sidecar",
      SIDECAR_SCRIPT,
      { collection: "at.happyproto.registry.project", rkey: "probe", record: sidecar(DID, "probe") },
      SIDECAR_URI,
      (calls) => expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.fetch-publication", "registry.backfill-project"]),
    ],
    [
      "project",
      PROJECT_SCRIPT,
      { collection: "software.release.project", rkey: "probe", record: `{ ["$type"] = "software.release.project", name = "probe" }` },
      PROJECT_URI,
      () => {},
    ],
    [
      "manifest",
      MANIFEST_SCRIPT,
      { collection: "software.release.manifest", rkey: "3kmanifest", record: manifest() },
      MANIFEST_URI,
      () => {},
    ],
    [
      "version",
      VERSION_SCRIPT,
      { collection: "software.release.version", rkey: "probe.1.0.0", record: versionRecord() },
      VERSION_URI,
      (calls) => expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.copy-version"]),
    ],
    [
      "status",
      STATUS_SCRIPT,
      { collection: "software.release.status", rkey: "3kstatus", record: `{ subject = "${VERSION_URI}", status = "endOfSupport" }` },
      STATUS_URI,
      () => {},
    ],
  ];
  for (const [name, script, event, uri, check] of cases) {
    it(`${name}: indexes the echo of its own mirrored row as a first arrival`, () => {
      const { out, calls } = index(script, event, { setup: mirrored(uri) });
      expect(out).toBe(true);
      check(calls);
    });
    it(`${name}: still skips a replay of a row the network delivered`, () => {
      expect(index(script, event).out).toBeNull();
    });
  }

  it("version: a mirrored row that differs from the echo is still a rewrite", () => {
    const record = versionRecord({ extra: `changelog = "https://example.com/changes",` });
    const { out, calls } = index(VERSION_SCRIPT, { collection: "software.release.version", rkey: "probe.1.0.0", record }, {
      setup: mirrored(VERSION_URI),
    });
    expect(out).toBeNull();
    expect(writes(calls)[0].body.suspect).toBe(true);
  });
});

// HappyView's own releases live under the reserved name happyview, and a
// sidecar for it is refused, so they can never become a registry project.
describe("the reserved name happyview", () => {
  const record = sidecar(DID, "happyview");
  it("refuses a sidecar for it, fetching nothing", () => {
    const { out, calls } = index(SIDECAR_SCRIPT, { collection: "at.happyproto.registry.project", rkey: "happyview", record });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });
  it("still indexes a sidecar for a name that only starts with it", () => {
    const { out } = index(SIDECAR_SCRIPT, { collection: "at.happyproto.registry.project", rkey: "happyview-lua", record: sidecar(DID, "happyview-lua") });
    expect(out).toBe(true);
  });
});

// A project with no sidecar: every one of its records, run through its
// indexer in the order the network delivers them, is skipped. Nothing is
// stored, no state row is written, no job is queued (so no copy_blob or
// pds_get ever runs), and no request leaves the instance.
describe("a project with no sidecar, end to end", () => {
  const NAME = "ghost";
  const P = at(DID, "software.release.project", NAME);
  const M = at(DID, "software.release.manifest", "3kghost");
  const V = at(DID, "software.release.version", `${NAME}.1.0.0`);
  const S = at(DID, "software.release.status", "3kghoststatus");
  const events: [string, string, Event][] = [
    ["project", PROJECT_SCRIPT, { collection: "software.release.project", rkey: NAME, record: `{ name = "${NAME}" }` }],
    ["manifest", MANIFEST_SCRIPT, { collection: "software.release.manifest", rkey: "3kghost", record: manifest(P) }],
    ["version", VERSION_SCRIPT, {
      collection: "software.release.version", rkey: `${NAME}.1.0.0`,
      record: versionRecord({ project: P, manifestUri: M, manifestCid: "bafyghost", extra: `changelog = "${at(DID, "site.standard.document", "3kdoc")}",` }),
    }],
    ["channel", CHANNEL_SCRIPT, { collection: "software.release.channel", rkey: `${NAME}.latest`, record: `{ project = "${P}", channel = "latest", version = { uri = "${V}", cid = "bafyghostv" } }` }],
    ["status", STATUS_SCRIPT, { collection: "software.release.status", rkey: "3kghoststatus", record: `{ subject = "${P}", status = "endOfLife" }` }],
  ];
  // Every way an indexer could reach out: HTTP (pds_get, copy_blob), a job
  // (copy-version, fetch-changelog, fetch-publication), or a state write.
  const touched = (calls: any[]) =>
    calls.filter((c) => c.fn === "create" || c.fn === "save_local" || ["get", "post", "put", "patch", "delete", "head"].includes(c.fn));

  for (const action of ["create", "update", "delete"]) {
    for (const [name, script, event] of events) {
      it(`${name}: a ${action} is skipped and writes, queues and fetches nothing`, () => {
        const { out, calls } = index(script, { ...event, action, record: action === "delete" ? undefined : event.record });
        expect(out).toBeNull();
        expect(touched(calls)).toEqual([]);
      });
    }
  }

  // Rows a gateway write's mirror could put in the index without any
  // indexer running: their rewrites and deletes still write no state.
  const MIRRORED = `
__indexed["${M}"] = { uri = "${M}", cid = "bafyghost", record = ${manifest(P)} }
__indexed["${V}"] = { uri = "${V}", cid = "bafyghostv", record = { project = "${P}", version = "1.0.0" } }
__indexed["${at(DID, "software.release.channel", `${NAME}.latest`)}"] = { uri = "x", cid = "bafyghostc", record = { project = "${P}", channel = "latest" } }
__indexed["${S}"] = { uri = "${S}", cid = "bafyghosts", record = { subject = "${P}", status = "endOfLife" } }
__indexed["${P}"] = { uri = "${P}", cid = "bafyghostp", record = { name = "${NAME}" } }`;
  for (const action of ["update", "delete"]) {
    for (const [name, script, event] of events) {
      it(`${name}: a ${action} of a mirrored row writes, queues and fetches nothing`, () => {
        const { out, calls } = index(script, { ...event, action, record: action === "delete" ? undefined : event.record }, { setup: MIRRORED });
        expect(out).toBeNull();
        expect(touched(calls)).toEqual([]);
      });
    }
  }
});

describe("a template project", () => {
  const NAME = "blog";
  const P = at(DID, "software.release.project", NAME);
  const T = at(DID, "at.happyproto.registry.template", NAME);
  const M = at(DID, "software.release.manifest", "3kblog");
  const templateSidecar = (did: string, name: string) => `{
    ["$type"] = "at.happyproto.registry.template",
    project = "${at(did, "software.release.project", name)}",
    publication = { uri = "${at(did, "site.standard.publication", "3kpubaaaaaaaa")}", cid = "bafypub" },
    kind = "publishing",
    authors = { { name = "Trezy" } },
    security = { { email = "security@example.com" } },
  }`;
  const TEMPLATE_ARTIFACT = (templateId = NAME) => `{
    ["$type"] = "at.happyproto.template.v1",
    package = ${blob("application/gzip", 4096)},
    templateId = "${templateId}",
    happyview = ">=3.0.0",
    license = "MIT",
    sections = { description = "A blog." },
  }`;
  const TEMPLATE = `
put("${T}", "bafytemplate", ${templateSidecar(DID, NAME)})
put("${P}", "bafyblog", { ["$type"] = "software.release.project", name = "${NAME}" })
put("${M}", "bafyblogmanifest", ${manifest(P, TEMPLATE_ARTIFACT())})`;
  const sidecarEvent = { collection: "at.happyproto.registry.template", rkey: NAME, record: templateSidecar(DID, NAME) };
  const manifestEvent = (artifact = TEMPLATE_ARTIFACT()) =>
    ({ collection: "software.release.manifest", rkey: "3knewblog", record: manifest(P, artifact) });

  it("stores its sidecar, fetches the pinned publication, and backfills the project", () => {
    const { out, calls } = index(TEMPLATE_SCRIPT, sidecarEvent);
    expect(out).toBe(true);
    expect(jobs(calls).map((j) => j.job_type)).toEqual(["registry.fetch-publication", "registry.backfill-project"]);
  });

  it("writes the template's type and kind onto its state once its project is stored", () => {
    const setup = `put("${P}", "bafyblog", { ["$type"] = "software.release.project", name = "${NAME}" })`;
    const { calls } = index(TEMPLATE_SCRIPT, sidecarEvent, { setup });
    const state = writes(calls).filter((w) => w.collection === "at.happyproto.registry.projectState");
    expect(state.map((w) => w.body)).toEqual([expect.objectContaining({ type: "template", kind: "publishing" })]);
    expect(state[0].body.pluginType).toBeUndefined();
  });

  it("refuses a template sidecar for a project that is a plugin", () => {
    const record = templateSidecar(DID, "probe");
    const { out, calls } = index(TEMPLATE_SCRIPT, { ...sidecarEvent, rkey: "probe", record });
    expect(out).toBeNull();
    expect(jobs(calls)).toEqual([]);
  });

  it("refuses a template sidecar for a plugin whose sidecar was deleted", () => {
    const record = templateSidecar(DID, "probe");
    expect(index(TEMPLATE_SCRIPT, { ...sidecarEvent, rkey: "probe", record }, { setup: sidecarDeleted }).out).toBeNull();
  });

  it("refuses a plugin sidecar for a project that is a template", () => {
    const record = sidecar(DID, NAME);
    const event = { collection: "at.happyproto.registry.project", rkey: NAME, record };
    expect(index(SIDECAR_SCRIPT, event, { setup: TEMPLATE }).out).toBeNull();
  });

  it("refuses a template sidecar with a plugin type and no authors", () => {
    const record = templateSidecar(DID, NAME).replace(`authors = { { name = "Trezy" } },`, `pluginType = "library",`);
    expect(index(TEMPLATE_SCRIPT, { ...sidecarEvent, record }).out).toBeNull();
  });

  it("marks the project's state when its sidecar is deleted", () => {
    const { calls } = index(TEMPLATE_SCRIPT, { ...sidecarEvent, action: "delete", record: undefined }, { setup: TEMPLATE });
    expect(writes(calls).map((w) => w.body)).toEqual([{ did: DID, name: NAME, sidecarDeleted: true }]);
  });

  it("stores its project", () => {
    const event = { collection: "software.release.project", rkey: NAME, record: `{ name = "${NAME}" }` };
    expect(index(PROJECT_SCRIPT, event, { setup: TEMPLATE + "\n" + unindex(P) }).out).toBe(true);
  });

  it("stores a manifest carrying a template artifact", () => {
    expect(index(MANIFEST_SCRIPT, manifestEvent(), { setup: TEMPLATE }).out).toBe(true);
  });

  it("skips a manifest carrying only a plugin artifact", () => {
    expect(index(MANIFEST_SCRIPT, manifestEvent(ARTIFACT), { setup: TEMPLATE }).out).toBeNull();
  });

  it("skips a manifest whose templateId is not the project's name", () => {
    expect(index(MANIFEST_SCRIPT, manifestEvent(TEMPLATE_ARTIFACT("other")), { setup: TEMPLATE }).out).toBeNull();
  });

  it("skips a manifest whose template breaks the artifact rules", () => {
    const artifact = TEMPLATE_ARTIFACT().replace(`happyview = ">=3.0.0",`, "");
    expect(index(MANIFEST_SCRIPT, manifestEvent(artifact), { setup: TEMPLATE }).out).toBeNull();
  });

  it("skips a template artifact in a plugin project's manifest", () => {
    const record = manifest(PROJECT_URI, TEMPLATE_ARTIFACT("probe"));
    expect(index(MANIFEST_SCRIPT, { ...manifestEvent(), record }).out).toBeNull();
  });

  it("stores a version, starts its state pending and enqueues the copy", () => {
    const record = versionRecord({ project: P, manifestUri: M, manifestCid: "bafyblogmanifest" });
    const event = { collection: "software.release.version", rkey: `${NAME}:1.0.0`, record };
    const { out, calls } = index(VERSION_SCRIPT, event, { setup: TEMPLATE });
    expect(out).toBe(true);
    expect(writes(calls).map((w) => w.body.availability)).toEqual(["pending"]);
    expect(jobs(calls)).toEqual([
      { fn: "create", job_type: "registry.copy-version", input: { did: DID, name: NAME, version: "1.0.0" } },
    ]);
  });
});
