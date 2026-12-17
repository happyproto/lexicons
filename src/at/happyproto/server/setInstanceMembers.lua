-- at.happyproto.server.setInstanceMembers
--
-- Report who is on one of the caller's instances' team, from the instance's
-- own user list (HAP-746). The dashboard sends it when the owner opens the
-- team and after each change there. Those DIDs may then list and open the
-- instance as project members, without a beta invite. Customers only, and
-- only for the caller's own instance.

-- @prelude gate, validate, provisioner

local MAX_MEMBERS = 500

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  local id = input.id
  if not is_uuid(id) then
    return failure("InvalidRequest", "id must be a UUID.")
  end
  local dids = input.dids
  if type(dids) ~= "table" or #dids > MAX_MEMBERS then
    return failure("InvalidRequest", "dids must be a list of at most " .. MAX_MEMBERS .. " DIDs.")
  end
  for _, did in ipairs(dids) do
    if not is_did(did) then
      return failure("InvalidRequest", "Every member must be a DID.")
    end
  end

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local found, missing = owned_tenant(ctx, id, "admin")
  if not found then return missing end

  local status, body = provisioner(ctx, "PUT", "/v1/tenants/" .. id .. "/members",
    { dids = json.to_array(dids) }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return { added = body.added, removed = body.removed }
end
