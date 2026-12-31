-- at.happyproto.group.getAvatar
--
-- A group's avatar, for a customer who is a member of it. The avatar is a
-- blob in the group's meta space, which its host serves only to members, so
-- it is read as the caller through happyview.groups on every call and served
-- inline. Nothing is kept, so a member who leaves stops seeing it at once.

-- @prelude gate, validate, groups

local NO_AVATAR = "That group has no avatar you can see."
local IMAGE_TYPES = { ["image/png"] = true, ["image/jpeg"] = true, ["image/gif"] = true, ["image/webp"] = true, ["image/avif"] = true }
local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

local function base64(s)
  local out = {}
  for i = 1, #s, 3 do
    local a, b, c = s:byte(i, i + 2)
    local n = a * 65536 + (b or 0) * 256 + (c or 0)
    local function digit(place) local d = math.floor(n / place) % 64 return B64:sub(d + 1, d + 1) end
    out[#out + 1] = digit(262144) .. digit(4096) .. (b and digit(64) or "=") .. (c and digit(1) or "=")
  end
  return table.concat(out)
end

--- The avatar's bytes as `$bytes` wants them: groups.avatar gives text as a
--- string and anything else already as `{["$bytes"] = <base64>}`.
local function encoded(bytes)
  if type(bytes) == "string" then return base64(bytes) end
  if type(bytes) == "table" and type(bytes["$bytes"]) == "string" then return bytes["$bytes"] end
  return nil
end

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end

  local loaded, atgrp = pcall(require, "happyview.groups")
  if not loaded then
    return failure("GroupsUnavailable", groups.ERRORS.GroupsUnavailable)
  end
  local checked, member = pcall(atgrp.is_member, input.did, ctx.caller_did)
  if not checked or member ~= true then return failure("NotFound", NO_AVATAR) end

  local fetched, avatar = pcall(atgrp.avatar, input.did)
  if not fetched or type(avatar) ~= "table" or not IMAGE_TYPES[avatar.mime_type] then
    return failure("NotFound", NO_AVATAR)
  end
  local bytes = encoded(avatar.bytes)
  if not bytes then return failure("NotFound", NO_AVATAR) end
  return { ["$bytes"] = bytes, mimeType = avatar.mime_type }
end
