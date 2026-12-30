-- at.happyproto.admin.getOverview
--
-- The staff overview's counts and its "needs attention" lists, from the
-- provisioner's /v1/admin/overview. Staff only. The store's live state is
-- admin.getStoreStatus, hosts admin.listHosts.

-- @prelude gate, provisioner, scaler, json

local function list(v, map)
  local out = {}
  for _, item in ipairs(type(v) == "table" and v or {}) do
    local mapped = map(item)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return json.to_array(out)
end

--- `[{<name>, count}]` as `[{key, count}]`.
local function counts(v, name)
  return list(v, function(c)
    if type(c) ~= "table" or type(c[name]) ~= "string" or type(c.count) ~= "number" then return nil end
    return { key = c[name], count = c.count }
  end)
end

local function attention_projects(v, map)
  return list(v, function(p)
    if type(p) ~= "table" or type(p.slug) ~= "string" then return nil end
    return map(p)
  end)
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/overview")
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  local p = type(body.projects) == "table" and body.projects or {}
  local c = type(body.customers) == "table" and body.customers or {}
  local b = type(body.billing) == "table" and body.billing or {}
  local k = type(body.collections) == "table" and body.collections or {}
  local a = type(body.attention) == "table" and body.attention or {}
  local failed = type(a.failed) == "table" and a.failed or {}
  local unreported = type(a.unreported) == "table" and a.unreported or {}
  local holds = type(a.billing) == "table" and a.billing or {}

  return {
    projects = {
      total = number_or_nil(p.total) or 0,
      created7d = number_or_nil(p.created_7d) or 0,
      deleted7d = number_or_nil(p.deleted_7d) or 0,
      comped = number_or_nil(p.comped) or 0,
      byState = counts(p.by_state, "state"),
      byPlan = counts(p.by_plan, "plan"),
    },
    customers = {
      total = number_or_nil(c.total) or 0,
      created7d = number_or_nil(c.created_7d) or 0,
      suspended = number_or_nil(c.suspended) or 0,
      byCohort = counts(c.by_cohort, "cohort"),
    },
    billing = {
      projects = counts(b.projects, "status"),
      accounts = counts(b.accounts, "status"),
    },
    capacityWaits = counts(body.capacity_waits, "plan"),
    collections = {
      hour = text_or_nil(k.hour),
      total = number_or_nil(k.total) or 0,
      byCrawl = counts(k.by_crawl, "crawl"),
    },
    attention = {
      failed = {
        count = number_or_nil(failed.count) or 0,
        projects = attention_projects(failed.projects, function(f)
          return { slug = f.slug, kind = text_or_nil(f.kind), errorCode = text_or_nil(f.error_code), at = text_or_nil(f.at) }
        end),
      },
      unreported = {
        count = number_or_nil(unreported.count) or 0,
        projects = attention_projects(unreported.projects, function(u)
          return { slug = u.slug, hours = number_or_nil(u.hours) or 0 }
        end),
      },
      billing = {
        count = number_or_nil(holds.count) or 0,
        projects = attention_projects(holds.projects, function(h)
          return { slug = h.slug, status = text_or_nil(h.status), holdReason = text_or_nil(h.hold_reason) }
        end),
        accounts = list(holds.accounts, function(h)
          if type(h) ~= "table" or type(h.did) ~= "string" then return nil end
          return { did = h.did, status = text_or_nil(h.status), holdReason = text_or_nil(h.hold_reason) }
        end),
      },
    },
  }
end
