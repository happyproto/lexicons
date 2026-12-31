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
-- writes nothing and answers the same counts.

-- @prelude registry

local db = require("happyview.db")

local PAGE = 100
local MAX_PAGES = 100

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

  local sidecars, written, truncated = 0, 0, false
  for _, kind in ipairs({ "plugin", "template" }) do
    local cursor
    for page_number = 1, MAX_PAGES do
      local query = db.records(release.SIDECARS[kind]):limit(PAGE)
      if cursor then query = query:cursor(cursor) end
      local page = query:run() or {}
      for _, row in ipairs(page.records or {}) do
        if is_did(row.did) and is_project_name(row.rkey) then
          sidecars = sidecars + 1
          if release.stamp_state(our_did, row.did, row.rkey, { dry = dry }) then
            written = written + 1
          end
        end
      end
      cursor = page.cursor
      if not cursor or #(page.records or {}) == 0 then break end
      if page_number == MAX_PAGES then truncated = true end
    end
  end

  return { dryRun = dry, sidecars = sidecars, written = written, truncated = truncated }
end
