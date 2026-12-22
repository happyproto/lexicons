-- at.happyproto.server.getInstance
--
-- One of the caller's projects: their own, one in a group they're in, or one
-- whose team they're on. Customers and project members.
--
-- The provisioner answers staff with ANY tenant, so members.tenant checks
-- ownership and membership here: anyone else's instance is NotFound, so "not
-- yours" and "does not exist" stay indistinguishable.
--
-- A deleted instance is NotFound too. The provisioner still returns it by id
-- until it is purged, but the list hides it, and an instance that is gone
-- from the list must not be reachable here.

-- @prelude gate, validate, provisioner, members, instance

function handle(input, ctx)
  local refused, access = members.gate(ctx)
  if refused then return refused end

  local id = input.id
  if not is_uuid(id) then
    return failure("InvalidRequest", "id must be a UUID.")
  end

  local found, role = members.tenant(ctx, id, access)
  if not found then return role end
  local instance = members.standing(public_instance(found.tenant, found.current_operation), found.tenant, found.grant, role)
  local move = found.move
  if instance.ownerDid and type(move) == "table" and type(move.to) == "string" then
    instance.move = { to = move.to, requestedAt = move.requested_at, expiresAt = move.expires_at }
  end
  return { instance = instance }
end
