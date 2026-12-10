-- at.happyproto.registry.repairReleaseRecords
--
-- Brings the registry's own software.release records in line with the
-- published lexicons. Channel records written before the published
-- lexicon named a channel `name` carry only `channel`; this writes `name`
-- into each, at the key it already has. Every record is also checked for
-- the other fields its lexicon requires, and the gaps are counted. Those
-- are reported, not filled, because the registry cannot know their values.
--
-- Only the registry's own account may call it, and it reads and writes only
-- that account's repo. `dryRun` (the default) writes nothing and answers the
-- same counts. A call that fails part-way can be made again: a channel that
-- already has its `name` is left alone.

-- @prelude registry

local db = require("happyview.db")
local log = require("internal.logging")

-- The fields each published software.release lexicon requires.
local REQUIRED = {
  { PROJECT, { "name" } },
  { VERSION, { "project", "version", "manifest" } },
  { MANIFEST, { "project", "artifacts" } },
  { CHANNEL, { "project", "name", "version" } },
}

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
    return failure("Forbidden", "only the registry's own account may repair its records")
  end
  local dry = input.dryRun ~= false

  local records = {}
  local gaps = {}
  local named, failed = 0, 0
  for _, entry in ipairs(REQUIRED) do
    local collection, fields = entry[1], entry[2]
    local seen, missing = 0, {}
    local cursor
    for _ = 1, MAX_PAGES do
      local query = db.records(collection):did(caller):limit(PAGE)
      if cursor then query = query:cursor(cursor) end
      local page = query:run() or {}
      for _, row in ipairs(page.records or {}) do
        seen = seen + 1
        local r = type(row.record) == "table" and row.record or {}
        local channel = collection == CHANNEL and r.name == nil and r.channel or nil
        for _, field in ipairs(fields) do
          -- A channel's `name` is the one gap that can be filled: it is the
          -- record's own `channel`.
          if r[field] == nil and not (field == "name" and type(channel) == "string") then
            missing[field] = (missing[field] or 0) + 1
          end
        end
        if type(channel) == "string" then
          if dry then
            named = named + 1
          else
            local body = {}
            for k, v in pairs(r) do body[k] = v end
            body.name = channel
            local written, err = caller_write("put", row.uri, body, { swap_cid = row.cid })
            if written then
              named = named + 1
            else
              failed = failed + 1
              log.warn("registry: repairReleaseRecords could not write a channel", { uri = row.uri, error = err })
            end
          end
        end
      end
      cursor = page.cursor
      if not cursor or #(page.records or {}) == 0 then break end
    end
    records[#records + 1] = { collection = collection, count = seen }
    for _, field in ipairs(fields) do
      if missing[field] then
        gaps[#gaps + 1] = { collection = collection, field = field, count = missing[field] }
      end
    end
  end

  return {
    dryRun = dry,
    records = json.to_array(records),
    channelsNamed = named,
    channelsFailed = failed,
    gaps = json.to_array(gaps),
  }
end
