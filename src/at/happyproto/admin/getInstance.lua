-- at.happyproto.admin.getInstance
--
-- One project as the staff project page shows it, by id or slug, deleted or
-- not: its plans, host, owner and payer, latest usage, records this period,
-- billing, domains, recent operations and the collections it indexes. From
-- the provisioner's /v1/admin/tenants/:key, which audit-logs every read.
-- Staff only.

-- @prelude gate, validate, provisioner, urlencode, records, scaler, json, instance

local function flag(v)
  if type(v) == "boolean" then return v end
  return nil
end

local function list(v, map)
  local out = {}
  for _, item in ipairs(type(v) == "table" and v or {}) do
    local mapped = map(item)
    if mapped ~= nil then out[#out + 1] = mapped end
  end
  return json.to_array(out)
end

local function plan(p)
  if type(p) ~= "table" or type(p.id) ~= "string" then return nil end
  return {
    id = p.id,
    name = text_or_nil(p.name),
    memoryMb = number_or_nil(p.memory_mb),
    cpuMillis = number_or_nil(p.cpu_millis),
    diskGb = number_or_nil(p.disk_gb),
  }
end

local function host(h)
  if type(h) ~= "table" or type(h.id) ~= "string" then return nil end
  return {
    id = h.id,
    name = text_or_nil(h.name),
    state = text_or_nil(h.state),
    memoryMb = number_or_nil(h.memory_mb),
    diskGb = number_or_nil(h.disk_gb),
    lastSeenAt = text_or_nil(h.last_seen_at),
  }
end

local function usage(u)
  u = type(u) == "table" and u or {}
  local latest = nil
  if type(u.latest) == "table" and type(u.latest.hour) == "string" then
    local l = u.latest
    latest = {
      hour = l.hour,
      cpuUsec = number_or_nil(l.cpu_usec),
      memAvgBytes = number_or_nil(l.mem_avg_bytes),
      memPeakBytes = number_or_nil(l.mem_peak_bytes),
      egressBytes = number_or_nil(l.egress_bytes),
      ingressBytes = number_or_nil(l.ingress_bytes),
      diskAvgBytes = number_or_nil(l.disk_avg_bytes),
      diskPeakBytes = number_or_nil(l.disk_peak_bytes),
      seats = number_or_nil(l.seats),
      apiClients = number_or_nil(l.api_clients),
      partial = l.partial == true,
    }
  end
  local xrpc = nil
  if type(u.xrpc_24h) == "table" then
    local x = u.xrpc_24h
    xrpc = { query = number_or_nil(x.query) or 0, procedure = number_or_nil(x.procedure) or 0, other = number_or_nil(x.other) or 0 }
  end
  return { latest = latest, gaps7d = number_or_nil(u.gaps_7d) or 0, xrpc24h = xrpc }
end

local function billing(b)
  if type(b) ~= "table" or type(b.status) ~= "string" then return nil end
  local pending = nil
  if type(b.pending_plan) == "table" and type(b.pending_plan.plan) == "string" then
    pending = { plan = b.pending_plan.plan, at = text_or_nil(b.pending_plan.at) }
  end
  local hold = nil
  if type(b.hold) == "table" and type(b.hold.at) == "string" then
    hold = { at = b.hold.at, reason = text_or_nil(b.hold.reason) }
  end
  return {
    status = b.status,
    comped = b.comped == true,
    subscriptionId = text_or_nil(b.subscription_id),
    customerId = text_or_nil(b.customer_id),
    provider = text_or_nil(b.provider),
    livemode = flag(b.livemode),
    trialEndsAt = text_or_nil(b.trial_ends_at),
    currentPeriodEnd = text_or_nil(b.current_period_end),
    cancelAtPeriodEnd = b.cancel_at_period_end == true,
    pendingPlan = pending,
    hold = hold,
    unsubscribedAt = text_or_nil(b.unsubscribed_at),
    unsubscribedReason = text_or_nil(b.unsubscribed_reason),
    discounted = b.discounted == true,
  }
end

local function domain(d)
  if type(d) ~= "table" or type(d.hostname) ~= "string" then return nil end
  return {
    hostname = d.hostname,
    state = text_or_nil(d.state),
    createdAt = text_or_nil(d.created_at),
    verifiedAt = text_or_nil(d.verified_at),
    lastCheckError = text_or_nil(d.last_check_error),
  }
end

local function operation(o)
  if type(o) ~= "table" or type(o.id) ~= "string" then return nil end
  return {
    id = o.id,
    kind = text_or_nil(o.kind),
    status = text_or_nil(o.status),
    step = text_or_nil(o.step),
    errorCode = text_or_nil(o.error_code),
    errorMessage = text_or_nil(o.error_message),
    requestedBy = text_or_nil(o.requested_by),
    createdAt = text_or_nil(o.created_at),
    finishedAt = text_or_nil(o.finished_at),
  }
end

local function collection(c)
  if type(c) ~= "table" or type(c.nsid) ~= "string" then return nil end
  return {
    nsid = c.nsid,
    records = number_or_nil(c.records),
    crawl = text_or_nil(c.crawl),
    subscribers = number_or_nil(c.subscribers),
  }
end

function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  local key = input.instance
  if not is_uuid(key) and not (type(key) == "string" and key:match("^[a-z0-9%-]+$") and #key <= 63) then
    return failure("InvalidRequest", "instance must be an id or a slug.")
  end

  local status, body = provisioner(ctx, "GET", "/v1/admin/tenants/" .. url_encode(key))
  if status ~= 200 or type(body) ~= "table" or type(body.tenant) ~= "table" then
    return provisioner_failure(status, body)
  end
  local t = body.tenant
  if type(t.id) ~= "string" or type(t.slug) ~= "string" or type(t.created_at) ~= "string" then
    return provisioner_failure(502, body)
  end
  local owner = type(t.owner) == "table" and t.owner or {}
  local payer = type(t.payer) == "table" and t.payer or {}
  local storage = type(t.storage) == "table" and t.storage or {}
  local ingest = nil
  if type(t.ingest_stopped) == "table" and type(t.ingest_stopped.since) == "string" then
    ingest = { since = t.ingest_stopped.since, reason = text_or_nil(t.ingest_stopped.reason) }
  end
  local recs = nil
  if type(t.records) == "table" then
    recs = records.public(t.records)
    recs.history = records.public({ days = t.records.history }).days
  end
  local cols = type(t.collections) == "table" and t.collections or {}

  return {
    instance = {
      id = t.id,
      slug = t.slug,
      publicUrl = text_or_nil(t.public_url),
      platformHostname = text_or_nil(t.platform_hostname),
      version = text_or_nil(t.happyview_version),
      versionLabel = text_or_nil(t.version_label),
      availableVersion = public_available_version(t.available_version),
      desiredState = text_or_nil(t.desired_state),
      observedState = text_or_nil(t.observed_state),
      routed = t.routed == true,
      createdAt = t.created_at,
      deletedAt = text_or_nil(t.deleted_at),
      purgeAfter = text_or_nil(t.purge_after),
      stoppedByBilling = t.stopped_by_billing == true,
      stoppedByTrialIdle = t.stopped_by_trial_idle == true,
      trialCappedAt = text_or_nil(t.trial_capped_at),
      trialCapReason = text_or_nil(t.trial_cap_reason),
      ingestStopped = ingest,
      clampWaitingForRoom = t.clamp_waiting_for_room == true,
      storage = { limitGb = number_or_nil(storage.limit_gb), uncapped = storage.uncapped == true },
      plan = plan(t.plan),
      servedPlan = plan(t.served_plan),
      host = host(t.host),
      owner = {
        did = text_or_nil(owner.did),
        kind = text_or_nil(owner.kind),
        handle = text_or_nil(owner.handle),
        name = text_or_nil(owner.name),
      },
      payer = {
        did = text_or_nil(payer.did),
        email = text_or_nil(payer.email),
        emailConfirmed = flag(payer.email_confirmed),
        billingModel = text_or_nil(payer.billing_model),
        suspended = payer.suspended == true,
        billingHoldReason = text_or_nil(payer.billing_hold_reason),
      },
      usage = usage(t.usage),
      records = recs,
      billing = billing(t.billing),
      domains = list(t.domains, domain),
      operations = list(t.operations, operation),
      collections = { hour = text_or_nil(cols.hour), items = list(cols.items, collection) },
      encryptionStage = text_or_nil(t.encryption_stage),
    },
  }
end
