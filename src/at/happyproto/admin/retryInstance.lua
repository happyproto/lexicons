-- at.happyproto.admin.retryInstance
--
-- Try any failed project again: its create runs again, or its configuration
-- is re-applied. Staff only.

-- @prelude gate, staffops

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local out, failed = staffops.call(ctx, input, "retry", nil)
  if not out then return failed end
  return out
end
