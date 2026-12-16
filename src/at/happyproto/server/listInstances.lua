-- at.happyproto.server.listInstances
--
-- The caller's projects: their own, those of every group they're in, then
-- those whose team they're on, each with the caller's role and roles.
-- Customers and project members; a member's own projects aren't listed
-- unless they're a customer too.
--
-- Asks for `mine`: for staff a list without it is EVERY tenant, and a staff
-- member must still see only their own here. The admin endpoints are where
-- staff see everyone's. A row without the caller's own standing is dropped,
-- whatever the provisioner sent.

-- @prelude gate, urlencode, provisioner, members, instance

local function listed(t, role)
  return members.standing(public_instance(t, t.current_operation), t, t.grant, role, t.move)
end

function handle(input, ctx)
  local refused, access = members.gate(ctx)
  if refused then return refused end

  local instances, seen = {}, {}
  if access == members.ACCESS.full then
    local status, body = provisioner(ctx, "GET", "/v1/tenants?mine=true")
    if status ~= 200 or type(body) ~= "table" or type(body.tenants) ~= "table" then
      return provisioner_failure(status, body)
    end
    for _, t in ipairs(body.tenants) do
      if t.role == "owner" or t.role == "member" then
        instances[#instances + 1] = listed(t, t.role)
        seen[t.id] = true
      end
    end
  end

  local teams, failed = members.tenants(ctx)
  if not teams then return failed end
  for _, t in ipairs(teams) do
    if not seen[t.id] and t.owner_did ~= ctx.caller_did then
      instances[#instances + 1] = listed(t, "member")
    end
  end
  return { instances = json.to_array(instances) }
end
