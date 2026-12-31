-- at.happyproto.group.getAvatar
--
-- A group's avatar, for a customer who is a member of it. The avatar is a
-- blob in the group's meta space, which its host serves only to members, so
-- it is read as the caller through happyview.groups and kept in
-- happyview.blobs by CID. Membership and the card are read live on every
-- call, so a member who leaves stops seeing the avatar at once, cached or
-- not.
--
-- The lexicon declares `output.encoding: "*/*"`: the blob ref this returns
-- hands the host a CID, and the host serves the bytes with the ref's type.

-- @prelude gate, validate, groups

local NO_AVATAR = "That group has no avatar you can see."

local function cid_of(avatar)
  if type(avatar) ~= "table" then return nil end
  local link = type(avatar.ref) == "table" and avatar.ref["$link"] or avatar.cid
  return type(link) == "string" and link ~= "" and link or nil
end

local function raster(mime_type)
  return type(mime_type) == "string" and mime_type:match("^image/[%w.+-]+$") ~= nil
    and not mime_type:match("^image/svg")
end

local function blob_ref(cid, mime_type, size)
  return { ["$type"] = "blob", ref = { ["$link"] = cid }, mimeType = mime_type, size = size }
end

function handle(input, ctx)
  local refused = gate_customer(ctx)
  if refused then return refused end
  if not is_did(input.did) then
    return failure("InvalidRequest", "did must be a group's DID.")
  end

  local loaded, atgrp = pcall(require, "happyview.groups")
  local stores, blobs = pcall(require, "happyview.blobs")
  if not loaded or not stores then
    return failure("GroupsUnavailable", groups.ERRORS.GroupsUnavailable)
  end
  local checked, member = pcall(atgrp.is_member, input.did, ctx.caller_did)
  if not checked or member ~= true then return failure("NotFound", NO_AVATAR) end
  local read, card = pcall(atgrp.group, input.did)
  local cid = read and type(card) == "table" and cid_of(card.avatar) or nil
  if not cid then return failure("NotFound", NO_AVATAR) end

  local held, stat = pcall(blobs.stat, cid)
  if held and type(stat) == "table" and raster(stat.mime_type) then
    return blob_ref(cid, stat.mime_type, stat.size)
  end

  local fetched, avatar = pcall(atgrp.avatar, input.did)
  if not fetched or type(avatar) ~= "table" or avatar.cid ~= cid or not raster(avatar.mime_type) then
    return failure("NotFound", NO_AVATAR)
  end
  local stored, stored_cid = pcall(blobs.put, avatar.bytes, avatar.mime_type)
  if not stored or type(stored_cid) ~= "string" then
    return failure("NotFound", NO_AVATAR)
  end
  return blob_ref(stored_cid, avatar.mime_type, avatar.size)
end
