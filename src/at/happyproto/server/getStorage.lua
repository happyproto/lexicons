-- at.happyproto.server.getStorage
--
-- One of the caller's instances' storage: its quota, the owner's limit, and
-- the period's storage past the plan. Customers only; the dashboard's Usage
-- tab.
--
-- Ownership is checked here first, with owned_tenant, and not left to the
-- provisioner: it lets staff read ANY tenant, and a staff member who is also
-- a customer must reach only their own instances through this endpoint.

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
  local status, body = provisioner(ctx, "GET", "/v1/tenants/" .. id .. "/storage")
  if status ~= 200 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end
  return records.storage(body)
end
