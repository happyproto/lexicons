-- at.happyproto.billing.createPortalSession
--
-- Open a Stripe Customer Portal session for the caller's account and hand
-- back its URL. Customers only.
--
-- flow "paymentMethod" goes straight to adding or changing the card: Managed
-- Payments doesn't let the provisioner set a card itself, so this is how a
-- trial without one gets a card. "cancel" goes straight to cancelling the
-- plan, which takes effect at the end of the period. Without a flow it's the
-- Portal home, for invoices. The provisioner sets where the Portal returns to.
-- On per-project billing, "cancel" names the project whose subscription to
-- cancel; without one the provisioner answers ProjectBilling. With `group`,
-- it's that group's own Portal, for a billing member of it: its invoices
-- and its cards.

-- @prelude gate, validate, provisioner, billing

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  local flows = { paymentMethod = "payment_method_update", cancel = "subscription_cancel" }
  if input.flow ~= nil and not flows[input.flow] then
    return failure("InvalidRequest", "flow must be paymentMethod, cancel, or absent.")
  end
  if input.project ~= nil and (input.flow ~= "cancel" or not is_uuid(input.project)) then
    return failure("InvalidRequest", "project must be a project id, with flow cancel.")
  end
  if input.group ~= nil and (input.project ~= nil or not is_did(input.group)) then
    return failure("InvalidRequest", "group must be a group's DID, without project.")
  end
  local request = {}
  if input.flow ~= nil then
    request.flow = flows[input.flow]
  end
  -- Per-project billing cancels one project's subscription.
  request.project = input.project
  request.group = input.group

  local status, body = provisioner(ctx, "POST", "/v1/billing/portal", request, input.idempotencyKey)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    return billing.failure(status, body)
  end
  return { url = url }
end
