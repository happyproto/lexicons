-- at.happyproto.admin.startInstance
--
-- Start any project, past the trial's card checks the provisioner keeps for
-- owners. Staff only.

-- @prelude gate, staffops

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local out, failed = staffops.call(ctx, input, "start", nil)
  if not out then return failed end
  return out
end
