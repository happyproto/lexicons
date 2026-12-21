-- at.happyproto.billing.getProjectOverage
--
-- One of the caller's projects' overage setting, spend cap, this period's
-- overage so far, and whether its ingest is stopped. Its owner or any member
-- of its group: staff who are also customers reach only their own projects
-- here, so access is checked with owned_tenant first.

-- @prelude gate, validate, provisioner, records

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  local id = input.id
  if not is_uuid(id) then
    return failure("InvalidRequest", "id must be a UUID.")
  end
  local found, missing = owned_tenant(ctx, id, "member")
  if not found then return missing end

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local status, body = provisioner(ctx, "GET", "/v1/tenants/" .. id .. "/overage")
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return records.overage(body)
end
