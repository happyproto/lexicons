-- at.happyproto.server.moveInstance
--
-- Move a project to another group (HAP-704). An admin of both moves it at
-- once when nothing carries over; otherwise it waits for an admin of the new
-- group. One on a trial does neither until it's subscribed. The new group
-- must be one the caller belongs to; short of admin there, the caller asks.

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
  local g, hidden = groups.visible(ctx, input.group)
  if not g or g.member ~= true then
    return hidden or failure("NotFound", "group not found")
  end
  local ask = not groups.admin(g)

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/tenants/" .. id .. "/group",
    { group = input.group, ask = ask }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.moved) ~= "boolean" then
    local code = type(body) == "table" and body.error
    if code == "SameGroup" then
      return failure("SameGroup", "The project is in that group already.")
    elseif code == "ProjectChanged" then
      return failure("ProjectChanged", "The project changed while it was being moved. Try again.")
    elseif code == "TrialProject" then
      return failure("TrialProject", "This project is on a trial. Subscribe it before moving it.")
    elseif code == "PastDue" then
      return failure("PastDue", "This project's payment is overdue. Pay it before moving the project.")
    elseif code == "BillingClosed" then
      return failure("BillingClosed", "This group's billing was closed.")
    end
    return groups.failure(status, body)
  end
  local move
  if type(body.move) == "table" and type(body.move.to) == "string" then
    move = { to = body.move.to, requestedAt = body.move.requested_at, expiresAt = body.move.expires_at }
  end
  return { moved = body.moved, move = move }
end
