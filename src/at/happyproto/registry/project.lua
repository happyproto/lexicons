-- @prelude release, authority
--
-- record.index:at.happyproto.registry.project
--
-- Indexes the sidecar that makes a software.release project a HappyView
-- plugin. release.index_sidecar says how.

function handle(input, ctx)
  local our_did = happyproto_did(ctx)
  if not our_did then
    -- Raised so the event retries and then dead-letters visibly, rather than
    -- indexing a plugin whose publication could never be cached.
    error("HAPPYPROTO_DID is unset or malformed, so registry state cannot be written")
  end
  return release.index_sidecar(our_did, input, "plugin")
end
