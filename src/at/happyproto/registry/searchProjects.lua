-- @prelude registry, json
--
-- xrpc.query:at.happyproto.registry.searchProjects
--
-- Finds plugins, or with `type = template`, templates. A listing of one
-- never includes the other. Retired projects are left out unless asked for.
--
-- Two paths. With `q`, display names and project names are matched and the
-- answer is capped at `limit`, with no cursor, since it merges two queries.
-- Without it every software.release.project row is paged, newest first.
--
-- Both paths read only rows a stranger cannot make on their own: display
-- names come from the registry's own state rows, and projects are stored
-- only while a live sidecar exists, and only once both are written.
-- Paging sidecars instead would let an account that writes nothing but
-- sidecars fill every page every instance walks. The index's ranked
-- substring search can be scoped to neither, so it is not used.
--
-- A project row carries neither its kind nor its plugin type, so `type`,
-- `pluginType`, `kind`, and `retired` are applied to the page after it is
-- read: a filtered page can hold fewer than `limit` projects and still carry
-- a cursor.

local db = require("happyview.db")

--- `q` as a LIKE pattern body that matches it and, where `q` holds one of
--- LIKE's own characters, possibly more. `%` and `_` are wildcards, and the
--- escape character is `\` on Postgres and absent on SQLite, while the
--- query builder writes no ESCAPE clause, so no escape works on both. Each
--- of the three becomes `_`, which matches that one character among others,
--- and `contains` drops what only the wildcard matched.
local function like_body(q)
  return (q:gsub("[%%_\\]", "_"))
end

--- Whether `text` contains `q` literally, ignoring ASCII case. Asked only
--- when `q` holds a LIKE character: otherwise the database's own match is
--- exact, and its case folding reaches past ASCII where Lua's does not.
local function contains(text, q)
  if not q:find("[%%_\\]") then return true end
  return type(text) == "string" and text:lower():find(q:lower(), 1, true) ~= nil
end

--- How many rows a match reads when `q` holds a LIKE character: the
--- wildcard it becomes matches more than `q` does, and what only it matched
--- must not push true matches out of a page of `limit`.
local WIDE = 100

--- `(did, name)` pairs whose display name or project name contains `q`,
--- ignoring case, the display names first, each project once, at most
--- `limit` from each.
local function matches(our_did, q, limit)
  local found, seen = {}, {}
  local function add(did, name)
    local key = tostring(did) .. ":" .. tostring(name)
    if is_did(did) and is_project_name(name) and not seen[key] then
      seen[key] = true
      found[#found + 1] = { did = did, name = name }
      return true
    end
    return false
  end
  local body = like_body(q)
  local read = q:find("[%%_\\]") and WIDE or limit

  local taken = 0
  local by_display = db.records(PROJECT_STATE):did(our_did)
    :where("publication.name", "ilike", "%" .. body .. "%"):limit(read):run() or {}
  for _, e in ipairs(by_display.records or {}) do
    local r = e.record
    if taken < limit and type(r) == "table" and type(r.publication) == "table"
      and contains(r.publication.name, q) and add(r.did, r.name) then
      taken = taken + 1
    end
  end

  taken = 0
  -- A project's name is its record key, and the indexer stores only a
  -- record whose `name` is its key.
  local by_name = db.records(PROJECT):where("name", "ilike", "%" .. body .. "%"):limit(read):run() or {}
  for _, e in ipairs(by_name.records or {}) do
    if taken < limit and type(e.record) == "table" and e.record.name == e.rkey
      and contains(e.rkey, q) and add(e.did, e.rkey) then
      taken = taken + 1
    end
  end
  return found
end

function handle(input, ctx)
  local our_did = happyproto_did(ctx)
  if not our_did then return failure("NotConfigured", "the registry has no identity configured") end

  local limit, cursor = registry_page(input)
  -- Query parameters can arrive as text.
  local include_retired = input.includeRetired == true or input.includeRetired == "true"
  local function param(v) return type(v) == "string" and v ~= "" and v or nil end
  local project_type = param(input.type) or "plugin"
  local plugin_type = param(input.pluginType)
  local template_kind = param(input.kind)
  local q = input.q
  local searching = type(q) == "string" and q ~= ""

  local candidates, next_cursor = {}, nil
  if searching then
    candidates = matches(our_did, q, limit)
  else
    local query = db.records(PROJECT):sort("indexed_at", "desc"):limit(limit)
    if cursor then query = query:cursor(cursor) end
    local page = query:run() or {}
    for _, e in ipairs(page.records or {}) do
      candidates[#candidates + 1] = { did = e.did, name = e.rkey }
    end
    next_cursor = page.cursor
  end

  local handles = {}
  local projects = {}
  for _, c in ipairs(candidates) do
    if handles[c.did] == nil then handles[c.did] = handle_for(c.did) or false end
    local view = is_did(c.did) and is_project_name(c.name)
      and project_view(our_did, c.did, c.name, handles[c.did]) or nil
    local wanted = view
      and view.type == project_type
      and (plugin_type == nil or view.pluginType == plugin_type)
      and (template_kind == nil or view.kind == template_kind)
      and (include_retired or view.lifecycle.state ~= "retired")
    if wanted and #projects < limit then projects[#projects + 1] = view end
  end

  return { projects = json.to_array(projects), cursor = next_cursor }
end
