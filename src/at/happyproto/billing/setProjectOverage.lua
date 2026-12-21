-- at.happyproto.billing.setProjectOverage
--
-- Turn overage on for one of the caller's projects with a spend cap, change
-- the cap, or turn it off. The provisioner stops or restarts the project's
-- ingest to match at once. Its owner, or a billing member of its group.

-- @prelude gate, validate, provisioner, records

local MIN_CAP_CENTS = 100
local MAX_CAP_CENTS = 10000000

-- The provisioner's refusals the caller can act on.
local REFUSALS = {
  CapRequired = true,
  CapOutOfRange = true,
  CardRequired = true,
  BillingHold = true,
  PaymentRequired = true,
}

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
  if type(input.enabled) ~= "boolean" then
    return failure("InvalidRequest", "enabled must be true or false.")
  end
  local cap = nil
  if input.enabled then
    if input.capCents == nil then
      return failure("CapRequired", "Turning overage on needs a spend cap.")
    end
    -- The host may hand a whole number over as a float.
    cap = type(input.capCents) == "number" and math.tointeger(input.capCents) or nil
    if cap == nil or cap < MIN_CAP_CENTS or cap > MAX_CAP_CENTS then
      return failure("CapOutOfRange", "The spend cap must be from $1 to $100,000.")
    end
  end
  local found, missing = owned_tenant(ctx, id, "billing")
  if not found then return missing end

  local status, body = provisioner(ctx, "PUT", "/v1/tenants/" .. id .. "/overage",
    { enabled = input.enabled, cap_cents = cap }, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" then
    if type(body) == "table" and REFUSALS[body.error] then
      return failure(body.error, type(body.message) == "string" and body.message or "Refused.")
    end
    return provisioner_failure(status, body)
  end
  return records.overage(body)
end
