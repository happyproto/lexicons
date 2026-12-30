-- at.happyproto.admin.listOrgs
--
-- Every organization connected to HappyProto, newest first, with its member
-- and project counts and its billing. From the provisioner's /v1/admin/orgs.
-- Staff only.

-- @prelude gate, provisioner, scaler, json

local function flag(v)
  if type(v) == "boolean" then return v end
  return nil
end

local function texts(v)
  local out = {}
  for _, item in ipairs(type(v) == "table" and v or {}) do
    if type(item) == "string" then out[#out + 1] = item end
  end
  return json.to_array(out)
end

local function org(g)
  if type(g) ~= "table" or type(g.did) ~= "string" or type(g.status) ~= "string" or type(g.created_at) ~= "string" then
    return nil
  end
  return {
    did = g.did,
    handle = text_or_nil(g.handle),
    name = text_or_nil(g.name),
    status = g.status,
    hostKind = text_or_nil(g.host_kind),
    createdAt = g.created_at,
    connectedAt = text_or_nil(g.connected_at),
    members = number_or_nil(g.members) or 0,
    confirmedMembers = number_or_nil(g.confirmed_members),
    projects = number_or_nil(g.projects) or 0,
    plans = texts(g.plans),
    billingStatus = text_or_nil(g.billing_status),
    billingLapsed = flag(g.billing_lapsed),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/orgs")
  if status ~= 200 or type(body) ~= "table" or type(body.orgs) ~= "table" then
    return provisioner_failure(status, body)
  end
  local out = {}
  for _, g in ipairs(body.orgs) do
    local mapped = org(g)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return { orgs = json.to_array(out), truncated = body.truncated == true }
end
