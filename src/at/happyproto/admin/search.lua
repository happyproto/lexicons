-- at.happyproto.admin.search
--
-- Customers, orgs, projects, hosts and collections matching `q`, from the
-- provisioner's /v1/admin/search. Staff only. The provisioner decides what
-- `q` is by its shape; handles aren't stored, so the dashboard resolves one
-- to a DID and searches for that.

-- @prelude gate, provisioner, urlencode, scaler, json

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

local MAX_QUERY = 256

local function group(v, map)
  local g = type(v) == "table" and v or {}
  return {
    hits = list(g.hits, function(h)
      if type(h) ~= "table" then return nil end
      return map(h)
    end),
    more = g.more == true,
  }
end

local function customer(h)
  if type(h.did) ~= "string" then return nil end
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
  if type(h.did) ~= "string" then return nil end
  return {
    did = h.did,
    handle = text_or_nil(h.handle),
    name = text_or_nil(h.name),
    status = text_or_nil(h.status),
    projects = number_or_nil(h.projects) or 0,
  }
end

local function project(h)
  if type(h.id) ~= "string" or type(h.slug) ~= "string" then return nil end
  return {
    id = h.id,
    slug = h.slug,
    ownerDid = text_or_nil(h.owner_did),
    payerDid = text_or_nil(h.payer_did),
    plan = text_or_nil(h.plan),
    observedState = text_or_nil(h.observed_state),
    deleted = h.deleted == true,
  }
end

local function host(h)
  if type(h.id) ~= "string" or type(h.name) ~= "string" then return nil end
  return { id = h.id, name = h.name, state = text_or_nil(h.state) }
end

local function collection(h)
  if type(h.nsid) ~= "string" then return nil end
  return { nsid = h.nsid, records = number_or_nil(h.records), subscribers = number_or_nil(h.subscribers) }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  local q = type(input.q) == "string" and input.q:match("^%s*(.-)%s*$") or ""
  if q == "" or #q > MAX_QUERY then
    return failure("InvalidRequest", "q must be 1 to 256 characters.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/admin/search?q=" .. url_encode(q))
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return {
    q = q,
    matched = text_or_nil(body.matched) or "text",
    customers = group(body.customers, customer),
    orgs = group(body.orgs, org),
    projects = group(body.projects, project),
    hosts = group(body.hosts, host),
    collections = group(body.collections, collection),
  }
end
