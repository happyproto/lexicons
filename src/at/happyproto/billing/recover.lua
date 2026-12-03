-- at.happyproto.billing.recover
--
-- Start a Checkout that replaces a subscription whose pinned card failed,
-- and hand back its URL. Customers only.
--
-- A card taken at Checkout is pinned on its subscription, and nothing can
-- change it afterwards, so a failed payment there is fixed with a new
-- subscription: the same plans, no trial, a new card, charged now. The
-- provisioner builds the Checkout and its return (Settings, where
-- billing.confirmCheckout adopts the new subscription and cancels the old).

-- @prelude gate, validate, provisioner, billing

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end

  local status, body = provisioner(ctx, "POST", "/v1/billing/recover", nil, input.idempotencyKey)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    return billing.failure(status, body)
  end
  local session = type(body.session_id) == "string" and body.session_id:match("^cs_[%w_]+$") and body.session_id or nil
  return { url = url, sessionId = session, expiresAt = billing.time(body.expires_at) }
end
