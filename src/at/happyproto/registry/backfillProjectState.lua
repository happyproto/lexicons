-- at.happyproto.registry.backfillProjectState
--
-- Writes each project's `type`, `pluginType`, and `kind` onto the
-- registry's state rows, which searchProjects filters `q` matches on. The
-- sidecar and project indexers write them as records arrive; this fills
-- them in for projects indexed before they did. It reads every stored
-- sidecar of both kinds, and writes a row only when its values change, so a
-- call can be made again.
--
-- Only the registry's own account may call it. `dryRun` (the default)
-- writes nothing and answers the same counts. A call reads at most
-- `limit` sidecars; one that stops early answers `truncated` and a `cursor`
-- the next call continues from. A writing run that reaches the end, alone
-- or as the last of a chain of cursors, marks the state rows stamped, and
-- searchProjects filters `q` matches on them from then on.

-- @prelude registry

local db = require("happyview.db")

local PAGE = 100
local DEFAULT_LIMIT = 1000
local MAX_LIMIT = 10000
local KINDS = { "plugin", "template" }

--- A run's place, as `<mode>:<kind index>:<page cursor>`. The mode keeps a
--- dry run's cursor from carrying a real run past rows it never wrote. A
--- cursor is not signed: one the caller makes up skips the rows before it,
--- and the run that finishes still writes the mark, so only a cursor this
--- procedure answered is passed back.
local function encode(dry, kind_index, cursor)
  return (dry and "d" or "w") .. ":" .. kind_index .. ":" .. (cursor or "")
end

local function decode(dry, text)
  if text == nil or text == "" then return 1, nil end
  local mode, kind_index, cursor = tostring(text):match("^([dw]):(%d+):(.*)$")
  kind_index = tonumber(kind_index)
  if not mode or not KINDS[kind_index] then return nil end
  if (mode == "d") ~= dry then return nil end
  return kind_index, cursor ~= "" and cursor or nil
end

function handle(input, ctx)
  local our_did = happyproto_did(ctx)
  if not our_did then
    return failure("NotConfigured", "the registry has no identity configured")
  end
  local caller = ctx.caller_did
  if not caller then
    return failure("AuthRequired", "your identity could not be determined")
  end
  if caller ~= our_did then
    return failure("Forbidden", "only the registry's own account may backfill its state rows")
  end
  local dry = input.dryRun ~= false
  local kind_index, cursor = decode(dry, input.cursor)
  if not kind_index then
    return failure("InvalidRequest", "cursor is not one a "
      .. (dry and "dry" or "writing") .. " run of this procedure answered")
  end

  local limit = math.tointeger(tonumber(input.limit)) or DEFAULT_LIMIT
  limit = math.max(1, math.min(limit, MAX_LIMIT))

  local sidecars, written, read = 0, 0, 0
  while KINDS[kind_index] do
    if read >= limit then
      return { dryRun = dry, sidecars = sidecars, written = written, truncated = true,
        cursor = encode(dry, kind_index, cursor) }
    end
    local query = db.records(release.SIDECARS[KINDS[kind_index]]):limit(math.min(PAGE, limit - read))
    if cursor then query = query:cursor(cursor) end
    local page = query:run() or {}
    read = read + #(page.records or {})
    for _, row in ipairs(page.records or {}) do
      if is_did(row.did) and is_project_name(row.rkey) then
        sidecars = sidecars + 1
        if release.stamp_state(our_did, row.did, row.rkey, { dry = dry }) then
          written = written + 1
        end
      end
    end
    if page.cursor and #(page.records or {}) > 0 then
      cursor = page.cursor
    else
      kind_index, cursor = kind_index + 1, nil
    end
  end

  if not dry then release.mark_state_stamped(our_did) end
  return { dryRun = dry, sidecars = sidecars, written = written, truncated = false }
end
