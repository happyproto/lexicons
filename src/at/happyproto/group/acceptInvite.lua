-- at.happyproto.group.acceptInvite
--
-- Join a group as the caller and confirm the membership. With invite, redeem
-- it at the group's host first; without, confirm a membership the caller
-- already holds. A group HappyProto has connected is then synced, so its
-- roster shows the confirmation.

-- @prelude gate, validate, urlencode, provisioner, groups

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_did(input.group) then
    return failure("InvalidRequest", "group must be a group's DID.")
  end
  if input.invite ~= nil and (type(input.invite) ~= "string" or #input.invite > 1000
      or not input.invite:find(input.group, 1, true)) then
    return failure("InvalidRequest", "invite must be the URI of an invite the group wrote.")
  end

  local loaded, atgrp = pcall(require, "happyview.groups")
  if not loaded then
    return failure("GroupsUnavailable", groups.ERRORS.GroupsUnavailable)
  end

  if input.invite ~= nil then
    local ok, joined = pcall(atgrp.join, input.group, { invite = input.invite })
    if not ok or type(joined) ~= "table" then
      return failure("InviteRefused", "The group's host didn't accept the invite.")
    end
    if joined.status ~= "admitted" then
      return { status = "pending" }
    end
  end

  local time = require("internal.time")
  local confirmed = pcall(atgrp.confirm, input.group, time.to_iso8601(time.now()))
  if not confirmed then
    return failure("ConfirmFailed", "Your PDS didn't save the confirmation.")
  end

  provisioner(ctx, "POST", "/v1/groups/" .. url_encode(input.group) .. "/check", nil, input.idempotencyKey)
  return { status = "confirmed" }
end
