-- at.happyproto.admin.getOrg
--
-- One org as staff see it: its card, roster, projects, and deleted projects
-- still in grace, from the provisioner's GET /v1/groups/:did, which answers
-- staff for any group. Staff only. group.get is the members' own view.

-- @prelude gate, validate, urlencode, provisioner, groups, scaler, json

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

local function member(m)
  if type(m) ~= "table" or type(m.did) ~= "string" then return nil end
  return { did = m.did, roles = strings(m.roles), confirmed = m.confirmed == true }
end

local function project(p)
  if type(p) ~= "table" or type(p.id) ~= "string" or type(p.slug) ~= "string" then return nil end
  return { id = p.id, slug = p.slug, url = text_or_nil(p.public_url), state = text_or_nil(p.observed_state) }
end

local function deleted(d)
  if type(d) ~= "table" or type(d.id) ~= "string" or type(d.slug) ~= "string" then return nil end
  return { id = d.id, slug = d.slug, deletedAt = text_or_nil(d.deleted_at), purgeAfter = text_or_nil(d.purge_after) }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end

  local status, g = provisioner(ctx, "GET", "/v1/groups/" .. url_encode(input.did))
  if status ~= 200 or type(g) ~= "table" then
    return groups.failure(status, g)
  end
  if type(g.did) ~= "string" or type(g.status) ~= "string" then
    return provisioner_failure(502, g)
  end
  return {
    org = {
      did = g.did,
      handle = text_or_nil(g.handle),
      name = text_or_nil(g.name),
      status = g.status,
      statusReason = text_or_nil(g.status_reason),
      personal = g.personal == true,
      hostKind = text_or_nil(g.host_kind),
      joinPolicy = text_or_nil(g.join_policy),
      connectedAt = text_or_nil(g.connected_at),
      lastSyncAt = text_or_nil(g.last_sync_at),
      disconnectedAt = text_or_nil(g.disconnected_at),
      members = list(g.members, member),
      projects = list(g.projects, project),
      deletedProjects = list(g.deleted_projects, deleted),
    },
  }
end
