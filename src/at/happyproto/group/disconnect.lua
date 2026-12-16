-- at.happyproto.group.disconnect
--
-- An admin disconnects a group, typing its handle to confirm. Its projects
-- keep running, read-only, and HappyProto's account leaves the group.
-- Someone who started connecting a group may also call it off while it
-- waits. The provisioner passes staff for any group, so the caller's own
-- standing is checked here first.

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
  if type(input.confirm) ~= "string" or input.confirm == "" then
    return failure("InvalidRequest", "confirm is required: the group's handle.")
  end
  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  if not groups.admin(g) and g.asked ~= true then
    return failure("InsufficientRole", "Disconnecting a group needs the admin role in it.")
  end

  local status, body = provisioner(ctx, "POST", "/v1/groups/" .. url_encode(input.did) .. "/disconnect",
    { confirm = input.confirm }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.status) ~= "string" then
    return groups.failure(status, body)
  end
  return { status = body.status, left = body.left == true }
end
