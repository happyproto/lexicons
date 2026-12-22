-- at.happyproto.group.acceptMove
--
-- An admin takes in a project another group's admin asked to move here
-- (HAP-704). It moves at once; a subscription it has keeps billing its old
-- payer to its period end, and this group subscribes it by then. The
-- provisioner passes staff for any group, so the caller's own standing is
-- checked here first.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end
  if not is_uuid(input.id) then
    return failure("InvalidRequest", "id must be a project id.")
  end
  local g, missing = groups.visible(ctx, input.did)
  if not g then return missing end
  if not groups.admin(g) then
    return failure("InsufficientRole", "Answering a move needs the admin role in the group.")
  end

  local id = input.id
  local status, body = provisioner(ctx, "POST",
    "/v1/groups/" .. url_encode(input.did) .. "/moves/" .. id .. "/accept", {}, input.idempotencyKey)
  if status ~= 200 or type(body) ~= "table" then
    local code = type(body) == "table" and body.error
    if code == "ProjectChanged" then
      return failure("ProjectChanged", "The project changed while it was being moved. Try again.")
    elseif code == "TrialProject" then
      return failure("TrialProject", "This project is on a trial. It moves once it's subscribed.")
    elseif code == "PastDue" then
      return failure("PastDue", "This project's payment is overdue. Pay it before moving the project.")
    elseif code == "BillingClosed" then
      return failure("BillingClosed", "This group's billing was closed.")
    elseif code == "BillingUnavailable" then
      return failure("BillingUnavailable", "Billing isn't available right now. Try again later.")
    end
    return groups.failure(status, body)
  end
  return { moved = true }
end
