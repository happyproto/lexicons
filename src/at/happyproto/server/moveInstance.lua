-- at.happyproto.server.moveInstance
--
-- Move a project to another group, as an admin of both (HAP-704). It moves
-- at once when nothing bills it or both groups have the same payer. One on
-- a trial doesn't move until it's subscribed, and a billed one doesn't move
-- to a group another account pays for. The provisioner passes staff for any
-- group, so the caller's own standing is checked here first.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end
  if not is_did(input.group) then
    return failure("InvalidRequest", "group must be a group's DID.")
  end
  local project, missing = owned_tenant(ctx, input.id, "admin")
  if not project then return missing end
  local g, absent = groups.visible(ctx, input.group)
  if not g then return absent end
  if not groups.admin(g) then
    return failure("InsufficientRole", "Moving a project needs the admin role in both groups.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/tenants/" .. id .. "/group",
    { group = input.group }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.moved) ~= "boolean" then
    local code = type(body) == "table" and body.error
    if code == "SameGroup" then
      return failure("SameGroup", "The project is in that group already.")
    elseif code == "ProjectChanged" then
      return failure("ProjectChanged", "The project changed while it was being moved. Try again.")
    elseif code == "TrialProject" then
      return failure("TrialProject", "This project is on a trial. Subscribe it before moving it.")
    elseif code == "ProjectBilled" then
      return failure("ProjectBilled", "Another account pays for this project, so it can't move to this group yet.")
    elseif code == "BillingClosed" then
      return failure("BillingClosed", "This group's billing was closed.")
    end
    return groups.failure(status, body)
  end
  return { moved = body.moved }
end
