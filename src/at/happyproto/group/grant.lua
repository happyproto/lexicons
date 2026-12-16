-- at.happyproto.group.grant
--
-- An admin of a group connects it: they accept the terms for it, and
-- HappyProto's account asks to join. The reply says what the dashboard
-- writes as the group to admit it (the account and its `member` role), or
-- that it's already connected.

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
  local terms, bad = groups.terms(input.terms)
  if not terms then return bad end

  local status, body = provisioner(ctx, "POST", "/v1/groups/" .. url_encode(input.did) .. "/grant",
    { terms = terms }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" or type(body.status) ~= "string" then
    return groups.failure(status, body)
  end
  return groups.connection(body)
end
