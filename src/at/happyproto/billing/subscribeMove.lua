-- at.happyproto.billing.subscribeMove
--
-- Start the Checkout that subscribes a project waiting to move into
-- `group` (server.moveInstance), on that group's payer, for a billing member
-- of it, and hand back its URL. Customers only.
--
-- A project paid to its period end is first charged then, with nothing
-- prorated, and its old subscription ends with that period. A trial is
-- charged now and its old subscription ends at once. One whose payment
-- failed can't move until it's paid (PastDue), and one whose period ends
-- within the next hour and a half waits for the renewal (PeriodEnding).
-- Stripe sends the caller back to the project's page, which confirms it with
-- billing.confirmCheckout.

-- @prelude gate, validate, urlencode, provisioner, billing, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end
  if not is_did(input.group) then
    return failure("InvalidRequest", "group must be the DID of the group it moves to.")
  end
  local g, missing = groups.visible(ctx, input.group)
  if not g then return missing end
  if not groups.has(g, "billing") then
    return failure("InsufficientRole", "Subscribing a project that moves here needs the billing role in this group.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/billing/projects/" .. id .. "/move", nil,
    input.idempotencyKey)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    local code = type(body) == "table" and body.error
    if code == "PastDue" then
      return failure("PastDue", "This project's last payment failed. Pay it before moving the project.")
    elseif code == "PeriodEnding" then
      return failure("PeriodEnding", "This project's billing period is about to end. Try again once it renews.")
    elseif code == "NoMove" then
      return failure("NoMove", "This project isn't waiting to move.")
    elseif code == "MoveNotAvailable" then
      return failure("MoveNotAvailable", "This project's subscription can't be moved now.")
    end
    return billing.failure(status, body)
  end
  local session = type(body.session_id) == "string" and body.session_id:match("^cs_[%w_]+$") and body.session_id or nil
  return { url = url, sessionId = session, expiresAt = billing.time(body.expires_at) }
end
