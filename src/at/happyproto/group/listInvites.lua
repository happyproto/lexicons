-- at.happyproto.group.listInvites
--
-- What's waiting on the caller from groups HappyProto knows: invites in their
-- own inbox, read live through happyview.groups, and memberships they hold in
-- connected groups but haven't confirmed.

-- @prelude gate, urlencode, provisioner, groups

local MAX_INVITES = 20

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  local loaded, atgrp = pcall(require, "happyview.groups")
  local inbox = {}
  if loaded then
    local read, invites = pcall(atgrp.invites)
    if read and type(invites) == "table" then inbox = invites end
  end
  local time = require("internal.time")
  local now = time.to_iso8601(time.now())

  local live, dids, asked = {}, {}, {}
  for _, invite in ipairs(inbox) do
    local fresh = type(invite) == "table" and type(invite.group) == "string" and type(invite.uri) == "string"
      and (type(invite.expires_at) ~= "string" or invite.expires_at > now)
    if fresh and #live < MAX_INVITES then
      live[#live + 1] = invite
      if not asked[invite.group] then
        asked[invite.group] = true
        dids[#dids + 1] = url_encode(invite.group)
      end
    end
  end

  local path = "/v1/groups"
  if #dids > 0 then path = path .. "?dids=" .. table.concat(dids, ",") end
  local status, body = provisioner(ctx, "GET", path)
  if status ~= 200 or type(body) ~= "table" or type(body.groups) ~= "table" then
    return groups.failure(status, body)
  end
  local statuses = type(body.statuses) == "table" and body.statuses or {}
  local function opt(v) return type(v) == "string" and v or nil end

  local out, mine = {}, {}
  for _, g in ipairs(body.groups) do
    mine[g.did] = true
    if g.confirmed == false and (g.status == "connected" or g.status == "unreachable") then
      out[#out + 1] = {
        kind = "confirm",
        group = g.did,
        handle = opt(g.handle),
        displayName = opt(g.name),
        status = g.status,
      }
    end
  end

  for _, invite in ipairs(live) do
    local known = opt(statuses[invite.group])
    if known and not mine[invite.group] then
      local item = {
        kind = "invite",
        group = invite.group,
        uri = invite.uri,
        createdAt = opt(invite.created_at),
        expiresAt = opt(invite.expires_at),
        message = opt(invite.message),
        status = known,
      }
      local ok, card = pcall(atgrp.group, invite.group)
      if ok and type(card) == "table" then item.displayName = opt(card.display_name) end
      local resolved, who = pcall(atgrp.resolve, invite.group)
      if resolved and type(who) == "table" then item.handle = opt(who.handle) end
      out[#out + 1] = item
    end
  end
  return { invites = json.to_array(out) }
end
