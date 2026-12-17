-- at.happyproto.group.getBilling
--
-- The billing of a group's projects, each as account.getAccount's
-- projectBilling, for the group's billing members and admins (HAP-706).
-- The provisioner passes staff for any group, so the caller's own standing
-- is checked here first.

-- @prelude gate, validate, urlencode, provisioner, billing, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end
  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  if not groups.has(g, "billing") and not groups.admin(g) then
    return failure("InsufficientRole", "A group's billing needs the billing or admin role in it.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/groups/" .. url_encode(input.did) .. "/billing")
  if status ~= 200 or type(body) ~= "table" or type(body.projects) ~= "table" then
    return groups.failure(status, body)
  end
  return { projects = billing.projects(body.projects, ctx) }
end
