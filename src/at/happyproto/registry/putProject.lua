-- at.happyproto.registry.putProject
--
-- Create or update a plugin or template project in the caller's repo: its
-- software.release.project, the site.standard.publication that holds its
-- display name, and the sidecar that makes it a plugin
-- (at.happyproto.registry.project, from `project`) or a template
-- (at.happyproto.registry.template, from `template`).
--
-- Records are written one at a time, so the order is what keeps the index
-- whole: the publication first, then the sidecar that pins it, then the
-- project, which the indexer takes only once its sidecar is there.
--
-- The sidecar and the project are put, which creates a record or replaces
-- it. A call that failed part-way left some of the three behind, and a
-- record the indexer once refused is in the repo but not the index; a
-- create at either's key would fail, where a put takes the key over.
--
-- The publication's lexicon keys it by a TID, so a new one is created and
-- the sidecar pins whatever key its PDS chose. An update puts the one the
-- sidecar already pins. The pin is read from the caller's PDS, since the
-- index lags it: a call made straight after one that wrote the sidecar would
-- not see its pin there and would create a second publication. Any
-- standard.site reader shows every publication in a repo, so none is left
-- unpinned when that can be helped:
--
-- - A publication at the project's name, where the registry first wrote
--   them, is replaced by a new one with a TID, since a PDS that checks
--   record keys refuses a put there. Once the sidecar pins the new one, the
--   old one is deleted.
-- - A publication created by a call whose sidecar write then fails is
--   deleted once the PDS answers that the sidecar is missing or pins
--   another. The write may have timed out after the PDS took it, so when
--   the sidecar can't be read the publication is kept: an unpinned one is
--   only clutter, where a sidecar pinning a deleted one loses the project's
--   display name.
--
-- Both deletes are best-effort: one that fails leaves the publication behind
-- and the call answers as it would have.
--
-- On an update, the publication is put before the sidecar because the
-- sidecar pins the publication's new CID, which exists only once it is
-- written. The swap guards the sidecar alone, so two concurrent updates
-- can both replace the publication; the one that loses the sidecar swap is
-- refused with InvalidSwap and leaves the publication it wrote unpinned.
-- The registry caches only the publication the sidecar pins, so the loser's
-- display name is not shown, and reading the project again and repeating
-- the call puts it right.
--
-- The input is checked with the rules the indexer applies, so a project the
-- registry would skip is refused here, where the publisher can still fix it.

-- @prelude registry

local db = require("happyview.db")
local record = require("happyview.record")
local log = require("internal.logging")

local function publication_problem(p)
  if type(p) ~= "table" then return "publication is missing" end
  if p.name == "" then return "publication.name is required" end
  local problem = text_problem(p.name, "publication.name", 64, 640)
  if problem then return problem end
  if p.description ~= nil then
    problem = text_problem(p.description, "publication.description", 300, 3000)
    if problem then return problem end
  end
  if p.icon ~= nil then
    -- The registry copies an icon only as one of the raster types it serves,
    -- so any other would be dropped from the listing without a word.
    problem = blob_problem(p.icon, "publication.icon", IMAGE_TYPES, MAX_IMAGE)
    if problem then return problem end
  end
  return nil
end

local function publication_record(did, name, kind, p)
  return {
    ["$type"] = PUBLICATION,
    name = p.name,
    url = page_url(did, name, kind),
    description = p.description,
    icon = p.icon,
  }
end

--- The caller's sidecar as their PDS holds it, `{cid, record}`, else as the
--- index does, when the PDS can't be read or has none.
local function current_sidecar(uri)
  local held = pds_record(uri)
  if held then return { cid = held.cid, record = held.value } end
  return db.get(uri)
end

--- Delete a publication of the caller's that no sidecar should pin.
local function discard(uri, why)
  local ok, err = pcall(record.delete, uri)
  if not ok then
    log.warn("registry: putProject could not delete an unpinned publication", { uri = uri, why = why, error = tostring(err) })
  end
end

--- Only the fields the sidecar lexicon declares are carried over, so nothing
--- else a client sends ends up in the publisher's repo.
local function sidecar_record(did, name, kind, facts, pin)
  return {
    ["$type"] = release.SIDECARS[kind],
    project = uri_of(did, PROJECT, name),
    publication = pin,
    pluginType = kind == "plugin" and facts.pluginType or nil,
    kind = kind == "template" and facts.kind or nil,
    keywords = facts.keywords,
    authors = facts.authors,
    security = facts.security,
  }
end

function handle(input, ctx)
  local our_did = happyproto_did(ctx)
  if not our_did then
    return failure("NotConfigured", "the registry has no identity configured")
  end

  local name = input.name
  if not is_project_name(name) then
    return failure("InvalidRecord", "name must be 1 to 64 lowercase letters, digits and interior hyphens")
  end
  local problem = publication_problem(input.publication)
  if problem then return failure("InvalidRecord", problem) end
  if input.project ~= nil and input.template ~= nil then
    return failure("InvalidRecord", "give project for a plugin or template for a template, not both")
  end
  local kind = input.template ~= nil and "template" or "plugin"
  local facts = input.template or input.project
  if type(facts) ~= "table" then
    return failure("InvalidRecord", (kind == "template" and "template" or "project") .. " is missing")
  end

  -- The sidecar is checked as the record it will be. Without a caller there
  -- is no repo yet, so the registry's own DID stands in for the parts that
  -- only depend on whose repo it is, and a CID-shaped placeholder for the
  -- publication's CID, which only its write will tell.
  local caller = ctx.caller_did
  local owner = is_did(caller) and caller or our_did
  problem = sidecar_problem(
    sidecar_record(owner, name, kind, facts, { uri = uri_of(owner, PUBLICATION, name), cid = "bafyreiunwritten" }),
    owner, name, kind
  )
  if problem then return failure("InvalidRecord", problem) end

  local project_uri, sidecar_uri, publication_uri, name_keyed_uri
  local project_row, sidecar_row
  if caller then
    -- A project is a plugin or a template for good: the indexer refuses a
    -- sidecar of the other kind once it holds one.
    local _, held = release.sidecar(caller, name)
    if held and held ~= kind then
      return failure("InvalidRecord", "the project is a " .. held .. ", and cannot become a " .. kind)
    end
    project_uri = uri_of(caller, PROJECT, name)
    sidecar_uri = uri_of(caller, release.SIDECARS[kind], name)
    project_row, sidecar_row = db.get(project_uri), current_sidecar(sidecar_uri)
    local pin = sidecar_row and (sidecar_row.record or {}).publication
    local pinned_did, collection, rkey = parse_uri(type(pin) == "table" and pin.uri)
    if pinned_did == caller and collection == PUBLICATION then
      if release.is_tid(rkey) then
        publication_uri = pin.uri
      elseif rkey == name then
        name_keyed_uri = pin.uri
      end
    end

    -- Every release must be of the sidecar's type, and the indexer keeps a
    -- sidecar's first type, so a change could only leave the two apart. The
    -- index holds that type; the PDS's sidecar stands in until it has one.
    local typed = db.get(sidecar_uri) or sidecar_row
    local stored_type = kind == "plugin" and typed and (typed.record or {}).pluginType
    if stored_type and stored_type ~= facts.pluginType then
      return failure("InvalidRecord", "pluginType cannot change once published; it is " .. tostring(stored_type))
    end
    -- Checked before anything is written, so a stale read never leaves a
    -- new publication behind that no sidecar pins.
    if input.swapCid ~= nil and (not sidecar_row or sidecar_row.cid ~= input.swapCid) then
      return failure("InvalidSwap", "the project changed since it was read; read it again")
    end
  end

  if input.validateOnly then
    return { valid = true }
  end

  if not caller then
    return failure(
      "AuthRequired",
      "your identity could not be determined, so there is no repo to write to"
    )
  end

  local function refused(what, err)
    if err:find("InvalidSwap", 1, true) then
      return failure("InvalidSwap", "the project changed since it was read; read it again")
    end
    log.warn("registry: putProject could not write the " .. what, { did = caller, name = name, error = err })
    return release.moved_failure(err) or failure(
      "Upstream",
      "the " .. what .. " could not be written to your repo; what was written before it stays, and the same call can be made again"
    )
  end

  local created = project_row == nil

  local publication, err = caller_write(publication_uri and "put" or "create", publication_uri or PUBLICATION,
    publication_record(caller, name, kind, input.publication), {})
  if not publication then return refused("publication", err) end

  local sidecar
  sidecar, err = caller_write("put", sidecar_uri,
    sidecar_record(caller, name, kind, facts, publication), { swap_cid = input.swapCid })
  if not sidecar then
    if not publication_uri then
      local now, problem, _, missing = pds_record(sidecar_uri)
      local pin = now and type(now.value) == "table" and now.value.publication
      if missing or (now and not (type(pin) == "table" and pin.uri == publication.uri)) then
        discard(publication.uri, "its sidecar was not written")
      elseif not now then
        log.warn("registry: putProject kept a publication whose sidecar could not be read", {
          uri = publication.uri, error = problem,
        })
      end
    end
    return refused(kind .. " sidecar", err)
  end
  if name_keyed_uri then discard(name_keyed_uri, "the sidecar pins its replacement") end

  -- The project record is never changed once the index holds it. One only
  -- in the repo is taken over as `{name}`, the only field it may carry here,
  -- since renames are not made through the gateway.
  local project
  if created then
    project, err = caller_write("put", project_uri, { ["$type"] = PROJECT, name = name }, {})
    if not project then return refused("project", err) end
  else
    project = { uri = project_row.uri, cid = project_row.cid }
  end

  return {
    valid = true,
    created = created,
    project = project,
    publication = publication,
    sidecar = sidecar,
  }
end
