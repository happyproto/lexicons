-- at.happyproto.admin.getServiceAccount
--
-- HappyProto's own account (@happyproto.at), and whether minting tokens as
-- it works: when it last did, and since when it's been failing, with the
-- latest error (ORG-13). Staff only.

-- @prelude gate, provisioner

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end

  local status, body = provisioner(ctx, "GET", "/v1/admin/service-account")
  if status ~= 200 or type(body) ~= "table" or type(body.healthy) ~= "boolean" then
    return provisioner_failure(status, body)
  end
  local function given(v) return type(v) == "string" and v ~= "" and v or nil end
  return {
    did = given(body.did),
    healthy = body.healthy,
    okAt = given(body.ok_at),
    failingSince = given(body.failing_since),
    lastError = given(body.last_error),
  }
end
