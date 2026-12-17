-- at.happyproto.server.retryInstance
--
-- Try one of the caller's failed instances again, and start the job that
-- follows it. Customers only.
--
-- The provisioner decides what a retry does: a create that never went live
-- runs again with its slug and secrets kept, and an instance that had gone
-- live has its configuration re-applied. It refuses an instance that has not
-- failed with NotFailed, which passes through here with its own message.
--
-- Ownership is checked here first, with owned_tenant, and not left to the
-- provisioner: it lets staff change ANY tenant, and a staff member who is
-- also a customer must reach only their own instances through this
-- endpoint. Another owner's instance, a deleted one and one that does not
-- exist are the same NotFound, and nothing is changed.

-- @prelude gate, validate, provisioner, jobs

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

  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local found, missing = owned_tenant(ctx, id, "deployer")
  if not found then return missing end

  local status, body = provisioner(ctx, "POST", "/v1/tenants/" .. id .. "/retry", nil, input.idempotencyKey)
  if status == 409 and type(body) == "table" and body.error == "NotFailed" then
    return failure("NotFailed", "This instance hasn't failed, so there is nothing to retry.")
  end
  if status ~= 202 or type(body) ~= "table" then
    return provisioner_failure(status, body)
  end

  local job_id, failed = follow_operation(body.operation)
  if not job_id then return failed end
  return { jobId = job_id }
end
