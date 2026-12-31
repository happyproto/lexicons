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
-- Both paths read only rows a stranger cannot make on their own: the
-- registry's own state rows, whose `type` the indexers write only once both
-- a live sidecar and its project are stored, and project rows, stored only
-- while a live sidecar exists. Paging sidecars instead would let an account
-- that writes nothing but sidecars fill every page every instance walks.
-- The index's ranked substring search can be scoped to neither, so it is
-- not used.
--
-- With `q`, once backfillProjectState has stamped every state row, `type`,
-- `pluginType`, and `kind` are filters in the query, so only `retired` is
-- applied after the read. Until then, each match reads state rows or
-- project rows unfiltered, a bounded number of pages, until it has `limit`
-- projects that pass the filters. A project row carries none of them, so
-- without `q` all four are applied to the page after it is read: a filtered
-- page can hold fewer than `limit` projects and still carry a cursor.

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

--- The views `view_of` answers for listed projects whose display name or
--- project name contains `q`, ignoring case, the display names first, each
--- project once, at most `limit` from each. Both read the registry's own
--- state rows, filtered in the query on the `type`, `pluginType`, and
--- `kind` the sidecar and project indexers write there, so projects of
--- another type or kind never take a place in the read.
local function matches(our_did, q, limit, filters, view_of)
  local found, seen = {}, {}
  local function add(did, name)
    local key = tostring(did) .. ":" .. tostring(name)
    if not is_did(did) or not is_project_name(name) or seen[key] then return false end
    seen[key] = true
    local view = view_of(did, name)
    if not view then return false end
    found[#found + 1] = view
    return true
  end
  local body = like_body(q)
  local read = q:find("[%%_\\]") and WIDE or limit

  for _, field in ipairs({ "publication.name", "name" }) do
    local query = db.records(PROJECT_STATE):did(our_did):where("type", "=", filters.type)
    if filters.pluginType then query = query:where("pluginType", "=", filters.pluginType) end
    if filters.kind then query = query:where("kind", "=", filters.kind) end
    local page = query:where(field, "ilike", "%" .. body .. "%"):limit(read):run() or {}
    local taken = 0
    for _, e in ipairs(page.records or {}) do
      local r = e.record
      if taken >= limit then break end
      if type(r) == "table" then
        local text = field == "name" and r.name
          or (type(r.publication) == "table" and r.publication.name or nil)
        if contains(text, q) and add(r.did, r.name) then taken = taken + 1 end
      end
    end
  end
  return found
end

--- The most pages each match reads while looking for `limit` projects the
--- caller wants, so a `q` that matches many projects of another type or
--- kind still costs a bounded number of reads.
local MAX_MATCH_PAGES = 5

--- What `matches` answers, for a registry whose state rows are not all
--- stamped with their type yet: nothing is filtered in the query, so each
--- match keeps reading pages until it has `limit` projects `view_of` wants,
--- and projects it filters out never take the place of ones it would
--- answer.
local function scanned_matches(our_did, q, limit, view_of)
  local found, seen = {}, {}
  local function add(did, name)
    local key = tostring(did) .. ":" .. tostring(name)
    if not is_did(did) or not is_project_name(name) or seen[key] then return false end
    seen[key] = true
    local view = view_of(did, name)
    if not view then return false end
    found[#found + 1] = view
    return true
  end
  local body = like_body(q)
  local read = q:find("[%%_\\]") and WIDE or limit

  local function scan(start, pick)
    local taken, cursor = 0, nil
    for _ = 1, MAX_MATCH_PAGES do
      local query = start():limit(read)
      if cursor then query = query:cursor(cursor) end
      local page = query:run() or {}
      local rows = page.records or {}
      for _, e in ipairs(rows) do
        if taken >= limit then return end
        local did, name = pick(e)
        if did and add(did, name) then taken = taken + 1 end
      end
      cursor = page.cursor
      if taken >= limit or not cursor or #rows == 0 then return end
    end
  end

  scan(function()
    return db.records(PROJECT_STATE):did(our_did):where("publication.name", "ilike", "%" .. body .. "%")
  end, function(e)
    local r = e.record
    if type(r) == "table" and type(r.publication) == "table" and contains(r.publication.name, q) then
      return r.did, r.name
    end
  end)
  -- A project's name is its record key, and the indexer stores only a
  -- record whose `name` is its key.
  scan(function()
    return db.records(PROJECT):where("name", "ilike", "%" .. body .. "%")
  end, function(e)
    if type(e.record) == "table" and e.record.name == e.rkey and contains(e.rkey, q) then
      return e.did, e.rkey
    end
  end)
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

  local handles = {}
  local function view_of(did, name)
    if not is_did(did) or not is_project_name(name) then return nil end
    -- The sidecar says the kind, and the plugin type or template kind, in a
    -- read or two, so a project the filters leave out never pays for its
    -- view or its publisher's identity.
    local sidecar, kind = release.sidecar(did, name)
    local s = sidecar and sidecar.record
    if kind ~= project_type or type(s) ~= "table"
      or (plugin_type ~= nil and s.pluginType ~= plugin_type)
      or (template_kind ~= nil and s.kind ~= template_kind) then
      return nil
    end
    if handles[did] == nil then handles[did] = handle_for(did) or false end
    local view = project_view(our_did, did, name, handles[did])
    local wanted = view
      and view.type == project_type
      and (plugin_type == nil or view.pluginType == plugin_type)
      and (template_kind == nil or view.kind == template_kind)
      and (include_retired or view.lifecycle.state ~= "retired")
    return wanted and view or nil
  end

  local projects, next_cursor = {}, nil
  if type(q) == "string" and q ~= "" then
    local filters = { type = project_type, pluginType = plugin_type, kind = template_kind }
    local found = release.state_stamped(our_did)
      and matches(our_did, q, limit, filters, view_of)
      or scanned_matches(our_did, q, limit, view_of)
    for _, view in ipairs(found) do
      if #projects < limit then projects[#projects + 1] = view end
    end
  else
    local query = db.records(PROJECT):sort("indexed_at", "desc"):limit(limit)
    if cursor then query = query:cursor(cursor) end
    local page = query:run() or {}
    for _, e in ipairs(page.records or {}) do
      local view = view_of(e.did, e.rkey)
      if view and #projects < limit then projects[#projects + 1] = view end
    end
    next_cursor = page.cursor
  end

  return { projects = json.to_array(projects), cursor = next_cursor }
end
