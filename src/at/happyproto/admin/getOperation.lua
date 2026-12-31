-- at.happyproto.admin.getOperation
--
-- One operation on any project, for following a staff action to its end.
-- Staff only.

-- @prelude gate, validate, provisioner, instance

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local id = input.id
  if not is_uuid(id) then
    return failure("InvalidRequest", "id must be a UUID.")
  end
  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local status, body = provisioner(ctx, "GET", "/v1/operations/" .. id)
  local operation = status == 200 and type(body) == "table" and public_operation(body.operation) or nil
  if operation then
    return { operation = operation }
  end
  if status == 404 then
    return failure("NotFound", "No such operation.")
  end
  log.warn("provisioner request failed", { status = status })
  return failure("Upstream", "The provisioner could not complete the request.")
end
