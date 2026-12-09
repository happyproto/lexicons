-- at.happyproto.internal.getSpaceTokens
--
-- A short-lived token minted as HappyProto's own account (HAPPYPROTO_DID),
-- for the provisioner, which reads connected groups' member lists as that
-- account (HAP-694, orgs plan ch. 4.8). The account's OAuth session is held
-- here, as a linked repo, so it has one refresher; the provisioner never
-- holds it.
--
-- Two kinds, one per call:
--   space     -> com.atproto.space.getDelegationToken, for a group's
--                org.atgrp.members space, which the provisioner exchanges at
--                the group's host (authorizeSpaceSync).
--   aud + lxm -> com.atproto.server.getServiceAuth, for the provisioner's own
--                calls at a group's host as the account, which are only
--                org.atgrp.requestJoin and org.atgrp.leaveGroup.
--
-- Only the provisioner may call it, admitted exactly as getOwnerContacts
-- admits it: a service-auth token signed as PROVISIONER_DID, accepted only
-- through a `specific` service entry listing this method, then
-- gate_provisioner. The grant's scopes bound what the PDS will mint as well;
-- the checks here keep the method to what the provisioner needs even if the
-- grant is wider.
--
-- A session that can't be refreshed answers NeedsReauth, distinct from every
-- other failure, so the provisioner can say exactly what needs doing. HAP-692
-- alerts on the same state. Nothing here logs a token.

-- @prelude gate, validate

local linked_repos = require("happyview.linked_repos")
local log = require("internal.logging")

local MEMBERS_TYPE = "org.atgrp.members"

-- The methods a service-auth token may be bound to.
local ALLOWED_LXM = {
  ["org.atgrp.requestJoin"] = true,
  ["org.atgrp.leaveGroup"] = true,
}

local SKEY = "^[%w%.%_:~%-]+$"

--- Whether `s` addresses an org.atgrp.members space, in any of the forms
--- space references have taken: `at:space/<did>/<type>/<skey>` (the current
--- spec), `at://<did>/space/<type>/<skey>` and `ats://<did>/<type>/<skey>`.
local function is_members_space(s)
  if type(s) ~= "string" or #s > 2048 then return false end
  local did, kind, skey = s:match("^at:space/([^/]+)/([^/]+)/([^/]+)$")
  if not did then did, kind, skey = s:match("^at://([^/]+)/space/([^/]+)/([^/]+)$") end
  if not did then did, kind, skey = s:match("^ats://([^/]+)/([^/]+)/([^/]+)$") end
  return is_did(did) and kind == MEMBERS_TYPE and skey:match(SKEY) ~= nil
end

--- A DID, optionally with a `#service` fragment.
local function is_audience(s)
  if type(s) ~= "string" then return false end
  local did, fragment = s:match("^([^#]+)#(.*)$")
  if not did then return is_did(s) end
  return is_did(did) and fragment:match("^[%w%._%-]+$") ~= nil
end

local function present(v)
  return v ~= nil and v ~= ""
end

--- The library raises its refusals as text carrying a code:
--- "<label>: Plugin returned error: NEEDS_REAUTH - <message>". Only the code
--- in that position counts: the message is the PDS's or the host's own text
--- and may mention anything.
local function refusal_code(err)
  return err:match("Plugin returned error: ([%u_]+) %- ")
end

local function refusal(err, nsid)
  err = tostring(err)
  local code = refusal_code(err)
  if code == "NEEDS_REAUTH" then
    return failure("NeedsReauth", "HappyProto's linked repo needs authorizing again.")
  end
  if code == "NOT_LINKED" then
    return failure("NotLinked", "HappyProto's account is not a linked repo here.")
  end
  log.warn("could not mint a token as the linked repo", { method = nsid, error = err })
  return failure("Upstream", "The token could not be minted.")
end

function handle(input, ctx)
  local refused = gate_provisioner(ctx)
  if refused then return refused end

  local wants_space = present(input.space)
  local wants_auth = present(input.aud) or present(input.lxm)
  if wants_space == wants_auth then
    return failure("InvalidRequest", "Give either space, or aud and lxm.")
  end

  local nsid, params
  if wants_space then
    if not is_members_space(input.space) then
      return failure("InvalidRequest", "space must be an " .. MEMBERS_TYPE .. " space.")
    end
    nsid, params = "com.atproto.space.getDelegationToken", { space = input.space }
  else
    if not is_audience(input.aud) then
      return failure("InvalidRequest", "aud must be a DID.")
    end
    if type(input.lxm) ~= "string" or not ALLOWED_LXM[input.lxm] then
      return failure("InvalidRequest", "lxm must be org.atgrp.requestJoin or org.atgrp.leaveGroup.")
    end
    nsid, params = "com.atproto.server.getServiceAuth", { aud = input.aud, lxm = input.lxm }
  end

  -- Checked after the input, so a malformed call is told so whatever the
  -- configuration.
  local did = happyproto_did(ctx)
  if not did then
    return failure("NotLinked", "HappyProto's account is not configured.")
  end

  local ok, result = pcall(function()
    return linked_repos.get(did):call(nsid, { params = params })
  end)
  if not ok then return refusal(result, nsid) end
  if type(result) ~= "table" or type(result.token) ~= "string" or result.token == "" then
    log.warn("the PDS answered no token", { method = nsid })
    return failure("Upstream", "The token could not be minted.")
  end
  return { token = result.token }
end
