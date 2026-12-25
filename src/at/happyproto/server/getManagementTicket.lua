-- at.happyproto.server.getManagementTicket
--
-- A 60-second ticket that lets the dashboard call one of the caller's
-- instances' admin API as the caller (HAP-472). Customers and project
-- members: the instance honours a member's ticket only while they are one of
-- its users.
--
-- A procedure, not a query: a query script runs without the caller's
-- session, and the caller assertion needs it. The assertion is HappyView's
-- own statement of who is calling and with which key: the ticket key that
-- `keyProof` proves, which HappyView verifies, never the DPoP key. The
-- provisioner takes the actor from it, checks ownership or membership itself
-- (staff get tickets only for their own instances), and binds the ticket to that key.
-- So nothing here decides who the ticket is for, or which key it binds to;
-- the proof passes through untouched.

-- @prelude gate, validate, provisioner, members

function handle(input, ctx)
  local refused, access = members.gate(ctx)
  if refused then return refused end

  local id = input.instance
  if not is_uuid(id) then
    return failure("InvalidRequest", "instance must be a UUID.")
  end

  local proof = input.keyProof
  if type(proof) ~= "string" or proof == "" then
    return failure("InvalidRequest", "keyProof is required.")
  end

  local max_role = input.maxRole
  if max_role ~= nil and max_role ~= "member" and max_role ~= "deployer" and max_role ~= "admin" then
    return failure("InvalidRequest", "maxRole must be member, deployer or admin.")
  end

  local audience = (ctx.env or {}).PROVISIONER_AUDIENCE
  if not audience or audience == "" or not ctx.caller_assertion then
    return failure("Upstream", "Management tickets are not configured.")
  end
  local assertion, why, code = ctx.caller_assertion(audience, proof)
  if not assertion then
    log.warn("no caller assertion", { reason = why, code = code })
    -- The only caller input HappyView checks here is the proof, so BAD_INPUT
    -- is a refused proof; anything else means the sign-in can't be asserted.
    if code == "BAD_INPUT" then
      return failure("InvalidRequest", "keyProof was refused.")
    end
    return failure("Unavailable", "Sign in again to manage this instance.")
  end

  -- The provisioner would give an owner without full access a ticket for
  -- their own instance.
  if access ~= members.ACCESS.full then
    local found, missing = members.tenant(ctx, id, access)
    if not found then return missing end
  end

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local body, refusal = management_ticket(ctx, id, assertion, max_role)
  if not body then return refusal end
  return {
    ticket = body.ticket,
    expiresAt = body.expires_at,
    audience = body.audience,
    url = body.url,
    role = type(body.role) == "string" and body.role or nil,
    maxRole = type(body.max_role) == "string" and body.max_role or nil,
  }
end
