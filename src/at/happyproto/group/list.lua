-- at.happyproto.group.list
--
-- The caller's groups, and the ones they started connecting, each with
-- their roles and how many projects it holds. With `dids`, the groups the
-- dashboard found on the caller's own PDS, it also says how far each of
-- those is connected.

-- @prelude gate, validate, urlencode, provisioner, groups

local MAX_DIDS = 50

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end

  local path = "/v1/groups"
  if input.dids ~= nil then
    if type(input.dids) ~= "string" then
      return failure("InvalidRequest", "dids must be DIDs separated by commas.")
    end
    local dids = {}
    for did in input.dids:gmatch("[^,]+") do
      if not is_did(did) then
        return failure("InvalidRequest", "dids must be DIDs separated by commas.")
      end
      dids[#dids + 1] = url_encode(did)
    end
    if #dids > MAX_DIDS then
      return failure("InvalidRequest", "Ask about at most " .. MAX_DIDS .. " groups.")
    end
    if #dids > 0 then path = path .. "?dids=" .. table.concat(dids, ",") end
  end

  local status, body = provisioner(ctx, "GET", path)
  if status ~= 200 or type(body) ~= "table" or type(body.groups) ~= "table" then
    return groups.failure(status, body)
  end
  local out = {}
  for _, g in ipairs(body.groups) do
    out[#out + 1] = {
      did = g.did,
      handle = type(g.handle) == "string" and g.handle or nil,
      status = g.status,
      statusReason = type(g.status_reason) == "string" and g.status_reason or nil,
      personal = g.personal == true,
      roles = json.to_array(type(g.roles) == "table" and g.roles or {}),
      projects = tonumber(g.projects) or 0,
    }
  end
  local statuses = {}
  for did, st in pairs(type(body.statuses) == "table" and body.statuses or {}) do
    statuses[#statuses + 1] = { did = did, status = st }
  end
  table.sort(statuses, function(a, b) return a.did < b.did end)
  return { groups = json.to_array(out), statuses = json.to_array(statuses) }
end
