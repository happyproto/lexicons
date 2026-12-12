-- at.happyproto.billing.subscribeProject
--
-- Start a Checkout that subscribes one of the caller's projects, on
-- per-project billing, and hand back its URL. For a project with no
-- subscription that bills: a closed-beta project made before billing
-- started, or one whose own subscription ended. Customers only: a project
-- member gets InviteRequired.
--
-- The provisioner picks the price from the project's plan, any closed-beta
-- discount and trial, and where Stripe sends the caller back to (the
-- project's page, which confirms it with billing.confirmCheckout). While
-- the project's Checkout is open, asking again returns the same one.

-- @prelude gate, validate, provisioner, members, billing

-- Refusals worded for one project rather than the account.
local WORDS = {
  AlreadySubscribed = "This project already has a subscription.",
  InviteRequired = "Subscribing a project needs a beta invite.",
}

local function worded(f)
  if WORDS[f.error] then return failure(f.error, WORDS[f.error]) end
  return f
end

function handle(input, ctx)
  local refused = members.gate_invited(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST", "/v1/billing/projects/" .. id .. "/subscribe", nil,
    input.idempotencyKey, members.INVITED_HEADERS)
  local url = type(body) == "table" and billing.url(ctx, body.url) or nil
  if status ~= 200 or not url then
    return worded(billing.failure(status, body))
  end
  local session = type(body.session_id) == "string" and body.session_id:match("^cs_[%w_]+$") and body.session_id or nil
  return { url = url, sessionId = session, expiresAt = billing.time(body.expires_at) }
end
