-- at.happyproto.group.create
--
-- Make a group on HappyProto's own host, with the caller as its admin and
-- HappyProto's account already in it.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if type(input.handle) ~= "string" or input.handle == "" then
    return failure("InvalidRequest", "handle is required.")
  end
  if type(input.name) ~= "string" or input.name == "" then
    return failure("InvalidRequest", "name is required.")
  end
  local terms, bad = groups.terms(input.terms)
  if not terms then return bad end

  local status, body = provisioner(ctx, "POST", "/v1/groups",
    { handle = input.handle, name = input.name, terms = terms }, input.idempotencyKey)
  if status ~= 201 or type(body) ~= "table" or type(body.did) ~= "string" then
    return groups.failure(status, body)
  end
  return groups.connection(body)
end
