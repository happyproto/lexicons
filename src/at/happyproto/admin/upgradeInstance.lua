-- at.happyproto.admin.upgradeInstance
--
-- Upgrade any project to the release its availableVersion offers. Staff only.

-- @prelude gate, staffops

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local version = input.version
  if type(version) ~= "string" or version == "" or #version > 128 then
    return failure("InvalidRequest", "version must be the release availableVersion offers.")
  end
  local out, failed = staffops.call(ctx, input, "upgrade", { version = version })
  if not out then return failed end
  return out
end
