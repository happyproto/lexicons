-- at.happyproto.actor.markNotificationsRead
--
-- Mark the caller's notifications read, in their preferences space: `ids`
-- one by one, or `all` of them. `all` reads everything the space held as
-- of this call, so a notification that arrives later is still unread.
--
-- Without a space yet, there is nowhere to keep the read state: what is
-- marked is marked copied at the provisioner, and is not shown again.
--
-- Customers and staff only, either gate admitting; each fails closed.

-- @prelude gate, validate, provisioner, preferences

local MAX_IDS = 100

--- The caller's unread count once marked.
local function unread_count(stored, seen_at)
  local n = 0
  for _, s in ipairs(stored) do
    if not preferences.notification_view(s.id, s.record, seen_at).read then n = n + 1 end
  end
  return n
end

function handle(input, ctx)
  if not ctx.caller_did or ctx.caller_did == "" then
    return failure("AuthRequired", "This endpoint requires an authenticated caller.")
  end
  if not is_uuid(input.idempotencyKey) then
    return failure("InvalidRequest", "idempotencyKey must be a UUID.")
  end
  local ids = input.ids
  local all = input.all == true
  if ids ~= nil then
    if type(ids) ~= "table" or #ids > MAX_IDS then
      return failure("InvalidRequest", "ids must list at most " .. MAX_IDS .. " notifications.")
    end
    for _, id in ipairs(ids) do
      if type(id) ~= "string" or #id > 128 then
        return failure("InvalidRequest", "Each of ids must be a notification's id.")
      end
    end
  end
  if not all and (ids == nil or #ids == 0) then
    return failure("InvalidRequest", "Give ids, or all.")
  end
  if gate_customer(ctx) ~= nil and gate_admin(ctx) ~= nil then
    return failure("Forbidden", "Only customers and staff have notifications.")
  end

  local status, account = provisioner(ctx, "GET", "/v1/account")
  if status ~= 200 or type(account) ~= "table" then
    return provisioner_failure(status, account)
  end
  local uri, why = preferences.space(ctx, false, account)
  if why then return failure("Upstream", "Your notifications could not be saved.") end

  if not uri then
    local pending_status, body = provisioner(ctx, "GET", "/v1/account/notifications/pending")
    if pending_status ~= 200 or type(body) ~= "table" then
      return provisioner_failure(pending_status, body)
    end
    local marking, left = {}, 0
    local wanted = {}
    for _, id in ipairs(ids or {}) do wanted[id] = true end
    for _, n in ipairs(body.notifications or {}) do
      if type(n) == "table" and type(n.id) == "string" then
        if all or wanted[n.id] then marking[#marking + 1] = n.id else left = left + 1 end
      end
    end
    if #marking > 0 then
      local marked, refused = provisioner(ctx, "POST", "/v1/account/notifications/delivered",
        { ids = json.to_array(marking) }, input.idempotencyKey)
      if marked ~= 200 then return provisioner_failure(marked, refused) end
    end
    return { unreadCount = left }
  end

  local stored = preferences.stored_notifications(ctx, uri)
  if not stored then return failure("Upstream", "Your notifications could not be saved.") end
  local state = preferences.read(ctx, uri, preferences.NOTIFICATION_STATE)
  if state == nil then return failure("Upstream", "Your notifications could not be saved.") end
  local seen_at = state and state.seenAt or nil

  if all then
    local newest = stored[1] and stored[1].record.createdAt or nil
    if newest and (seen_at == nil or newest > seen_at) then
      if not preferences.write(uri, preferences.NOTIFICATION_STATE, { seenAt = newest }) then
        return failure("Upstream", "Your notifications could not be saved.")
      end
      seen_at = newest
    end
    return { unreadCount = unread_count(stored, seen_at) }
  end

  local wanted = {}
  for _, id in ipairs(ids) do wanted[id] = true end
  local now = require("internal.time")
  local read_at = now.to_iso8601(now.now())
  local space = spaces.get(uri)
  for _, s in ipairs(stored) do
    if wanted[s.id] and not preferences.notification_view(s.id, s.record, seen_at).read then
      s.record.readAt = read_at
      s.record["$type"] = preferences.NOTIFICATION
      local ok, err = pcall(function()
        return space:put_record({ collection = preferences.NOTIFICATION, rkey = s.id, record = s.record })
      end)
      if not ok then
        log.warn("could not mark a notification read", { id = s.id, error = tostring(err) })
        return failure("Upstream", "Your notifications could not be saved.")
      end
    end
  end
  return { unreadCount = unread_count(stored, seen_at) }
end
