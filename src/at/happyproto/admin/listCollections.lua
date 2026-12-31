-- at.happyproto.admin.listCollections
--
-- Every collection the network store has indexed, largest first, with its
-- records, subscribing projects, crawl state and growth over the last week,
-- from the provisioner's hourly snapshot (/v1/admin/collections). Staff
-- only. The store's live view of each crawl is admin.getStoreStatus.

-- @prelude gate, provisioner, scaler, json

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

local function day(d)
  if type(d) ~= "table" or type(d.day) ~= "string" or type(d.records) ~= "number" then return nil end
  return { day = d.day, records = d.records }
end

local function collection(c)
  if type(c) ~= "table" or type(c.nsid) ~= "string" then return nil end
  return {
    nsid = c.nsid,
    records = number_or_nil(c.records),
    repos = number_or_nil(c.repos),
    subscribers = number_or_nil(c.subscribers),
    crawl = text_or_nil(c.crawl),
    configured = flag(c.configured),
    growth7d = number_or_nil(c.growth_7d),
    estimatedBytes = number_or_nil(c.estimated_bytes),
    trend = list(c.trend, day),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/collections")
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return {
    hour = text_or_nil(body.hour),
    totalRecords = number_or_nil(body.total_records),
    databaseBytes = number_or_nil(body.database_bytes),
    collections = list(body.collections, collection),
  }
end
