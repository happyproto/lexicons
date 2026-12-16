-- at.happyproto.billing.replaceCard
--
-- Start a Checkout that puts the caller's own card on a group's project in
-- place of the one paying for it now, for a billing member of the group, and
-- hand back its URL (HAP-704). Customers only.
--
-- The new subscription is first charged when the old one's period ends, with
-- nothing prorated, and the old one ends then. One whose period ends within
-- the next hour and a half waits for the renewal (PeriodEnding). The
-- provisioner passes staff for any project, so the caller's own standing is
-- checked here first.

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
  local project, missing = owned_tenant(ctx, input.id, "billing")
  if not project then return missing end

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/billing/projects/" .. id .. "/replace-card", nil,
    input.idempotencyKey)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    local code = type(body) == "table" and body.error
    if code == "ReplaceCardNotAvailable" then
      return failure("ReplaceCardNotAvailable", "This project's card can't be replaced now.")
    elseif code == "PeriodEnding" then
      return failure("PeriodEnding", "This project's billing period is about to end. Try again once it renews.")
    end
    return billing.failure(status, body)
  end
  local session = type(body.session_id) == "string" and body.session_id:match("^cs_[%w_]+$") and body.session_id or nil
  return { url = url, sessionId = session, expiresAt = billing.time(body.expires_at) }
end
