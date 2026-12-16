-- at.happyproto.server.moveInstance
--
-- Move a project to another group, as an admin of both (HAP-704). Between
-- groups with the same payer, or for a project nothing bills, it moves at
-- once. Otherwise it waits until a billing member of the new group
-- subscribes it (billing.subscribeMove), within 14 days. The provisioner
-- passes staff for any group, so the caller's own standing is checked here
-- first.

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
    elseif code == "PastDue" then
      return failure("PastDue", "This project's last payment failed. Pay it before moving the project.")
    end
    return groups.failure(status, body)
  end
  local move
  if type(body.move) == "table" and type(body.move.to) == "string" then
    move = {
      to = body.move.to,
      subscribeBy = type(body.move.subscribe_by) == "string" and body.move.subscribe_by or nil,
    }
  end
  return { moved = body.moved, move = move }
end
