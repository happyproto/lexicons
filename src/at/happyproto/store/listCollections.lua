-- at.happyproto.store.listCollections
--
-- The network store's records and its larger collections, for the public
-- stats page on happyproto.at. Anyone may call it. The provisioner's
-- /v1/public/collections chooses what is listed and carries collection
-- totals only; this renames the fields and passes nothing else along, and
-- never a provisioner error's text.

-- @prelude provisioner

local function whole(v)
  local n = math.tointeger(v)
  return n and n >= 0 and n or nil
end

local function day(d)
  if type(d) ~= "table" or type(d.day) ~= "string" or not whole(d.records) then return nil end
  return { day = d.day, records = whole(d.records) }
end

local function collection(c)
  if type(c) ~= "table" or type(c.nsid) ~= "string" or not whole(c.records) then return nil end
  local trend = {}
  for _, d in ipairs(type(c.trend) == "table" and c.trend or {}) do
    trend[#trend + 1] = day(d)
  end
  return { nsid = c.nsid, records = whole(c.records), trend = json.to_array(trend) }
end

function handle(input, ctx)
  local status, body = provisioner(ctx, "GET", "/v1/public/collections", nil, nil, nil, false)
  if status ~= 200 or type(body) ~= "table" then
    return failure("Upstream", "The network store's figures are unavailable.")
  end
  local collections = {}
  for _, c in ipairs(type(body.collections) == "table" and body.collections or {}) do
    collections[#collections + 1] = collection(c)
  end
  return {
    hour = type(body.hour) == "string" and body.hour or nil,
    totalRecords = whole(body.total_records),
    minRecords = whole(body.min_records),
    collections = json.to_array(collections),
  }
end
