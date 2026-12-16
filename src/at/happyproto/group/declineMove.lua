-- at.happyproto.group.declineMove
--
-- An admin turns down a project another group's admin asked to move here
-- (HAP-704). It stays where it is. The provisioner passes staff for any
-- group, so the caller's own standing is checked here first.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end
  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  if not groups.admin(g) then
    return failure("InsufficientRole", "Answering a move needs the admin role in the group.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST",
    "/v1/groups/" .. url_encode(input.did) .. "/moves/" .. id .. "/decline", {}, input.idempotencyKey)
  if status ~= 200 then
    return groups.failure(status, body)
  end
  return {}
end
