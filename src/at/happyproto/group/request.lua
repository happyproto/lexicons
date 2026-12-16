-- at.happyproto.group.request
--
-- Someone who isn't an admin asks a group's admins to let HappyProto in:
-- HappyProto's account asks to join, with a message naming the caller.

-- @prelude gate, validate, urlencode, provisioner, groups

local MAX_MESSAGE = 1000

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end
  if input.message ~= nil and (type(input.message) ~= "string" or #input.message > MAX_MESSAGE) then
    return failure("InvalidRequest", "message must be at most " .. MAX_MESSAGE .. " characters.")
  end

  local status, body = provisioner(ctx, "POST", "/v1/groups/" .. url_encode(input.did) .. "/request",
    { message = input.message }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.status) ~= "string" then
    return groups.failure(status, body)
  end
  return { status = body.status }
end
