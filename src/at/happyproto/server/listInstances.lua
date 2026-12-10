-- at.happyproto.server.listInstances
--
-- The caller's own instances, then those whose team they're on, each with the
-- caller's role. Customers and project members; a member's own instances
-- aren't listed unless they're a customer too.
--
-- Always asks for owner_did = the caller. The provisioner treats a DID in its
-- STAFF_DIDS as staff, and for staff a list without owner_did is EVERY
-- tenant; a staff member who is also a customer must still see only their
-- own here. The admin endpoints are where staff see everyone's.

-- @prelude gate, urlencode, provisioner, members, instance

function handle(input, ctx)
  local refused, access = members.gate(ctx)
  if refused then return refused end

  local instances = {}
  if access == members.ACCESS.full then
    local status, body = provisioner(ctx, "GET", "/v1/tenants?owner_did=" .. url_encode(ctx.caller_did))
    if status ~= 200 or type(body) ~= "table" or type(body.tenants) ~= "table" then
      return provisioner_failure(status, body)
    end
    for _, t in ipairs(body.tenants) do
      -- Belt and braces: whatever the provisioner sent, only the caller's own.
      if t.owner_did == ctx.caller_did then
        local instance = public_instance(t, t.current_operation)
        instance.role = "owner"
        instances[#instances + 1] = instance
      end
    end
  end

  local teams, failed = members.tenants(ctx)
  if not teams then return failed end
  for _, t in ipairs(teams) do
    if t.owner_did ~= ctx.caller_did then
      local instance = public_instance(t, t.current_operation)
      instance.role = "member"
      instances[#instances + 1] = instance
    end
  end
  return { instances = json.to_array(instances) }
end
