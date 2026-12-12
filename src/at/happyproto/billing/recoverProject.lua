-- at.happyproto.billing.recoverProject
--
-- Start a Checkout that replaces one project's subscription whose pinned
-- card failed, on per-project billing, and hand back its URL. Customers
-- only.
--
-- billing.recover for one project: the same plan, no trial, a new card,
-- charged now. Stripe sends the caller back to the project's page, which
-- confirms it with billing.confirmCheckout. While the recovery's Checkout is
-- open, asking again returns the same one.

-- @prelude gate, validate, provisioner, billing

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/billing/projects/" .. id .. "/recover", nil,
    input.idempotencyKey)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    return billing.failure(status, body)
  end
  local session = type(body.session_id) == "string" and body.session_id:match("^cs_[%w_]+$") and body.session_id or nil
  return { url = url, sessionId = session, expiresAt = billing.time(body.expires_at) }
end
