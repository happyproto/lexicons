-- at.happyproto.group.get
--
-- A group the caller is in, or started connecting: its card, and for its
-- members, its roster and projects. Anyone else's is NotFound, staff's too.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end

  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  local members, projects
  if g.member == true and type(g.members) == "table" then
    members = {}
    for _, m in ipairs(g.members) do
      members[#members + 1] = {
        did = m.did,
        roles = json.to_array(type(m.roles) == "table" and m.roles or {}),
        confirmed = m.confirmed == true,
      }
    end
    projects = {}
    for _, p in ipairs(type(g.projects) == "table" and g.projects or {}) do
      projects[#projects + 1] = { id = p.id, slug = p.slug, url = p.public_url, state = p.observed_state }
    end
  end
  local function opt(v) return type(v) == "string" and v or nil end
  return {
    group = {
      did = g.did,
      handle = opt(g.handle),
      status = g.status,
      statusReason = opt(g.status_reason),
      personal = g.personal == true,
      hostKind = opt(g.host_kind),
      joinPolicy = opt(g.join_policy),
      joinPolicyWarned = g.join_policy_warned == true,
      defaultRoles = json.to_array(type(g.default_roles) == "table" and g.default_roles or {}),
      connectedAt = opt(g.connected_at),
      lastSyncAt = opt(g.last_sync_at),
      disconnectedAt = opt(g.disconnected_at),
      termsAccepted = g.terms_accepted == true,
      roles = json.to_array(type(g.roles) == "table" and g.roles or {}),
      members = members and json.to_array(members) or nil,
      projects = projects and json.to_array(projects) or nil,
    },
  }
end
