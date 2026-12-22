-- at.happyproto.server.updateInstance
--
-- Move one of the caller's instances to another plan or HappyView release,
-- and start the job that follows the change. Customers only. A downgrade of
-- a paid-up project waits for the end of its billing period: the provisioner
-- answers 200 with the pending plan and no operation, so there's no job.
-- Asking for the plan it already has calls such a downgrade off: a null
-- pending plan, answered as cancelled.
--
-- Ownership is checked here first, with owned_tenant, and not left to the
-- provisioner: it lets staff change ANY tenant, and a staff member who is
-- also a customer must reach only their own instances through this
-- endpoint. Another owner's instance, a deleted one and one that does not
-- exist are the same NotFound, and nothing is changed.

-- @prelude gate, validate, provisioner, billing, jobs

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
  local plan, version = input.plan, input.version
  if plan ~= nil and (type(plan) ~= "string" or plan == "") then
    return failure("InvalidRequest", "plan must be a plan id.")
  end
  if version ~= nil and (type(version) ~= "string" or version == "") then
    return failure("InvalidRequest", "version must be a HappyView release.")
  end
  if plan == nil and version == nil then
    return failure("InvalidRequest", "Give a plan, a version, or both.")
  end

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  -- A plan change is a billing change; a version alone is a deploy.
  local found, missing = owned_tenant(ctx, id, plan ~= nil and "billing" or "deployer")
  if found and plan ~= nil and version ~= nil then
    found, missing = owned_tenant(ctx, id, "deployer")
  end
  if not found then return missing end

  local status, body = provisioner(ctx, "PATCH", "/v1/tenants/" .. id, {
    plan = plan,
    version = version,
  }, input.idempotencyKey)
  -- Mapped here rather than passed through for every method: only a plan
  -- change can be too small for the instance's data. The message is the
  -- provisioner's, built from the plan's name and two numbers.
  if status == 409 and type(body) == "table" and body.error == "PlanTooSmall"
    and type(body.message) == "string" then
    return failure("PlanTooSmall", body.message)
  end
  -- A project moved to another group keeps its plan until that group pays
  -- for it (HAP-704).
  if status == 409 and type(body) == "table" and body.error == "NeedsBilling" then
    return failure("NeedsBilling", "This project's new group hasn't set up its billing yet.")
  end
  -- Billing's refusals pass through: a plan change can need a Checkout
  -- first (PaymentRequired).
  if (status ~= 200 and status ~= 202) or type(body) ~= "table" then
    return billing.failure(status, body)
  end

  local pending = billing.pending_plan(body.pending_plan)
  local cancelled = billing.is_null(body.pending_plan) or nil
  if status == 200 then
    if not pending and not cancelled then
      log.warn("provisioner plan change carried no pending plan", { status = status })
      return failure("Upstream", "The provisioner could not complete the request.")
    end
    return { pendingPlan = pending, cancelled = cancelled }
  end
  local job_id, failed = follow_operation(body.operation)
  if not job_id then return failed end
  return { jobId = job_id, pendingPlan = pending, cancelled = cancelled }
end
