-- at.happyproto.admin.stopInstance
--
-- Stop any project. Staff only.

-- @prelude gate, staffops

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local out, failed = staffops.call(ctx, input, "stop", nil)
  if not out then return failed end
  return out
end
