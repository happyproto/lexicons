-- at.happyproto.server.cancelMove
--
-- An admin of a project's group withdraws its waiting move (HAP-704).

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
  local project, missing = owned_tenant(ctx, input.id, "admin")
  if not project then return missing end

  local id = input.id
  local status, body = provisioner(ctx, "DELETE", "/v1/tenants/" .. id .. "/group", nil, input.idempotencyKey)
  if status ~= 200 then
    return groups.failure(status, body)
  end
  return {}
end
