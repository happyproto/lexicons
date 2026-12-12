-- at.happyproto.billing.cancelReservation
--
-- Give up a project waiting on its own Checkout, on per-project billing:
-- its Checkout closes and its name is free again at once. Customers only.
--
-- Stripe's cancel page sends the caller here. A Checkout paid meanwhile
-- makes the project instead (ReservationPaid). One already gone is
-- released all the same.

-- @prelude gate, validate, provisioner, billing

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a reservation id.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "DELETE", "/v1/billing/reservations/" .. id, nil,
    input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" then
    return billing.failure(status, body)
  end
  return {}
end
