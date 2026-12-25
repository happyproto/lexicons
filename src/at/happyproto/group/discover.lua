-- at.happyproto.group.discover
--
-- The groups the caller is a member of, as their own PDS lists them and each
-- group's host confirms, read live through happyview.groups. Each comes with
-- its card and, for a group HappyProto knows, how far it is connected.

-- @prelude gate, urlencode, provisioner, groups

local MAX_GROUPS = 50

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  local loaded, atgrp = pcall(require, "happyview.groups")
  if not loaded then
    return failure("GroupsUnavailable", groups.ERRORS.GroupsUnavailable)
  end
  local listed, cards = pcall(atgrp.list_groups)
  if not listed or type(cards) ~= "table" then
    return failure("DiscoveryFailed", "Your PDS didn't list your groups.")
  end

  local found, dids = {}, {}
  for _, card in ipairs(cards) do
    if #found == MAX_GROUPS then break end
    if type(card) == "table" and type(card.did) == "string" then
      found[#found + 1] = card
      dids[#dids + 1] = url_encode(card.did)
    end
  end
  if #found == 0 then return { groups = json.to_array({}) } end

  local status, body = provisioner(ctx, "GET", "/v1/groups?dids=" .. table.concat(dids, ","))
  if status ~= 200 or type(body) ~= "table" then
    return groups.failure(status, body)
  end
  local statuses = type(body.statuses) == "table" and body.statuses or {}
  local handles = {}
  for _, g in ipairs(type(body.groups) == "table" and body.groups or {}) do
    if type(g.did) == "string" and type(g.handle) == "string" then handles[g.did] = g.handle end
  end

  local function opt(v) return type(v) == "string" and v or nil end
  local out = {}
  for _, card in ipairs(found) do
    local handle = handles[card.did]
    if handle == nil and card.unreachable ~= true then
      local ok, who = pcall(atgrp.resolve, card.did)
      if ok and type(who) == "table" then handle = opt(who.handle) end
    end
    out[#out + 1] = {
      did = card.did,
      handle = handle,
      displayName = opt(card.display_name),
      description = opt(card.description),
      avatar = type(card.avatar) == "table" and card.avatar or nil,
      unreachable = card.unreachable == true or nil,
      status = opt(statuses[card.did]),
    }
  end
  return { groups = json.to_array(out) }
end
