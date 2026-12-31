-- Blocks inlined into scripts by `bun run gen`. NOT deployed: this file lives
-- under src/shared/, and only src/at/** mirrors into lua/.
--
-- Blocks are emitted in the order they appear HERE, not the order a script
-- lists them, because Lua requires a local to be declared before any function
-- closing over it. `authority` implies `validate`; `gate` implies `failure`,
-- `access`, `validate` and `authority`; `clickhouse` implies `json`, `failure`
-- and `urlencode`; `provisioner` implies `json` and `failure`; `billing`
-- implies `json`, `failure` and `provisioner`; `members` implies `json`,
-- `failure`, `provisioner`, `urlencode`, `gate` and the gate's own;
-- `instance` implies `json`; `keys` implies `json`, `failure`, `provisioner`
-- and `instance`; `metrics` implies `json`, `failure`, `provisioner` and
-- `urlencode`; `jobs` implies `failure`; `release` implies
-- `validate`, `json` and `urlencode`; `registry` implies `release`, `authority`,
-- `validate`, `failure`, `json` and `urlencode`; `preferences` implies `json`,
-- `failure`, `provisioner`, `gate`, `access`, `validate` and `authority`.
--
-- `gate` is deliberately separable from `failure`: actor.getProfile needs the
-- failure helper but must NOT be admin-gated. It is the endpoint that tells a
-- caller whether they are a member, so gating it on membership would be
-- circular.
--
-- HappyView v3 contract: a script defines `handle(input, ctx)`, and everything
-- per-request -- the caller, script variables, the job -- arrives in `ctx`.
-- The file body runs once when the script loads, before there is any caller,
-- so nothing here reads `ctx` or `env` at file scope. Every block that needs
-- configuration takes `ctx` and reads `ctx.env` inside the function.
--
-- `require` reaches only HappyView's own modules (`internal.*`) and installed
-- library plugins (`happyview.*`), never a sibling file, so sharing this code
-- is still resolved at build time. And the gate is auth on customer data and
-- on provisioning: hand-kept copies of it are a plausible bypass rather than
-- a smell.

-- @block json
local json = require("internal.json")
-- @endblock

-- @block failure
-- Expected conditions are returned, never raised. Lua's `error()` produces a
-- 500 with the error text in front of the caller -- the wrong status for "you
-- are not signed in", and a way to leak whatever the message interpolated.
local function failure(name, message)
  return { error = name, message = message }
end
-- @endblock

-- @block validate
-- Local input checks, run before anything calls out. Each answers a plain
-- boolean and never raises on a non-string.

-- The pattern lives in a do block: a chunk holding the whole prelude is near
-- Lua's 200 locals.
local is_uuid
do
  local UUID = "^" .. string.rep("%x", 8) .. "%-" .. string.rep("%x", 4) .. "%-"
    .. string.rep("%x", 4) .. "%-" .. string.rep("%x", 4) .. "%-" .. string.rep("%x", 12) .. "$"

  function is_uuid(s)
    return type(s) == "string" and s:match(UUID) ~= nil
  end
end

--- atproto DID syntax: `did:<lowercase method>:<identifier>`, at most 2048
--- characters, and the identifier never ends in `:` or `%`.
local function is_did(s)
  return type(s) == "string"
    and #s <= 2048
    and s:match("^did:%l+:[%w%._:%%%-]*[%w%._%-]$") ~= nil
end

-- The provisioner's slug rule, ported from its slug.rs: 3 to 32 characters of
-- `[a-z0-9-]`, starting with a letter, not ending in a hyphen, no `--`, and
-- not reserved. It never normalises: `Alice` is refused, not lowercased.
--
-- RESERVED is slug.rs's always-reserved list. The provisioner also reserves
-- whatever its own configuration adds, which a script cannot see, so it stays
-- the authority: a slug that passes here can still come back InvalidSlug.
local RESERVED = {
  www = true, api = true, admin = true, app = true, mail = true, status = true,
  docs = true, help = true, support = true, billing = true, staff = true,
  happyproto = true, happyview = true, hpy = true, instance = true,
}

--- true, or false and why: "invalid" or "reserved", the same reasons the
--- provisioner's slug check reports.
local function is_slug(s)
  if type(s) ~= "string" or #s < 3 or #s > 32 then return false, "invalid" end
  if not s:match("^[a-z0-9%-]+$") then return false, "invalid" end
  if not s:match("^%l") then return false, "invalid" end
  if s:sub(-1) == "-" then return false, "invalid" end
  if s:find("--", 1, true) then return false, "invalid" end
  if RESERVED[s] then return false, "reserved" end
  return true
end
-- @endblock

-- @block access
-- Access levels that admit. An allowlist, so a level the spaces library adds
-- later, or a value it was never meant to return, refuses rather than admits.
-- Its own block so actor.getProfile can report exactly what the gate would
-- decide without taking the gate.
local MEMBER_ACCESS = { read = true, read_self = true, write = true }
-- @endblock

-- @block authority
-- HappyProto's two spaces: type at.happyproto.admin or at.happyproto.customers.
--
-- Where each one lives is server-side configuration, never the client's word,
-- because that is what makes a membership check mean anything: matching on
-- the space TYPE would admit everyone, since any user can create a space of
-- any type and is a member of their own. The uri comes from a script variable
-- (`SPACE_VARIABLES`), or is derived from HAPPYPROTO_DID when that is unset.

local ADMIN_SPACE_TYPE = "at.happyproto.admin"
local CUSTOMERS_SPACE_TYPE = "at.happyproto.customers"

--- HAPPYPROTO_DID, or nil when it is unset, empty or not a DID. Callers fail
--- closed on nil: with no authority, nobody is a member of anything.
---
--- It must be HappyProto's own ACCOUNT, never the instance's own service DID.
--- On an instance that publishes a service identity, HappyView anchors every
--- new space under that DID whoever creates it, so with HAPPYPROTO_DID set to
--- it, any signed-in user could create at.happyproto.admin/main first, be
--- its creator, and so be staff.
local function happyproto_did(ctx)
  local did = (ctx.env or {}).HAPPYPROTO_DID
  if is_did(did) then return did end
  return nil
end

--- The script variable naming each space's uri.
local SPACE_VARIABLES = {
  [ADMIN_SPACE_TYPE] = "HAPPYPROTO_ADMIN_SPACE",
  [CUSTOMERS_SPACE_TYPE] = "HAPPYPROTO_CUSTOMERS_SPACE",
}

--- Whether `uri` addresses a space of `space_type`:
--- `at://<did>/space/<space_type>/<skey>`.
local function is_space_of_type(uri, space_type)
  local did, kind, skey = uri:match("^at://([^/]+)/space/([^/]+)/([^/]+)$")
  return is_did(did) and kind == space_type and skey ~= nil
end

--- The uri of one of HappyProto's spaces, or nil when none is configured.
---
--- HappyView gives each space it creates a DID of its own, so a space's uri
--- names that DID and is read from its script variable (`SPACE_VARIABLES`).
--- An instance whose spaces still sit on HAPPYPROTO_DID's own account, as
--- spaces created before space DIDs did, needs no variable: unset, the uri is
--- `at://<HAPPYPROTO_DID>/space/<space_type>/main`. A variable that is set but
--- does not address a space of this type configures nothing, rather than
--- falling back, so a typo fails closed.
local function happyproto_space(ctx, space_type)
  local configured = (ctx.env or {})[SPACE_VARIABLES[space_type] or ""]
  if type(configured) == "string" and configured ~= "" then
    if is_space_of_type(configured, space_type) then return configured end
    return nil
  end
  local did = happyproto_did(ctx)
  if not did then return nil end
  return "at://" .. did .. "/space/" .. space_type .. "/main"
end
-- @endblock

-- @block signup
-- Open signup (HAP-509): with the HAPPYPROTO_SIGNUP script variable set to
-- "open", the customer gate admits any signed-in caller, not only members of
-- the customers space. Anything else, or unset, keeps it to members. The
-- provisioner has its own switch (SIGNUP_ENABLED) for the signups it records,
-- and the two are flipped together.

--- Whether signup is open. Exactly "open": a typo keeps it closed.
local function signup_open(ctx)
  return (ctx.env or {}).HAPPYPROTO_SIGNUP == "open"
end
-- @endblock

-- @block gate
local spaces = require("happyview.spaces")

--- nil when the caller may proceed, else a failure table. Fails closed: a
--- missing caller, no space configured (see `happyproto_space`), a space that
--- cannot be read, and no access all refuse.
local function gate_member(ctx, space_type, who)
  if not ctx.caller_did or ctx.caller_did == "" then
    return failure("AuthRequired", "This endpoint requires an authenticated caller.")
  end
  local uri = happyproto_space(ctx, space_type)
  if not uri then
    -- Fail closed: with no authority configured, nobody is a member.
    return failure("Forbidden", "No " .. who .. " space is configured.")
  end
  -- pcall: a spaces call RAISES when the spaces feature is off or the uri is
  -- malformed, and a raise inside the gate is a 500 that locks everyone out.
  -- Fail closed and legibly instead.
  local ok, access = pcall(function()
    return spaces.get(uri):access(ctx.caller_did)
  end)
  if not ok then
    return failure("Forbidden", "The " .. who .. " space is unavailable.")
  end
  if not MEMBER_ACCESS[access] then
    return failure("Forbidden", (who:gsub("^%l", string.upper)) .. "s only.")
  end
  return nil
end

--- Staff: membership of HappyProto's admin space.
local function gate_admin(ctx)
  return gate_member(ctx, ADMIN_SPACE_TYPE, "admin")
end

--- Whether the caller is a member of HappyProto's customers space, whatever
--- signup says: false for anyone else, and when the space can't be read.
local function in_customers_space(ctx)
  return gate_member(ctx, CUSTOMERS_SPACE_TYPE, "customer") == nil
end

--- Customers: membership of HappyProto's customers space, or, while signup
--- is open, any signed-in caller. Suspension isn't checked here: the
--- provisioner refuses a suspended account's every change, and reads must
--- not depend on it being up.
local function gate_customer(ctx)
  if signup_open(ctx) then
    if not ctx.caller_did or ctx.caller_did == "" then
      return failure("AuthRequired", "This endpoint requires an authenticated caller.")
    end
    -- Fail closed as the membership check does: with no authority
    -- configured, nobody is a customer, open or not.
    if not happyproto_did(ctx) then
      return failure("Forbidden", "No customer space is configured.")
    end
    return nil
  end
  return gate_member(ctx, CUSTOMERS_SPACE_TYPE, "customer")
end

--- HappyProto itself: the caller is exactly HAPPYPROTO_DID. For the one
--- endpoint that must work before the admin space exists, so it cannot ask
--- the admin space. Everyone else, a signed-out caller, and an unset or
--- malformed HAPPYPROTO_DID are all Forbidden.
local function gate_owner(ctx)
  local did = happyproto_did(ctx)
  if not did or ctx.caller_did ~= did then
    return failure("Forbidden", "Only HappyProto's own account can do this.")
  end
  return nil
end

--- The provisioner: the caller is exactly PROVISIONER_DID, the identity it
--- signs service-auth tokens as (HAP-463). For `at.happyproto.internal.*`,
--- which HappyView reaches only through a `specific` service entry listing
--- them. Everyone else, a signed-out caller, and an unset or malformed
--- PROVISIONER_DID are all Forbidden, so the endpoints are inert until the
--- variable is set. HAPPYPROTO_DID is refused even if the variable names it:
--- HappyProto's account signs in to the dashboard and must not reach these.
local function gate_provisioner(ctx)
  local did = (ctx.env or {}).PROVISIONER_DID
  if not is_did(did) or ctx.caller_did ~= did or did == happyproto_did(ctx) then
    return failure("Forbidden", "Only the provisioner can do this.")
  end
  return nil
end
-- @endblock

-- @block urlencode
--- Percent-encode a value for a URL query string or path segment: everything
--- but RFC 3986's unreserved characters. A DID goes through this too: a
--- did:web can carry `%` (an encoded port) and `#`, and sent raw the first
--- would be decoded into a different DID and the second would end the URL.
local function url_encode(s)
  return (tostring(s):gsub("[^%w%-%_%.%~]", function(c)
    return string.format("%%%02X", string.byte(c))
  end))
end
-- @endblock

-- @block clickhouse
local http = require("happyview.http")

local CLICKHOUSE_VARS = {
  "HAPPYPROTO_CLICKHOUSE_URL",
  "HAPPYPROTO_CLICKHOUSE_USER",
  "HAPPYPROTO_CLICKHOUSE_PASSWORD",
  "HAPPYPROTO_CLICKHOUSE_DB",
}

-- Lua drops nil values from table constructors, so an unset script variable
-- would silently omit its header and ClickHouse would answer 403
-- "Authentication failed" -- indistinguishable from a wrong password.
-- Name the absent variable instead of guessing later.
local function missing_config(env)
  local absent = {}
  for _, name in ipairs(CLICKHOUSE_VARS) do
    if env[name] == nil or env[name] == "" then
      absent[#absent + 1] = name
    end
  end
  if #absent > 0 then
    return "missing script variable(s): " .. table.concat(absent, ", ")
  end
  return nil
end

--- Rows from ClickHouse, or nil and a message. Reads its configuration from
--- ctx.env on every call.
---
--- Credentials travel as headers, never in the URL, so they stay out of any
--- proxy or access log that records query strings.
---
--- Caller values travel as ClickHouse `param_<name>` arguments paired with
--- `{name:Type}` placeholders in the SQL. Interpolating them into the query
--- text would be an injection; there is no second way to pass a value.
local function query(ctx, sql, params)
  local env = ctx.env or {}
  local absent = missing_config(env)
  if absent then
    return nil, absent
  end
  local url = env.HAPPYPROTO_CLICKHOUSE_URL
  if params then
    local parts = {}
    for key, value in pairs(params) do
      parts[#parts + 1] = "param_" .. key .. "=" .. url_encode(value)
    end
    -- Sorted so a given call always produces the same URL, which keeps logs
    -- and any upstream cache key stable.
    table.sort(parts)
    if #parts > 0 then
      url = url .. "?" .. table.concat(parts, "&")
    end
  end
  -- pcall: happyview.http RAISES when no response comes back at all (DNS,
  -- connection, timeout). A status, 4xx and 5xx included, is a result.
  local ok, response = pcall(http.post, url, {
    headers = {
      ["x-clickhouse-user"] = env.HAPPYPROTO_CLICKHOUSE_USER,
      ["x-clickhouse-key"] = env.HAPPYPROTO_CLICKHOUSE_PASSWORD,
      ["x-clickhouse-database"] = env.HAPPYPROTO_CLICKHOUSE_DB,
    },
    body = sql .. "\nFORMAT JSON",
  })
  if not ok then
    return nil, "telemetry store unreachable"
  end
  if response.status ~= 200 then
    -- Carry the upstream body into the error. ClickHouse explains itself
    -- ("Code: 516 ... Authentication failed", "Code: 497 ... Not enough
    -- privileges"), and discarding that turns a one-line diagnosis into
    -- guesswork. Truncated because an upstream can be verbose. Every caller
    -- of query() is staff-only.
    local detail = tostring(response.body or ""):gsub("%s+", " "):sub(1, 300)
    return nil, "telemetry store answered " .. tostring(response.status)
      .. (detail ~= "" and (": " .. detail) or "")
  end
  local decoded, parsed = pcall(json.decode, response.body)
  if not decoded or type(parsed) ~= "table" or type(parsed.data) ~= "table" then
    return nil, "telemetry store returned an unreadable response"
  end
  return parsed.data
end
-- @endblock

-- @block provisioner
local log = require("internal.logging")

--- status, decoded body -- or nil and a message when no reply came back.
---
--- The body is decoded JSON when it parses, the raw text when it does not,
--- and nil when it is empty. Every call carries the bearer token and the
--- caller as X-Actor-Did, because the provisioner authorises the actor, not
--- the token alone. A mutating call passes `idempotency_key`, so a retry gets
--- the original reply back rather than a second tenant or SlugTaken.
---
--- `extra_headers`, when given, are added to the request (the ticket route's
--- caller assertion).
---
--- The transport message is fixed text, safe to show; the cause is logged.
---
--- `caller_did` false sends no X-Actor-Did, for the provisioner's token-only
--- /v1/public routes; left out, it is the caller's, and none refuses. Any
--- other value raises, so no script can act as a DID of its choosing.
local function provisioner(ctx, method, path, body, idempotency_key, extra_headers, caller_did)
  local env = ctx.env or {}
  local base, token = env.PROVISIONER_URL, env.PROVISIONER_TOKEN
  if not base or base == "" or not token or token == "" then
    return nil, "provisioner not configured"
  end
  if caller_did ~= nil and caller_did ~= false then
    error("provisioner: caller_did must be nil or false")
  end
  if caller_did == nil then
    caller_did = ctx.caller_did
    if not caller_did or caller_did == "" then
      return nil, "no caller to act as"
    end
  end
  -- Required here, not at file scope: the chunk is near Lua's 200 locals.
  local send = require("happyview.http")[string.lower(tostring(method))]
  if not send then
    return nil, "unsupported method " .. tostring(method)
  end

  -- The token travels as a header, never in the URL, so it stays out of any
  -- proxy or access log that records request lines.
  local headers = { ["Authorization"] = "Bearer " .. token }
  if caller_did then
    headers["X-Actor-Did"] = caller_did
  end
  if idempotency_key ~= nil then
    headers["Idempotency-Key"] = idempotency_key
  end
  for name, value in pairs(extra_headers or {}) do
    headers[name] = value
  end
  local opts = { headers = headers }
  if body ~= nil then
    headers["Content-Type"] = "application/json"
    opts.body = json.encode(body)
  end

  local ok, response = pcall(send, (base:gsub("/+$", "")) .. path, opts)
  if not ok then
    log.warn("provisioner unreachable", { method = method, path = path, error = tostring(response) })
    return nil, "provisioner unreachable"
  end

  local text = response.body
  if text == nil or text == "" then
    return response.status, nil
  end
  local parsed, decoded = pcall(json.decode, text)
  if not parsed then
    return response.status, text
  end
  return response.status, decoded
end

-- Codes the provisioner chose to say to a caller. Each is passed through with
-- its message; anything else becomes Upstream.
local PASSTHROUGH = {
  Forbidden = true,
  NotFound = true,
  InvalidSlug = true,
  SlugTaken = true,
  NotEntitled = true,
  InstanceLimit = true,
  NoCapacity = true,
  OperationInProgress = true,
  -- Staff suspended the owner's account (HAP-511).
  AccountSuspended = true,
  -- A plan owners may not pick for themselves (SELF_SERVE_PLANS).
  PlanNotOffered = true,
  -- The project belongs to a group (HAP-699): the caller's role there is
  -- short of the action's, the group's roles couldn't be confirmed lately or
  -- now, or the group is disconnected and its projects read-only.
  InsufficientRole = true,
  GroupStale = true,
  GroupUnreachable = true,
  GroupDisconnected = true,
}

-- Provisioner codes that mean something to a caller under another name:
-- code -> { our code, fixed message? }. With no fixed message the
-- provisioner's own passes through; each of those is a literal in the
-- provisioner, never built from internal state.
--
-- IdempotencyKeyInFlight is a retry arriving while the first request with
-- that key still runs: the same "wait and try again" as OperationInProgress.
-- TenantDeleted reads exactly like a missing instance, as getInstance answers
-- one. NotLive is an instance whose creation has not finished. NotNewer is
-- a customer's version change to a release that is not newer than the one
-- the instance runs: HappyView's migrations only go forward.
local REMAP = {
  IdempotencyKeyInFlight = { "OperationInProgress", "This request is already in progress. Try again shortly." },
  UnknownPlan = { "InvalidRequest" },
  InvalidRange = { "InvalidRequest" },
  InvalidVersion = { "InvalidRequest" },
  NoChange = { "InvalidRequest" },
  EmptyUpdate = { "InvalidRequest" },
  IdempotencyKeyReused = { "InvalidRequest" },
  TenantDeleted = { "NotFound", "instance not found" },
  NotLive = { "OperationInProgress", "This instance has not finished setting up yet." },
  NotNewer = { "InvalidRequest" },
}

--- A provisioner reply mapped to a failure table.
---
--- A known code passes through with its message at any error status:
--- NoCapacity arrives as a 503, and it means the same thing as the 4xx codes.
--- A REMAP code becomes its counterpart. Everything else -- an unknown code,
--- a 500, a body that is not the provisioner's error shape, no reply at all
--- (status nil, `decoded` the transport message) -- is Upstream with a fixed
--- message. The raw body is logged and never returned: it can carry internal
--- detail.
local function provisioner_failure(status, decoded)
  local refusal = type(status) == "number" and status >= 400 and type(decoded) == "table"
  local message = refusal and type(decoded.message) == "string" and decoded.message ~= ""
    and decoded.message or "The provisioner refused the request."
  if refusal and PASSTHROUGH[decoded.error] then
    return failure(decoded.error, message)
  end
  local remap = refusal and REMAP[decoded.error]
  if remap then
    return failure(remap[1], remap[2] or message)
  end
  -- The error's code and message, never the whole body: a reply can carry
  -- fields no log should hold.
  local function excerpt(v)
    return type(v) == "string" and v:sub(1, 200) or nil
  end
  log.warn("provisioner request failed", {
    status = status,
    error = type(decoded) == "table" and excerpt(decoded.error) or nil,
    message = type(decoded) == "table" and excerpt(decoded.message) or excerpt(decoded),
  })
  return failure("Upstream", "The provisioner could not complete the request.")
end

--- A live project the caller holds `need` on (`member` for any standing,
--- `deployer`, `billing` or `admin`), as GET /v1/tenants/:id answers it --
--- `{tenant, current_operation, grant, role}` -- and the caller's `role`
--- there, `owner` or `member`; or nil and a failure table. `id` must
--- already be a UUID: it goes into the path. With `include_deleted`, a
--- deleted one comes back too, for deleteInstance's retries.
---
--- Only the caller's own standing counts, never staff's: the provisioner
--- passes staff everywhere, and a staff member must reach only their own
--- projects through the customer endpoints. A project they have no standing
--- on, a deleted one and one that does not exist are the same NotFound, in
--- the provisioner's own words. One they can see but lack the role for is
--- InsufficientRole, naming it.
local function owned_tenant(ctx, id, need, include_deleted)
  local status, body = provisioner(ctx, "GET", "/v1/tenants/" .. id)
  if status ~= 200 or type(body) ~= "table" or type(body.tenant) ~= "table" then
    return nil, provisioner_failure(status, body)
  end
  -- deleted_at is a timestamp string, or JSON null for a live instance.
  local deleted = type(body.tenant.deleted_at) == "string"
  local role = body.role
  if (role ~= "owner" and role ~= "member") or (deleted and not include_deleted) then
    return nil, failure("NotFound", "instance not found")
  end
  if need == "member" or role == "owner" then return body, role end
  local roles = type(body.grant) == "table" and type(body.grant.roles) == "table" and body.grant.roles or {}
  for _, held in ipairs(roles) do
    if held == need then return body, role end
  end
  -- Its team alone may only read it, as the provisioner says.
  if #roles == 0 then return nil, failure("NotFound", "instance not found") end
  return nil, failure("InsufficientRole", "This needs the " .. need .. " role in the project's group.")
end

--- A management ticket for the instance `id` (HAP-472), or nil and a failure
--- table. `id` must already be a UUID. `assertion` is the caller assertion
--- HappyView signed; the provisioner takes the actor from it and checks that
--- they own the instance. It issues a credential rather than changing a
--- tenant, and keeps nothing to replay, so it takes no idempotency key.
local function management_ticket(ctx, id, assertion, max_role)
  local request = nil
  if max_role ~= nil then request = { max_role = max_role } end
  local status, body = provisioner(ctx, "POST", "/v1/tenants/" .. id .. "/management-ticket", request, nil,
    { ["HV-Caller-Assertion"] = assertion })
  if status == 200 and type(body) == "table" and type(body.ticket) == "string" then
    return body
  end
  -- Two refusals only this route gives, each a fixed literal there.
  if type(body) == "table" and (body.error == "UnsupportedRelease" or body.error == "TicketsDisabled") then
    return nil, failure(body.error, type(body.message) == "string" and body.message or "No ticket can be issued.")
  end
  return nil, provisioner_failure(status, body)
end
-- @endblock

-- @block members
-- Project members (HAP-746): someone the customer gate doesn't admit, but who
-- is on an instance's team (one of its HappyView users), may list and open
-- those instances and get a management ticket for them, and nothing else.
-- The provisioner keeps each team as its owner's dashboard last reported it.
-- Replaced by group roles in orgs Phase 1.
--
-- One table, as `billing` is, to stay under Lua's 200 locals.
local members = {}

--- What the caller may do with projects, as getProfile's projectAccess.
members.ACCESS = { full = "full", membersOnly = "membersOnly", none = "none" }

--- The header that tells the provisioner the caller passed members.gate_invited.
members.INVITED_HEADERS = { ["X-Actor-Access"] = "full" }

--- The live instances whose team includes the caller, as GET /v1/tenants
--- answers them, or nil and a failure table.
function members.tenants(ctx)
  local status, body = provisioner(ctx, "GET", "/v1/tenants?member_did=" .. url_encode(ctx.caller_did))
  if status ~= 200 or type(body) ~= "table" or type(body.tenants) ~= "table" then
    return nil, provisioner_failure(status, body)
  end
  return body.tenants
end

--- The caller's members.ACCESS: `full` when the customer gate admits them,
--- `membersOnly` when it doesn't but they're on an instance's team, `none`
--- otherwise. A second value for anything but `full`: the customer gate's
--- refusal, or the failure that kept the teams from being read, in which case
--- the access is nil. Only a caller the gate refuses costs a provisioner call.
function members.access(ctx)
  local refused = gate_customer(ctx)
  if not refused then return members.ACCESS.full end
  if refused.error == "AuthRequired" then return nil, refused end
  local tenants, failed = members.tenants(ctx)
  if not tenants then return nil, failed end
  if #tenants > 0 then return members.ACCESS.membersOnly, refused end
  return members.ACCESS.none, refused
end

--- nil and the caller's members.ACCESS when they may open instances they're
--- on the team of (and their own, with `full`), else a failure table.
function members.gate(ctx)
  local access, refused = members.access(ctx)
  if access == members.ACCESS.full or access == members.ACCESS.membersOnly then return nil, access end
  return refused
end

--- nil when the caller may start something that needs a beta invite (an
--- instance, its trial, a Checkout), else a failure table. A member gets
--- InviteRequired rather than the customer gate's refusal.
function members.gate_invited(ctx)
  local access, refused = members.access(ctx)
  if access == members.ACCESS.full then return nil end
  if access == members.ACCESS.membersOnly then
    return failure("InviteRequired", "Creating projects needs a beta invite.")
  end
  return refused
end

--- A live instance whose team the caller is on, or, with `full` access, one
--- they own or whose group they're in, as GET /v1/tenants/:id answers it, or nil and a failure table:
--- `owned_tenant` for the reads a member may make. The second value is the
--- caller's role, `owner` or `member`. Staff are answered for any instance,
--- so the role is checked here: anything else is NotFound, like an instance
--- that doesn't exist.
function members.tenant(ctx, id, access)
  local body, role = owned_tenant(ctx, id, "member")
  if not body then return nil, role end
  if access == members.ACCESS.full then return body, role end
  -- Without a customer's access, only the projects whose team they're on.
  local roles = type(body.grant) == "table" and body.grant.roles
  if role ~= "member" or (type(roles) == "table" and #roles > 0) then
    return nil, failure("NotFound", "instance not found")
  end
  return body, role
end

--- `instance` with the caller's standing on its project: `role` (`owner` or
--- `member`), the caller's roles in its group, and, for a group member, the
--- group or person that owns it.
function members.standing(instance, tenant, grant, role)
  local roles = type(grant) == "table" and type(grant.roles) == "table" and grant.roles or {}
  instance.role = role
  instance.roles = json.to_array(roles)
  -- Its team alone doesn't learn who owns it.
  instance.ownerDid = #roles > 0 and tenant.owner_did or nil
  return instance
end
-- @endblock

-- @block billing
-- The account's subscription, through the provisioner's /v1/billing routes
-- and the billing object on GET /v1/account. The provisioner talks to
-- Stripe. No Stripe secret, customer or subscription id is returned: only
-- the Checkout or Portal URL the caller is sent to, the Checkout Session id
-- it comes back with, and the account's own state.
--
-- One table, not a local per helper: Lua allows 200 locals in a chunk, and
-- a script with every block is near that.
local billing = {}

-- Codes the provisioner's billing checks say to a caller, each with our own
-- fixed message; the provisioner's text is never passed on. Anything else
-- goes to provisioner_failure.
billing.ERRORS = {
  PaymentRequired = "No subscription covers this yet. Start a Checkout first.",
  AlreadySubscribed = "This account already has a subscription.",
  CardRequired = "A trial without a card covers one instance. Add a card for more.",
  BillingHold = "This account is on hold until its card is added or fixed.",
  TrialPoolFull = "Every trial place without a card is taken. Add a card to start now.",
  PlanNeedsCard = "A free trial is on Hobby. Add a card to choose another plan.",
  PlanRequired = "Choose a plan.",
  TrialCapReached = "This project passed the free trial's allowance. Add a card to start it again.",
  CheckoutNotComplete = "Stripe hasn't finished this Checkout yet. Try again shortly.",
  CheckoutExpired = "This Checkout expired. Start another.",
  NoBillingAccount = "This account has no billing account yet. Start a Checkout first.",
  NoSubscription = "This account has no plan running to cancel.",
  PaymentFailed = "The card was declined. Update the card, then retry.",
  PaymentActionRequired = "The bank wants the payment confirmed. Stripe has emailed a link.",
  BillingInProgress = "Another billing change is under way. Try again shortly.",
  CardChanged = "The card changed while it was being charged. Try again.",
  ClosedBetaNotBilling = "Billing for closed-beta accounts hasn't started yet.",
  RecoveryNotAvailable = "There's no failed payment to fix with a new card.",
  CheckoutInProgress = "Another Checkout for this account is under way. Try again shortly.",
  BillingProviderError = "Stripe couldn't complete the request. Try again shortly.",
  RecoveryRefunded = "The account was already up to date, so this payment was refunded.",
  RecoveryPending = "The last payment is still going through. Try again in a minute.",
  RecoveryNeedsSupport = "This account's discount can't move to a new card automatically. Contact support@happyproto.at.",
  BillingUnavailable = "Billing is unavailable right now. Try again later.",
  InvalidCode = "That waitlist code doesn't exist.",
  CodeUsed = "That waitlist code has been used.",
  CodeExpired = "That waitlist code has expired.",
  NotRequired = "This project isn't billed, so it has nothing to subscribe to.",
  TooEarly = "Subscribing opens closer to the closed beta's billing start.",
  TooManyReservations = "Finish or cancel a project awaiting payment before starting another.",
  ProjectNotCreated = "The payment went through, but the project couldn't be created, so it's being refunded. Try again in a few minutes.",
  SubscriptionNotUsable = "The payment went through, but the subscription can't be used. Support will refund it and be in touch.",
  ReservationPaid = "This project was paid for, so it's been created.",
  ProjectBilling = "This account bills each project on its own. Use the project's billing instead.",
  InviteRequired = "Creating projects needs a beta invite.",
  RecoveryInProgress = "This project's card update is still open. Finish or close it first.",
}

-- A plan change on a project whose subscription isn't trialing or active
-- answers PaymentRequired with checkout false: its payment needs fixing,
-- not a new subscription.
billing.FIX_PAYMENT = "Fix this project's payment before changing its plan."

--- A refusal mapped to a failure table: a billing.ERRORS code with our
--- message for it, otherwise whatever provisioner_failure makes of it.
function billing.failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and type(decoded.error) == "string" and billing.ERRORS[decoded.error] then
    if decoded.error == "PaymentRequired" and type(decoded.details) == "table"
      and decoded.details.checkout == false then
      return failure("PaymentRequired", billing.FIX_PAYMENT)
    end
    return failure(decoded.error, billing.ERRORS[decoded.error])
  end
  return provisioner_failure(status, decoded)
end

-- Why an account is on hold: its trial ended without a card, payments failed
-- past the retries, the subscription ended, or a closed-beta account reached
-- its billing start without subscribing.
billing.HOLD_REASONS = { trial_paused = true, payment_failed = true, canceled = true, closed_beta_ended = true }

--- A non-empty string, or nil.
function billing.text(v)
  return type(v) == "string" and v ~= "" and v or nil
end

--- An RFC 3339 timestamp string, or nil.
function billing.time(v)
  if type(v) ~= "string" then return nil end
  local rest = v:match("^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d(.*)$")
  if not rest then return nil end
  rest = rest:gsub("^%.%d+", "", 1)
  if rest == "Z" or rest:match("^[+-]%d%d:%d%d$") then return v end
  return nil
end

-- Stripe's hosted pages: Checkout, the Portal and invoices. Under Managed
-- Payments the invoice page is still on invoice.stripe.com (seen Nov 27).
-- HAPPYPROTO_BILLING_URL_HOSTS (comma-separated)
-- replaces the list, for a custom Checkout or Portal domain.
billing.HOSTS = "checkout.stripe.com,billing.stripe.com,invoice.stripe.com"

--- The URL the provisioner made for a Checkout or a Portal session, or nil
--- unless it is https on one of the allowed hosts. The dashboard navigates
--- to it.
function billing.url(ctx, v)
  -- A backslash anywhere is refused: browsers read it as a slash, which can
  -- move where the host ends. The host is then only letters, digits, hyphens
  -- and dots, ending at the first slash: no user, password or port.
  if type(v) ~= "string" or v:find("\\", 1, true) then return nil end
  local host = v:match("^https://([%w%-%.]+)/")
  if not host then return nil end
  local env = ctx.env or {}
  local hosts = env.HAPPYPROTO_BILLING_URL_HOSTS
  local list = type(hosts) == "string" and hosts ~= "" and hosts or billing.HOSTS
  for allowed in list:gmatch("[^,%s]+") do
    -- Exactly as listed: the dashboard compares the same way.
    if host == allowed then return v end
  end
  return nil
end

--- The customer `billing`: `{status, exempt, hasPaymentMethod,
--- cancelAtPeriodEnd, plans, trialEndsAt?, billingStartsAt?,
--- currentPeriodEnd?, discountStage?, creditCode?, hold?}`, or nil when the
--- provisioner sent none (billing off, or not billing this account). Each
--- field is listed explicitly, so a field the provisioner adds later is never
--- passed along by accident.
function billing.public(b, ctx)
  if type(b) ~= "table" then
    return nil
  end
  -- Per-project billing: whether the owner's next project gets the free
  -- trial. Set once and never cleared; absent when the provisioner doesn't say.
  local trial_available = nil
  if type(b.trial_available) == "boolean" then
    trial_available = b.trial_available
  end
  local plans = {}
  local listed = b.plans_on_subscription
  if type(listed) == "table" then
    for _, p in ipairs(listed) do
      -- The JSON bridge may hand a whole number over as a float.
      local q = type(p) == "table" and math.tointeger(p.quantity)
      if type(p) == "table" and type(p.plan) == "string" and q and q >= 0 then
        plans[#plans + 1] = { plan = p.plan, quantity = q }
      end
    end
  end
  -- A hold stops the account's instances: its trial ended without a card,
  -- payments failed past the retries, or the subscription was cancelled.
  local hold = nil
  local h = b.hold
  if type(h) == "table" and billing.HOLD_REASONS[h.reason] then
    hold = { reason = h.reason, at = billing.time(h.at) }
  end
  -- A payment the bank wants confirmed (3D Secure): the invoice's own page,
  -- on a Stripe host like every other billing URL.
  local action = nil
  local a = b.action_required
  local invoice = type(a) == "table" and billing.url(ctx or {}, a.invoice_url) or nil
  if invoice then
    action = { invoiceUrl = invoice }
  end
  local code = nil
  if type(b.credit_code) == "table" then
    code = { reserved = b.credit_code.reserved == true, applied = b.credit_code.applied == true }
  end
  return {
    status = billing.text(b.status) or "none",
    exempt = b.exempt == true,
    hasPaymentMethod = b.has_payment_method == true,
    cancelAtPeriodEnd = b.cancel_at_period_end == true,
    trialEndsAt = billing.time(b.trial_ends_at),
    billingStartsAt = billing.time(b.billing_starts_at),
    currentPeriodEnd = billing.time(b.current_period_end),
    -- "none" is the provisioner's default: no discount to report.
    discountStage = b.discount_stage ~= "none" and billing.text(b.discount_stage) or nil,
    creditCode = code,
    hold = hold,
    actionRequired = action,
    -- Which beta the account joined in, and when a closed-beta account starts
    -- paying (absent until it's set).
    cohort = (b.cohort == "closed_beta" or b.cohort == "open_beta") and b.cohort or nil,
    closedBetaBillingStarts = billing.time(b.closed_beta_billing_starts),
    -- The card is pinned on the subscription (a Checkout that took a card):
    -- the Portal can't change it, so a failed payment goes to support.
    cardOnSubscription = b.card_on_subscription == true,
    -- A failed payment on a pinned card that a new Checkout can recover:
    -- the owner re-enters a card (billing.recover).
    recoveryAvailable = type(b.recovery) == "table" and b.recovery.available == true,
    -- A trial without a card runs every instance at Hobby's resources and limits.
    clamped = b.clamped == true,
    plans = json.to_array(plans),
    -- Per-project billing: each live project's own subscription, and the
    -- projects waiting on their own Checkout. Empty on the account model.
    -- "migrating" reads as the account model until its rules are built.
    billingModel = b.billing_model == "project" and "project" or "account",
    trialAvailable = trial_available,
    projects = billing.projects(b.projects, ctx),
    reservations = billing.reservations(b.reservations, ctx),
  }
end

--- A create waiting on the project's own Checkout (202 from POST
--- /v1/tenants): `{reservation, checkout}`, or nil unless both are whole.
function billing.reserved(body, ctx)
  local r, c = body.reservation, body.checkout
  if type(r) ~= "table" or type(c) ~= "table" then return nil end
  local id = billing.id(r.id)
  local url = billing.url(ctx, c.url)
  local session = type(c.session_id) == "string" and c.session_id:match("^cs_[%w_]+$") and c.session_id or nil
  if not id or not url or not session or not billing.text(r.slug) or not billing.text(r.plan) then
    return nil
  end
  return {
    reservation = { id = id, slug = r.slug, plan = r.plan, expiresAt = billing.time(r.expires_at) },
    checkout = { url = url, sessionId = session, expiresAt = billing.time(c.expires_at) },
  }
end

--- A provisioner id, or nil.
function billing.id(v)
  if type(v) ~= "string" then return nil end
  return v:match("^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$") and v or nil
end

--- A project's hold: `{reason, at?, dataKeptUntil?}`, or nil.
function billing.project_hold(h)
  if type(h) ~= "table" or not billing.HOLD_REASONS[h.reason] then return nil end
  return { reason = h.reason, at = billing.time(h.at), dataKeptUntil = billing.time(h.data_kept_until) }
end

--- Whether `v` is a JSON null: decoded to a sentinel, not nil, and of none
--- of JSON's other types.
function billing.is_null(v)
  local t = type(v)
  return v ~= nil and t ~= "table" and t ~= "string" and t ~= "number" and t ~= "boolean"
end

--- A downgrade waiting for the period end: `{plan, at}`, or nil.
function billing.pending_plan(p)
  if type(p) ~= "table" then return nil end
  local plan, at = billing.text(p.plan), billing.time(p.at)
  return plan and at and { plan = plan, at = at } or nil
end

--- Each live project's own subscription: `{id, slug, status,
--- cancelAtPeriodEnd, recoveryAvailable, replaceCardAvailable, comped,
--- discounted, plan?, trialEndsAt?, currentPeriodEnd?, pendingPlan?,
--- actionRequired?, hold?,
--- unsubscribedAt?}`. A project with no subscription has status "none".
function billing.projects(list, ctx)
  local out = {}
  if type(list) ~= "table" then return json.to_array(out) end
  for _, p in ipairs(list) do
    local id = type(p) == "table" and billing.id(p.tenant_id) or nil
    if id and billing.text(p.slug) then
      local a = p.action_required
      local invoice = type(a) == "table" and billing.url(ctx or {}, a.invoice_url) or nil
      out[#out + 1] = {
        id = id,
        slug = p.slug,
        status = billing.text(p.status) or "none",
        plan = billing.text(p.plan),
        trialEndsAt = billing.time(p.trial_ends_at),
        currentPeriodEnd = billing.time(p.current_period_end),
        cancelAtPeriodEnd = p.cancel_at_period_end == true,
        pendingPlan = billing.pending_plan(p.pending_plan),
        actionRequired = invoice and { invoiceUrl = invoice } or nil,
        recoveryAvailable = type(p.recovery) == "table" and p.recovery.available == true,
        replaceCardAvailable = type(p.replace_card) == "table" and p.replace_card.available == true,
        hold = billing.project_hold(p.hold),
        unsubscribedAt = billing.time(p.unsubscribed_at),
        comped = p.comped == true,
        discounted = p.discounted == true,
      }
    end
  end
  return json.to_array(out)
end

--- Projects waiting on their own Checkout: `{id, slug, plan, expiresAt,
--- closing, checkoutUrl?}`. A closing one's Checkout no longer takes payment.
function billing.reservations(list, ctx)
  local out = {}
  if type(list) ~= "table" then return json.to_array(out) end
  for _, r in ipairs(list) do
    local id = type(r) == "table" and billing.id(r.id) or nil
    local expires = id and billing.time(r.expires_at) or nil
    if expires and billing.text(r.slug) and billing.text(r.plan) then
      local closing = r.closing == true
      out[#out + 1] = {
        id = id,
        slug = r.slug,
        plan = r.plan,
        expiresAt = expires,
        closing = closing,
        checkoutUrl = not closing and billing.url(ctx or {}, r.checkout_url) or nil,
      }
    end
  end
  return json.to_array(out)
end
-- @endblock

-- @block groups
-- Groups that own projects (HAP-650), through the provisioner's /v1/groups
-- routes. The provisioner passes staff for any group, so a group's card is
-- shown only to its members and to whoever started connecting it.
--
-- One table, as `billing` is, to stay under Lua's 200 locals.
local groups = {}

-- Codes the group routes say to a caller, each with our own fixed message.
-- Anything else goes to provisioner_failure.
groups.ERRORS = {
  GroupNotFound = "That isn't a group, or its host doesn't say where it lives.",
  GroupsUnavailable = "Groups are unavailable right now. Try again later.",
  InvalidGroup = "That isn't a group's DID.",
  InvalidHandle = "That handle can't be used for a group.",
  InvalidName = "A group's name is 1 to 64 characters.",
  HandleTaken = "That handle is taken.",
  TooManyGroups = "You've made as many groups as you can today. Try again tomorrow.",
  GroupInProgress = "One of your groups is still being made. Try again in a moment.",
  ConfirmationMismatch = "Type the group's handle to confirm.",
  TermsRequired = "Accept the terms to continue.",
  TermsOutdated = "The terms have changed. Accept the new ones to continue.",
}

--- A refusal mapped to a failure table: a groups.ERRORS code with our own
--- message, else whatever provisioner_failure makes of it.
function groups.failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and type(decoded.error) == "string" and groups.ERRORS[decoded.error] then
    return failure(decoded.error, groups.ERRORS[decoded.error])
  end
  return provisioner_failure(status, decoded)
end

--- The terms acceptance a grant or create carries, in the provisioner's
--- shape, or nil and a failure table.
function groups.terms(t)
  if type(t) ~= "table" or type(t.termsVersion) ~= "string" or type(t.textVersion) ~= "string"
    or type(t.text) ~= "string" then
    return nil, failure("InvalidRequest", "terms needs termsVersion, textVersion and text.")
  end
  return { terms_version = t.termsVersion, text_version = t.textVersion, text = t.text }
end

--- How far connecting a group got, from a grant, a check or a create.
function groups.connection(b)
  return {
    status = b.status,
    serviceDid = type(b.service_did) == "string" and b.service_did or nil,
    roles = type(b.roles) == "table" and json.to_array(b.roles) or nil,
    fix = type(b.fix) == "string" and b.fix or nil,
    warnings = type(b.warnings) == "table" and json.to_array(b.warnings) or nil,
    missingRoles = type(b.missing_roles) == "table" and json.to_array(b.missing_roles) or nil,
    joinPolicy = type(b.join_policy) == "string" and b.join_policy or nil,
    did = type(b.did) == "string" and b.did or nil,
    handle = type(b.handle) == "string" and b.handle or nil,
  }
end

--- The group `did` as GET /v1/groups/:did answers it, when the caller is in
--- it or started connecting it, or nil and a failure table. `did` must
--- already be a DID: it goes into the path, percent-encoded.
function groups.visible(ctx, did)
  local status, body = provisioner(ctx, "GET", "/v1/groups/" .. url_encode(did))
  if status ~= 200 or type(body) ~= "table" then
    return nil, groups.failure(status, body)
  end
  if body.member ~= true and body.asked ~= true then
    return nil, failure("NotFound", "group not found")
  end
  return body
end

--- Whether the caller is an admin of the group `body` (as groups.visible
--- answers it).
function groups.has(body, wanted)
  for _, role in ipairs(type(body.roles) == "table" and body.roles or {}) do
    if role == wanted then return true end
  end
  return false
end

function groups.admin(body)
  return groups.has(body, "admin")
end
-- @endblock

-- @block preferences
-- The account's preferences space (HAP-463): `at.happyproto.preferences`,
-- key `self`, one per account. The account creates it, through
-- happyview.spaces as the caller, so it is the space's creator and the only
-- DID besides these scripts that reads or writes it. HappyView gives it a
-- did:plc of its own, and its read and write policy defers to HappyProto's
-- managing app (the HAPPYPROTO_APP script variable), so no other app reads it
-- without HappyProto's say. Scripts read it through spaces:read.
--
-- Its records, written only as the owner:
--   at.happyproto.preferences.contact  {email?, pendingEmail?, source, updatedAt}, at self
--   at.happyproto.preferences.notices  {maintenance, updatedAt}, at self
--   at.happyproto.preferences.notification  one per notification, at its id
--   at.happyproto.preferences.notificationState  {seenAt, updatedAt}, at self
-- A contact record without `email` is an owner who removed theirs; with
-- `pendingEmail`, a change waiting for its link. No record yet means sign-in
-- has never seeded one. The provisioner keeps only the space's uri and proof
-- of which addresses are the owner's, never an address.
--
-- Everything but the failure mapping hangs off one table, `preferences`: the
-- whole prelude runs as one chunk in its tests, and Lua allows a chunk 200
-- locals.

-- The contact-email routes' own codes, passed through with their message.
-- Anything else goes to provisioner_failure.
local CONTACT_ERRORS = {
  InvalidEmail = true,
  TooManyLinks = true,
  InvalidLink = true,
  ExpiredLink = true,
  EmailFailed = true,
  EmailNotConfigured = true,
}

--- A contact-email route's refusal as a failure table.
local function contact_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and CONTACT_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The provisioner refused the request."
    return failure(decoded.error, message)
  end
  return provisioner_failure(status, decoded)
end

local preferences = {
  TYPE = "at.happyproto.preferences",
  SKEY = "self",
  CONTACT = "at.happyproto.preferences.contact",
  NOTICES = "at.happyproto.preferences.notices",
  RKEY = "self",
  -- preferences.space's reason while contact email is switched off.
  OFF = "contact email is not switched on",
  NOTIFICATION = "at.happyproto.preferences.notification",
  NOTIFICATION_STATE = "at.happyproto.preferences.notificationState",
  -- How many notifications the space keeps, and for how long.
  KEEP = 100,
  KEEP_DAYS = 90,
}

--- The caller's PDS address and whether the PDS says it is confirmed, or
--- nil, read through their own session with happyview.account's email()
--- (behind HappyView's caller:email capability). `require` raises when the
--- library isn't installed, and `email` raises on any failure, so both run
--- under pcall and any failure reads as "no address". Never logs it.
function preferences.pds_email()
  local ok, address = pcall(function() return require("happyview.account").email() end)
  if not ok then
    log.info("could not read the caller's PDS email", { error = tostring(address) })
    return nil, nil
  end
  if type(address) ~= "table" then
    return nil, nil
  end
  local email = address.email
  if type(email) ~= "string" or email == "" then
    return nil, nil
  end
  local confirmed = address.email_confirmed
  if type(confirmed) ~= "boolean" then confirmed = nil end
  return email, confirmed
end

--- Enough to refuse garbage before anything is written; the provisioner and
--- the link are the authority.
function preferences.is_email(s)
  return type(s) == "string" and #s <= 254 and not s:find("[%s%c]")
    and s:match("^[^@]+@[^@]+%.[^@]+$") ~= nil
end

--- The same address, whatever its case or surrounding space, compared as the
--- provisioner compares them.
function preferences.same_email(a, b)
  local function normal(s) return (s:lower():gsub("^%s+", ""):gsub("%s+$", "")) end
  return type(a) == "string" and type(b) == "string" and normal(a) == normal(b)
end

--- The managing-app policy, or nil when HAPPYPROTO_APP is not a service
--- identifier. Never a weaker policy in its place: a space created with one
--- would stay open to whatever that policy admits.
function preferences.policy(ctx)
  local app = (ctx.env or {}).HAPPYPROTO_APP
  if type(app) ~= "string" then return nil end
  local did = app:match("^(did:[^#]+)#?[%w_%-]*$")
  if not did or not is_did(did) then return nil end
  return { ["$type"] = "com.atproto.simplespace.defs#managingAppPolicy", managingApp = app }
end

--- Record a just-created space's uri, trying three times. true, or false
--- once all three failed, logged with the uri so staff can record it by
--- hand (infrastructure docs/accounts.md, "A preferences space that was
--- never recorded"): until then nothing can find the space again.
function preferences.record(ctx, uri)
  local status, body
  for _ = 1, 3 do
    status, body = provisioner(ctx, "PUT", "/v1/account/preferences-space",
      { uri = uri }, "preferences-space:" .. uri)
    if status == 200 then return true end
  end
  log.error("a preferences space was created but not recorded", {
    uri = uri,
    status = status,
    error = type(body) == "table" and body.error or nil,
  })
  return false
end

--- The caller's preferences space uri, or nil and why; second, whether this
--- call created it. With `create`, a space that does not exist yet is
--- created and recorded, but only once the provisioner says contact email is
--- on: until then no space is made. Without `create`, nil and no message
--- means there is none. `account`, when given, is the provisioner's
--- `GET /v1/account` reply already read, so it isn't read twice.
function preferences.space(ctx, create, account)
  local status, body = 200, account
  if type(body) ~= "table" then
    status, body = provisioner(ctx, "GET", "/v1/account")
  end
  if status ~= 200 or type(body) ~= "table" then
    return nil, "the account could not be read"
  end
  if type(body.preferences_space) == "string" and body.preferences_space ~= "" then
    return body.preferences_space, false
  end
  if not create then return nil end
  if body.contact_email ~= true then
    return nil, preferences.OFF
  end

  local policy = preferences.policy(ctx)
  if not policy then
    log.warn("HAPPYPROTO_APP is not a service identifier; no preferences space created", {})
    return nil, "preferences are not configured"
  end
  local ok, made = pcall(spaces.create, {
    spaceType = preferences.TYPE,
    skey = preferences.SKEY,
    display_name = "HappyProto preferences",
    description = "Your contact email and notice settings for HappyProto.",
    read_policy = policy,
    write_policy = policy,
  })
  if not ok or type(made) ~= "table" or type(made.uri) ~= "string" then
    -- CONFLICT here is a space that exists but is not recorded: another
    -- sign-in's create won the race and records it, or recording failed
    -- three times and was logged (preferences.record).
    log.warn("could not create the preferences space", { error = tostring(made) })
    return nil, "the preferences space could not be created"
  end
  if not preferences.record(ctx, made.uri) then
    return nil, "the preferences space could not be recorded"
  end
  return made.uri, true
end

--- The owner's record at `collection`/self in the space: the record, false
--- when there is none, or nil and why when the space can't be read.
function preferences.read(ctx, uri, collection)
  local ok, page = pcall(function()
    return spaces.get(uri):records({ collection = collection, limit = 50 })
  end)
  if not ok or type(page) ~= "table" then
    log.warn("could not read the preferences space", { collection = collection, error = tostring(page) })
    return nil, "the preferences space could not be read"
  end
  for _, r in ipairs(page.records or {}) do
    if r.rkey == preferences.RKEY and r.author_did == ctx.caller_did and type(r.record) == "table" then
      return r.record
    end
  end
  return false
end

--- Write the owner's record at `collection`/self, as the owner. true, or nil
--- and why.
function preferences.write(uri, collection, record)
  local clock = require("internal.time")
  record["$type"] = collection
  record.updatedAt = clock.to_iso8601(clock.now())
  local ok, err = pcall(function()
    return spaces.get(uri):put_record({ collection = collection, rkey = preferences.RKEY, record = record })
  end)
  if not ok then
    log.warn("could not write the preferences space", { collection = collection, error = tostring(err) })
    return nil, "the preferences space could not be written"
  end
  return true
end

--- Which of the addresses given (nils skipped) are proven to be the
--- caller's: a table from each address to true or false, or nil and a
--- failure table. The addresses go to the provisioner to hash and are not
--- kept there. The call reads, so its key is fresh each time and a replay can
--- never answer stale.
function preferences.proven(ctx, ...)
  local list = {}
  for i = 1, select("#", ...) do
    local e = select(i, ...)
    if type(e) == "string" then list[#list + 1] = e end
  end
  local out = {}
  if #list == 0 then return out end
  local status, body = provisioner(ctx, "POST", "/v1/account/email-proofs/check",
    { emails = json.to_array(list) }, "read-" .. require("internal.tids").create())
  if status ~= 200 or type(body) ~= "table" or type(body.results) ~= "table" then
    return nil, contact_failure(status, body)
  end
  for i, e in ipairs(list) do
    out[e] = type(body.results[i]) == "table" and body.results[i].verified == true
  end
  return out
end

--- Ask the provisioner to tell `old` that `new` replaced it as the contact
--- email, or, with `new` nil, that it was removed (HAP-528). It mails `old`
--- only when that address was proven to be the caller's, and tells staff
--- when an alert can't go. Tried three times, since nothing calls again once
--- the change is written; the provisioner sends the same change once, so a
--- retry never mails twice. A refusal (4xx) or a refused send isn't retried. Best-effort: the
--- change stands either way. Logs a failure, never an address.
function preferences.alert_change(ctx, old, new)
  local status, body
  for _ = 1, 3 do
    status, body = provisioner(ctx, "POST", "/v1/account/contact-email/changed",
      { old_email = old, new_email = new }, "contact-changed-" .. require("internal.tids").create())
    -- Done, refused (4xx), or a send the provider refused: the provisioner
    -- has already told staff about that one, and a retry would only tell
    -- them again.
    if status == 200 or (type(status) == "number" and status >= 400 and status < 500)
      or (type(body) == "table" and body.error == "EmailFailed") then
      break
    end
  end
  if status ~= 200 then
    log.error("the old contact email was not told about the change", {
      status = status,
      error = type(body) == "table" and body.error or nil,
    })
  end
end

--- Move a proven `pendingEmail` to `email`, and alert the address it
--- replaces. Answers the record as it now stands (unchanged when there was
--- nothing to promote), or nil and why.
function preferences.promote(ctx, uri, record)
  if type(record) ~= "table" or type(record.pendingEmail) ~= "string" then return record end
  local proofs, refused = preferences.proven(ctx, record.pendingEmail)
  if not proofs then return nil, refused end
  if not proofs[record.pendingEmail] then return record end
  local promoted = { email = record.pendingEmail, source = "owner" }
  local written, why = preferences.write(uri, preferences.CONTACT, promoted)
  if not written then return nil, why end
  if preferences.is_email(record.email) and not preferences.same_email(record.email, promoted.email) then
    preferences.alert_change(ctx, record.email, promoted.email)
  end
  return promoted
end

--- A dashboard path, or nil: anything else (another origin, a scheme) is
--- never linked.
function preferences.path(s)
  if type(s) ~= "string" or #s > 512 or s:sub(1, 1) ~= "/" or s:sub(2, 2) == "/"
    or s:find("[%s%c\\]") then
    return nil
  end
  return s
end

--- A notification as the provisioner answers it, as a record copied at
--- `copied_at`: nil when it is malformed.
function preferences.notification_record(n, copied_at)
  if type(n) ~= "table" or type(n.id) ~= "string" or not n.id:match("^[%w%-]+$") or #n.id > 128
    or type(n.kind) ~= "string" or type(n.title) ~= "string" or n.title == ""
    or type(n.created_at) ~= "string" then
    return nil
  end
  local record = {
    ["$type"] = preferences.NOTIFICATION,
    kind = n.kind,
    title = n.title,
    createdAt = n.created_at,
    copiedAt = copied_at,
  }
  if type(n.body) == "string" and n.body ~= "" then record.body = n.body end
  if type(n.project) == "table" and type(n.project.slug) == "string" then
    record.project = { slug = n.project.slug }
    if type(n.project.id) == "string" then record.project.id = n.project.id end
  end
  if is_did(n.group) then record.group = n.group end
  record.link = preferences.path(n.link)
  return record
end

--- When a stored notification reached the space: its copiedAt, or its
--- createdAt for one without.
function preferences.copied_at(r)
  return type(r.copiedAt) == "string" and r.copiedAt or r.createdAt
end

--- A stored notification as the dashboard reads it. `seen_at` is the read
--- state's seenAt, or nil: everything copied by then is read.
function preferences.notification_view(id, r, seen_at)
  local out = {
    id = id,
    kind = type(r.kind) == "string" and r.kind or "unknown",
    title = r.title,
    createdAt = r.createdAt,
    read = type(r.readAt) == "string"
      or (type(seen_at) == "string" and preferences.copied_at(r) <= seen_at),
  }
  if type(r.body) == "string" then out.body = r.body end
  if type(r.project) == "table" and type(r.project.slug) == "string" then
    out.project = { slug = r.project.slug }
    if type(r.project.id) == "string" then out.project.id = r.project.id end
  end
  if is_did(r.group) then out.group = r.group end
  out.link = preferences.path(r.link)
  return out
end

--- The caller's notifications in the space, newest first: a list of
--- `{id, record}` they wrote, or nil and why.
function preferences.stored_notifications(ctx, uri)
  local space = spaces.get(uri)
  local out, cursor = {}, nil
  -- The space keeps at most KEEP, and a read adds at most KEEP more.
  for _ = 1, 3 do
    local ok, page = pcall(function()
      return space:records({ collection = preferences.NOTIFICATION, limit = 100, cursor = cursor })
    end)
    if not ok or type(page) ~= "table" then
      log.warn("could not read notifications", { error = tostring(page) })
      return nil, "the preferences space could not be read"
    end
    for _, r in ipairs(page.records or {}) do
      local rec = r.record
      if r.author_did == ctx.caller_did and type(rec) == "table" and type(rec.title) == "string"
        and type(rec.createdAt) == "string" then
        out[#out + 1] = { id = r.rkey, record = rec }
      end
    end
    cursor = page.cursor
    if type(cursor) ~= "string" or cursor == "" then break end
  end
  table.sort(out, function(a, b)
    if a.record.createdAt ~= b.record.createdAt then return a.record.createdAt > b.record.createdAt end
    return a.id > b.id
  end)
  return out
end

--- Copy `pending` (what /v1/account/notifications/pending answered) into the
--- space, mark it copied there, and drop what is past KEEP or KEEP_DAYS.
--- Answers the stored list as stored_notifications does, or nil and a
--- failure table. One already in the space is never written again, so a
--- copy whose mark was lost can't undo its readAt.
function preferences.sync_notifications(ctx, uri, pending)
  local clock = require("internal.time")
  local copied_at = clock.to_iso8601(clock.now())
  local stored = preferences.stored_notifications(ctx, uri)
  if not stored then return nil, failure("Upstream", "Your notifications could not be read.") end
  local have = {}
  for _, n in ipairs(stored) do have[n.id] = true end

  local copied, added = {}, false
  local space = spaces.get(uri)
  for _, n in ipairs(pending.notifications or {}) do
    local record = preferences.notification_record(n, copied_at)
    if record and have[n.id] then
      copied[#copied + 1] = n.id
    elseif record then
      local ok, err = pcall(function()
        return space:put_record({ collection = preferences.NOTIFICATION, rkey = n.id, record = record })
      end)
      if ok then
        copied[#copied + 1] = n.id
        added = true
      else
        log.warn("could not store a notification", { id = n.id, error = tostring(err) })
      end
    end
  end
  if #copied > 0 then
    local marked = provisioner(ctx, "POST", "/v1/account/notifications/delivered",
      { ids = json.to_array(copied) }, "notifications-" .. require("internal.tids").create())
    if marked ~= 200 then
      log.warn("notifications were stored but not marked copied", { count = #copied, status = marked })
    end
  end
  if added then
    stored = preferences.stored_notifications(ctx, uri)
    if not stored then return nil, failure("Upstream", "Your notifications could not be read.") end
  end

  local oldest = clock.to_iso8601(clock.now() - preferences.KEEP_DAYS * 86400000)
  local kept = {}
  for i, n in ipairs(stored) do
    if i > preferences.KEEP or n.record.createdAt < oldest then
      pcall(function()
        return space:delete_record({ collection = preferences.NOTIFICATION, rkey = n.id })
      end)
    else
      kept[#kept + 1] = n
    end
  end
  return kept
end

--- Sign-in's part (actor.syncAccount): make sure the space exists, and
--- promote a change whose link was opened. The contact record is written
--- from the PDS address only by the sign-in that creates the space, the
--- first time, so nothing written later -- an owner who removed their
--- address, or one who set it from another tab -- is ever overwritten.
--- Best-effort: answers nothing and logs what failed, never the address.
function preferences.sync(ctx, pds_email)
  local uri, created_or_why = preferences.space(ctx, true)
  if not uri then
    log.warn("preferences not synced", { reason = created_or_why })
    return
  end
  if created_or_why == true then
    if preferences.is_email(pds_email) then
      preferences.write(uri, preferences.CONTACT, { email = pds_email, source = "pds" })
    end
    return
  end
  local record, err = preferences.read(ctx, uri, preferences.CONTACT)
  if record == nil then
    log.warn("preferences not synced", { reason = err })
    return
  end
  if record then preferences.promote(ctx, uri, record) end
end
-- @endblock

-- @block instance
-- Provisioner tenants and operations, mapped to the shapes callers see.
-- Every field is listed explicitly, so a field the provisioner adds later is
-- never passed along by accident. Customers never see host_id, image,
-- spec_hash, routed, owner_confirmed_at or the purge timestamps.

-- Operation statuses still under way, and the kinds that change a live
-- tenant. One table, not two locals: the prelude is at Lua's 200-local limit.
local OPS = {
  in_progress = { pending = true, running = true },
  changes = { start = true, stop = true, update = true, upgrade = true },
}

--- `{id, kind, status, step?, error?}`, or nil when there is no operation.
--- Takes either provisioner shape: the tenant list's `current_operation`
--- carries `step`; a full operation carries `steps` and `error_code`.
local function public_operation(op)
  if type(op) ~= "table" or op.id == nil then
    return nil
  end
  local step = op.step
  if type(step) ~= "string" and type(op.steps) == "table" then
    local last = op.steps[#op.steps]
    step = type(last) == "table" and last.name or nil
  end
  local err = op.error
  if type(err) ~= "string" then
    err = op.error_code
  end
  return {
    id = op.id,
    kind = op.kind,
    status = op.status,
    step = type(step) == "string" and step or nil,
    error = type(err) == "string" and err or nil,
  }
end

-- OPS.changes are the operations that change a live tenant. While one is in
-- progress, observed lags desired by design, so the state follows desired rather than reading
-- the gap as a failure; the operation field already shows the progress.

--- The spec's state table, first match wins:
---   create pending/running  -> provisioning
---   destroy pending/running -> deleting
---   start/stop/update/upgrade pending/running -> desired running or stopped
---   observed running and desired running -> running
---   desired stopped -> stopped
---   otherwise -> failed
local function instance_state(t, op)
  local live = type(op) == "table" and OPS.in_progress[op.status]
  if live and op.kind == "create" then return "provisioning" end
  if live and op.kind == "destroy" then return "deleting" end
  if live and OPS.changes[op.kind] then
    if t.desired_state == "running" then return "running" end
    if t.desired_state == "stopped" then return "stopped" end
  end
  if t.observed_state == "running" and t.desired_state == "running" then return "running" end
  if t.desired_state == "stopped" then return "stopped" end
  return "failed"
end

--- A non-empty string, or nil.
local function label_or_nil(v)
  return type(v) == "string" and v ~= "" and v or nil
end

--- The newer release the provisioner offers, `{version, label?, releasedAt}`,
--- or nil when there is none or its shape is not the provisioner's.
local function public_available_version(a)
  if type(a) ~= "table" or type(a.version) ~= "string" or a.version == ""
    or type(a.released_at) ~= "string" then
    return nil
  end
  return { version = a.version, label = label_or_nil(a.label), releasedAt = a.released_at }
end

--- The customer `instance`: `{id, slug, url, plan, version, versionLabel?,
--- availableVersion?, state, createdAt, operation?, servedPlan?,
--- waitingForRoom?, stoppedFor?}`.
---
--- servedPlan is the provisioner's resource_plan_id: the plan whose resources
--- the tenant runs on while it differs from the plan it is billed for (a
--- trial without a card runs at Hobby's). stoppedFor is why the provisioner
--- stopped it, while it is stopped: trialCap (trial_capped_at: a trial
--- without a card passed Hobby's records allowance, trialCapReason saying
--- which), billing (stopped_by_billing) or trialIdle (stopped_by_trial_idle).
--- An owner's own stop isn't reported.
local function public_instance(t, op)
  local served = label_or_nil(t.resource_plan_id)
  local stopped = t.desired_state == "stopped"
  local capped = type(t.trial_capped_at) == "string"
  return {
    id = t.id,
    slug = t.slug,
    url = t.public_url,
    plan = t.plan_id,
    version = t.happyview_version,
    versionLabel = label_or_nil(t.version_label),
    availableVersion = public_available_version(t.available_version),
    state = instance_state(t, op),
    createdAt = t.created_at,
    operation = public_operation(op),
    servedPlan = served ~= t.plan_id and served or nil,
    waitingForRoom = t.clamp_waiting_for_room == true or nil,
    stoppedFor = stopped and (capped and "trialCap"
      or t.stopped_by_billing == true and "billing"
      or t.stopped_by_trial_idle == true and "trialIdle") or nil,
    trialCapReason = stopped and capped and label_or_nil(t.trial_cap_reason) or nil,
  }
end

--- The staff `adminInstance`: the customer shape plus ownership, placement
--- and the raw states the derived one came from.
local function admin_instance(t, op, host_name)
  local out = public_instance(t, op)
  out.ownerDid = t.owner_did
  out.hostId = type(t.host_id) == "string" and t.host_id or nil
  out.hostName = host_name
  out.desiredState = t.desired_state
  out.observedState = t.observed_state
  out.routed = t.routed == true
  out.encryptionStage = type(t.encryption_stage) == "string" and t.encryption_stage or nil
  return out
end
-- @endblock

-- @block deployments
-- Provisioner operations, mapped to the deployments a customer sees. As with
-- instances, every field is listed explicitly. Customers never see host_id,
-- params beyond what changed, a staff member's DID, or an error message the
-- provisioner did not write for them.

-- Error codes whose message was written for the owner, as instance.operation
-- shows them. Any other message can name hosts or internal state.
local OWNER_MESSAGES = { Timeout = true, UpgradeRolledBack = true, NoCapacity = true }

-- An update whose reason is one of these changed only routing or DNS, so the
-- container it ran is the one already running: an event, not a deployment.
local ROUTING_ONLY = { domains = true, primary = true, primary_forced = true }

local function from_to(v)
  if type(v) ~= "table" then return nil end
  local from = type(v.from) == "string" and v.from or nil
  local to = type(v.to) == "string" and v.to or nil
  if not from and not to then return nil end
  return { from = from, to = to }
end

--- Whether `op` (re)started the instance's container rather than only
--- changing how it is reached or stopping it.
local function is_deployment(op)
  if op.kind == "create" or op.kind == "upgrade" or op.kind == "start" then return true end
  if op.kind ~= "update" then return false end
  local reason = type(op.params) == "table" and op.params.reason or nil
  return not ROUTING_ONLY[reason]
end

--- "owner", "system" or "staff": who asked, without naming a staff member.
--- The owner's side is the provisioner's `requested_by_owner` (a group's
--- member, a personal group's person); a provisioner without it names only
--- the owner itself.
local function requester(op, owner_did)
  local by = op.requested_by
  if type(by) == "string" and by:sub(1, 7) == "system:" then return "system" end
  local mine = op.requested_by_owner
  if mine == nil then mine = by == owner_did end
  return mine == true and "owner" or "staff"
end

--- The owner's message for a failed operation, or nil when its code's
--- message was not written for them. `error_message` is "<step>: <text>".
local function owner_message(op)
  if not OWNER_MESSAGES[op.error_code] or type(op.error_message) ~= "string" then return nil end
  return (op.error_message:gsub("^[%w_]+: ", ""))
end

--- The customer `deployment` for a provisioner operation of `owner_did`'s
--- tenant: `{id, kind, isDeployment, change, requestedBy, status, error?,
--- createdAt, startedAt?, finishedAt?}`.
local function public_deployment(op, owner_did)
  local params = type(op.params) == "table" and op.params or {}
  local change = {
    version = from_to(params.version),
    plan = from_to(params.plan),
    reason = type(params.reason) == "string" and params.reason or nil,
  }
  local err
  if type(op.error_code) == "string" then
    err = { code = op.error_code, message = owner_message(op) }
  end
  return {
    id = op.id,
    kind = op.kind,
    isDeployment = is_deployment(op),
    change = change,
    requestedBy = requester(op, owner_did),
    status = op.status,
    error = err,
    createdAt = op.created_at,
    startedAt = type(op.started_at) == "string" and op.started_at or nil,
    finishedAt = type(op.finished_at) == "string" and op.finished_at or nil,
  }
end

--- A step's detail as text: a failed step's is the error string, and a
--- rollback's is `{restored, reason}`, read for its reason.
local function step_detail(detail)
  if type(detail) == "string" then return detail end
  if type(detail) == "table" and type(detail.reason) == "string" then return detail.reason end
  return nil
end

--- An operation's steps, in order, as `{name, status, at, detail?}`. Detail
--- is shown only when the operation's error code is one written for the
--- owner, since otherwise it can name hosts or internal state.
local function public_steps(op)
  local out = {}
  local shown = OWNER_MESSAGES[op.error_code] == true
  for _, step in ipairs(type(op.steps) == "table" and op.steps or {}) do
    if type(step) == "table" and type(step.name) == "string" then
      out[#out + 1] = {
        name = step.name,
        status = step.status,
        at = step.at,
        detail = shown and step_detail(step.detail) or nil,
      }
    end
  end
  return out
end

local LOG_STREAMS = { stdout = true, stderr = true }

--- A page of container logs as the provisioner relays it from the host
--- agent, which has already redacted it: `{lines, cursor?, more,
--- oldestAvailable?, window?}`. Each line keeps `at`, `level`, `stream` and
--- `message`; the per-line journal cursor stays behind, since the page's
--- own cursor is the only one a caller pages with.
local function public_log_page(page)
  local lines = {}
  for _, l in ipairs(type(page.lines) == "table" and page.lines or {}) do
    if type(l) == "table" and type(l.at) == "string" and type(l.message) == "string" then
      lines[#lines + 1] = {
        at = l.at,
        level = type(l.level) == "string" and l.level or nil,
        stream = LOG_STREAMS[l.stream] and l.stream or "stdout",
        message = l.message,
      }
    end
  end
  local window
  if type(page.window) == "table" and type(page.window.since) == "string" then
    window = {
      since = page.window.since,
      ["until"] = type(page.window["until"]) == "string" and page.window["until"] or nil,
    }
  end
  return {
    lines = lines,
    cursor = type(page.cursor) == "string" and page.cursor or nil,
    more = page.more == true,
    oldestAvailable = type(page.oldest_available) == "string" and page.oldest_available or nil,
    window = window,
  }
end
-- @endblock

-- @block jobs
local jobs = require("happyview.jobs")
local log = require("internal.logging")

--- The id of a new `instance.operation` job following the provisioner
--- operation `op`, or nil and a failure table. The job is created as the
--- caller, so only they can read it back with getJob, and it polls the
--- provisioner as them. No `auth`: it never touches their PDS.
---
--- By the time this runs the provisioner has accepted the change, so a
--- failure here leaves an operation nobody is following. The caller gets
--- Upstream and retries with the same idempotencyKey: the provisioner replays
--- its original reply, the same operation comes back, and the retry starts
--- the job this call could not.
---
--- A replayed call always starts a job, so a retry of a call that DID start
--- one gives a second job following the same operation. That is harmless:
--- both read the same operation and end the same way.
local function follow_operation(op)
  if type(op) ~= "table" or type(op.id) ~= "string" then
    log.warn("provisioner reply carried no operation", { operation = op })
    return nil, failure("Upstream", "The provisioner could not complete the request.")
  end
  -- pcall: jobs.create RAISES on a host or database failure.
  local ok, id = pcall(jobs.create, "instance.operation", { operationId = op.id })
  if not ok or type(id) ~= "string" then
    log.warn("could not start the operation job", { operation = op.id, error = tostring(id) })
    return nil, failure("Upstream", "The change was accepted, but its progress cannot be followed. Retry with the same idempotencyKey.")
  end
  return id
end
-- @endblock

-- @block domains
-- A tenant's custom domains, through the provisioner's /domains routes.

-- Codes the provisioner's domain routes chose to say to a caller, passed
-- through with their message. Anything else goes to provisioner_failure.
-- NotAvailable is every domain route while custom domains are switched off,
-- so the dashboard hides its panel rather than showing an error.
local DOMAIN_ERRORS = {
  InvalidHostname = true,
  PlatformHostname = true,
  DomainExists = true,
  DomainLimit = true,
  TooSoon = true,
  DomainIsPrimary = true,
  NotAvailable = true,
  NotVerified = true,
  CertificateNotReady = true,
  VersionTooOld = true,
}

--- A domain route's refusal mapped to a failure table: a DOMAIN_ERRORS code
--- with its message, otherwise whatever provisioner_failure makes of it.
local function domain_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and DOMAIN_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The provisioner refused the request."
    return failure(decoded.error, message)
  end
  return provisioner_failure(status, decoded)
end

local function string_or_nil(v)
  return type(v) == "string" and v or nil
end

--- The customer `domain`. Every field is listed explicitly, so a field the
--- provisioner adds later is never passed along by accident; customers never
--- see the token on its own, only inside the TXT record they publish.
local function public_domain(d)
  local records = {}
  for _, r in ipairs(type(d.records) == "table" and d.records or {}) do
    if type(r) == "table" then
      local alt = nil
      if type(r.alt) == "table" then
        alt = { type = string_or_nil(r.alt.type), value = string_or_nil(r.alt.value) }
      end
      records[#records + 1] = {
        type = string_or_nil(r.type),
        name = string_or_nil(r.name),
        value = string_or_nil(r.value),
        alt = alt,
      }
    end
  end
  -- null until the first check has run.
  local checks = nil
  if type(d.checks) == "table" then
    checks = {
      ownership = string_or_nil(d.checks.ownership),
      pointing = string_or_nil(d.checks.pointing),
      checkedAt = string_or_nil(d.checks.checkedAt),
    }
  end
  return {
    id = d.id,
    hostname = d.hostname,
    state = d.state,
    primary = d.primary == true,
    records = json.to_array(records),
    checks = checks,
    serving = string_or_nil(d.serving),
    lapsesAt = string_or_nil(d.lapsesAt),
    expiresAt = string_or_nil(d.expiresAt),
    createdAt = string_or_nil(d.createdAt),
    verifiedAt = string_or_nil(d.verifiedAt),
  }
end
-- @endblock

-- @block scaler
-- The autoscaler and its host requests, through the provisioner's staff-only
-- /autoscale and /host-requests routes.

-- Codes those routes chose to say to staff, passed through with their
-- message. Anything else goes to provisioner_failure.
local SCALER_ERRORS = {
  NotRetryable = true,
  NotCancellable = true,
  RequestInFlight = true,
  ScalerNotConfigured = true,
  HostRegistered = true,
  ConfirmationMismatch = true,
  DispatchFailed = true,
}

--- A scaler route's refusal mapped to a failure table: a SCALER_ERRORS code
--- with its message, otherwise whatever provisioner_failure makes of it.
local function scaler_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and SCALER_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The provisioner refused the request."
    return failure(decoded.error, message)
  end
  return provisioner_failure(status, decoded)
end

local function text_or_nil(v)
  return type(v) == "string" and v or nil
end

local function number_or_nil(v)
  return type(v) == "number" and v or nil
end

--- `{freeMemoryMb, freeDiskGb, sustainSecs, cooldownSecs}` from the
--- provisioner's thresholds, or nil.
local function scaler_thresholds(t)
  if type(t) ~= "table" then return nil end
  return {
    freeMemoryMb = number_or_nil(t.free_memory_mb),
    freeDiskGb = number_or_nil(t.free_disk_gb),
    sustainSecs = number_or_nil(t.sustain_secs),
    cooldownSecs = number_or_nil(t.cooldown_secs),
  }
end

--- GET or PATCH /v1/autoscale's answer, in camelCase.
local function public_autoscale(a)
  local current = type(a.current) == "table" and a.current or {}
  return {
    enabled = a.enabled == true,
    paused = a.paused == true,
    pausedBy = text_or_nil(a.paused_by),
    pausedAt = text_or_nil(a.paused_at),
    maxHosts = number_or_nil(a.max_hosts),
    hosts = number_or_nil(a.hosts),
    inFlight = number_or_nil(a.in_flight),
    blockedBy = text_or_nil(a.blocked_by),
    costEur = text_or_nil(a.cost_eur),
    thresholds = scaler_thresholds(a.thresholds),
    lowSince = text_or_nil(a.low_since),
    cooldownUntil = text_or_nil(a.cooldown_until),
    current = {
      freeMemoryMb = number_or_nil(current.free_memory_mb),
      freeDiskGb = number_or_nil(current.free_disk_gb),
    },
  }
end

--- A host request, in camelCase. Its timeline comes along only when the
--- provisioner sent one, so the list stays a summary.
local function public_host_request(r)
  local trigger
  if type(r.trigger) == "table" then
    local hosts = {}
    for _, h in ipairs(type(r.trigger.hosts) == "table" and r.trigger.hosts or {}) do
      if type(h) == "table" then
        hosts[#hosts + 1] = {
          name = text_or_nil(h.name),
          freeMemoryMb = number_or_nil(h.free_memory_mb),
          freeDiskGb = number_or_nil(h.free_disk_gb),
        }
      end
    end
    trigger = {
      freeMemoryMb = number_or_nil(r.trigger.free_memory_mb),
      freeDiskGb = number_or_nil(r.trigger.free_disk_gb),
      lowSince = text_or_nil(r.trigger.low_since),
      hosts = json.to_array(hosts),
      thresholds = scaler_thresholds(r.trigger.thresholds),
    }
  end
  local out = {
    id = r.id,
    name = r.name,
    state = r.state,
    trigger = trigger,
    costEur = text_or_nil(r.cost_eur),
    requestedBy = text_or_nil(r.requested_by),
    workflowRunUrl = text_or_nil(r.workflow_run_url),
    deployRunUrl = text_or_nil(r.deploy_run_url),
    cancelRunUrl = text_or_nil(r.cancel_run_url),
    currentStep = text_or_nil(r.current_step),
    error = text_or_nil(r.error),
    dispatchedAt = text_or_nil(r.dispatched_at),
    createdAt = r.created_at,
    updatedAt = text_or_nil(r.updated_at),
    finishedAt = text_or_nil(r.finished_at),
  }
  if type(r.events) == "table" then
    local events = {}
    for _, e in ipairs(r.events) do
      if type(e) == "table" then
        -- Only the run link leaves the detail: the rest repeats the message
        -- or names internal ids.
        local detail = type(e.detail) == "table" and e.detail or {}
        events[#events + 1] = {
          at = e.at,
          kind = e.kind,
          message = text_or_nil(e.message),
          runUrl = text_or_nil(detail.run_url),
        }
      end
    end
    out.events = json.to_array(events)
  end
  return out
end
-- @endblock

-- @block keys
-- A tenant's encryption key, as GET /v1/tenants/:id/encryption-key answers
-- it, and the refusals of its rotate route. Staff only.

--- Codes the key routes chose to say to staff, passed through with their
--- message. NotLive is here too, ahead of REMAP: staff are told the instance
--- has not gone live, not that something is in progress.
local KEY_ERRORS = {
  OperationInProgress = true,
  RotationInProgress = true,
  InstanceStopped = true,
  NotLive = true,
  RotationUnsupported = true,
  AgentUnreachable = true,
  NotSettled = true,
}

--- A key route's refusal mapped to a failure table: a KEY_ERRORS code with
--- its message, otherwise whatever provisioner_failure makes of it.
local function key_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and KEY_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The provisioner refused the request."
    return failure(decoded.error, message)
  end
  return provisioner_failure(status, decoded)
end

--- `{stage, rotatedAt?, operation?, failure?, sealing?, canRotate, blockedBy?}`.
--- `failure` is the instance's latest operation when it failed and the
--- instance with it, of any kind: a KeyMismatch can fail an update too.
--- `sealing` comes along only whole: the provisioner sends null when the
--- agent could not be asked, and a missing count is not a zero. Nor is a
--- count read while the instance runs without both keys (previousKeyLive
--- false): it reads 0 because nothing is re-sealing yet, not because it is
--- done.
local function admin_encryption_key(k)
  local sealing
  local s = k.sealing
  if type(s) == "table" and type(s.previous_key_live) == "boolean"
    and type(s.remaining) == "number" and type(s.unreadable) == "number" then
    sealing = { previousKeyLive = s.previous_key_live, remaining = s.remaining, unreadable = s.unreadable }
  end
  local failed
  local f = k.failure
  if type(f) == "table" and type(f.operation_id) == "string" and type(f.kind) == "string" then
    failed = {
      operationId = f.operation_id,
      kind = f.kind,
      errorCode = type(f.error_code) == "string" and f.error_code or nil,
    }
  end
  return {
    stage = k.stage,
    rotatedAt = type(k.rotated_at) == "string" and k.rotated_at or nil,
    operation = public_operation(k.operation),
    failure = failed,
    sealing = sealing,
    canRotate = k.can_rotate == true,
    blockedBy = type(k.blocked_by) == "string" and k.blocked_by or nil,
  }
end
-- @endblock

-- @block staffops
-- Staff actions on any project, through the provisioner's own tenant routes,
-- which let staff act on any tenant. The customer server.* scripts check the
-- caller's own standing first, so staff need these. Each script gates on
-- admin itself before calling staffops.call.

local staffops = {}

--- Codes the tenant and move routes chose to say to staff, passed through
--- with their message.
staffops.ERRORS = {
  NotFailed = true,
  NotLive = true,
  UpgradeUnavailable = true,
  NotMovable = true,
  SameHost = true,
  HostNotActive = true,
  TooLarge = true,
  APointedDomain = true,
  NoRoom = true,
  MaintenanceWindow = true,
  AgentUnreachable = true,
  AgentTooOld = true,
  AgentVersionMismatch = true,
}

--- POST /v1/tenants/:id/`action` with `body` for staff: `{operation}` and the
--- whole decoded reply, or nil and a failure table. `input.id` and
--- `input.idempotencyKey` are checked here.
function staffops.call(ctx, input, action, body)
  if not is_uuid(input.idempotencyKey) then
    return nil, failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  if not is_uuid(input.id) then
    return nil, failure("InvalidRequest", "id must be a UUID.")
  end
  -- Safe in the path: is_uuid admits only hex digits and hyphens.
  local status, decoded = provisioner(ctx, "POST", "/v1/tenants/" .. input.id .. "/" .. action, body,
    input.idempotencyKey)
  local operation = status == 202 and type(decoded) == "table" and public_operation(decoded.operation) or nil
  if operation then
    return { operation = operation }, decoded
  end
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and staffops.ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The provisioner refused the request."
    local named = decoded.error == "APointedDomain" and type(decoded.details) == "table"
      and type(decoded.details.hostnames) == "table" and decoded.details.hostnames or {}
    local hostnames = {}
    for _, name in ipairs(named) do
      if type(name) == "string" and #hostnames < 20 then
        hostnames[#hostnames + 1] = name:sub(1, 253)
      end
    end
    if #hostnames > 0 then
      message = "Domains: " .. table.concat(hostnames, ", ") .. "."
    end
    return nil, failure(decoded.error, message)
  end
  return nil, billing.failure(status, decoded)
end
-- @endblock

-- @block usage
-- One tenant's metered usage, as the provisioner's usage routes answer it
-- (staff /admin/usage, an owner's /tenants/:id/usage), mapped to the shape
-- both lexicons share. Each field is listed explicitly, so a field the
-- provisioner adds later is never passed along by accident.

-- A JSON null decodes to a sentinel, not nil: keep only a value of the type.
-- One local, `usage`: the prelude is near Lua's 200-local limit.
local usage = {}

function usage.only(v, kind)
  if type(v) == kind then
    return v
  end
  return nil
end

--- `{tenant, grain, rows, gaps}` from a usage route's body.
function usage.public(body)
  local rows = {}
  for _, r in ipairs(type(body.rows) == "table" and body.rows or {}) do
    rows[#rows + 1] = {
      hour = usage.only(r.hour, "string"),
      day = usage.only(r.day, "string"),
      runningSeconds = r.running_seconds,
      cpuUsec = r.cpu_usec,
      memByteSeconds = r.mem_byte_seconds,
      memPeakBytes = r.mem_peak_bytes,
      egressBytes = r.egress_bytes,
      ingressBytes = r.ingress_bytes,
      diskAvgBytes = usage.only(r.disk_avg_bytes, "number"),
      diskPeakBytes = usage.only(r.disk_peak_bytes, "number"),
      seats = usage.only(r.seats, "number"),
      apiClients = usage.only(r.api_clients, "number"),
      partial = r.partial,
    }
  end
  local gaps = {}
  for _, g in ipairs(type(body.gaps) == "table" and body.gaps or {}) do
    gaps[#gaps + 1] = { hour = g.hour, reason = g.reason }
  end
  return {
    tenant = body.tenant,
    grain = body.grain,
    rows = json.to_array(rows),
    gaps = json.to_array(gaps),
  }
end

--- The query string a usage read forwards: from, to and grain, when given.
function usage.query(input)
  local query = {}
  for _, key in ipairs({ "from", "to", "grain" }) do
    if type(input[key]) == "string" and input[key] ~= "" then
      query[#query + 1] = key .. "=" .. url_encode(input[key])
    end
  end
  return query
end
-- @endblock

-- @block records
-- Records delivered over the current billing period, as the provisioner's
-- records-usage routes answer them (an owner's /tenants/:id/records-usage,
-- and /account/records-usage), and a project's overage setting
-- (/tenants/:id/overage), mapped to the lexicons' shapes. Each field is
-- listed explicitly, so a field the provisioner adds later is never passed
-- along by accident. Dollars become whole cents: lexicons have no floats.

-- The whole block is one local, `records`: the prelude is near Lua's
-- 200-local limit.
local records = {}

-- A JSON null decodes to a sentinel, not nil: keep only a value of the type.
function records.only(v, kind)
  if type(v) == kind then
    return v
  end
  return nil
end

-- Both halves or nothing: the lexicons require both.
function records.pair(v)
  if type(v) ~= "table" or type(v.live) ~= "number" or type(v.backfill) ~= "number" then
    return nil
  end
  return { live = v.live, backfill = v.backfill }
end

function records.cents(v)
  if type(v) ~= "table" then return nil end
  local function cents(usd)
    if type(usd) ~= "number" then return nil end
    return math.floor(usd * 100 + 0.5)
  end
  local live, backfill = cents(v.live), cents(v.backfill)
  if live == nil or backfill == nil then return nil end
  return { live = live, backfill = backfill }
end

function records.totals(t)
  t = type(t) == "table" and t or {}
  return {
    liveActual = records.only(t.live_actual, "number") or 0,
    liveBillable = records.only(t.live_billable, "number") or 0,
    backfill = records.only(t.backfill, "number") or 0,
    storePass = records.only(t.store_pass, "number") or 0,
    retry = records.only(t.retry, "number") or 0,
    unknown = records.only(t.unknown, "number") or 0,
  }
end

function records.period(p)
  p = type(p) == "table" and p or {}
  return { start = records.only(p.start, "string"), ["end"] = records.only(p["end"], "string") }
end

--- One instance's period, from /tenants/:id/records-usage.
function records.public(body)
  local days = {}
  for _, d in ipairs(type(body.days) == "table" and body.days or {}) do
    days[#days + 1] = {
      day = records.only(d.day, "string"),
      live = records.only(d.live, "number") or 0,
      backfill = records.only(d.backfill, "number") or 0,
      storePass = records.only(d.store_pass, "number") or 0,
      retry = records.only(d.retry, "number") or 0,
      unknown = records.only(d.unknown, "number") or 0,
      billableLive = records.only(d.billable_live, "number") or 0,
      capped = d.capped == true,
      gap = d.gap == true,
    }
  end
  local capped = {}
  for _, day in ipairs(type(body.capped_days) == "table" and body.capped_days or {}) do
    if type(day) == "string" then capped[#capped + 1] = day end
  end
  return {
    period = records.period(body.period),
    tier = records.only(body.tier, "string"),
    included = records.pair(body.included),
    trialCap = records.pair(body.trial_cap),
    totals = records.totals(body.totals),
    overage = records.pair(body.overage),
    overageCents = records.cents(body.overage_usd),
    cappedDays = json.to_array(capped),
    projectedMonthEnd = records.pair(body.projected_month_end),
    days = json.to_array(days),
    source = records.only(body.source, "string"),
  }
end

--- Every instance's totals and their sum, from /account/records-usage.
function records.account(body)
  local instances = {}
  for _, i in ipairs(type(body.instances) == "table" and body.instances or {}) do
    instances[#instances + 1] = {
      id = records.only(i.id, "string"),
      slug = records.only(i.slug, "string"),
      tier = records.only(i.tier, "string"),
      included = records.pair(i.included),
      totals = records.totals(i.totals),
      overage = records.pair(i.overage),
      overageCents = records.cents(i.overage_usd),
      projectedMonthEnd = records.pair(i.projected_month_end),
      gapDays = records.only(i.gap_days, "number") or 0,
    }
  end
  return {
    period = records.period(body.period),
    totals = records.totals(body.totals),
    overage = records.pair(body.overage),
    overageCents = records.cents(body.overage_usd),
    instances = json.to_array(instances),
    source = records.only(body.source, "string"),
  }
end

--- A project's overage setting and ingest stop, from /tenants/:id/overage.
function records.overage(body)
  local reasons = {
    allowance_live = "allowanceLive",
    allowance_backfill = "allowanceBackfill",
    spend_cap = "spendCap",
  }
  local stop = type(body.ingest_stopped) == "table" and body.ingest_stopped or {}
  local reason = reasons[stop.reason]
  local since = records.only(stop.since, "string")
  return {
    enabled = body.enabled == true,
    capCents = records.only(body.cap_cents, "number"),
    enabledAt = records.only(body.enabled_at, "string"),
    spentCents = records.only(body.spent_cents, "number") or 0,
    storageCents = records.only(body.storage_cents, "number") or 0,
    period = records.period(body.period),
    canEnable = body.can_enable == true,
    exempt = body.exempt == true,
    exemptUntil = records.only(body.exempt_until, "string"),
    ingestStopped = reason and since and { since = since, reason = reason } or nil,
  }
end

-- An instance's storage, as /tenants/:id/storage answers it, mapped to
-- at.happyproto.server.getStorage#storage. Here rather than a block of its
-- own: the prelude is at Lua's 200-local limit.
function records.storage(body)
  local limit = type(body.limit) == "table" and body.limit or {}
  local over = type(body.overage) == "table" and body.overage or {}
  local period = type(over.period) == "table" and over.period or {}
  return {
    includedGb = records.only(body.included_gb, "number") or 0,
    limit = {
      mode = records.only(limit.mode, "string") or "plan",
      gb = records.only(limit.gb, "number") or 0,
    },
    maxGb = records.only(body.max_gb, "number") or 0,
    usedBytes = records.only(body.used_bytes, "number"),
    usedAt = records.only(body.used_at, "string"),
    pricePerGbSecondUsd = records.only(body.price_usd_per_gb_second, "string") or "",
    overage = {
      enabled = over.enabled == true,
      chargedFrom = records.only(over.charged_from, "string"),
      period = {
        start = records.only(period.start, "string"),
        ["end"] = records.only(period["end"], "string"),
      },
      gbSeconds = records.only(over.gb_seconds, "number") or 0,
      billableGbSeconds = records.only(over.billable_gb_seconds, "number") or 0,
      cents = records.only(over.cents, "number") or 0,
      chargedCents = records.only(over.charged_cents, "number") or 0,
    },
  }
end

-- Refusals only the storage route gives, each a fixed literal or a message
-- built from numbers there; anything else as provisioner_failure maps it.
records.STORAGE_REFUSALS = { InvalidLimit = true, PriceChanged = true, StorageBelowUsage = true, OverageOff = true }

function records.storage_failure(status, body)
  if type(body) == "table" and records.STORAGE_REFUSALS[body.error] and type(body.message) == "string" then
    return failure(body.error, body.message)
  end
  return provisioner_failure(status, body)
end
-- @endblock

-- @block metrics
-- A tenant's script and ingest metrics, as HappyView's /admin/metrics routes
-- answer them through the provisioner's /metrics relay, mapped to the shapes
-- the server and fleet lexicons share. Each field is listed explicitly, so a
-- field HappyView adds later is never passed along by accident.
--
-- HappyView reports durations as float milliseconds, or null where nothing
-- was measured. Lexicons have no float type, so every duration goes out as
-- whole microseconds, and a null stays absent.

local METRICS_WINDOWS = { ["1h"] = true, ["24h"] = true, ["7d"] = true, ["30d"] = true }
local METRICS_STEPS = { ["1m"] = true, ["30m"] = true, ["1h"] = true, ["1d"] = true }
local MAX_TRIGGER = 400

-- Every outcome a run can have, as HappyView names it, and as the lexicons
-- name it. HappyView sends only the non-zero ones; the lexicons always carry
-- all of them, and drop one HappyView adds later.
local METRICS_OUTCOMES = {
  { "ok", "ok" },
  { "syntax", "syntax" },
  { "runtime", "runtime" },
  { "missing_handle", "missingHandle" },
  { "timeout", "timeout" },
  { "memory", "memory" },
  { "trap", "trap" },
  { "no_interpreter", "noInterpreter" },
  { "error", "error" },
}

-- Codes the provisioner's metrics routes chose to say to a caller, passed
-- through with their message. Anything else goes to provisioner_failure.
local METRICS_ERRORS = {
  MetricsUnavailable = true,
  MetricsTimeout = true,
  NotSupported = true,
  MetricsBusy = true,
  InvalidRequest = true,
}

-- What only a one-script read can answer, on top of METRICS_ERRORS.
local SCRIPT_METRICS_ERRORS = {
  ScriptNotRun = true,
}

--- `{query, trigger}` for a metrics read, or nil and a failure table.
---
--- `query` is "" or "?window=..[&step=..]", and `trigger` is the trigger
--- percent-encoded for the path, or nil for the list. `step` only shapes a
--- series, so without a trigger it is checked and never sent.
local function metrics_params(input)
  local window, step, trigger = input.window, input.step, input.trigger
  if window ~= nil and not METRICS_WINDOWS[window] then
    return nil, failure("InvalidRequest", "window must be 1h, 24h, 7d or 30d.")
  end
  if step ~= nil and not METRICS_STEPS[step] then
    return nil, failure("InvalidRequest", "step must be 1m, 30m, 1h or 1d.")
  end
  if trigger ~= nil and (type(trigger) ~= "string" or #trigger == 0 or #trigger > MAX_TRIGGER
    or not trigger:match("^[%w%._:%-]+$") or trigger:find("..", 1, true)) then
    return nil, failure("InvalidRequest", "trigger must be a script's trigger, at most " .. MAX_TRIGGER .. " characters.")
  end
  local query = {}
  -- Safe unencoded: each is one of the fixed values above.
  if window ~= nil then query[#query + 1] = "window=" .. window end
  if step ~= nil and trigger ~= nil then query[#query + 1] = "step=" .. step end
  return {
    query = #query > 0 and ("?" .. table.concat(query, "&")) or "",
    trigger = trigger ~= nil and url_encode(trigger) or nil,
  }
end

--- A metrics route's refusal mapped to a failure table: a METRICS_ERRORS
--- code with its message, otherwise whatever provisioner_failure makes of it.
local function metrics_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and METRICS_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "The instance's metrics could not be read."
    return failure(decoded.error, message)
  end
  return provisioner_failure(status, decoded)
end

--- metrics_failure for a one-script read, which may also be ScriptNotRun.
local function script_metrics_failure(status, decoded)
  if type(status) == "number" and status >= 400 and type(decoded) == "table"
    and SCRIPT_METRICS_ERRORS[decoded.error] then
    local message = type(decoded.message) == "string" and decoded.message ~= ""
      and decoded.message or "That script has not run in this window."
    return failure(decoded.error, message)
  end
  return metrics_failure(status, decoded)
end

-- A JSON null decodes to a sentinel, not nil: keep only a value of the type.
local function metrics_text(v)
  if type(v) == "string" then return v end
  return nil
end

--- A count as an integer: 0 for anything that is not a whole number.
local function metrics_count(v)
  return type(v) == "number" and math.tointeger(v) or 0
end

--- Float milliseconds as whole microseconds, rounded; nil for a null.
local function metrics_us(ms)
  if type(ms) ~= "number" or ms ~= ms or ms == math.huge or ms == -math.huge then
    return nil
  end
  return math.tointeger(math.floor(ms * 1000 + 0.5))
end

--- Every outcome, 0 where HappyView left it out.
local function metrics_outcomes(o)
  o = type(o) == "table" and o or {}
  local out = {}
  for _, pair in ipairs(METRICS_OUTCOMES) do
    out[pair[2]] = metrics_count(o[pair[1]])
  end
  return out
end

--- A percentiles object in microseconds. HappyView's per-point percentiles
--- carry only p50, p95 and max, so the others are simply absent there.
local function metrics_percentiles(p)
  p = type(p) == "table" and p or {}
  return {
    p50 = metrics_us(p.p50),
    p95 = metrics_us(p.p95),
    p99 = metrics_us(p.p99),
    max = metrics_us(p.max),
    mean = metrics_us(p.mean),
  }
end

--- The fields every metrics body shares: the window, whether recording is
--- on, and how long stored windows are kept.
local function metrics_header(body)
  local retention = body.retention_days
  return {
    window = metrics_text(body.window),
    enabled = body.enabled == true,
    retentionDays = type(retention) == "number" and math.tointeger(retention) or nil,
  }
end

--- `{window, enabled, retentionDays?, scripts}` from GET .../metrics/scripts.
local function public_script_list(body)
  local out = metrics_header(body)
  local scripts = {}
  for _, s in ipairs(type(body.scripts) == "table" and body.scripts or {}) do
    if type(s) == "table" and type(s.trigger) == "string" then
      local memory = type(s.memory_peak_bytes) == "table" and s.memory_peak_bytes.max
      scripts[#scripts + 1] = {
        trigger = s.trigger,
        kind = metrics_text(s.kind),
        layer = metrics_text(s.layer),
        runs = metrics_count(s.runs),
        outcomes = metrics_outcomes(s.outcomes),
        wallUs = metrics_percentiles(s.wall_ms),
        memoryPeakBytes = type(memory) == "number" and math.tointeger(memory) or nil,
      }
    end
  end
  out.scripts = json.to_array(scripts)
  return out
end

--- `{window, step, enabled, retentionDays?, script, points}` from GET
--- .../metrics/scripts/:trigger, whose stats are flattened at the top.
local function public_script_series(body)
  local out = metrics_header(body)
  out.step = metrics_text(body.step)
  out.script = {
    trigger = metrics_text(body.trigger),
    kind = metrics_text(body.kind),
    runs = metrics_count(body.runs),
    outcomes = metrics_outcomes(body.outcomes),
    wallUs = metrics_percentiles(body.wall_ms),
  }
  local points = {}
  for _, p in ipairs(type(body.points) == "table" and body.points or {}) do
    if type(p) == "table" and type(p.start) == "string" then
      local wall = type(p.wall_ms) == "table" and p.wall_ms or {}
      points[#points + 1] = {
        start = p.start,
        runs = metrics_count(p.runs),
        outcomes = metrics_outcomes(p.outcomes),
        wallUs = { p50 = metrics_us(wall.p50), p95 = metrics_us(wall.p95), max = metrics_us(wall.max) },
      }
    end
  end
  out.points = json.to_array(points)
  return out
end

--- `{window, enabled, retentionDays?, collections}` from GET .../metrics/ingest.
--- The rate, stages and shares are dropped: the dashboard derives a rate
--- from `records` and the window.
local function public_ingest(body)
  local out = metrics_header(body)
  local collections = {}
  for _, c in ipairs(type(body.collections) == "table" and body.collections or {}) do
    if type(c) == "table" and type(c.collection) == "string" then
      collections[#collections + 1] = {
        collection = c.collection,
        action = metrics_text(c.action),
        records = metrics_count(c.records),
        failed = metrics_count(c.failed),
        timeouts = metrics_count(c.timeouts),
        deadLettered = metrics_count(c.dead_lettered),
        recordUs = metrics_percentiles(c.record_ms),
      }
    end
  end
  out.collections = json.to_array(collections)
  return out
end
-- @endblock

-- @block release
-- Checks for the software.release records the registry indexes and the
-- at.happyproto records that make one a HappyView plugin.
--
-- The lexicons cannot say most of what matters here: `requires` is an
-- arbitrary-key map, an interpreter's fields are required only for an
-- interpreter, and HappyView's atproto validation does not enforce a blob's
-- `accept` or `maxSize`. Unenforced here they are enforced nowhere, so the
-- gateway and the indexer both ask these, and what a publisher is refused at
-- the door is exactly what the index refuses later.

local PROJECT = "software.release.project"
local MANIFEST = "software.release.manifest"
local VERSION = "software.release.version"
local CHANNEL = "software.release.channel"
local STATUS = "software.release.status"
local SIDECAR = "at.happyproto.registry.project"
local PUBLICATION = "site.standard.publication"
local DOCUMENT = "site.standard.document"
local ARTIFACT_TYPE = "at.happyproto.plugin.v1"

--- Where registry state lives. Deliberately NOT registered as lexicons:
--- registering a record type makes Jetstream subscribe to it network-wide,
--- and anyone could then publish rows the registry would read as its own.
--- These are written locally under HAPPYPROTO_DID and never leave.
local VERSION_STATE = "at.happyproto.registry.versionState"
local PROJECT_STATE = "at.happyproto.registry.projectState"
local CHANGELOG_CACHE = "at.happyproto.registry.changelogCache"

--- The channels a publisher releases onto. Any name-shaped channel is a valid
--- record, but these are the ones HappyView and hpy follow.
local TRACKS = { latest = true, beta = true, alpha = true }

local PLUGIN_TYPES = { auth = true, library = true, interpreter = true }

local IMAGE_TYPES = {
  ["image/png"] = true, ["image/jpeg"] = true, ["image/webp"] = true,
  ["image/gif"] = true, ["image/avif"] = true,
}

local MAX_PACKAGE = 16777216
local MAX_MANIFEST = 1000000
local MAX_IMAGE = 1000000

--- A project's name: its record key, the first half of a version's and a
--- channel's, and a URL path segment. 1 to 64 lowercase letters, digits and
--- interior hyphens, so it survives all three and a split on `:`.
local function is_project_name(s)
  if type(s) ~= "string" or #s < 1 or #s > 64 then return false end
  return s:match("^[a-z0-9]$") ~= nil or s:match("^[a-z0-9][a-z0-9%-]*[a-z0-9]$") ~= nil
end

--- Semver core plus an optional lowercase prerelease, at most 64 characters.
--- No build metadata, because `+` cannot appear in a record key, and no
--- uppercase, because a version is compared as its key and `Alpha` and
--- `alpha` would be two versions that precede differently.
local function is_release_version(s)
  if type(s) ~= "string" or #s > 64 then return false end
  local major, minor, patch, rest = s:match("^(%d+)%.(%d+)%.(%d+)(.*)$")
  if not major then return false end
  for _, n in ipairs({ major, minor, patch }) do
    if #n > 1 and n:sub(1, 1) == "0" then return false end
  end
  if rest == "" then return true end
  local pre = rest:match("^%-(.+)$")
  if not pre then return false end
  for id in (pre .. "."):gmatch("([^.]*)%.") do
    if id == "" or not id:match("^[0-9a-z%-]+$") then return false end
    -- Semver forbids it, and `01` and `1` would otherwise be two identifiers
    -- that compare equal, leaving their order up to the sort.
    if #id > 1 and id:match("^0[0-9]*$") then return false end
  end
  return true
end

--- A channel record names any name-shaped channel; the tracks are a subset.
local function is_channel_name(s)
  return is_project_name(s)
end

--- A version or channel key split into its project name and the rest, or
--- nil. software.release keys are `<name>:<rest>`, with exactly one colon.
--- Records written between Oct 27 and Dec 10, 2026 used `<name>.<rest>`,
--- split at the first dot (a name has no dots and a version may), and are
--- still read.
local function split_rkey(rkey)
  if type(rkey) ~= "string" then return nil end
  local name, rest = rkey:match("^([^:]+):([^:]+)$")
  if not name then name, rest = rkey:match("^([^.:]+)%.([^:]+)$") end
  if not name or not is_project_name(name) then return nil end
  return name, rest
end

--- Keys and rows of versions and channels, kept in one table because the
--- prelude's main chunk is near Lua's limit of 200 locals.
local release = {}

--- The record key a new version or channel of project `name` is written at.
function release.key(name, rest)
  return name .. ":" .. rest
end

local function uri_of(did, collection, rkey)
  return "at://" .. did .. "/" .. collection .. "/" .. rkey
end

--- The stored row of version or channel `rest` of project `name`, under
--- either key scheme, or nil. The colon key wins when both exist; the dot
--- key is the one records had between Oct 27 and Dec 10, 2026.
function release.row(did, collection, name, rest)
  local db = require("happyview.db")
  return db.get(uri_of(did, collection, release.key(name, rest)))
    or db.get(uri_of(did, collection, name .. "." .. rest))
end



--- The key of a version's VERSION_STATE row. The publisher's DID leads,
--- because a name and version are unique only within one repo.
local function version_state_rkey(did, name, version)
  return did .. ":" .. name .. ":" .. version
end

--- Whether two decoded record values are equal all the way down. A record
--- event carries no CID, so this is how an indexer tells a replayed event
--- from a record rewritten at the same key.
local function same_value(a, b)
  if type(a) ~= type(b) then return false end
  if type(a) ~= "table" then return a == b end
  for k, v in pairs(a) do
    if not same_value(v, b[k]) then return false end
  end
  for k in pairs(b) do
    if a[k] == nil then return false end
  end
  return true
end

--- The stored row an index event is judged against, or nil when there is
--- none to judge it by.
---
--- When the gateway writes a caller's record, HappyView mirrors it into the
--- index as soon as the PDS accepts it, without running the index script,
--- and leaves `indexed_at` empty until the network echoes it. That echo is
--- the record's first arrival as far as the registry's state goes, so a
--- mirrored row equal to the event is no reason to treat it as a replay. A
--- mirrored row that differs from the event is still a rewrite.
local function prior_row(uri, r)
  local db = require("happyview.db")
  local row = db.get(uri)
  if row and type(row.indexed_at) ~= "string" and same_value(row.record, r) then return nil end
  return row
end

--- A value as JSON with every object's keys in order, so two decoded values
--- that are equal encode the same whichever way their maps were built. An
--- integral float encodes as the integer it is, because the host may hand a
--- count over as either.
local function canonical_json(v)
  local t = type(v)
  if t == "string" then return json.encode(v) end
  if t == "boolean" then return tostring(v) end
  if t == "number" then
    if math.type(v) == "float" and v == math.floor(v) and v > -2^53 and v < 2^53 then
      return string.format("%d", v)
    end
    if math.type(v) == "integer" then return tostring(v) end
    return string.format("%.17g", v)
  end
  if t ~= "table" then return "null" end
  local count = 0
  for _ in pairs(v) do count = count + 1 end
  if count > 0 and count == #v then
    local items = {}
    for i = 1, #v do items[i] = canonical_json(v[i]) end
    return "[" .. table.concat(items, ",") .. "]"
  end
  local keys = {}
  for k in pairs(v) do keys[#keys + 1] = { text = tostring(k), key = k } end
  table.sort(keys, function(a, b) return a.text < b.text end)
  local items = {}
  for i, k in ipairs(keys) do
    items[i] = json.encode(k.text) .. ":" .. canonical_json(v[k.key])
  end
  return "{" .. table.concat(items, ",") .. "}"
end

--- The key of a project's PROJECT_STATE row.
local function project_state_rkey(did, name)
  return did .. ":" .. name
end

--- A project's PROJECT_STATE record, or nil when there is none. The
--- libraries are required here rather than at the top of the block so that
--- scripts that never touch state don't need them.
local function project_state(our_did, did, name)
  local db = require("happyview.db")
  local row = db.get(uri_of(our_did, PROJECT_STATE, project_state_rkey(did, name)))
  return row and row.record or nil
end

--- Writes a project's PROJECT_STATE record whole. Callers read it with
--- `project_state` and change only their own fields, because the row is
--- shared: the publication cache, the sidecar marker, and manifest and
--- channel marks.
local function save_project_state(our_did, did, name, state)
  local record = require("happyview.record")
  state.did, state.name = did, name
  record.save_local(PROJECT_STATE, project_state_rkey(did, name), state, our_did)
end

--- Whether the publisher deleted the channel record `name:channel`. Its row
--- stays, so this is what stops it resolving.
local function channel_deleted(our_did, did, name, channel)
  local state = project_state(our_did, did, name)
  return type(state) == "table" and type(state.deletedChannels) == "table"
    and state.deletedChannels[channel] == true
end

--- The sidecar collection of each kind of project, the artifact type its
--- manifests carry, and the largest template package. Fields of `release`,
--- not locals, to keep the main chunk under Lua's limit of 200 locals.
release.SIDECARS = { plugin = SIDECAR, template = "at.happyproto.registry.template" }
release.TEMPLATE_TYPE = "at.happyproto.template.v1"
release.MAX_TEMPLATE_PACKAGE = 5242880

--- A project's stored sidecar row and its kind, `plugin` or `template`, or
--- nil when it has neither. A project has one: each sidecar's indexer refuses
--- the other kind's while one is stored, deleted or not.
function release.sidecar(did, name)
  local db = require("happyview.db")
  for _, kind in ipairs({ "plugin", "template" }) do
    local row = db.get(uri_of(did, release.SIDECARS[kind], name))
    if row then return row, kind end
  end
  return nil
end

--- Writes a project's `type`, `pluginType`, and `kind` onto its state row,
--- which searchProjects filters on in its query. They are set only while the
--- project is listed: its sidecar and its project record are both stored,
--- and the sidecar isn't deleted. Otherwise all three are cleared, so a row
--- for a sidecar with no project behind it never matches a filtered search.
--- `known` gives what an indexer is about to store or has just withdrawn,
--- which its row doesn't show yet: `{ kind, sidecar }` for a sidecar, or
--- `{ project = true }` for a project; `dry` writes nothing. Writes only
--- when a field changes, and answers whether it wrote, or would have.
function release.stamp_state(our_did, did, name, known)
  local db = require("happyview.db")
  known = known or {}
  local s, kind = known.sidecar, known.kind
  if not kind then
    local row
    row, kind = release.sidecar(did, name)
    s = row and row.record
  end
  local state = project_state(our_did, did, name) or {}
  local listed = type(s) == "table" and not state.sidecarDeleted
    and (known.project or db.get(uri_of(did, PROJECT, name)) ~= nil)
  local want = {
    type = listed and kind or nil,
    pluginType = listed and kind == "plugin" and s.pluginType or nil,
    kind = listed and kind == "template" and s.kind or nil,
  }
  if state.type == want.type and state.pluginType == want.pluginType and state.kind == want.kind then
    return false
  end
  if known.dry then return true end
  state.type, state.pluginType, state.kind = want.type, want.pluginType, want.kind
  save_project_state(our_did, did, name, state)
  return true
end

--- Where the registry keeps facts about its own index, written locally
--- under HAPPYPROTO_DID like the state rows, and never registered.
release.REGISTRY_META = "at.happyproto.registry.meta"
release.STATE_STAMPED_KEY = "projectStateStamped"

--- Whether a complete backfillProjectState run has written every state
--- row's `type`, `pluginType`, and `kind`, so a search may filter on them.
function release.state_stamped(our_did)
  local db = require("happyview.db")
  return db.get(uri_of(our_did, release.REGISTRY_META, release.STATE_STAMPED_KEY)) ~= nil
end

function release.mark_state_stamped(our_did)
  local record = require("happyview.record")
  record.save_local(release.REGISTRY_META, release.STATE_STAMPED_KEY,
    { stampedAt = os.date("!%Y-%m-%dT%H:%M:%SZ") }, our_did)
end

--- The artifact type a manifest of a project of this kind carries.
function release.artifact_type(kind)
  return kind == "template" and release.TEMPLATE_TYPE or ARTIFACT_TYPE
end

--- A project's stored sidecar row and kind, or nil when it has none or it was
--- deleted. A deleted sidecar keeps its row, because versions indexed before
--- the delete stay served and their views read it, but the project takes no
--- new releases until the sidecar is written again.
local function live_sidecar(our_did, did, name)
  local row, kind = release.sidecar(did, name)
  if not row then return nil end
  local state = project_state(our_did, did, name)
  if state and state.sidecarDeleted then return nil end
  return row, kind
end

--- The three parts of a record's at-uri, or nil. Only a DID authority is
--- accepted: a handle in a stored reference would change meaning when the
--- handle moves.
local function parse_uri(uri)
  if type(uri) ~= "string" then return nil end
  local did, collection, rkey = uri:match("^at://([^/]+)/([^/]+)/([^/]+)$")
  if not did or not is_did(did) then return nil end
  return did, collection, rkey
end

--- Whether a record key is a TID: 13 base32-sortable characters, the first
--- of which keeps the top bit clear.
function release.is_tid(rkey)
  return type(rkey) == "string" and rkey:match("^[2-7a-j][2-7a-z]+$") ~= nil and #rkey == 13
end

--- The site.standard.publication a project's live sidecar pins, when it is
--- one in the project's own repo, else the one at the project's name, where
--- the registry used to write every publication.
function release.publication_uri(our_did, did, name)
  local sidecar = live_sidecar(our_did, did, name)
  local pin = sidecar and type(sidecar.record) == "table" and sidecar.record.publication
  local pinned_did, collection = parse_uri(type(pin) == "table" and pin.uri)
  if pinned_did == did and collection == PUBLICATION then return pin.uri end
  return uri_of(did, PUBLICATION, name)
end

--- Semver precedence. Numeric on the core triple; a prerelease sorts below the
--- same core without one, so `3.0.0-alpha.1` is never newer than `3.0.0`; and
--- prerelease identifiers compare one by one, numeric ones as numbers and
--- before any alphanumeric one, so `alpha.10` follows `alpha.2`.
local function version_lt(a, b)
  local function parts(v)
    local major, minor, patch, pre = v:match("^(%d+)%.(%d+)%.(%d+)%-?(.*)$")
    return tonumber(major), tonumber(minor), tonumber(patch), pre
  end
  if type(a) ~= "string" or type(b) ~= "string" then return false end
  local amaj, amin, apat, apre = parts(a)
  local bmaj, bmin, bpat, bpre = parts(b)
  if not amaj or not bmaj then return a < b end
  if amaj ~= bmaj then return amaj < bmaj end
  if amin ~= bmin then return amin < bmin end
  if apat ~= bpat then return apat < bpat end
  if apre == bpre then return false end
  if apre == "" then return false end
  if bpre == "" then return true end

  local function ids(pre)
    local out = {}
    for id in (pre .. "."):gmatch("([^.]*)%.") do out[#out + 1] = id end
    return out
  end
  local aids, bids = ids(apre), ids(bpre)
  for i = 1, math.max(#aids, #bids) do
    local x, y = aids[i], bids[i]
    if x == nil then return true end
    if y == nil then return false end
    if x ~= y then
      local xn = x:match("^%d+$") and tonumber(x)
      local yn = y:match("^%d+$") and tonumber(y)
      if xn and yn then return xn < yn end
      if xn then return true end
      if yn then return false end
      return x < y
    end
  end
  return false
end

--- Whether a version requirement is the dialect we parse, answering a reason
--- when it is not.
---
--- Ranges are Cargo's `VersionReq`, which HappyView's dependency graph already
--- parses, so a registry requirement and the graph agree. Comparators are
--- comma-separated and ANDed. `||` is node-semver, which other ecosystems'
--- tooling produces, so it is refused **by name** rather than left to a
--- parser that reports an unexpected `'|'` and tells a publisher nothing.
--- This is a shape check; Cargo's own parser is the authority at install.
local function range_problem(s)
  if type(s) ~= "string" or s == "" then return "is not a string" end
  if s:find("||", 1, true) then
    return "uses `||`, which Cargo's semver does not support; "
      .. "give one range with comma-separated bounds, or publish one release per major"
  end
  if s == "*" then return nil end
  for part in (s .. ","):gmatch("([^,]*),") do
    local comparator = part:gsub("^[ \t]+", ""):gsub("[ \t]+$", "")
    if comparator == "" then return "has an empty comparator" end
    local version = comparator:match("^[%^~<>=]*[ \t]*(.+)$")
    if not version or version:match("^[0-9]+[0-9A-Za-z%.%-%*]*$") == nil then
      return "has a comparator that is not a version: " .. comparator
    end
  end
  return nil
end

-- Assigned code points that never start a grapheme of their own: combining
-- marks, variation selectors, the zero-width joiner, emoji modifiers and tags.
-- Not a full UAX #29 segmentation, which Lua has no tables for. Every range
-- is one Unicode has assigned as extending, so an unassigned code point counts
-- as a grapheme of its own: the count errs towards more graphemes than there
-- are, and a string it admits is never longer than the lexicon allows.
local function extends(cp)
  return (cp >= 0x0300 and cp <= 0x036F)
    or (cp >= 0x1AB0 and cp <= 0x1ACE)
    or (cp >= 0x1DC0 and cp <= 0x1DFF)
    or (cp >= 0x20D0 and cp <= 0x20F0)
    or (cp >= 0xFE00 and cp <= 0xFE0F)
    or (cp >= 0xFE20 and cp <= 0xFE2F)
    or (cp >= 0x1F3FB and cp <= 0x1F3FF)
    or (cp >= 0xE0020 and cp <= 0xE007F)
    or (cp >= 0xE0100 and cp <= 0xE01EF)
    or cp == 0x200D
end

-- Emoji a zero-width joiner can fuse into the emoji before it.
local function pictographic(cp)
  return (cp >= 0x1F000 and cp <= 0x1FAFF)
    or (cp >= 0x2600 and cp <= 0x27BF)
    or (cp >= 0x2B00 and cp <= 0x2BFF)
    or (cp >= 0x2300 and cp <= 0x23FF)
end

-- The most emoji one real ZWJ sequence joins, as in a family of four or a
-- kiss. Joining more would let one long chain pass as a single character.
local MAX_JOINED = 4

--- An approximate grapheme count, or nil for a string that is not UTF-8.
---
--- An emoji fuses into the cluster before it only across a joiner that
--- follows that cluster's emoji directly (UAX #29 rule GB11), and only when
--- that emoji began its cluster cleanly, not straight after a joiner that
--- joined nothing. Without that, `a`, ZWJ, emoji repeated -- or a chain that
--- opens with a stray joiner -- would count as a single character however
--- long it ran. A joiner or mark with nothing before it counts on its own.
local function graphemes(s)
  if not utf8.len(s) then return nil end
  local count = 0
  local started = false   -- a cluster is open
  local joinable = false  -- its base is an emoji that can take a joiner
  local joined = 0        -- emoji in it so far
  local after_zwj = false -- the previous code point was a joiner
  for _, cp in utf8.codes(s) do
    if after_zwj and joinable and joined < MAX_JOINED and pictographic(cp) then
      joined = joined + 1
      after_zwj = false
    elseif started and extends(cp) then
      after_zwj = cp == 0x200D
    else
      count = count + 1
      started = true
      joinable = pictographic(cp) and not after_zwj
      joined = joinable and 1 or 0
      after_zwj = cp == 0x200D
    end
  end
  return count
end

--- Why a string breaks a lexicon's limits, or nil. `field` names it in the
--- answer, since a publisher has to find it.
local function text_problem(s, field, max_graphemes, max_bytes)
  if type(s) ~= "string" then return field .. " must be a string" end
  if #s > max_bytes then
    return field .. " is longer than " .. max_bytes .. " bytes"
  end
  local count = graphemes(s)
  if not count then return field .. " is not valid UTF-8" end
  if count > max_graphemes then
    return field .. " is longer than " .. max_graphemes .. " characters"
  end
  return nil
end

--- A whole number of at least `min`. The host's JSON bridge may hand an
--- integral number over as a float, which is still the same count.
local function is_count(x, min)
  if math.type(x) == "integer" then return x >= min end
  return math.type(x) == "float"
    and x == x and x ~= math.huge and x ~= -math.huge
    and x == math.floor(x) and x >= min
end

--- A Lua sequence and nothing else, so a map passed where the lexicon wants
--- an array is refused rather than read partially by ipairs.
local function is_list(t)
  if type(t) ~= "table" then return false end
  local count = 0
  for _ in pairs(t) do count = count + 1 end
  return count == #t
end

local function string_list_problem(t, field, max_length)
  if not is_list(t) then return field .. " must be a list" end
  for i, s in ipairs(t) do
    if type(s) ~= "string" then return field .. "[" .. i .. "] must be a string" end
    if #s > max_length then
      return field .. "[" .. i .. "] is longer than " .. max_length .. " characters"
    end
  end
  return nil
end

--- Whether `s` has the shape of a CID as atproto writes one: base32, at most
--- 128 characters. Only the shape; bytes are checked against it on copy.
local function is_cid(s)
  return type(s) == "string" and #s <= 128 and s:match("^b[a-z2-7]+$") ~= nil
end

--- A blob reference as atproto serialises it. The type and size are checked
--- against the claim here; the bytes are checked against the CID when copied.
local function blob_problem(b, field, types, max_size)
  if type(b) ~= "table" or b["$type"] ~= "blob" then return field .. " must be a blob" end
  if type(b.ref) ~= "table" or not is_cid(b.ref["$link"]) then
    return field .. " has no CID"
  end
  if not types[b.mimeType] then
    return field .. " has a type that is not accepted: " .. tostring(b.mimeType)
  end
  if not is_count(b.size, 0) then
    return field .. " has no size"
  end
  if b.size > max_size then
    return field .. " is larger than " .. max_size .. " bytes"
  end
  return nil
end

--- The longest link the registry stores or serves. Links are shown, not
--- fetched, so this bounds what one record makes every reader carry.
local MAX_URL = 2048

--- A web link a dashboard can render as one: http or https, a host (a name
--- or a bracketed IPv6 address, with an optional port) right after the
--- scheme, no user info, and no space or control byte anywhere. Anything
--- else, `javascript:` above all, is refused rather than handed to a page as
--- an href. The classes are spelled out byte by byte, because `%w` and `%s`
--- follow the C locale.
local function is_web_url(s)
  if type(s) ~= "string" or #s > MAX_URL then return false end
  if s:find("[\0-\32\127]") then return false end
  local authority = s:match("^https?://([^/?#]*)")
  if not authority or authority == "" then return false end
  local host, port
  if authority:sub(1, 1) == "[" then
    host, port = authority:match("^(%[[0-9A-Fa-f:.]+%])(.*)$")
  else
    host, port = authority:match("^([A-Za-z0-9][A-Za-z0-9.%-]*)(.*)$")
  end
  if not host then return false end
  return port == "" or port:match("^:[0-9][0-9]?[0-9]?[0-9]?[0-9]?$") ~= nil
end

--- Why `s` is not a link the registry serves, naming `field`, or nil.
local function url_problem(s, field)
  if type(s) == "string" and #s > MAX_URL then
    return field .. " is longer than " .. MAX_URL .. " bytes"
  end
  if not is_web_url(s) then return field .. " must be an http or https link" end
  return nil
end

local function image_problem(img, field)
  if type(img) ~= "table" then return field .. " must be an object" end
  local problem = blob_problem(img.image, field .. ".image", IMAGE_TYPES, MAX_IMAGE)
  if problem then return problem end
  for _, side in ipairs({ "width", "height" }) do
    if not is_count(img[side], 1) then
      return field .. "." .. side .. " must be a positive integer"
    end
  end
  if img.alt ~= nil then
    return text_problem(img.alt, field .. ".alt", 300, 3000)
  end
  return nil
end

--- `requires` is an `unknown` field, so the lexicon guarantees nothing about
--- it. Every key is `env:<name>` or a software.release.project at-uri, and
--- every value a range. Keyed by URI rather than DID because identity is
--- (publisher, name) and one publisher may hold many projects.
local function requires_problem(t)
  if t == nil then return nil end
  if type(t) ~= "table" then return "requires must be an object" end
  for key, value in pairs(t) do
    if type(key) ~= "string" then return "requires has a key that is not a string" end
    local is_env = key:sub(1, 4) == "env:" and is_project_name(key:sub(5))
    local did, collection, name = parse_uri(key)
    local is_project = did ~= nil and collection == PROJECT and is_project_name(name)
    if not is_env and not is_project then
      return "requires key is neither env:<name> nor a " .. PROJECT .. " at-uri: " .. key
    end
    local problem = range_problem(value)
    if problem then return "requires[" .. key .. "] " .. problem end
  end
  return nil
end

--- The first key named `checksum` or `url` anywhere in a table. A blob is
--- verified by its CID and fetched from the publisher's PDS, so either would
--- be a second, unverified claim about the same bytes.
local function forbidden_key(t, path)
  for key, value in pairs(t) do
    if key == "checksum" or key == "url" then return path .. key end
    if type(value) == "table" then
      local found = forbidden_key(value, path .. tostring(key) .. ".")
      if found then return found end
    end
  end
  return nil
end

--- Why an artifact's `screenshots` break the rules for them, or nil.
function release.screenshots_problem(shots)
  if shots == nil then return nil end
  if not is_list(shots) then return "screenshots must be a list" end
  if #shots > 8 then return "screenshots lists more than 8 images" end
  for i, shot in ipairs(shots) do
    local problem = image_problem(shot, "screenshots[" .. i .. "]")
    if problem then return problem end
  end
  return nil
end

--- Why an artifact's `license` or `sections`, which plugins and templates
--- share, break the rules for them, or nil.
function release.listing_problem(a)
  if type(a.license) ~= "string" or a.license == "" then
    return "license is required"
  end
  if #a.license > 256 then return "license is longer than 256 characters" end

  if type(a.sections) ~= "table" then return "sections.description is required" end
  if a.sections.description == nil then return "sections.description is required" end
  for key in pairs(a.sections) do
    if key ~= "description" and key ~= "installation" and key ~= "security" then
      return "sections." .. tostring(key) .. " is not a section; use description, installation or security"
    end
  end
  for _, name in ipairs({ "description", "installation", "security" }) do
    if a.sections[name] ~= nil then
      local problem = text_problem(a.sections[name], "sections." .. name, 2000, 20000)
      if problem then return problem end
    end
  end
  return nil
end

--- Every rule an `at.happyproto.plugin.v1` artifact must meet, the first
--- broken one answered as a sentence naming the field.
local function artifact_problem(a)
  if type(a) ~= "table" then return "the artifact is missing" end
  if a["$type"] ~= nil and a["$type"] ~= ARTIFACT_TYPE then
    return "the artifact is not an " .. ARTIFACT_TYPE
  end
  local forbidden = forbidden_key(a, "")
  if forbidden then
    return forbidden .. " is not allowed; blobs are verified by their CIDs"
  end

  local problem = blob_problem(a.package, "package", { ["application/wasm"] = true }, MAX_PACKAGE)
    or blob_problem(a.manifest, "manifest", { ["application/json"] = true }, MAX_MANIFEST)
  if problem then return problem end

  if a.banner ~= nil then
    problem = image_problem(a.banner, "banner")
    if problem then return problem end
  end
  problem = release.screenshots_problem(a.screenshots)
  if problem then return problem end

  if not PLUGIN_TYPES[a.pluginType] then
    return "pluginType is not auth, library or interpreter"
  end
  -- Every plugin type requires API version 2 or later; there is no fallback.
  local major = type(a.apiVersion) == "string" and #a.apiVersion <= 16
    and tonumber(a.apiVersion:match("^(%d+)"))
  if not major or major < 2 then
    return "apiVersion must be \"2\" or later"
  end
  if a.capabilities == nil then
    return "capabilities must be declared, even when empty"
  end
  problem = string_list_problem(a.capabilities, "capabilities", 128)
  if problem then return problem end

  if a.pluginType == "library" then
    if type(a.namespace) ~= "string" or a.namespace == "" then
      return "a library must declare its namespace"
    end
    if #a.namespace > 256 then return "namespace is longer than 256 characters" end
  end

  -- A client builds a file-to-interpreter map from these, so a malformed
  -- entry would claim files no project could name. Mirrors HappyView's
  -- loader, which refuses `json` (a project's lexicons) and a repeat.
  if a.pluginType == "interpreter" then
    if type(a.languageId) ~= "string" or a.languageId == "" then
      return "an interpreter must declare its languageId"
    end
    if #a.languageId > 64 then return "languageId is longer than 64 characters" end
    local list = a.fileExtensions
    if not is_list(list) or #list == 0 then
      return "fileExtensions must list 1 to 8 extensions for an interpreter"
    end
    if #list > 8 then return "fileExtensions lists more than 8 extensions" end
    local seen = {}
    for _, e in ipairs(list) do
      if type(e) ~= "string" or not e:match("^[a-z0-9]+$") or #e > 16 then
        return "fileExtensions entries must be 1 to 16 lowercase letters or digits, without the dot"
      end
      if e == "json" then
        return "fileExtensions cannot claim json, which names a project's lexicons"
      end
      if seen[e] then return "fileExtensions lists " .. e .. " twice" end
      seen[e] = true
    end
  end

  if a.allowedHosts ~= nil then
    problem = string_list_problem(a.allowedHosts, "allowedHosts", 256)
    if problem then return problem end
  end

  problem = requires_problem(a.requires)
  if problem then return problem end
  return release.listing_problem(a)
end

--- Whether `s` has the shape of an NSID: at least three dot-separated
--- segments of letters, digits and hyphens, the last a name of letters and
--- digits that starts with a letter.
function release.is_nsid(s)
  if type(s) ~= "string" or #s > 317 then return false end
  local segments = 0
  for segment in (s .. "."):gmatch("([^.]*)%.") do
    segments = segments + 1
    if #segment > 63 or not segment:match("^[A-Za-z0-9][A-Za-z0-9%-]*$") then return false end
  end
  return segments >= 3 and s:match("%.[A-Za-z][A-Za-z0-9]*$") ~= nil
end

--- The most entries each of a template artifact's lists may hold.
release.TEMPLATE_LISTS = {
  { "lexicons", 256 }, { "networkLexicons", 256 }, { "scripts", 512 }, { "variables", 64 }, { "clientScopes", 64 },
}

--- Why a template artifact's `variables` break the lexicon or HappyView's
--- rules for a script variable, or nil.
function release.variables_problem(list)
  local seen = {}
  for i, v in ipairs(list) do
    local field = "variables[" .. i .. "]"
    if type(v) ~= "table" then return field .. " must be an object" end
    if type(v.name) ~= "string" or #v.name > 128 or not v.name:match("^[A-Z][A-Z0-9_]*$") then
      return field .. ".name must be uppercase letters, digits and _, starting with a letter"
    end
    if seen[v.name] then return "variables lists " .. v.name .. " twice" end
    seen[v.name] = true
    if v.description == "" then return field .. ".description is required" end
    local problem = text_problem(v.description, field .. ".description", 300, 3000)
    if problem then return problem end
    if v.required ~= nil and type(v.required) ~= "boolean" then
      return field .. ".required must be true or false"
    end
    if v.default ~= nil and (type(v.default) ~= "string" or #v.default > 3000) then
      return field .. ".default must be a string of at most 3000 characters"
    end
  end
  return nil
end

--- Every rule an `at.happyproto.template.v1` artifact must meet, the first
--- broken one answered as a sentence naming the field. Whether `templateId`
--- is the project's name is left to the caller, which knows the project.
function release.template_problem(a)
  if type(a) ~= "table" then return "the artifact is missing" end
  if a["$type"] ~= nil and a["$type"] ~= release.TEMPLATE_TYPE then
    return "the artifact is not an " .. release.TEMPLATE_TYPE
  end
  local forbidden = forbidden_key(a, "")
  if forbidden then
    return forbidden .. " is not allowed; blobs are verified by their CIDs"
  end

  local problem = blob_problem(a.package, "package", { ["application/gzip"] = true }, release.MAX_TEMPLATE_PACKAGE)
  if problem then return problem end
  problem = release.screenshots_problem(a.screenshots)
  if problem then return problem end

  if not is_project_name(a.templateId) then
    return "templateId must be 1 to 64 lowercase letters, digits and interior hyphens"
  end
  problem = range_problem(a.happyview)
  if problem then return "happyview " .. problem end

  problem = requires_problem(a.requires)
  if problem then return problem end
  for key in pairs(a.requires or {}) do
    if key:sub(1, 4) == "env:" then
      return "requires cannot name " .. key .. "; the HappyView requirement goes in happyview"
    end
  end

  for _, entry in ipairs(release.TEMPLATE_LISTS) do
    local field, max = entry[1], entry[2]
    local list = a[field]
    if list ~= nil then
      if not is_list(list) then return field .. " must be a list" end
      if #list > max then return field .. " lists more than " .. max .. " entries" end
    end
  end
  for _, field in ipairs({ "lexicons", "networkLexicons" }) do
    for i, nsid in ipairs(a[field] or {}) do
      if not release.is_nsid(nsid) then return field .. "[" .. i .. "] is not an NSID" end
    end
  end
  if a.scripts ~= nil then
    problem = string_list_problem(a.scripts, "scripts", 512)
    if problem then return problem end
  end
  if a.clientScopes ~= nil then
    problem = string_list_problem(a.clientScopes, "clientScopes", 512)
    if problem then return problem end
    for i, scope in ipairs(a.clientScopes) do
      if scope == "" or scope:find("[ \t\r\n]") then
        return "clientScopes[" .. i .. "] must be one word"
      end
    end
  end
  if a.variables ~= nil then
    problem = release.variables_problem(a.variables)
    if problem then return problem end
  end
  return release.listing_problem(a)
end

--- Names no sidecar may take. HappyView publishes its own releases as
--- software.release records under this name, straight to its repo and never
--- as a registry project: a sidecar for it would offer HappyView itself to
--- every instance as a plugin to install.
local RESERVED_NAMES = { happyview = true }

--- The most authors, and the most security contacts, a sidecar may list.
local MAX_PEOPLE = 20

--- Every rule a sidecar must meet: `at.happyproto.registry.project`, or
--- `at.happyproto.registry.template` when `kind` is `template`. It is what
--- makes a project a plugin or a template, so it must point at the project
--- and at a publication in its own repo: one pointing elsewhere would let a
--- publisher dress another project up as theirs. The publication is keyed by
--- a TID, as its lexicon says, or by the project's name, as the registry
--- first wrote them.
local function sidecar_problem(r, did, name, kind)
  if type(r) ~= "table" then return "the record has no body" end
  if not is_did(did) or not is_project_name(name) then
    return "the record key is not a project name"
  end
  if RESERVED_NAMES[name] then
    return "the name " .. name .. " is reserved for HappyView's own releases"
  end
  if r.project ~= uri_of(did, PROJECT, name) then
    return "project must be " .. uri_of(did, PROJECT, name)
  end
  local publication = r.publication
  local pinned_did, collection, rkey = parse_uri(type(publication) == "table" and publication.uri)
  if pinned_did ~= did or collection ~= PUBLICATION or not (rkey == name or release.is_tid(rkey)) then
    return "publication must point at a " .. PUBLICATION .. " of " .. did .. ", keyed by a TID"
  end
  if not is_cid(publication.cid) then
    return "publication.cid is not a CID"
  end
  if kind == "template" then
    if r.kind ~= nil and not is_project_name(r.kind) then
      return "kind must be 1 to 64 lowercase letters, digits and interior hyphens"
    end
  elseif not PLUGIN_TYPES[r.pluginType] then
    return "pluginType is not auth, library or interpreter"
  end

  if r.keywords ~= nil then
    if not is_list(r.keywords) then return "keywords must be a list" end
    if #r.keywords > 20 then return "keywords lists more than 20 keywords" end
    for i, keyword in ipairs(r.keywords) do
      local problem = text_problem(keyword, "keywords[" .. i .. "]", 32, 320)
      if problem then return problem end
    end
  end

  if not is_list(r.authors) or #r.authors == 0 then
    return "authors must list at least one author"
  end
  if #r.authors > MAX_PEOPLE then return "authors lists more than " .. MAX_PEOPLE .. " authors" end
  for i, author in ipairs(r.authors) do
    local field = "authors[" .. i .. "]"
    if type(author) ~= "table" then return field .. " must be an object" end
    if author.name == "" then return field .. ".name is required" end
    local problem = text_problem(author.name, field .. ".name", 128, 1280)
    if problem then return problem end
    if author.url ~= nil then
      problem = url_problem(author.url, field .. ".url")
      if problem then return problem end
    end
    if author.email ~= nil and (type(author.email) ~= "string" or #author.email > 320) then
      return field .. ".email must be a string of at most 320 characters"
    end
  end

  if not is_list(r.security) or #r.security == 0 then
    return "security must list at least one contact"
  end
  if #r.security > MAX_PEOPLE then return "security lists more than " .. MAX_PEOPLE .. " contacts" end
  for i, contact in ipairs(r.security) do
    local field = "security[" .. i .. "]"
    if type(contact) ~= "table" then return field .. " must be an object" end
    local has_url = type(contact.url) == "string" and contact.url ~= ""
    local has_email = type(contact.email) == "string" and contact.email ~= ""
    if not has_url and not has_email then
      return field .. " needs a url or an email"
    end
    if contact.url ~= nil then
      local problem = url_problem(contact.url, field .. ".url")
      if problem then return problem end
    end
    if contact.email ~= nil and (type(contact.email) ~= "string" or #contact.email > 320) then
      return field .. ".email must be a string of at most 320 characters"
    end
  end
  return nil
end

--- The manifest's one artifact of `artifact_type`, a plugin's when it is
--- nil. A manifest may carry other ecosystems' artifacts beside it, but two
--- of ours would leave which one to install up to the reader.
local function manifest_artifact(manifest, artifact_type)
  artifact_type = artifact_type or ARTIFACT_TYPE
  if type(manifest) ~= "table" or not is_list(manifest.artifacts) then
    return nil, "the manifest has no artifacts"
  end
  local found
  for _, a in ipairs(manifest.artifacts) do
    if type(a) == "table" and a["$type"] == artifact_type then
      if found then return nil, "the manifest carries more than one " .. artifact_type end
      found = a
    end
  end
  if not found then return nil, "the manifest carries no " .. artifact_type end
  return found, nil
end

--- When a cache row was written, as an RFC 3339 UTC timestamp.
local function now_iso()
  return os.date("!%Y-%m-%dT%H:%M:%SZ")
end

--- The body of a GET to a publisher's own PDS, or nil, why, whether asking
--- again at once could help, and the response when the PDS answered one. The PDS is resolved from the DID
--- document on every call, so a migrated account is followed. This uses
--- `happyview.http` and not `atproto.blob_download`, which refuses plain-http
--- and private hosts. The libraries are required here so that scripts which
--- never fetch don't need them.
local function pds_get(did, path)
  local atproto = require("happyview.atproto")
  local http = require("happyview.http")
  local resolved, endpoint = pcall(atproto.resolve_service_endpoint, did)
  -- The endpoint comes from a DID document its subject controls, so only a
  -- web URL is fetched: anything else could point the request elsewhere. An
  -- endpoint that does not resolve will not resolve a moment later either.
  if not resolved or not is_web_url(endpoint) then
    return nil, "the PDS of " .. tostring(did) .. " could not be resolved", false
  end
  -- pcall: a request that gets no response at all raises.
  local sent, response = pcall(http.get, (endpoint:gsub("/+$", "")) .. path)
  if not sent then
    return nil, "the PDS could not be reached: " .. tostring(response), true
  end
  if type(response) ~= "table" or response.status ~= 200 then
    return nil, "the PDS answered " .. tostring(type(response) == "table" and response.status or response), true,
      type(response) == "table" and response or nil
  end
  if response.body == nil then return nil, "the PDS answered no body", true end
  return response.body
end

--- A record as its own repo's PDS serves it, `{uri, cid, value}`, or nil,
--- why, whether asking again later could help, and whether the PDS answered
--- that it has no such record, as against not answering. The registry never
--- indexes these records, so the CID the PDS answers is the only one there
--- is to check a strongRef against.
local function pds_record(uri)
  local did, collection, rkey = parse_uri(uri)
  if not did then return nil, "not a record at-uri: " .. tostring(uri), false end
  local body, problem, retryable, answered = pds_get(did, "/xrpc/com.atproto.repo.getRecord?repo=" .. url_encode(did)
    .. "&collection=" .. url_encode(collection) .. "&rkey=" .. url_encode(rkey))
  if body == nil then
    local missing = false
    if answered and answered.status == 400 and type(answered.body) == "string" then
      local ok, why = pcall(json.decode, answered.body)
      missing = ok and type(why) == "table" and why.error == "RecordNotFound"
    end
    return nil, problem, retryable, missing
  end
  if type(body) ~= "string" then return nil, "the PDS answered a record that is not text", true end
  local decoded_ok, decoded = pcall(json.decode, body)
  if not decoded_ok or type(decoded) ~= "table" or type(decoded.cid) ~= "string"
      or type(decoded.value) ~= "table" then
    return nil, "the PDS answered something that is not a record", true
  end
  return decoded
end

--- Every record of `collection` in `did`'s repo as its own PDS lists them,
--- `{uri, cid, value}` each, or nil, why, and whether asking again later
--- could help. `com.atproto.repo.listRecords` is paged 100 at a time and
--- read for at most `max_pages` pages; a repo with more answers the first
--- ones and `true` as a fourth value, so a caller can say it stopped short.
--- An entry that is not a record with a CID is left out.
local function pds_list(did, collection, max_pages)
  local out, cursor = {}, nil
  for _ = 1, max_pages do
    local path = "/xrpc/com.atproto.repo.listRecords?repo=" .. url_encode(did)
      .. "&collection=" .. url_encode(collection) .. "&limit=100"
    if cursor then path = path .. "&cursor=" .. url_encode(cursor) end
    local body, problem, retryable = pds_get(did, path)
    if body == nil then return nil, problem, retryable end
    if type(body) ~= "string" then return nil, "the PDS answered a listing that is not text", true end
    local decoded_ok, page = pcall(json.decode, body)
    if not decoded_ok or type(page) ~= "table" or type(page.records) ~= "table" then
      return nil, "the PDS answered something that is not a listing", true
    end
    for _, entry in ipairs(page.records) do
      if type(entry) == "table" and type(entry.uri) == "string" and type(entry.cid) == "string"
          and type(entry.value) == "table" then
        out[#out + 1] = entry
      end
    end
    cursor = type(page.cursor) == "string" and page.cursor ~= "" and page.cursor or nil
    if not cursor or #page.records == 0 then return out, nil, nil, false end
  end
  return out, nil, nil, true
end

-- Far above what the gateway writes, but a document written some other way
-- could be any size, and the cache is served whole.
local MAX_CHANGELOG_TITLE_BYTES = 5000
local MAX_CHANGELOG_MARKDOWN_BYTES = 1048576

--- A changelog document's markdown: markpub content when it carries it, else
--- the plain text every site.standard document has for exactly this purpose.
local function changelog_markdown(v)
  local content = v.content
  if type(content) == "table" and content["$type"] == "at.markpub.markdown"
      and type(content.text) == "table" and type(content.text.markdown) == "string" then
    return content.text.markdown
  end
  if type(v.textContent) == "string" then return v.textContent end
  return nil
end

--- Fetches a version's changelog document from the publisher's PDS and
--- caches it as CHANGELOG_CACHE `<did>:<name>:<version>`. Answers the cached
--- row, or nil, why, and whether asking again later could help. The first
--- fill (a job) and the refresh on read share this, so both accept exactly
--- the same documents.
local function fetch_changelog(our_did, did, name, version, uri)
  local document_did, collection = parse_uri(uri)
  if document_did ~= did or collection ~= DOCUMENT then
    -- Only the publisher's own document is their statement about a release.
    return nil, "the changelog is not a document in the publisher's repo", false
  end

  local fetched, problem, retryable = pds_record(uri)
  if not fetched then return nil, problem, retryable end

  local v = fetched.value
  -- A document of this project's own publication, and no other: anyone's
  -- document could otherwise be presented as this release's notes. One
  -- written before the project's publication moved to a TID key names the
  -- old one.
  if v.site ~= release.publication_uri(our_did, did, name) and v.site ~= uri_of(did, PUBLICATION, name) then
    return nil, "the changelog belongs to another publication", false
  end
  local markdown = changelog_markdown(v)
  if not markdown then return nil, "the changelog has no text", false end
  if #markdown > MAX_CHANGELOG_MARKDOWN_BYTES then
    return nil, "the changelog is longer than " .. MAX_CHANGELOG_MARKDOWN_BYTES .. " bytes", false
  end
  if type(v.title) == "string" and #v.title > MAX_CHANGELOG_TITLE_BYTES then
    return nil, "the changelog title is longer than " .. MAX_CHANGELOG_TITLE_BYTES .. " bytes", false
  end

  local cache = {
    uri = uri,
    title = type(v.title) == "string" and v.title or nil,
    markdown = markdown,
    fetchedAt = now_iso(),
  }
  local record = require("happyview.record")
  record.save_local(CHANGELOG_CACHE, version_state_rkey(did, name, version), cache, our_did)
  return cache
end

--- How many bytes an HTTP body holds. Text arrives as a Lua string and
--- anything that is not UTF-8 as `{["$bytes"] = <base64>}`, whose byte count
--- is worked out from the base64's length rather than by decoding it.
local function byte_length(body)
  if type(body) == "string" then return #body end
  if type(body) == "table" and type(body["$bytes"]) == "string" then
    local digits = #(body["$bytes"]:gsub("=+$", ""))
    return math.floor(digits * 6 / 8)
  end
  return nil
end

--- A request that got no usable answer is tried this many times in one run
--- before the blob counts as failed for that run.
local COPY_ATTEMPTS = 3

--- Copies one blob from the publisher's PDS into this instance's store and
--- answers `{cid, mimeType, size}`, or nil and why.
---
--- The record's claims are not trusted: the size is the bytes' own, and the
--- bytes count only when they hash to the declared CID. They are stored as
--- application/octet-stream, because the store keeps a CID's first type for
--- good, and bytes that turn out not to match must not leave the publisher's
--- claimed type on them. The declared type goes into the answer only after
--- the CID matches, and it is what the registry serves the blob as.
---
--- Only a fetch that reached no PDS or got no usable answer is tried again.
--- Bytes that are too big or hash wrongly would come back the same, and so
--- would a PDS that does not resolve.
local function copy_blob(did, b, types, max_size)
  local declared = type(b) == "table" and type(b.ref) == "table" and b.ref["$link"]
  if type(declared) ~= "string" or #declared > 128 or not declared:match("^b[a-z2-7]+$") then
    return nil, "it has no CID"
  end
  if not types[b.mimeType] then
    return nil, "its type is not accepted: " .. tostring(b.mimeType)
  end

  local path = "/xrpc/com.atproto.sync.getBlob?did=" .. url_encode(did) .. "&cid=" .. url_encode(declared)
  local body, problem, retryable
  for _ = 1, COPY_ATTEMPTS do
    body, problem, retryable = pds_get(did, path)
    if body ~= nil or not retryable then break end
  end
  if body == nil then return nil, problem end

  local size = byte_length(body)
  if not size then return nil, "the PDS answered something that is not bytes" end
  if size > max_size then
    return nil, "it is larger than " .. max_size .. " bytes (" .. size .. ")"
  end

  local blobs = require("happyview.blobs")
  local stored, cid = pcall(blobs.put, body, "application/octet-stream")
  if not stored then return nil, "it could not be stored: " .. tostring(cid) end
  if cid ~= declared then
    return nil, "its bytes hash to " .. tostring(cid) .. ", not the declared " .. declared
  end
  return { cid = cid, mimeType = b.mimeType, size = size }
end

local STATE_SEVERITY = { active = 0, deprecated = 1, unavailable = 2, retired = 3 }

--- The more severe of two states. A project's state applies to every version
--- unless the version's own is worse.
local function worse(a, b)
  if (STATE_SEVERITY[b] or 0) > (STATE_SEVERITY[a] or 0) then return b end
  return a
end

-- What each event type means for installation. Anything else is ignored:
-- ECMA-428 has more event types than a registry needs to act on.
local EVENT_STATE = {
  endOfDevelopment = "deprecated",
  endOfSupport = "deprecated",
  supersededBy = "deprecated",
  endOfDistribution = "unavailable",
  endOfLife = "retired",
}

--- One subject's statuses in rkey order, as events, with the status that
--- decides its state: the last one not withdrawn whose type means something.
local function derive(statuses)
  local sorted = {}
  for _, s in ipairs(statuses or {}) do
    if type(s) == "table" and type(s.record) == "table" and type(s.uri) == "string" then
      sorted[#sorted + 1] = s
    end
  end
  -- A TID sorts by time as a string, so rkey order is creation order.
  table.sort(sorted, function(x, y)
    local _, _, xk = parse_uri(x.uri)
    local _, _, yk = parse_uri(y.uri)
    xk, yk = xk or x.uri, yk or y.uri
    if xk ~= yk then return xk < yk end
    return x.uri < y.uri
  end)

  local withdrawn_by = {}
  for _, s in ipairs(sorted) do
    if s.record.status == "withdrawn" and type(s.record.withdraws) == "string" then
      withdrawn_by[s.record.withdraws] = withdrawn_by[s.record.withdraws] or s.uri
    end
  end

  local events, decider = {}, nil
  for _, s in ipairs(sorted) do
    local r = s.record
    -- Off the firehose these are whatever the publisher wrote, and a view
    -- promises strings.
    local function text(v) if type(v) == "string" then return v end end
    events[#events + 1] = {
      uri = s.uri,
      status = text(r.status),
      kind = text(r.kind),
      reason = text(r.reason),
      supersededBy = text(r.supersededBy),
      withdrawnBy = withdrawn_by[s.uri],
    }
    if EVENT_STATE[r.status] and not withdrawn_by[s.uri] then decider = r end
  end
  return events, decider
end

--- Every stored status of `did` about `subject`, as `{ uri, record }`
--- envelopes for `lifecycle`. Only the publisher's own count: anyone can
--- write a status naming any subject.
local MAX_STATUSES = 1000

local function statuses_about(did, subject)
  local db = require("happyview.db")
  local out, cursor = {}, nil
  repeat
    local query = db.records(STATUS):did(did):where("subject", "=", subject):limit(100)
    if cursor then query = query:cursor(cursor) end
    local page = query:run() or {}
    local rows = page.records or {}
    for _, row in ipairs(rows) do
      out[#out + 1] = { uri = row.uri, record = row.record }
    end
    cursor = page.cursor
  until not cursor or #rows == 0 or #out >= MAX_STATUSES
  return out
end

--- A version's lifecycle, from its own statuses and its project's, each a
--- `{ uri, record }` envelope. The worse of the two states applies, and the
--- status that set it supplies the reason; on a tie the version's own does,
--- since it is the more specific statement.
local function lifecycle(statuses, project_statuses)
  local events, own = derive(statuses)
  local _, inherited = derive(project_statuses)
  local own_state = own and EVENT_STATE[own.status] or "active"
  local inherited_state = inherited and EVENT_STATE[inherited.status] or "active"

  local state, decider = own_state, own
  if STATE_SEVERITY[inherited_state] > STATE_SEVERITY[own_state] then
    state, decider = inherited_state, inherited
  end

  local out = {
    state = state,
    installable = state == "active" or state == "deprecated",
    events = json.to_array(events),
  }
  if decider then
    if type(decider.reason) == "string" then out.reason = decider.reason end
    if type(decider.kind) == "string" then out.kind = decider.kind end
    if decider.status == "supersededBy" and type(decider.supersededBy) == "string" then
      out.supersededBy = decider.supersededBy
    end
  end
  return out
end

-- What each record.index script asks of a record arriving for the first
-- time, shared with the registry.backfill-project job: a record the job
-- stores is exactly one its indexer would have stored. Each answers why the
-- record is refused, or nil. The indexers keep what only an event has (its
-- action, and whether it replays or rewrites a stored row) to themselves.

--- A software.release.project at `<did>/<name>`.
local function project_record_problem(our_did, did, name, r)
  if not is_project_name(name) or type(r) ~= "table" or r.name ~= name then
    return "the project key is not its name"
  end
  local renamed_did, renamed_collection = parse_uri(r.renamedTo)
  if r.renamedTo ~= nil and (renamed_did ~= did or renamed_collection ~= PROJECT) then
    -- A project can alias only its own successor: pointing it at another
    -- repo's project would hand that repo this name's installs.
    return "renamedTo is not a project of this repo"
  end
  if not live_sidecar(our_did, did, name) then return "the project has no sidecar" end
  return nil
end

--- A software.release.manifest of `did`: exactly one valid artifact of its
--- project's kind, for an indexed project of the same repo with a live
--- sidecar: a plugin of the sidecar's type, or a template whose id is the
--- project's name.
local function manifest_record_problem(our_did, did, r)
  local db = require("happyview.db")
  if type(r) ~= "table" then return "the record has no body" end
  local project_did, collection, name = parse_uri(r.project)
  if project_did ~= did or collection ~= PROJECT or not is_project_name(name) then
    return "the manifest names no project of its own repo"
  end
  local sidecar, kind = live_sidecar(our_did, did, name)
  if not sidecar then return "the manifest's project has no sidecar" end
  if not db.get(r.project) then return "the manifest's project is not indexed" end
  local artifact, problem = manifest_artifact(r, release.artifact_type(kind))
  if kind == "template" then
    problem = problem or release.template_problem(artifact)
    if problem then return problem end
    if artifact.templateId ~= name then return "templateId is not the project's name" end
    return nil
  end
  problem = problem or artifact_problem(artifact)
  if problem then return problem end
  if artifact.pluginType ~= (sidecar.record or {}).pluginType then
    return "pluginType is not the one the sidecar declares"
  end
  return nil
end

--- A software.release.version `<name>.<version>` of `did`: naming its own
--- project, and pinning by CID a stored manifest of that project. The CID
--- is checked against the stored row, the only CID the registry holds.
local function version_record_problem(our_did, did, name, version, r)
  local db = require("happyview.db")
  if not is_project_name(name) or not is_release_version(version) then
    return "the version key is not <name>.<version>"
  end
  if type(r) ~= "table" or r.version ~= version or r.project ~= uri_of(did, PROJECT, name) then
    return "the version does not match its key"
  end
  if not live_sidecar(our_did, did, name) then return "the version's project has no sidecar" end
  local ref = r.manifest
  if type(ref) ~= "table" or type(ref.cid) ~= "string" then
    return "the version has no manifest reference"
  end
  local manifest_did, collection = parse_uri(ref.uri)
  local manifest = manifest_did == did and collection == MANIFEST and db.get(ref.uri) or nil
  if not manifest or manifest.cid ~= ref.cid or (manifest.record or {}).project ~= r.project then
    return "the version's manifest is not a stored manifest of its project"
  end
  return nil
end

--- The registry's own state for a version just taken: its VERSION_STATE
--- row, starting `pending` (or `deletedAtSource` when its manifest is gone),
--- the copy of its blobs, and the first fetch of a changelog document in the
--- publisher's own repo. What happened to the manifest before the version
--- arrived still applies: a rewritten one makes it suspect, and a suspect
--- mark or bytes already held outlive a delete and a re-create.
local function index_version(our_did, did, uri, name, version, r)
  local db = require("happyview.db")
  local record = require("happyview.record")
  local jobs = require("happyview.jobs")
  local state_rkey = version_state_rkey(did, name, version)
  local state = db.get(uri_of(our_did, VERSION_STATE, state_rkey))
  local ref = r.manifest
  local marks = project_state(our_did, did, name) or {}
  local rewritten = type(marks.suspectManifests) == "table" and marks.suspectManifests[ref.uri] == true
  local gone = type(marks.deletedManifests) == "table" and marks.deletedManifests[ref.uri] == true
  local previous = state and state.record or {}

  record.save_local(VERSION_STATE, state_rkey, {
    did = did,
    name = name,
    version = version,
    uri = uri,
    manifestUri = ref.uri,
    manifestCid = ref.cid,
    availability = gone and "deletedAtSource" or "pending",
    suspect = previous.suspect == true or rewritten,
    held = previous.held,
  }, our_did)

  if not gone then
    jobs.create("registry.copy-version", { did = did, name = name, version = version })
  end
  -- Only a document in the publisher's own repo is cached: a changelog from
  -- elsewhere is not the publisher's statement about this release.
  local changelog_did, changelog_collection = parse_uri(r.changelog)
  if changelog_did == did and changelog_collection == DOCUMENT then
    jobs.create("registry.fetch-changelog", {
      did = did, name = name, version = version, uri = r.changelog,
    })
  end
end

--- A software.release.channel `<name>:<channel>` (or `<name>.<channel>`) of
--- `did`: naming its own project, and pinning by CID a stored version of that
--- project. The published lexicon names the channel `name`; records from
--- before it name it `channel`.
local function channel_record_problem(our_did, did, name, channel, r)
  local db = require("happyview.db")
  if not name or not is_channel_name(channel) or type(r) ~= "table"
    or (r.name or r.channel) ~= channel or r.project ~= uri_of(did, PROJECT, name) then
    return "the channel does not match its key"
  end
  if not live_sidecar(our_did, did, name) then return "the channel's project has no sidecar" end
  local ref = r.version
  local version_did, collection
  if type(ref) == "table" then version_did, collection = parse_uri(ref.uri) end
  local target = version_did == did and collection == VERSION and db.get(ref.uri) or nil
  if not target or type(ref.cid) ~= "string" or target.cid ~= ref.cid
    or (target.record or {}).project ~= r.project then
    return "the channel's version is not a stored version of its project"
  end
  return nil
end

--- The registry's own state for a channel just taken: a mark left by its
--- earlier delete is cleared, so it resolves again.
local function index_channel(our_did, did, name, channel)
  local state = project_state(our_did, did, name)
  if state and type(state.deletedChannels) == "table" and state.deletedChannels[channel] then
    state.deletedChannels[channel] = nil
    if next(state.deletedChannels) == nil then state.deletedChannels = nil end
    save_project_state(our_did, did, name, state)
  end
end

--- A software.release.status of `did`, about a stored version or project of
--- its own with a live sidecar. What `lifecycle` reads from a status is
--- checked, so a stored status always means what it says: `supersededBy`
--- names a version when that is the event, and a withdrawal names a stored
--- status about the same subject.
local function status_record_problem(our_did, did, r)
  local db = require("happyview.db")
  if type(r) ~= "table" then return "the record has no body" end

  local subject_did, collection, rkey = parse_uri(r.subject)
  if subject_did ~= did then return "subject is not a record of this repo" end
  local name
  if collection == PROJECT then
    name = is_project_name(rkey) and rkey or nil
  elseif collection == VERSION then
    name = split_rkey(rkey)
  end
  if not name then return "subject is not a version or project" end
  if not live_sidecar(our_did, did, name) then return "the project has no sidecar" end
  if not db.get(r.subject) then return "subject is not indexed" end

  if type(r.status) ~= "string" or r.status == "" or #r.status > 64 then
    return "status must be a string"
  end
  -- HappyView stores a record without checking it against its lexicon, so
  -- the lexicon's limits hold only if they are checked here, as putStatus
  -- checks them for a status it writes.
  if r.kind ~= nil and (type(r.kind) ~= "string" or #r.kind > 64) then
    return "kind must be a string of at most 64 characters"
  end
  if r.reason ~= nil then
    local problem = text_problem(r.reason, "reason", 300, 3000)
    if problem then return problem end
  end
  if r.status == "supersededBy" and not is_release_version(r.supersededBy) then
    return "supersededBy must name a version"
  end
  if r.status == "withdrawn" then
    local target_did, target_collection = parse_uri(r.withdraws)
    local target = target_did == did and target_collection == STATUS and db.get(r.withdraws) or nil
    if not target then return "withdraws must name a stored status of this repo" end
    if (target.record or {}).subject ~= r.subject then
      return "withdraws must name a status about the same subject"
    end
  end
  return nil
end

--- What a sidecar's record.index script does with an event, for a sidecar of
--- `kind`, `plugin` or `template`: true stores it, nil skips it.
---
--- Every other release record is judged against a live sidecar, so this one
--- is judged on its own: the gateway writes it before the project, and
--- waiting for the project here would leave the project with nothing to be
--- judged against.
---
--- The sidecar pins its publication by CID, so a new sidecar is the only
--- event that says the publication changed. Each new one re-reads it in a
--- job: a publication is not indexed, and fetching it here would spend a
--- record event's budget on another repo's network round trip.
---
--- A delete keeps the row, because versions already indexed stay served and
--- their views read it, and marks the project's state so it takes no new
--- releases. Writing the sidecar again clears the mark.
---
--- Every other record is indexed only while a live sidecar exists, and one
--- that arrived without one was skipped for good. So a sidecar that arrives,
--- or comes back, after the project's records queues
--- registry.backfill-project, which reads them from the publisher's PDS and
--- stores those the indexers would have taken. A replay or an edit of a live
--- sidecar queues none: nothing was skipped meanwhile.
---
--- A project is a plugin or a template for good. Its manifests were checked
--- as that kind when indexed, so a sidecar of the other kind, deleted or
--- not, keeps this one out.
function release.index_sidecar(our_did, input, kind)
  local log = require("internal.logging")
  local db = require("happyview.db")
  local jobs = require("happyview.jobs")
  local did, name, r = input.did, input.rkey, input.record

  if input.action == "delete" then
    -- Only a sidecar the registry stored has a project to withdraw; marking
    -- any other would write state for a project that was never indexed.
    if is_project_name(name) and db.get(input.uri) then
      local state = project_state(our_did, did, name) or {}
      state.sidecarDeleted = true
      save_project_state(our_did, did, name, state)
      release.stamp_state(our_did, did, name)
      log.info("registry: sidecar deleted; the project takes no new releases", { did = did, name = name })
    end
    return nil
  end

  local problem = sidecar_problem(r, did, name, kind)
  local _, held = release.sidecar(did, name)
  if not problem and held and held ~= kind then
    problem = "the project is already a " .. held
  end
  if problem then
    log.info("registry: sidecar refused", { did = did, name = name, reason = problem })
    return nil
  end

  local stored = prior_row(input.uri, input.record)
  -- Every manifest was checked against the sidecar's type when indexed, so a
  -- new type would leave them all of the wrong one.
  if kind == "plugin" and stored and (stored.record or {}).pluginType ~= r.pluginType then
    log.warn("registry: sidecar changed its plugin type; keeping the first", { did = did, name = name })
    return nil
  end

  local state = project_state(our_did, did, name)
  local revived = state and state.sidecarDeleted
  if revived then
    state.sidecarDeleted = nil
    save_project_state(our_did, did, name, state)
  end
  release.stamp_state(our_did, did, name, { kind = kind, sidecar = r })
  -- A replayed cursor: the publication it pins is already being fetched.
  if stored and not revived and same_value(stored.record, r) then return nil end

  jobs.create("registry.fetch-publication", {
    did = did, name = name, uri = r.publication.uri, cid = r.publication.cid,
  })
  if not stored or revived then
    jobs.create("registry.backfill-project", { did = did, name = name })
  end
  return true
end
-- @endblock

-- @block registry
-- What the registry's queries share: paging, and naming the publisher.

--- The DID an `at-identifier` names, and the handle if one was confirmed.
---
--- A handle is resolved through `happyview.atproto`, whose `resolve_identity`
--- confirms it in both directions -- a one-directional match is how a handle
--- gets impersonated, and here it would let anyone who controls their own DNS
--- show another publisher's plugins under their name. Wrapped in `pcall`
--- because an older `happyview.atproto` has no such export, which reads as an
--- unresolvable identifier rather than an error.
local function resolve_actor(actor)
  if type(actor) ~= "string" or actor == "" then return nil end
  if is_did(actor) then return actor, nil end

  local atproto = require("happyview.atproto")
  local ok, identity = pcall(atproto.resolve_identity, actor)
  if not ok or type(identity) ~= "table" or not is_did(identity.did) then
    return nil
  end
  return identity.did, identity.handle
end

--- The handle a DID's document claims, when it is confirmed both ways, or nil.
---
--- Best-effort and deliberately separate from `resolve_actor`: a lookup that
--- fails must not turn an indexed project into a refusal, so this answers nil
--- where `resolve_actor` answers "no such publisher".
local function handle_for(did)
  if not is_did(did) then return nil end

  local atproto = require("happyview.atproto")
  local ok, identity = pcall(atproto.resolve_identity, did)
  if not ok or type(identity) ~= "table" then return nil end
  return identity.handle
end

--- One record written to the caller's own repo with `happyview.record`'s
--- `create` or `put`, answered as `{uri, cid}`, or nil and the error text.
--- The text can name the caller's session or their PDS, so a procedure logs
--- it rather than returning it.
---
--- No `validate` option: HappyView checks a record against a lexicon it
--- holds, and the publisher's PDS validates what it can resolve and accepts
--- what it can't. Asking for `validate = true` would make every PDS that
--- can't resolve these lexicons refuse the write.
local function caller_write(op, target, body, opts)
  local record = require("happyview.record")
  local ok, written = pcall(record[op], target, body, opts)
  if not ok then return nil, tostring(written) end
  if type(written) ~= "table" or type(written.uri) ~= "string" or type(written.cid) ~= "string" then
    return nil, "the write answered no record reference"
  end
  return { uri = written.uri, cid = written.cid }
end

--- AccountMoved, when a write failed because the caller's account moved to
--- another PDS after they signed in, or nil. Their session can't follow it,
--- so the same call keeps failing until they sign in again, where a retry
--- can fix an Upstream. A field of `release`, not a local of its own, to
--- keep the main chunk under Lua's limit of 200 locals.
function release.moved_failure(err)
  if type(err) == "string" and err:find("error: ACCOUNT_MOVED", 1, true) then
    return failure(
      "AccountMoved",
      "your account moved to another PDS since you signed in; sign in again, then make the same call"
    )
  end
  return nil
end

--- The gateway's bound on release notes. The lexicon's is an outer limit;
--- this is what hpy is told to stay under.
local MAX_CHANGELOG_BYTES = 20000

--- Why release notes can't be written, or nil. Absent and empty both mean
--- none.
local function changelog_problem(markdown)
  if markdown == nil or markdown == "" then return nil end
  return text_problem(markdown, "changelog", MAX_CHANGELOG_BYTES, MAX_CHANGELOG_BYTES)
end

--- The site.standard.document a version's release notes are written as,
--- under the project's own publication, `site`, so the registry will cache
--- it.
local function changelog_document(site, version, display_name, markdown)
  return {
    ["$type"] = DOCUMENT,
    site = site,
    path = "/changelog/" .. version,
    title = display_name .. " " .. version,
    publishedAt = now_iso(),
    textContent = markdown,
    content = {
      ["$type"] = "at.markpub.markdown",
      text = { ["$type"] = "at.markpub.text", markdown = markdown },
      flavor = "commonmark",
    },
  }
end

--- The name a project is shown by: its cached publication's, else its own.
local function display_name(our_did, did, name)
  local state = project_state(our_did, did, name)
  local publication = state and state.publication
  if type(publication) == "table" and type(publication.name) == "string" and publication.name ~= "" then
    return publication.name
  end
  return name
end

--- Whether the registry saw a manifest of this project rewritten or deleted
--- at its source. A version on such a manifest is still indexed and served,
--- but marked `suspect` (or left `deletedAtSource`), and HappyView refuses
--- to install a suspect version, so the gateway never puts a new one there.
local function manifest_marked(our_did, did, name, manifest_uri)
  local marks = project_state(our_did, did, name) or {}
  for _, field in ipairs({ "suspectManifests", "deletedManifests" }) do
    if type(marks[field]) == "table" and marks[field][manifest_uri] then return true end
  end
  return false
end

--- Whether a channel may point at a version of the caller's project: the
--- version's lifecycle from its own statuses and the project's.
local function release_lifecycle(did, name, version)
  local row = version and release.row(did, VERSION, name, version)
  local own = row and statuses_about(did, row.uri) or {}
  return lifecycle(own, statuses_about(did, uri_of(did, PROJECT, name)))
end

--- The paging arguments a registry query accepts, clamped. A caller-supplied
--- limit is never trusted as a page size: a fraction is floored, and one
--- that is not a finite number reads as the default.
local function registry_page(input)
  local limit = tonumber(input.limit)
  if not limit or limit ~= limit or limit == math.huge or limit == -math.huge then limit = 50 end
  limit = math.floor(limit)
  if limit < 1 then limit = 1 end
  if limit > 100 then limit = 100 end
  return math.tointeger(limit) or limit, input.cursor
end

--- The page on happyproto.at a project's publication links to: a plugin's
--- under /plugins, a template's under /templates.
local function page_url(did, name, kind)
  return "https://happyproto.at/" .. (kind == "template" and "templates" or "plugins") .. "/" .. did .. "/" .. name
end

--- Seconds since the epoch for an RFC 3339 UTC timestamp, or nil. Worked out
--- by hand because `os.time` reads a date table as local time.
local function iso_seconds(s)
  if type(s) ~= "string" then return nil end
  local y, mo, d, h, mi, sec = s:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)")
  if not y then return nil end
  y, mo, d = tonumber(y), tonumber(mo), tonumber(d)
  if mo <= 2 then y = y - 1 end
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local doy = math.floor((153 * ((mo + 9) % 12) + 2) / 5) + d - 1
  local days = era * 146097 + yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy - 719468
  return days * 86400 + tonumber(h) * 3600 + tonumber(mi) * 60 + tonumber(sec)
end

--- How old a cached changelog may be before a read fetches it again.
local CHANGELOG_TTL = 3600

--- A row's indexed time. A row the gateway mirrored has none until the
--- network echoes it, and the views promise one, so it reads as now.
local function indexed_at(row)
  if type(row) == "table" and type(row.indexed_at) == "string" then return row.indexed_at end
  return now_iso()
end

local function text_or_nil(v)
  if type(v) == "string" then return v end
  return nil
end

--- A version's changelog for its view. With `refresh`, a cached copy whose
--- last fetch or attempt is over an hour old is fetched again first.
---
--- A refresh that fails, or raises, keeps the cached copy, since stale notes
--- are better than none, and stamps `checkedAt` on it. The next refresh waits
--- an hour from that attempt, so a document that can never be fetched again,
--- or a PDS that is slow to say so, costs one request an hour and not one
--- per read.
local function changelog_view(our_did, did, name, version, document, refresh)
  local db = require("happyview.db")
  local rkey = version_state_rkey(did, name, version)
  local row = db.get(uri_of(our_did, CHANGELOG_CACHE, rkey))
  local cache = row and type(row.record) == "table" and row.record or nil
  -- A cache of some other document is not this version's notes.
  if not cache or cache.uri ~= document or type(cache.markdown) ~= "string" then return nil end

  local last = math.max(iso_seconds(cache.fetchedAt) or 0, iso_seconds(cache.checkedAt) or 0)
  if refresh and os.time() - last > CHANGELOG_TTL then
    local ok, fresh, problem = pcall(fetch_changelog, our_did, did, name, version, document)
    if ok and fresh then
      cache = fresh
    else
      local log = require("internal.logging")
      log.warn("registry: changelog refresh failed; serving the cached copy", {
        did = did, name = name, version = version, problem = ok and problem or tostring(fresh),
      })
      cache.checkedAt = now_iso()
      local record = require("happyview.record")
      local stamped, why = pcall(record.save_local, CHANGELOG_CACHE, rkey, cache, our_did)
      if not stamped then
        log.warn("registry: could not record the changelog refresh attempt", { error = tostring(why) })
      end
    end
  end
  return {
    uri = cache.uri,
    title = text_or_nil(cache.title) or "",
    markdown = cache.markdown,
    fetchedAt = text_or_nil(cache.fetchedAt) or now_iso(),
  }
end

--- A version's VERSION_STATE record, or nil when the registry never indexed
--- it.
local function version_state(our_did, did, name, version)
  local db = require("happyview.db")
  local row = db.get(uri_of(our_did, VERSION_STATE, version_state_rkey(did, name, version)))
  return row and type(row.record) == "table" and row.record or nil
end

--- The `versionView` of one indexed version, or nil when it isn't indexed.
--- `opts.project_statuses` may be passed in when the caller already read
--- them. `opts.refresh` lets a stale changelog be fetched again before
--- answering; a list leaves it off, since one page would otherwise wait on a
--- fetch per version.
---
--- Everything comes from what the registry stored: the version as first seen,
--- the manifest it pinned, and the state the indexer and the copy job keep.
--- The state's bookkeeping (`held`, `failed`) stays out of the view.
local function version_view(our_did, did, name, version, opts)
  opts = opts or {}
  local db = require("happyview.db")
  local row = release.row(did, VERSION, name, version)
  local uri = row and row.uri
  local state = version_state(our_did, did, name, version)
  if not row or type(row.record) ~= "table" or not state then return nil end
  local manifest = type(state.manifestUri) == "string" and db.get(state.manifestUri) or nil
  if not manifest or manifest.cid ~= state.manifestCid then return nil end
  local _, kind = release.sidecar(did, name)
  local artifact = manifest_artifact(manifest.record, release.artifact_type(kind))
  if not artifact then return nil end

  local project_statuses = opts.project_statuses or statuses_about(did, uri_of(did, PROJECT, name))
  return {
    uri = uri,
    cid = row.cid,
    did = did,
    name = name,
    version = version,
    manifest = { uri = state.manifestUri, cid = state.manifestCid },
    artifact = artifact,
    changelog = changelog_view(our_did, did, name, version, row.record.changelog, opts.refresh),
    availability = text_or_nil(state.availability) or "pending",
    suspect = state.suspect == true,
    lifecycle = lifecycle(statuses_about(did, uri), project_statuses),
    indexedAt = indexed_at(row),
  }
end

--- The banner of a version's artifact as a `bannerView`, or nil.
local function banner_view(artifact)
  local banner = type(artifact) == "table" and artifact.banner
  local image = type(banner) == "table" and banner.image
  local cid = type(image) == "table" and type(image.ref) == "table" and image.ref["$link"]
  if type(cid) ~= "string" then return nil end
  return {
    cid = cid,
    -- The host may hand an integer over as a float, and the view says integer.
    width = math.tointeger(banner.width) or banner.width,
    height = math.tointeger(banner.height) or banner.height,
    alt = text_or_nil(banner.alt),
  }
end

--- A sidecar's list of objects with only the string fields its lexicon
--- declares, and at most MAX_PEOPLE of them. HappyView stores a record as
--- written, so a key the lexicon never named, or a row stored before the
--- count was bounded, would otherwise reach every reader unbounded.
local function declared_list(list, keys)
  local out = {}
  if not is_list(list) then return json.to_array(out) end
  for _, item in ipairs(list) do
    if #out >= MAX_PEOPLE then break end
    if type(item) == "table" then
      local kept = {}
      for _, key in ipairs(keys) do kept[key] = text_or_nil(item[key]) end
      out[#out + 1] = kept
    end
  end
  return json.to_array(out)
end

--- The `projectView` of a plugin or template project, or nil when it has no
--- sidecar or its project is not indexed.
---
--- A deleted sidecar keeps its row, but the project no longer answers: it is
--- left out of search and getProject, and its channels stop resolving, so no
--- new install finds it. Its versions stay served by exact version, so an
--- instance that installed one keeps reloading it. Writing the sidecar again
--- revives it. `handle` is the one the caller already confirmed, `false` when the caller
--- already knows there is none, or nil to look it up; a lookup that fails
--- only leaves it out.
local function project_view(our_did, did, name, handle)
  local db = require("happyview.db")
  local sidecar, kind = release.sidecar(did, name)
  if not sidecar or type(sidecar.record) ~= "table" then return nil end
  local s = sidecar.record
  local project_uri = uri_of(did, PROJECT, name)
  -- The sidecar is indexed on its own, before its project, so one with no
  -- project behind it describes nothing: answering it would let an account
  -- that writes only sidecars fill the catalogue every instance pages.
  local project = db.get(project_uri)
  if not project then return nil end
  local state = project_state(our_did, did, name) or {}
  if state.sidecarDeleted then return nil end

  local pin = type(s.publication) == "table" and s.publication or {}
  local cached = type(state.publication) == "table" and state.publication or nil
  local publication
  if cached then
    publication = {
      uri = cached.uri, cid = cached.cid, name = cached.name,
      description = text_or_nil(cached.description), url = cached.url, icon = text_or_nil(cached.icon),
    }
  else
    -- Not fetched yet: the sidecar's pin and the project's own name stand in.
    publication = { uri = pin.uri, cid = pin.cid, name = name, url = page_url(did, name, kind) }
  end

  local project_statuses = statuses_about(did, project_uri)
  local channels, latest = {}, nil
  local page = db.records(CHANNEL):did(did):where("project", "=", project_uri):limit(100):run() or {}
  for _, row in ipairs(page.records or {}) do
    local r = row.record
    -- Keyed by the record key, as resolveChannel looks a channel up; a record
    -- whose own channel disagrees with its key is not answered as either.
    local channel_project, channel = split_rkey(row.rkey)
    local ref = type(r) == "table" and channel_project == name and (r.name or r.channel) == channel and r.version
    -- A channel under both key schemes is answered from its colon key.
    if ref and channels[channel] and not row.rkey:find(":", 1, true) then ref = nil end
    local version_did, collection, rkey
    if type(ref) == "table" then version_did, collection, rkey = parse_uri(ref.uri) end
    local version_name, version = split_rkey(rkey)
    local deleted = type(state.deletedChannels) == "table" and state.deletedChannels[channel] == true
    local version_state_row = not deleted and version_did == did and collection == VERSION
      and version_name == name and version_state(our_did, did, name, version) or nil
    if version_state_row and is_channel_name(channel) then
      channels[channel] = {
        version = version,
        uri = ref.uri,
        cid = ref.cid,
        state = lifecycle(statuses_about(did, ref.uri), project_statuses).state,
        availability = text_or_nil(version_state_row.availability) or "pending",
      }
      if channel == "latest" then latest = version_state_row end
    end
  end

  local banner
  if latest and type(latest.manifestUri) == "string" then
    local manifest = db.get(latest.manifestUri)
    if manifest and manifest.cid == latest.manifestCid then
      banner = banner_view((manifest_artifact(manifest.record)))
    end
  end

  if handle == nil then handle = handle_for(did) end
  return {
    uri = project_uri,
    cid = project.cid,
    did = did,
    handle = handle or nil,
    name = name,
    type = kind,
    sidecar = { uri = sidecar.uri or uri_of(did, release.SIDECARS[kind], name), cid = sidecar.cid },
    publication = publication,
    pluginType = kind == "plugin" and text_or_nil(s.pluginType) or nil,
    kind = kind == "template" and text_or_nil(s.kind) or nil,
    keywords = json.to_array(type(s.keywords) == "table" and s.keywords or {}),
    authors = declared_list(s.authors, { "name", "url", "email" }),
    security = declared_list(s.security, { "url", "email" }),
    channels = channels,
    banner = banner,
    lifecycle = { state = lifecycle(project_statuses, {}).state },
    indexedAt = indexed_at(project),
  }
end
-- @endblock
