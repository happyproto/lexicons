-- at.happyproto.admin.getCustomer
--
-- One customer as the staff customer page shows them: the account record
-- admin.getAccount reads, plus their contact email, billing, orgs, every
-- project they reach, their deleted projects in grace, and their place in
-- the capacity queue. From the provisioner's /v1/admin/accounts/:did.
-- Staff only.

-- @prelude gate, validate, provisioner, urlencode, scaler, json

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

local function billing(b)
  if type(b) ~= "table" or type(b.status) ~= "string" then return nil end
  local hold = nil
  if type(b.hold) == "table" and type(b.hold.at) == "string" then
    hold = { at = b.hold.at, reason = text_or_nil(b.hold.reason) }
  end
  return {
    status = b.status,
    exempt = b.exempt == true,
    provider = text_or_nil(b.provider),
    livemode = flag(b.livemode),
    customerId = text_or_nil(b.customer_id),
    subscriptionId = text_or_nil(b.subscription_id),
    hasPaymentMethod = flag(b.has_payment_method),
    trialEndsAt = text_or_nil(b.trial_ends_at),
    billingStartsAt = text_or_nil(b.billing_starts_at),
    currentPeriodEnd = text_or_nil(b.current_period_end),
    cancelAtPeriodEnd = flag(b.cancel_at_period_end),
    hold = hold,
    discountStage = text_or_nil(b.discount_stage),
  }
end

local function profile(p)
  if type(p) ~= "table" or type(p.customer_id) ~= "string" then return nil end
  return { provider = text_or_nil(p.provider), livemode = flag(p.livemode), customerId = p.customer_id }
end

local function org(o)
  if type(o) ~= "table" or type(o.did) ~= "string" then return nil end
  return {
    did = o.did,
    handle = text_or_nil(o.handle),
    name = text_or_nil(o.name),
    status = text_or_nil(o.status),
    roles = strings(o.roles),
    confirmed = o.confirmed == true,
    projects = number_or_nil(o.projects) or 0,
  }
end

local function project(p)
  if type(p) ~= "table" or type(p.id) ~= "string" or type(p.slug) ~= "string" then return nil end
  return {
    id = p.id,
    slug = p.slug,
    ownerDid = text_or_nil(p.owner_did),
    org = text_or_nil(p.org),
    orgName = text_or_nil(p.org_name),
    orgHandle = text_or_nil(p.org_handle),
    memberOnly = p.member_only == true,
    observedState = text_or_nil(p.observed_state),
    plan = text_or_nil(p.plan),
    host = text_or_nil(p.host),
    billingStatus = text_or_nil(p.billing_status) or "none",
    comped = p.comped == true,
    createdAt = text_or_nil(p.created_at),
  }
end

local function deleted(p)
  if type(p) ~= "table" or type(p.id) ~= "string" or type(p.slug) ~= "string" then return nil end
  return {
    id = p.id,
    slug = p.slug,
    deletedAt = text_or_nil(p.deleted_at),
    purgeAfter = text_or_nil(p.purge_after),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a DID.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/admin/accounts/" .. url_encode(input.did))
  if status ~= 200 or type(body) ~= "table" or type(body.account) ~= "table" then
    return provisioner_failure(status, body)
  end
  local a = body.account
  if type(a.did) ~= "string" or type(a.created_at) ~= "string" or type(a.instance_count) ~= "number" then
    return provisioner_failure(502, body)
  end
  local suspension = nil
  if type(a.suspension) == "table" and type(a.suspension.suspended_at) == "string" then
    suspension = {
      suspendedAt = a.suspension.suspended_at,
      suspendedBy = text_or_nil(a.suspension.suspended_by),
      reason = text_or_nil(a.suspension.reason),
    }
  end
  local wait = nil
  if type(a.capacity_wait) == "table" and type(a.capacity_wait.plan) == "string" then
    local w = a.capacity_wait
    wait = { plan = w.plan, kind = text_or_nil(w.kind), queuedAt = text_or_nil(w.queued_at), notified = w.notified == true }
  end
  return {
    did = a.did,
    cohort = text_or_nil(a.cohort),
    createdAt = a.created_at,
    instanceCount = number_or_nil(a.instance_count),
    email = text_or_nil(a.email),
    emailConfirmed = flag(a.email_confirmed),
    suspension = suspension,
    billing = billing(a.billing),
    billingStatus = text_or_nil(a.billing_status),
    billingModel = text_or_nil(a.billing_model),
    billingLapsed = flag(a.billing_lapsed),
    billingProfile = profile(a.billing_profile),
    orgs = list(a.orgs, org),
    projects = list(a.projects, project),
    deletedProjects = list(a.deleted_projects, deleted),
    capacityWait = wait,
  }
end
