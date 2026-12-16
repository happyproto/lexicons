-- at.happyproto.group.confirmGrant
--
-- Once the dashboard has admitted HappyProto's account as the group, connect it.
-- Only for a group the caller is in or started connecting.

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
  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end

  local status, body = provisioner(ctx, "POST", "/v1/groups/" .. url_encode(input.did) .. "/grant/confirm",
    nil, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.status) ~= "string" then
    return groups.failure(status, body)
  end
  return groups.connection(body)
end
