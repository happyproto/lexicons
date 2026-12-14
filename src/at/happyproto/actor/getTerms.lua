-- at.happyproto.actor.getTerms
--
-- Has the caller accepted the beta terms in force (HAP-299)? The dashboard
-- asks after each sign-in and shows the terms until they have: once per
-- account, and again whenever the terms change. The provisioner holds the
-- answer, and refuses a create by anyone who hasn't accepted, staff included,
-- so this only decides what the dashboard shows.
--
-- `acceptedVersion` and `acceptedAt` are the account's latest acceptance,
-- whichever version it was, so the dashboard can say which terms it is on.
--
-- `upcoming` is set while the caller's account is on the previous terms in
-- their notice period (the provisioner's TERMS_PREVIOUS_*, reported as
-- terms_upcoming): they still count as accepted, and the dashboard says when
-- the terms in force take effect for them.
--
-- Customers, project members and staff only; each check fails closed. Anyone
-- else has no HappyProto account to have accepted anything.

-- @prelude gate, provisioner, members

-- A UTC time as the provisioner writes them, to the second: 2026-12-12T06:00:00Z.
local WHOLE_SECONDS = "^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%dZ$"

function handle(input, ctx)
  if not ctx.caller_did or ctx.caller_did == "" then
    return failure("AuthRequired", "This endpoint requires an authenticated caller.")
  end
  local access = members.access(ctx)
  if access ~= members.ACCESS.full and access ~= members.ACCESS.membersOnly and gate_admin(ctx) ~= nil then
    return failure("Forbidden", "Only customers, project members and staff accept the beta terms.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/account")
  if status ~= 200 or type(body) ~= "table"
    or type(body.terms_version) ~= "string" or type(body.terms_accepted) ~= "boolean" then
    return provisioner_failure(status, body)
  end
  -- Whether the account has signed up in the open beta, so the dashboard
  -- words a later terms change as accepting, not joining.
  local out = {
    termsVersion = body.terms_version,
    accepted = body.terms_accepted,
    signedUp = body.signed_up == true,
  }
  -- Passed on only when well formed: a non-empty version, and a whole-second
  -- UTC time.
  if type(body.terms_accepted_version) == "string" and body.terms_accepted_version ~= "" then
    out.acceptedVersion = body.terms_accepted_version
  end
  if type(body.terms_accepted_at) == "string" and string.match(body.terms_accepted_at, WHOLE_SECONDS) then
    out.acceptedAt = body.terms_accepted_at
  end
  local upcoming = body.terms_upcoming
  if type(upcoming) == "table" and type(upcoming.terms_version) == "string"
    and upcoming.terms_version ~= ""
    and type(upcoming.effective_at) == "string"
    and string.match(upcoming.effective_at, WHOLE_SECONDS) then
    out.upcoming = { termsVersion = upcoming.terms_version, effectiveAt = upcoming.effective_at }
  end
  return out
end
