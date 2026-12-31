-- at.happyproto.admin.listAccounts
--
-- Every customer, newest first, with the projects they reach: their personal
-- group's and those of each org they're in. From the provisioner's
-- /v1/admin/accounts. Staff only. Emails are passed on only to staff, as
-- admin.getFleet passes them.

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

local function project(p)
  if type(p) ~= "table" or type(p.id) ~= "string" or type(p.slug) ~= "string" then return nil end
  return {
    id = p.id,
    slug = p.slug,
    observedState = text_or_nil(p.observed_state),
    plan = text_or_nil(p.plan),
    host = text_or_nil(p.host),
    billingStatus = text_or_nil(p.billing_status),
    org = text_or_nil(p.org),
    orgName = text_or_nil(p.org_name),
    orgHandle = text_or_nil(p.org_handle),
    memberOnly = p.member_only == true,
  }
end

local function account(a)
  if type(a) ~= "table" or type(a.did) ~= "string" or type(a.created_at) ~= "string" then return nil end
  return {
    did = a.did,
    email = text_or_nil(a.email),
    emailConfirmed = flag(a.email_confirmed),
    cohort = text_or_nil(a.cohort),
    createdAt = a.created_at,
    suspended = a.suspended == true,
    billingStatus = text_or_nil(a.billing_status) or "none",
    billingModel = text_or_nil(a.billing_model),
    billingLapsed = flag(a.billing_lapsed),
    holdReason = text_or_nil(a.hold_reason),
    orgs = number_or_nil(a.orgs) or 0,
    projects = list(a.projects, project),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/accounts")
  if status ~= 200 or type(body) ~= "table" or type(body.accounts) ~= "table" then
    return provisioner_failure(status, body)
  end
  return { accounts = list(body.accounts, account), truncated = body.truncated == true }
end
