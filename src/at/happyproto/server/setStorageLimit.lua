-- at.happyproto.server.setStorageLimit
--
-- Set one of the caller's instances' storage limit. A limit past the plan's
-- quota agrees to pay for storage past it at the price sent; `plan` goes
-- back to the plan's quota. Customers only.
--
-- Ownership is checked here first, with owned_tenant, and not left to the
-- provisioner: it lets staff change ANY tenant, and a staff member who is
-- also a customer must reach only their own instances through this endpoint.

-- @prelude gate, validate, provisioner, records

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  local id = input.id
  if not is_uuid(id) then
    return failure("InvalidRequest", "id must be a UUID.")
  end
  local limit
  if input.mode == "plan" or input.mode == "uncapped" then
    limit = input.mode
  elseif input.mode == "custom" then
    if math.type(input.gb) ~= "integer" then
      return failure("InvalidRequest", "gb must be a whole number of GB.")
    end
    limit = input.gb
  else
    return failure("InvalidRequest", "mode must be plan, custom or uncapped.")
  end
  local price = input.pricePerGbSecondUsd
  if price ~= nil and type(price) ~= "string" then
    return failure("InvalidRequest", "pricePerGbSecondUsd must be a decimal string.")
  end

  local found, missing = owned_tenant(ctx, id, "billing")
  if not found then return missing end

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local status, body = provisioner(ctx, "PUT", "/v1/tenants/" .. id .. "/storage", {
    limit = limit,
    price = price,
  }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" then
    return records.storage_failure(status, body)
  end
  return records.storage(body)
end
