-- at.happyproto.actor.listNotifications
--
-- The caller's notifications, newest first, for the dashboard's bell and its
-- notifications page. Every owner notice and maintenance notice the
-- provisioner queues for the caller is one.
--
-- Each read first copies the caller's new notifications from the provisioner
-- into their preferences space, as the owner, and marks them copied there;
-- from then on the space holds them, with their read state. The provisioner's
-- answer names the space, so a read makes no other call to it. The space keeps
-- the newest KEEP for KEEP_DAYS. Without a space yet (contact email off, or
-- no sign-in since it was made), they are read from the provisioner as they
-- are and none is read.
--
-- Any signed-in account: customers, staff, and project and organization
-- members alike. The provisioner answers for the caller alone, by the DID
-- HappyView authenticated (X-Actor-Did), so nobody reaches another account's
-- notifications, and an account it has none for gets none.

-- @prelude gate, validate, provisioner, preferences

local DEFAULT_LIMIT = 20
local MAX_LIMIT = 50

--- Whether `n` comes after the cursor, `<createdAt>|<id>` of the last one
--- answered.
local function after(n, cursor)
  local at, id = cursor:match("^(.-)|(.*)$")
  if not at then return true end
  if n.createdAt ~= at then return n.createdAt < at end
  return n.id < id
end

function handle(input, ctx)
  if not ctx.caller_did or ctx.caller_did == "" then
    return failure("AuthRequired", "This endpoint requires an authenticated caller.")
  end
  local limit = tonumber(input.limit) or DEFAULT_LIMIT
  if limit ~= math.floor(limit) or limit < 1 or limit > MAX_LIMIT then
    return failure("InvalidRequest", "limit must be a whole number from 1 to " .. MAX_LIMIT .. ".")
  end
  local cursor = input.cursor
  if cursor ~= nil and (type(cursor) ~= "string" or #cursor > 256) then
    return failure("InvalidRequest", "cursor is not one this endpoint gave out.")
  end
  local unread_only = input.unreadOnly == true or input.unreadOnly == "true"
  local status, pending = provisioner(ctx, "GET", "/v1/account/notifications/pending")
  if status ~= 200 or type(pending) ~= "table" then
    return provisioner_failure(status, pending)
  end
  local uri, why = preferences.space(ctx, false, pending)
  if why then return failure("Upstream", "Your notifications could not be read.") end

  local all = {}
  if uri then
    local stored, refused = preferences.sync_notifications(ctx, uri, pending)
    if not stored then return refused end
    local state = preferences.read(ctx, uri, preferences.NOTIFICATION_STATE)
    if state == nil then return failure("Upstream", "Your notifications could not be read.") end
    local seen_at = state and state.seenAt or nil
    for _, n in ipairs(stored) do
      all[#all + 1] = preferences.notification_view(n.id, n.record, seen_at)
    end
  else
    for _, n in ipairs(pending.notifications or {}) do
      local record = preferences.notification_record(n)
      if record then all[#all + 1] = preferences.notification_view(n.id, record, nil) end
    end
    table.sort(all, function(a, b)
      if a.createdAt ~= b.createdAt then return a.createdAt > b.createdAt end
      return a.id > b.id
    end)
  end

  local unread = 0
  for _, n in ipairs(all) do
    if not n.read then unread = unread + 1 end
  end
  local page, more = {}, false
  for _, n in ipairs(all) do
    if (not unread_only or not n.read) and (cursor == nil or after(n, cursor)) then
      if #page == limit then
        more = true
        break
      end
      page[#page + 1] = n
    end
  end
  local out = { notifications = json.to_array(page), unreadCount = unread }
  if more then
    local last = page[#page]
    out.cursor = last.createdAt .. "|" .. last.id
  end
  return out
end
