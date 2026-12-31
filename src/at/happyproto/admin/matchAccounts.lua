-- at.happyproto.admin.matchAccounts
--
-- The customers and orgs among `dids`, from the provisioner's
-- /v1/admin/search/dids: staff search narrows an actor typeahead's DIDs to
-- accounts here, since handles aren't stored. Staff only.

-- @prelude gate, provisioner, urlencode, scaler, json

local MAX_DIDS = 100

local function flag(v)
  if type(v) == "boolean" then return v end
  return nil
end

local function customer(h)
  if type(h) ~= "table" or type(h.did) ~= "string" then return nil end
  return {
    did = h.did,
    email = text_or_nil(h.email),
    emailConfirmed = flag(h.email_confirmed),
    cohort = text_or_nil(h.cohort),
    billingStatus = text_or_nil(h.billing_status),
    billingLapsed = flag(h.billing_lapsed),
    suspended = h.suspended == true,
    projects = number_or_nil(h.projects) or 0,
  }
end

local function org(h)
  if type(h) ~= "table" or type(h.did) ~= "string" then return nil end
  return {
    did = h.did,
    handle = text_or_nil(h.handle),
    name = text_or_nil(h.name),
    status = text_or_nil(h.status),
    projects = number_or_nil(h.projects) or 0,
  }
end

local function hits(g, map)
  local out = {}
  for _, h in ipairs(type(g) == "table" and type(g.hits) == "table" and g.hits or {}) do
    local mapped = map(h)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return { hits = json.to_array(out), more = false }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  local dids = type(input.dids) == "table" and input.dids or {}
  if #dids == 0 or #dids > MAX_DIDS then
    return failure("InvalidRequest", "dids must hold 1 to 100 DIDs.")
  end
  local encoded = {}
  for i, did in ipairs(dids) do
    if not is_did(did) then return failure("InvalidRequest", "each of dids must be a DID.") end
    encoded[i] = url_encode(did)
  end

  local status, body = provisioner(ctx, "GET", "/v1/admin/search/dids?dids=" .. table.concat(encoded, ","))
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return { customers = hits(body.customers, customer), orgs = hits(body.orgs, org) }
end
