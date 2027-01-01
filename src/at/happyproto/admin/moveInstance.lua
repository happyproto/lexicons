-- at.happyproto.admin.moveInstance
--
-- Move a project to another host (HAP-479). It stops on its host, its data
-- is copied to the new one, and it starts there; the old host forwards its
-- hostnames until DNS has moved. Staff only.

-- @prelude gate, staffops

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  if not is_uuid(input.hostId) then
    return failure("InvalidRequest", "hostId must be a UUID.")
  end
  if input.allowAPointed ~= nil and type(input.allowAPointed) ~= "boolean" then
    return failure("InvalidRequest", "allowAPointed must be a boolean.")
  end
  local out, decoded = staffops.call(ctx, input, "move", {
    host_id = input.hostId,
    allow_a_pointed = input.allowAPointed == true,
  })
  if not out then return decoded end
  local move = type(decoded.move) == "table" and decoded.move or {}
  out.moveId = is_uuid(move.id) and move.id or nil
  return out
end
