-- at.happyproto.admin.getStoreStatus
--
-- The network store's live state: ingest lag, the disk guard, pins, and
-- each collection's crawl, from the writer's /status through the
-- provisioner's /v1/admin/store, which keeps it for 30 seconds. Staff only.
-- A field the writer didn't send is absent, never zero.

-- @prelude gate, provisioner, scaler, json

-- Lexicons have no floats.
local function whole(v)
  if type(v) ~= "number" then return nil end
  return math.tointeger(math.floor(v + 0.5))
end

local function flag(v)
  if type(v) == "boolean" then return v end
  return nil
end

local function list(v, map)
  local out = {}
  for _, item in ipairs(type(v) == "table" and v or {}) do
    local mapped = map(item)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return json.to_array(out)
end

local function strings(v)
  return list(v, text_or_nil)
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/store")
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  if body.reachable ~= true then
    return { reachable = false, reason = text_or_nil(body.reason), collections = json.to_array({}) }
  end
  local js = type(body.jetstream) == "table" and body.jetstream or {}
  local guard = nil
  if type(body.disk_guard) == "table" then
    local g = body.disk_guard
    guard = {
      crawlsAllowed = flag(g.crawls_allowed),
      open = flag(g.open),
      reason = text_or_nil(g.reason),
      freePct = whole(g.free_pct),
      daysToFull = whole(g.days_to_full),
      checkedAt = number_or_nil(g.checked_at),
      pausedJobs = number_or_nil(g.paused_jobs),
    }
  end
  return {
    reachable = true,
    jetstream = { connected = flag(js.connected), lagMs = number_or_nil(js.lag_ms) },
    records = number_or_nil(body.records),
    feedHead = number_or_nil(body.feed_head),
    pinned = type(body.pinned) == "table" and strings(body.pinned) or nil,
    denied = type(body.denied) == "table" and strings(body.denied) or nil,
    diskGuard = guard,
    collections = list(body.collections, function(c)
      if type(c) ~= "table" or type(c.nsid) ~= "string" then return nil end
      return {
        nsid = c.nsid,
        tracked = flag(c.tracked),
        configured = flag(c.configured),
        crawl = text_or_nil(c.crawl),
        crawlRetryAt = number_or_nil(c.crawl_retry_at),
      }
    end),
  }
end
