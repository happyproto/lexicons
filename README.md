# HappyProto lexicons

The `com.happyproto.*` lexicons and the Lua scripts that back them, deployed
to HappyProto's HappyView instance at **https://api.happyproto.at**.

This is how the dashboard gets data. HappyView is the authenticated API in
front of ClickHouse: a lexicon defines an XRPC method, and a Lua script
answers it — querying ClickHouse over the container network, with the caller's
DID in scope for authorization.

## Layout

Everything is discovered by directory layout. There is no manifest.

| Directory          | Pattern     | Becomes                                                  |
| ------------------ | ----------- | -------------------------------------------------------- |
| `lexicons/`        | `**/*.json` | uploaded and published lexicons (NSID from the `id` field) |
| `vendor/lexicons/` | `**/*.json` | uploaded, never published (see [Vendored lexicons](#vendored-lexicons)) |
| `lua/`             | `**/*.lua`  | `xrpc.query` / `xrpc.procedure` / `record.index`         |
| `lua/jobs/`        | `*.lua`     | `job.run:<type>`, generated from `jobs/`                 |
| `labelers/`        | `**/*.lua`  | `labeler.apply:<nsid>`                                   |

### `lua/` is generated

Scripts are **authored in `src/`** (`src/at/` for HappyProto's own lexicons,
`src/software/` for the `software.release.*` records the registry indexes) and
generated into `lua/` by `bun run gen`; jobs are authored in `jobs/` and
generated into `lua/jobs/`. `lua/` is build output and is not in version
control.

Discovery still works on directory layout — `src/at/happyproto/fleet/getSignals.lua`
becomes `lua/at/happyproto/fleet/getSignals.lua` becomes
`at.happyproto.fleet.getSignals` — but the deployed file is generated, and the
shared gates and helpers live once in `src/shared/prelude.lua` instead of being
copied by hand into every script.

The sandbox's `require` loads only HappyView's own `internal.*` modules and
installed `happyview.*` library plugins, never a sibling file, so sharing code
at runtime is impossible; the duplication has to be resolved at build time.
Each source declares which prelude blocks it needs:

```lua
-- @prelude gate, clickhouse
```

| Block | Provides | Implies |
| --- | --- | --- |
| `json` | `json`, from `internal.json` | — |
| `failure` | `failure(name, message)` | — |
| `validate` | `is_uuid(s)`, `is_did(s)`, `is_slug(s)` | — |
| `access` | `MEMBER_ACCESS`, the space access levels that admit | — |
| `authority` | `happyproto_did(ctx)`, `happyproto_space(ctx, type)`, `ADMIN_SPACE_TYPE`, `CUSTOMERS_SPACE_TYPE` | `validate` |
| `signup` | `signup_open(ctx)`: whether `HAPPYPROTO_SIGNUP` is `open` (see [Open signup](#open-signup)) | — |
| `gate` | `gate_admin(ctx)`, `gate_customer(ctx)`, `gate_owner(ctx)`, `in_customers_space(ctx)` | `failure`, `access`, `validate`, `authority`, `signup` |
| `urlencode` | `url_encode(s)`, for query values and path segments, DIDs included | — |
| `clickhouse` | `query(ctx, sql, params)` | `json`, `failure`, `urlencode` |
| `provisioner` | `provisioner(ctx, method, path, body?, key?)`, `provisioner_failure(status, body)`, `owned_tenant(ctx, id, need, include_deleted?)` | `json`, `failure` |
| `members` | `members.access(ctx)`, `members.gate(ctx)`, `members.gate_invited(ctx)`, `members.tenant(ctx, id, access)`, `members.tenants(ctx)`, `members.standing(instance, tenant, grant, role)`, `members.ACCESS`, `members.INVITED_HEADERS`: project members (see [Project members](#project-members)), one table like `billing` | `json`, `failure`, `provisioner`, `urlencode`, `gate` and its own |
| `billing` | `billing.failure(status, body)`, `billing.public(b)`, `billing.url(ctx, v)`, `billing.time(v)`, `billing.text(v)`: one table, to stay under Lua's 200 locals | `json`, `failure`, `provisioner` |
| `groups` | `groups.failure(status, body)`, `groups.terms(t)`, `groups.connection(b)`, `groups.visible(ctx, did)`, `groups.admin(body)`: the groups that own projects, one table like `billing` | `json`, `failure`, `provisioner`, `urlencode` |
| `instance` | `public_instance(t, op)`, `admin_instance(t, op, host_name)`, `instance_state(t, op)`, `public_operation(op)` | `json` |
| `jobs` | `follow_operation(op)`, which starts the `instance.operation` job as the caller | `failure` |
| `preferences` | `preferences.*` for the caller's preferences space (`space`, `read`, `write`, `proven`, `promote`, `sync`, `is_email`, `same_email`); `contact_failure(status, body)`, which passes the contact-email routes' own codes (`CONTACT_ERRORS`) and hands everything else to `provisioner_failure` | `json`, `failure`, `provisioner`, `gate`, `access`, `validate`, `authority` |
| `domains` | `domain_failure(status, body)`, which passes the domain routes' own codes (`DOMAIN_ERRORS`) and hands everything else to `provisioner_failure`; `public_domain(d)` | `json`, `failure`, `provisioner` |
| `records` | `records.public(body)` and `records.account(body)` (one local, for Lua's 200-local limit), which map the provisioner's records-usage answers field by field and turn dollars into whole cents; `records.storage(body)` and `records.storage_failure(status, body)` do the same for an instance's storage limit and its own refusals | `json`, `failure`, `provisioner` |
| `metrics` | `metrics_params(input)`, which checks window, step and trigger and answers `{query, trigger}` with the trigger percent-encoded; `public_script_list(body)`, `public_script_series(body)` and `public_ingest(body)`, which turn HappyView's float milliseconds into whole microseconds and always carry every outcome; `metrics_failure(status, body)`, which passes the metrics routes' own codes (`METRICS_ERRORS`) and hands everything else to `provisioner_failure`; `script_metrics_failure`, which adds `ScriptNotRun` | `json`, `failure`, `provisioner`, `urlencode` |
| `release` | the record grammar and validators (`artifact_problem`, `sidecar_problem`, …), what each indexer asks of a first arrival (`project_record_problem`, `manifest_record_problem`, `version_record_problem`, `channel_record_problem`, `status_record_problem`) and the state it writes (`index_version`, `index_channel`), `pds_list`, `prior_row`, `pds_get`, `copy_blob`, `fetch_changelog`, `lifecycle(statuses, project_statuses)` | `validate`, `json`, `urlencode` |
| `registry` | what the gateway and the read API share: `resolve_actor`, `caller_write`, `release.moved_failure`, `project_view`, `version_view`, paging | `release`, `authority`, `validate`, `failure`, `json`, `urlencode` |

Blocks are emitted in **prelude file order**, never directive order, because a
Lua local must be declared before any function closing over it.

Each gate returns nil when the caller may proceed and a failure table
otherwise, and fails closed: no caller, no space configured (neither its
variable nor `HAPPYPROTO_DID`), or a space that cannot be read all refuse. A gated handler opens with it:

```lua
function handle(input, ctx)
  local refused = gate_admin(ctx)
  if refused then return refused end
  -- ...
end
```

`gate` is deliberately separable from `failure`: `actor.getProfile` needs the
failure helper but must **not** be admin-gated. It is the endpoint that tells a
caller whether they are a member, so gating it on membership would be circular.
For the caller only, its output reports `isMember` and `access` (admin-space
membership) and `isCustomer` (customers-space membership). `isCustomer` is
`gate_customer(ctx) == nil`, the verdict the customer endpoints apply, so the
two cannot disagree; it never touches the provisioner and fails closed.

`gate_owner` admits exactly `HAPPYPROTO_DID` and nobody else. Only
`admin.createSpaces` takes it, because that endpoint creates the admin space
and so cannot be gated on membership of it.

`bun test` checks that every script has a paired lexicon and defines
`handle(input, ctx)`; that nothing reads `ctx` or `env` at file scope; that
every `fleet.*` and `admin.*` handler opens with `gate_admin(ctx)` and every
`server.*` handler with `gate_customer(ctx)`, except `admin.createSpaces`,
which opens with `gate_owner(ctx)` in the same idiom; that every procedure writing
through the provisioner forwards `input.idempotencyKey`; that every lexicon
declares each error its script can return; that no source re-declares a
prelude helper or interpolates a caller value into SQL; and that all generated
output parses under `luac -p`. `scripts/prelude.test.ts` runs the prelude
itself under Lua 5.4 against stub modules, so it needs `lua` as well as `luac`.

### Integration tests

`integration/` runs the generated scripts on a real HappyView, at the release
in `integration/.env`, with the plugins in `integration/plugins.txt` (the registry references
`api.happyproto.at` installs, kept in step with infrastructure's
`happyview_plugins`):

```sh
docker compose -f integration/compose.yml up -d --wait
bun run gen && bun run test:integration
docker compose -f integration/compose.yml down -v
```

The stack has a PLC directory and a PDS holding four real accounts
(`happyproto`, `staff`, `customer`, `outsider`), fakes for the provisioner,
ClickHouse and Jetstream, and Caddy in front of the PDS: the accounts' DID
documents name the PDS as `https://pds.localhost`, and the registry's jobs
fetch from whatever PDS a DID document names, so HappyView trusts Caddy's CA
and reaches the PDS over TLS as it would a real one. `HAPPYPROTO_DID` is
`happyproto`'s DID, and setup bootstraps the admin and customers spaces by
calling `admin.createSpaces` as `happyproto` with `staff` in the staff list,
as production does. Tests sign HappyView sessions for those accounts
with the stack's known `SESSION_SECRET` (`integration/session.ts`), and every
successful reply is validated against its lexicon's output schema. CI runs it
on every pull request, and `deploy` waits for it.

Records reach the index through the fake Jetstream (`emitCommit`), and
HappyView refuses an event whose record does not hash to its CID, so
`integration/registry.test.ts` writes each record to the PDS and emits it with
the CID the PDS answered, or computes the CID itself (dag-cbor, sha2-256) for
an event the PDS never sees. HappyView refuses a procedure call with no
session before any script runs, and the accounts have no OAuth session with
their PDS, so the gateway procedures are exercised up to the point of writing
(their refusals and `validateOnly`); their writes are unit tested.

A script's path becomes its NSID — `lua/com/happyproto/getMe.lua` binds to
`com.happyproto.getMe` — and the **trigger type comes from the paired
lexicon's `defs.main.type`**, not from the script. A `query` lexicon yields
`xrpc.query`, a `procedure` yields `xrpc.procedure`, a `record` yields
`record.index`. A script with no matching lexicon has nothing to derive a
trigger from.

```
lexicons/com/happyproto/getMe.json   # id: com.happyproto.getMe, type: query
lua/com/happyproto/getMe.lua         # → xrpc.query:com.happyproto.getMe
```

## The plugin registry

HappyView plugins and templates are published as [`software.release`](https://release.software)
records in the publisher's own repo, and `at.happyproto.registry.*` indexes
them, copies their bytes, and serves them to HappyView and hpy. A project is a
plugin or a template for good, by which sidecar it has, and `searchProjects`
lists one kind at a time.

### Records

| Collection | Key | What it is |
| --- | --- | --- |
| `software.release.project` | `<name>` | the project |
| `at.happyproto.registry.project` | `<name>` | the sidecar that makes the project a HappyView plugin: its plugin type, keywords, authors, security contacts, and a strongRef to its publication |
| `at.happyproto.registry.template` | `<name>` | the sidecar that makes the project a HappyView template: its kind, keywords, authors, security contacts, and a strongRef to its publication. The indexer refuses it for a project that has a plugin sidecar, and the other way round |
| `site.standard.publication` | TID | display name, description, link and icon; the sidecar pins it |
| `software.release.manifest` | TID | for a plugin, carries exactly one `at.happyproto.plugin.v1` artifact: the `.wasm` package and `manifest.json` as blobs, banner and screenshots, and the plugin's facts. For a template, exactly one `at.happyproto.template.v1` artifact: the `.tar.gz` package as a blob, screenshots, and the template's facts, its `templateId` the project's name |
| `software.release.version` | `<name>:<version>` | pins a manifest by CID; may link a `site.standard.document` changelog |
| `software.release.channel` | `<name>:<channel>` | `latest`, `beta` or `alpha` (its `name`), pinning a version by CID |
| `software.release.status` | TID | a lifecycle event about a version or the project |

Versions and channels written between Oct 27 and Dec 10, 2026 are keyed
`<name>.<version>` and `<name>.<channel>`, and are still read. Publications
written before Dec 21, 2026 are keyed `<name>`, which their lexicon doesn't
allow and a PDS that checks record keys refuses. They are still read, and the
next `putProject` for such a project writes a new publication with a TID key and, once the sidecar
pins it, deletes the old one. Release notes written before then keep naming the deleted
publication as their `site`: the registry still serves them, but outside the registry they
lose their link to the project's publication. A channel that
already has a dot key is moved at that key. Channel records from before the
published lexicon name the channel only in `channel`; the registry writes both
`name` and `channel`, and reads either.

Only a project with a valid sidecar is indexed: any other `software.release.*`
record is skipped, and writes no state, queues no job and fetches nothing. A
record skipped for want of a sidecar is picked up when the sidecar arrives,
by `registry.backfill-project`, through the same checks its indexer applies. The
name `happyview` is reserved: HappyView publishes its own releases under it,
straight to its repo, and no sidecar may make them a registry project.

Deleting a sidecar withdraws the project from new installs and keeps every
row: `searchProjects` and `getProject` no longer find it, its channels stop
resolving, and it takes no new releases, while `getVersion` still answers
every version by exact version so an installed plugin keeps reloading.
Writing the sidecar again revives it.

Manifests, versions and statuses are immutable, so a
rewrite keeps the first record, and a rewritten manifest or version marks the
version `suspect`. A record that names something not indexed yet is skipped
and not recovered: Jetstream delivers a repo's commits in order, and the
gateway writes every record after what it references. The one exception is
the sidecar itself arriving late, which the backfill above covers. HappyView does not check
a record against its lexicon on the way in, so the index scripts hold every
limit the lexicons state.

A status's `status` is an ECMA-428 event type. Per subject, the last one not
withdrawn decides the state, and a project's state applies to each version
unless the version's own is worse:

| Last event | State | Installable |
| --- | --- | --- |
| none | `active` | yes |
| `endOfDevelopment`, `endOfSupport`, `supersededBy` | `deprecated` | yes |
| `endOfDistribution` | `unavailable` | no |
| `endOfLife` | `retired` | no |

`withdrawn` cancels the status its `withdraws` names, and `supersededBy` names
the version to use instead.

### Procedures

Each writes to the signed-in caller's repo, one record at a time in dependency
order, and checks its input with the same rules the indexer applies, so a
release the registry would skip is refused before it is written.

| Procedure | Writes |
| --- | --- |
| `putProject` | the publication, the sidecar pinning it (from `project` for a plugin, `template` for a template), and the project; afterwards the publication and the sidecar (`swapCid` guards the sidecar). It reads the pin from the caller's PDS, so a call made before the index catches up doesn't create a second publication, and it deletes a publication it created when the PDS answers that the sidecar write didn't land |
| `publishRelease` | the manifest carrying `artifact` for a plugin or `template` for a template, the changelog document, the version, and the channel `track` names. Called again after a failure part-way, it reuses what was written and finishes (`resumed`) |
| `promoteRelease` | a new version on an existing version's manifest, and optionally moves a channel to it |
| `putStatus` | a status about one of the caller's versions or their project |
| `backfillProjectState` | `HAPPYPROTO_DID` only: writes each project's `type`, `pluginType`, and `kind` onto its `projectState` row, for projects indexed before the indexers wrote them. Reads every stored sidecar, up to `limit` (1,000 by default, 10,000 at most) per call, answering a `cursor` to continue from when it stops early (pass back only cursors it answered: they aren't signed); writes only rows whose values change, and can be called again. A writing run that reaches the end writes the `projectStateStamped` mark, after which `searchProjects` filters `q` matches in its query. `dryRun`, the default, writes nothing |
| `repairReleaseRecords` | `HAPPYPROTO_DID` only: gives each of its own channel records without a `name` one, copied from `channel`, and counts any other required field its records lack. `dryRun`, the default, writes nothing |
| `retryVersion` | nothing: `HAPPYPROTO_DID` only, it queues the blob copy again; for a version deleted at its source the copy keeps any blob still fetchable but never makes it `available` |

`putProject` and `publishRelease` take `validateOnly`.

### Queries

`searchProjects`, `getProject`, `listVersions`, `getVersion`, `resolveChannel`
and `getArtifact`, all anonymous. `searchProjects` lists plugins unless
`type` is `template`. A version is `pending` until its package, and a plugin's
manifest, are copied and verified, then `available`; `deletedAtSource` once the
publisher deletes it or its manifest, though bytes already held stay served. `getArtifact` serves only bytes the registry
holds for an indexed version or a cached icon, by CID or by version and kind,
never a redirect to the publisher.

### Jobs and state

| Job | Does |
| --- | --- |
| `registry.copy-version` | fetches each blob of a version's artifact with `com.atproto.sync.getBlob` from the PDS the publisher's DID document names, and keeps it only if it hashes to the declared CID |
| `registry.fetch-publication` | caches the publication the sidecar pins, if its CID matches, and copies its icon; then writes the project's `type` stamp again if it is missing |
| `registry.fetch-changelog` | caches a version's changelog document; `getVersion` refreshes it at most once an hour |
| `registry.backfill-project` | queued when a sidecar is first stored or written again after a delete: lists the project's records on the publisher's PDS (`com.atproto.repo.listRecords`, up to 20 pages per collection) and stores, with `happyview.record.save_local` and the CID the PDS gave, each one its indexer would have taken, in the order project, manifests, versions, channels, statuses, writing the state the indexers would. A record `save_local` refuses as invalid for its lexicon is listed as refused, with the reason, and the job goes on. Records already indexed are left alone, so it can run again |

What the registry derives is written with `save_local` under `HAPPYPROTO_DID`
in collections that are deliberately not registered as lexicons, so nobody can
publish rows into them: `at.happyproto.registry.versionState` (`<did>:<name>:<version>`:
availability, `suspect`, the held blobs), `at.happyproto.registry.projectState`
(`<did>:<name>`: the cached publication; the project's `type`, `pluginType`,
and template `kind`, set only while both its sidecar and its project are
stored, which `searchProjects` filters `q` matches on in its query once
they are all stamped; and marks
for a deleted sidecar, a rewritten or deleted manifest, or a deleted channel,
which stops resolving until it is written again), `at.happyproto.registry.changelogCache`
(`<did>:<name>:<version>`), and `at.happyproto.registry.meta` (`projectStateStamped`:
written when a `backfillProjectState` run finishes writing every state row's
`type`; until it exists, `searchProjects` reads `q` matches unfiltered and
filters them after the read. The mark is one-way: nothing removes it, and
the indexers keep the rows stamped after it).

### Vendored lexicons

`vendor/lexicons/` holds the upstream `software.release.*` lexicons and the
`org.atgrp.authParticipate` permission set, copied verbatim. The
`software.release.*` ones are deployed so HappyView subscribes to and indexes
those collections, and `org.atgrp.authParticipate` so HappyView can expand
`include:org.atgrp.authParticipate` in the dashboard's sign-in scopes. None
are published: HappyProto does not own those authorities.
The `site.standard.*` lexicons are not deployed at all, since nothing indexes
them and the record library skips validation for a collection with no
lexicon.

## Network store stats

`at.happyproto.store.listCollections` takes no gate: happyproto.at's public
stats page reads it, signed out. It calls the provisioner's
`GET /v1/public/collections`, the one kind of route `provisioner()` reaches
without a caller (`caller_did` passed as `false`, so no `X-Actor-Did`). The
provisioner chooses which collections are listed and sends only their records
and daily trend, and the script passes nothing else on, not even a
provisioner error's text.

## Deployment

Push to `main` deploys. Pull requests lint and then dry-run, so a review shows
what a merge would actually replace rather than only that the files parse.

Two things must be configured on the repo:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `HAPPYVIEW_URL` | `https://api.happyproto.at` |
| Secret | `HAPPYVIEW_API_KEY` | an `hv_` admin API key from the instance |

### Publishing

This repo doesn't publish lexicons. api.happyproto.at publishes the ones it
owns as `com.atproto.lexicon.schema` records, with HappyView's Lexicon
Publishing, into the account repos linked to it (`@happyproto.at`). Its
publishing rules decide which lexicon goes to which repo. Check them there,
not here.

A PDS that resolves lexicons on demand finds them through DNS, so each NSID
authority needs a TXT record naming the account whose repo holds it:

| Name | Value |
| --- | --- |
| `_lexicon.actor.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.admin.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.fleet.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.group.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.plugin.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.registry.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.server.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |
| `_lexicon.template.happyproto.at` | `did=did:plc:mo7vq4jbioxwafy5zkcc3eux` |

A new authority (`at.happyproto.<new>.*`) needs its own record. `dev.happyview.*`
belongs to `@happyview.dev` (`did:plc:qneu5uamqs6cug7sjobbaexm`), so its
schemas go to that account's repo, not HappyProto's.

Permission sets are checked against the
[permission spec](https://atproto.com/specs/permission#permission-sets) in this
repo's tests, because a PDS silently ignores a permission it can't read.

`prune` is deliberately **off**. With it on, deleting a file here deletes the
live lexicon or script — and for a record-type lexicon that also orphans
indexed data. Deletions should be deliberate and by hand until there is a
reason to automate them.

## Writing a query script

Scripts run in a sandboxed Lua VM with an instruction limit, under the
HappyView v3 script contract. `handle(input, ctx)` is called per request and
its return value is serialised as the JSON response. `input` is the query
parameters (or a procedure's body); `ctx` carries **`ctx.caller_did`** — the
authenticated user, and therefore the hook for every authorization decision —
and `ctx.env`, the script variables. Read both only inside functions: the file
body runs once at load, before there is any caller.

Libraries come from `require`: `internal.json` and `internal.logging` are
built in, and `happyview.http`, `happyview.spaces`, `happyview.xrpc`,
`happyview.jobs` and `happyview.linked_repos` are library plugins the instance
must have installed. `internal.getSpaceTokens` calls the PDS as HappyProto's
account through `happyview.linked_repos`, so that account must be linked
under Linked Repos with `space:org.atgrp.members?authority=*&action=read`,
`rpc:org.atgrp.requestJoin?aud=*` and `rpc:org.atgrp.leaveGroup?aud=*` among
its grant's scopes.

ClickHouse is reached over `happyview.http`, not `happyview.db`: `db` reads
HappyView's records, not arbitrary SQL. Credentials belong in encrypted
**script variables** (`ctx.env`), never inline.

Two rules that matter more than they look:

1. **Parameterise every query.** Build SQL by interpolating `params` and you
   have written an injection. ClickHouse's HTTP interface takes `param_<name>`
   arguments with `{name:Type}` placeholders — use them.
2. **Enforce the cohort minimum.** Fleet benchmarks compare paying customers
   to each other. The collector refuses to publish a benchmark below a cohort
   of 10 and withholds the metric instead; a query endpoint must not become
   the way around that by letting a caller narrow a filter until the cohort is
   one other customer.

## Preferences

Every customer and staff account has a preferences space on this instance
(HAP-463): type `at.happyproto.preferences`, key `self`. `actor.syncAccount`
creates it at sign-in, through `happyview.spaces` as the caller, so the account
is its creator; HappyView gives it a `did:plc` of its own, and its read and
write policy is a managing-app policy naming `HAPPYPROTO_APP`. The provisioner
records its uri, because a script cannot look a space up by creator, type and
key.

Its records are written only as the owner. Their lexicons are in
`lexicons/at/happyproto/preferences/`; HappyView validates no space record
against them, and each has a `record.index` script that stores nothing, so a
copy published to a public repo is dropped:

| Collection | Record |
| --- | --- |
| `at.happyproto.preferences.contact` | At `self`: `{email?, pendingEmail?, source: "pds" \| "owner", updatedAt}`. No `email`: the owner removed theirs. `pendingEmail`: a change waiting for its link |
| `at.happyproto.preferences.notices` | At `self`: `{maintenance, updatedAt}`; none means maintenance emails are on |
| `at.happyproto.preferences.notification` | One per notification, at the id the provisioner gave it: `{kind, title, body?, project?, group?, link?, createdAt, copiedAt, readAt?}` |
| `at.happyproto.preferences.notificationState` | At `self`: `{seenAt, updatedAt}`; every notification copied at or before `seenAt` is read |

No space is created until the provisioner's `GET /v1/account` says
`contact_email` is on (its `EMAIL_PROOF_KEY` is set). A new space's uri is
recorded with up to three tries; if all fail, the uri is logged at error
level for staff to record by hand (infrastructure `docs/accounts.md`).

Only the sign-in that creates the space writes the contact record, from the
PDS address, and never again, so nothing written later is overwritten. After that `actor.setContactEmail`,
`confirmContactEmail` and `removeContactEmail` change it, and `actor.setNotices`
the notices record; `actor.getContact` reads both. Whether an address is the
owner's is the provisioner's to say: it keeps an HMAC of each proven address,
never the address. Only an opened link proves one, so an address seeded from
the PDS starts unproven and is not mailed until its owner confirms it.

### Notifications

Every owner notice and maintenance notice the provisioner queues is also a
notification in the dashboard. The provisioner can't write a preferences
space (only its owner can), so it keeps the ones not yet copied and answers
them, already worded, at `GET /v1/account/notifications/pending`, with the
account's space uri. `actor.listNotifications`, running as the owner, copies
each new one into the space at its id, stamped with `copiedAt`, marks them
copied (`POST /v1/account/notifications/delivered`),
drops what is past the newest 100 or 90 days, and answers the list newest
first with the unread count. One already in the space is never written again,
so a lost mark can't undo its `readAt`. `actor.markNotificationsRead` sets
`readAt` on the ones named, or `seenAt` to the newest `copiedAt` held for
`all`, so one copied later is unread however old it is. Each makes one call
to the provisioner, plus the mark when something was copied.

Without a space, both read the provisioner's list as it is, and marking one
read marks it copied there, so it is not shown again.

## Script variables

Secrets and configuration the scripts read from `ctx.env`. Set them on
the instance with the admin API — they are encrypted at rest using
`TOKEN_ENCRYPTION_KEY`, so that key must be configured before any of this
works.

| Key | Value |
| --- | --- |
| `HAPPYPROTO_DID` | HappyProto's own account DID. Never the instance's service DID (see below) |
| `HAPPYPROTO_ADMIN_SPACE` | the admin space's uri, as `admin.createSpaces` answers it |
| `HAPPYPROTO_CUSTOMERS_SPACE` | the customers space's uri, as `admin.createSpaces` answers it |
| `HAPPYPROTO_CLICKHOUSE_URL` | `http://clickhouse:8123` |
| `HAPPYPROTO_CLICKHOUSE_USER` | `readonly` |
| `HAPPYPROTO_CLICKHOUSE_PASSWORD` | from the infrastructure vault (`vault_clickhouse_readonly_password`) |
| `HAPPYPROTO_CLICKHOUSE_DB` | `happyproto_telemetry` |
| `PROVISIONER_URL` | the provisioner's base URL |
| `PROVISIONER_TOKEN` | the provisioner's bearer token |
| `PROVISIONER_AUDIENCE` | the provisioner's name for caller assertions (its `MANAGEMENT_TICKET_ISSUER`); `getManagementTicket` answers `Upstream` without it |
| `HAPPYPROTO_APP` | the managing app every preferences space defers to, `did:plc:mo7vq4jbioxwafy5zkcc3eux#happyproto_app`. Unset or not a service identifier, no preferences space is created (see [Preferences](#preferences)) |
| `HAPPYPROTO_BILLING_URL_HOSTS` | optional: the hosts, comma-separated, a Checkout or Portal URL may be on. Unset: `checkout.stripe.com,billing.stripe.com,invoice.stripe.com` |
| `HAPPYPROTO_SIGNUP` | `open` makes the customer gate admit any signed-in caller; anything else, or unset, keeps it to members of the customers space (see [Open signup](#open-signup)) |

ClickHouse is reached over the shared Docker network by container name, which
is why the URL is `http://clickhouse:8123` and not a public address —
ClickHouse never leaves loopback. The `readonly` user holds `SELECT` only on
the telemetry database, verified by the infrastructure repo's `happyview`
tag: it asserts both that the credential works *and* that a `CREATE TABLE`
through it is refused.

Credentials travel to ClickHouse as `x-clickhouse-*` headers rather than in
the URL, so they stay out of any proxy or access log that records query
strings.

```bash
curl -sX POST https://api.happyproto.at/admin/script-variables \
  -H "Authorization: Bearer $HV_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "key": "HAPPYPROTO_DID",
    "value": "did:plc:4jrld6fwpnwqehtce56qshzv"
  }'
```

Each space's uri is read from its own variable:

| Space | Variable | Members may |
| --- | --- | --- |
| admin | `HAPPYPROTO_ADMIN_SPACE` | use the dashboard (staff) |
| customers | `HAPPYPROTO_CUSTOMERS_SPACE` | manage instances |

HappyView gives each space it creates a DID of its own, so a space's uri is
known only once it exists. `admin.createSpaces` answers both; set each
variable to the uri it answers. A variable that is unset or empty falls back
to `at://<HAPPYPROTO_DID>/space/<type>/main`, where spaces created before
space DIDs live. A variable that is set but does not address a space of its
type configures nothing, so a typo fails closed rather than falling back.

The uris live here rather than in the dashboard's bundle on purpose. The gate
is "is the caller a member of *this* space", and which space is the part that
makes it mean anything — matching on the space *type* would admit everyone,
because any user can create a space of any type and is a write member of
their own. Keeping it server-side means a browser cannot be pointed at a
different space, and the rule cannot be edited by anyone holding the bundle.

`HAPPYPROTO_DID` must be HappyProto's own **account**, and must never be the
instance's own service DID: `gate_owner` admits exactly that DID, and the
fallback uris are under it.

Scripts fail closed when no space is configured: nobody is a member of
anything. A missing `PROVISIONER_URL` or
`PROVISIONER_TOKEN` answers `Upstream` rather than raising.

### Open signup

In the open beta, anyone signed in can use HappyProto, without an invite (HAP-509). It is one switch: with `HAPPYPROTO_SIGNUP` set to `open`, `gate_customer` admits any signed-in caller, so every customer endpoint opens at once, and `actor.getProfile` reports `isCustomer: true` and `signupOpen: true` to everyone. Members of the customers space are no longer the only customers, so `admin.listCustomers` lists only those who joined by invite or were added by hand. `in_customers_space(ctx)` still says who is a member, and `getProfile` reports it as `inCustomersSpace`.

Signing up is accepting the terms: for a caller who is neither a member of the customers space nor staff, `actor.acceptTerms` goes to the provisioner's `POST /v1/account/signup` instead of `/v1/account/terms`. The provisioner refuses while its own `SIGNUP_ENABLED` is off or before `OPEN_BETA_STARTS_AT` (`SignupsClosed`), refuses a suspended account (`AccountSuspended`), and pauses signups past its breaker (`SignupsPaused`). It puts a new account in the open beta cohort. Once the open beta has launched, `HAPPYPROTO_SIGNUP` stays `open`: it is the "the beta is open" state, and turning it off would lock out every account that signed up, since none of them is a member of the customers space. Pause new signups with the provisioner's `SIGNUP_ENABLED` instead; an account that has signed up keeps accepting new terms while signup is paused. `actor.getTerms` reports `signedUp`, so the dashboard asks such an account to accept a change rather than to join.

The gate doesn't check suspension: the provisioner refuses a suspended account's every change, and reads must not depend on the provisioner being up. While signup is open, removing someone from the customers space doesn't keep them out; suspending them does (`admin.suspendAccount`).

### Project members

Someone the customer gate refuses, but who is on an instance's team (one of its HappyView users), is a project member (HAP-746). The provisioner keeps each team as its owner's dashboard last reported it. `members.access(ctx)` answers `full` (the customer gate admits them), `membersOnly` or `none`, asking the provisioner (`GET /v1/tenants?member_did=`) only for a caller the gate refuses. `actor.getProfile` reports it as `projectAccess`, absent when the provisioner can't be asked.

- `server.listInstances`, `getInstance`, `listDeployments`, `getDeployment` and `getManagementTicket` open with `members.gate`: a member sees and opens only the instances whose team they're on, each with `role: "member"`. A customer sees their own (`role: "owner"`) and then the teams they're on.
- `server.createInstance` and `billing.createCheckout` open with `members.gate_invited`: a member gets `InviteRequired`, and a customer's request carries `X-Actor-Access: full`, which the provisioner checks.
- `actor.getTerms` and `actor.acceptTerms` admit members.
- Every other customer endpoint keeps `gate_customer`, so a member can't change, stop, delete or pay for anything.

A member's ticket is the owner's kind, which the instance honours only while they are one of its users.

### Groups

Projects belong to groups (HAP-650), and a caller's roles in a project's group (`admin`, `billing`, `deployer`, `member`) decide what they may do with it. The provisioner reads the rosters and answers every tenant read with the caller's `role` (`owner` for a person's own project or a group admin, `member`, or `staff`) and `grant.roles`. Scripts don't compare `owner_did` with the caller.

- `owned_tenant(ctx, id, need)` refuses `staff` and anything without a role as `NotFound`, and a group member short of `need` as `InsufficientRole`. A team member alone may only read.
- `server.listInstances` asks for `mine`, so staff see only their own and their groups' projects, and drops any row without the caller's own standing.
- `server.getInstance` and `server.listInstances` add `role`, `roles` and, for a group member, `ownerDid`.
- `server.createInstance` takes an optional `group`.
- `at.happyproto.group.*` connects, makes, lists, reads and disconnects groups. The provisioner answers staff for any group, so `get`, `check` and `confirmGrant` first check that the caller is in the group or started connecting it, and `disconnect` that they're its admin.
- The provisioner's `GroupStale`, `GroupUnreachable`, `GroupDisconnected` and `InsufficientRole` pass through.

### Bootstrapping the spaces

Signed in as `HAPPYPROTO_DID`, call `at.happyproto.admin.createSpaces`, with
the staff to add if there are any:

```json
{ "staff": ["did:plc:..."] }
```

It creates whichever of the two spaces is missing, member-only to read and to
write, and adds each staff DID to the admin space with write access, skipping
anyone already a member. It is idempotent: run it again and it creates
nothing and adds no one. It answers each space's uri and whether this call
created it, and the staff it added. Any caller other than `HAPPYPROTO_DID`
is `Forbidden`.

HappyView anchors a new space on the instance's own DID when the instance
publishes a service identity, and on the creator's DID only when it does not.
On an instance that publishes one, the space would not be at the uri the gates
derive, so `createSpaces` removes it again and answers `Upstream` saying so.

`admin.addCustomer` and `admin.removeCustomer` change the customers space's
members as the calling staff member, and HappyView allows that only to the
space's creator or a HappyView super user. A staff member who is neither gets
`Forbidden`. The admin endpoints that read the provisioner also need the
caller's DID in the provisioner's `STAFF_DIDS`; without it they get the
provisioner's `Forbidden`.

`admin.suspendAccount` suspends an account at the provisioner (HAP-511): its running instances are stopped, and its owner is refused creates, starts, plan or version changes, upgrades and new custom domains (`AccountSuspended`) until `admin.unsuspendAccount` lifts it, which starts again only what the suspension stopped. The account stays in the customers space, so it can still sign in and read why; to take that away too, also `admin.removeCustomer` it. A suspended account can't sign up either. While signup is open, suspension is how staff keep someone out: removing them from the customers space doesn't. `admin.getAccount` shows an account's cohort, instance count and suspension.
