-- at.happyproto.group.get
--
-- A group the caller is in, or started connecting: its card, and for its
-- members, its roster, its projects, and its deleted projects still in their
-- grace period. A Request still waiting names who asked and when; its message is for
-- the group's admins and the requester. Anyone else's is NotFound, staff's
-- too.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end

  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  local function opt(v) return type(v) == "string" and v or nil end
  local members, projects, deleted, moveRequests, needsBilling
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
    moveRequests = {}
    for _, r in ipairs(type(g.move_requests) == "table" and g.move_requests or {}) do
      moveRequests[#moveRequests + 1] = {
        id = r.id,
        slug = r.slug,
        from = r.from,
        fromName = opt(r.from_name),
        requestedBy = r.requested_by,
        requestedAt = r.requested_at,
        expiresAt = r.expires_at,
      }
    end
    needsBilling = {}
    for _, p in ipairs(type(g.needs_billing) == "table" and g.needs_billing or {}) do
      needsBilling[#needsBilling + 1] = {
        id = p.id,
        slug = p.slug,
        movedAt = opt(p.moved_at),
        subscribeBy = opt(p.subscribe_by),
      }
    end
    deleted = {}
    for _, d in ipairs(type(g.deleted_projects) == "table" and g.deleted_projects or {}) do
      if type(d) == "table" and type(d.id) == "string" and type(d.slug) == "string"
        and type(d.deleted_at) == "string" and type(d.purge_after) == "string" then
        deleted[#deleted + 1] = { id = d.id, slug = d.slug, deletedAt = d.deleted_at, purgeAfter = d.purge_after }
      end
    end
  end
  local request
  if type(g.request) == "table" and type(g.request.requested_by) == "string" then
    request = {
      requestedBy = g.request.requested_by,
      requestedAt = opt(g.request.requested_at),
      message = opt(g.request.message),
    }
  end
  return {
    group = {
      did = g.did,
      handle = opt(g.handle),
      name = opt(g.name),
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
      moveRequests = moveRequests and json.to_array(moveRequests) or nil,
      needsBilling = needsBilling and json.to_array(needsBilling) or nil,
      deletedProjects = deleted and json.to_array(deleted) or nil,
      request = request,
    },
  }
end
