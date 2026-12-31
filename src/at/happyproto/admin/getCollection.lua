-- at.happyproto.admin.getCollection
--
-- One collection: its size and share of the store, its daily record counts
-- over 90 days, and the projects indexing it at the latest snapshot. From
-- the provisioner's /v1/admin/collections/:nsid. Staff only.

-- @prelude gate, provisioner, urlencode, scaler, json

local function flag(v)
  if type(v) == "boolean" then return v end
  return nil
end

-- Lexicons have no floats.
local function whole(v)
  if type(v) ~= "number" then return nil end
  return math.tointeger(math.floor(v + 0.5))
end

local function list(v, map)
  local out = {}
  for _, item in ipairs(type(v) == "table" and v or {}) do
    local mapped = map(item)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return json.to_array(out)
end

local function project(p)
  if type(p) ~= "table" or type(p.id) ~= "string" or type(p.slug) ~= "string" then return nil end
  local org = nil
  if type(p.org) == "table" then
    org = { handle = text_or_nil(p.org.handle), name = text_or_nil(p.org.name) }
  end
  return {
    id = p.id,
    slug = p.slug,
    ownerDid = text_or_nil(p.owner_did),
    payerDid = text_or_nil(p.payer_did),
    org = org,
    plan = text_or_nil(p.plan),
    observedState = text_or_nil(p.observed_state),
    host = text_or_nil(p.host),
    deleted = p.deleted == true,
    since = text_or_nil(p.since),
  }
end

local function day(d)
  if type(d) ~= "table" or type(d.day) ~= "string" or type(d.records) ~= "number" then return nil end
  return {
    day = d.day,
    records = number_or_nil(d.records),
    repos = number_or_nil(d.repos),
    subscribers = number_or_nil(d.subscribers),
    crawl = text_or_nil(d.crawl),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  local nsid = input.nsid
  if type(nsid) ~= "string" or #nsid > 317 or not nsid:match("^[%a][%w%-]*%.[%w%.%-]+$") then
    return failure("InvalidRequest", "nsid must be an NSID.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/admin/collections/" .. url_encode(nsid))
  if status ~= 200 or type(body) ~= "table" or type(body.collection) ~= "table" then
    return provisioner_failure(status, body)
  end
  local c = body.collection
  local projects = type(c.projects) == "table" and c.projects or {}
  return {
    collection = {
      nsid = text_or_nil(c.nsid) or nsid,
      hour = text_or_nil(c.hour),
      records = number_or_nil(c.records),
      repos = number_or_nil(c.repos),
      subscribers = number_or_nil(c.subscribers),
      crawl = text_or_nil(c.crawl),
      configured = flag(c.configured),
      current = c.current == true,
      shareBasisPoints = whole(type(c.share) == "number" and c.share * 10000 or nil),
      estimatedBytes = number_or_nil(c.estimated_bytes),
      growthPerDay = whole(c.growth_per_day),
      trend = list(c.trend, day),
      projects = { hour = text_or_nil(projects.hour), items = list(projects.items, project) },
    },
  }
end
