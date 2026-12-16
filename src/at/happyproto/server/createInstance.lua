-- at.happyproto.server.createInstance
--
-- Create an instance for the caller, and start the job that follows its
-- provisioning. Customers only: a project member gets InviteRequired.
--
-- The project goes in `group`, a group the caller may create projects in,
-- or without one in the caller's personal group, which the provisioner
-- makes on their first. The caller is always ctx.caller_did, never an input. The idempotencyKey travels as Idempotency-Key, so a double-click
-- or a network retry gets the first reply back -- the same instance and the
-- same operation -- instead of a second tenant or SlugTaken.
--
-- The caller accepts the beta terms (HAP-299) once, at sign-in, through
-- actor.acceptTerms. The provisioner refuses a create by anyone whose account
-- hasn't accepted the terms in force, staff included (TermsRequired, or
-- TermsOutdated for only older ones), so calling the API directly can't skip
-- it. terms is an acceptance made with this create instead, as dashboards from
-- before sign-in acceptance send; it is forwarded as given and only
-- shape-checked here.
--
-- On per-project billing the provisioner may answer 202 instead: the project
-- is reserved and waits on its own Checkout, whose URL is handed back. Stripe
-- returns to the project's page, which confirms it (billing.confirmCheckout).
-- withCard false asks for the account's one card-free trial; the provisioner
-- decides, and takes a card for every other project.

-- @prelude gate, validate, provisioner, members, billing, instance, jobs

function handle(input, ctx)
  local refused = members.gate_invited(ctx)
  if refused then return refused end

  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_slug(input.slug) then
    return failure("InvalidRequest", "slug must be 3 to 32 of a-z, 0-9 and -, start with a letter, and not be reserved.")
  end
  if type(input.plan) ~= "string" or input.plan == "" then
    return failure("InvalidRequest", "plan is required.")
  end
  local terms = nil
  if input.terms ~= nil then
    local t = input.terms
    if type(t) ~= "table" or type(t.termsVersion) ~= "string" or type(t.textVersion) ~= "string"
      or type(t.text) ~= "string" then
      return failure("InvalidRequest", "terms needs termsVersion, textVersion and text.")
    end
    terms = { terms_version = t.termsVersion, text_version = t.textVersion, text = t.text }
  end
  if input.group ~= nil and not is_did(input.group) then
    return failure("InvalidRequest", "group must be a DID.")
  end
  if input.withCard ~= nil and type(input.withCard) ~= "boolean" then
    return failure("InvalidRequest", "withCard must be true or false.")
  end

  local status, body = provisioner(ctx, "POST", "/v1/tenants", {
    owner_did = ctx.caller_did,
    group = input.group,
    slug = input.slug,
    plan = input.plan,
    terms = terms,
    with_card = input.withCard,
  }, input.idempotencyKey, members.INVITED_HEADERS)
  if status == 400 and type(body) == "table" and type(body.message) == "string" then
    if body.error == "TermsRequired" then return failure("TermsRequired", body.message) end
    if body.error == "TermsOutdated" then return failure("TermsOutdated", body.message) end
  end
  if status == 403 and type(body) == "table" and body.error == "GroupTermsRequired"
    and type(body.message) == "string" then
    return failure("GroupTermsRequired", body.message)
  end
  if status == 202 then
    local reserved = type(body) == "table" and billing.reserved(body, ctx) or nil
    if not reserved then return provisioner_failure(status, body) end
    return reserved
  end
  -- Billing's refusals (PaymentRequired, CardRequired, TrialPoolFull)
  -- tell the dashboard which Checkout or card step comes next.
  if status ~= 201 or type(body) ~= "table" or type(body.tenant) ~= "table" then
    return billing.failure(status, body)
  end

  local job_id, failed = follow_operation(body.operation)
  if not job_id then return failed end
  return { instance = public_instance(body.tenant, body.operation), jobId = job_id }
end
