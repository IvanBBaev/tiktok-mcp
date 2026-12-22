# Module contracts

The [signature report](api-report/README.md) records the TypeScript declarations
for runtime modules and shared test helpers. These notes describe behavior that
types alone cannot enforce. The dependency direction is
`core` ← `api` ← `mcp` ← `tools`. ESLint checks the layer boundaries.

After changing a public type, run `npm run build` and `npm run sync:write`.
Review the signature diff together with the affected callers and update the
invariants here when behavior changes. Commit the report with the change.
`npm run check` rebuilds from source and verifies the report without repairing
it. The [compatibility policy](SECURITY.md#compatibility-and-deprecation-policy)
defines the externally supported surface.

## runtime.ts

[`src/runtime.ts`](api-report/README.md#src-runtime)

`buildServerRuntime` reads configuration once. Profile listings and token
refreshes use the live credential file with process overrides. A failed
listing returns an empty list to MCP clients. The watcher and queue runner
receive the read error. The queue checks the original write policy before
using a plan for each entry. Diagnostics can report settings errors without
constructing a usable runtime.

## core/errors.ts

[`src/core/errors.ts`](api-report/README.md#src-core-errors)

Branch on the stable machine code. Preserve the upstream code and optional log ID separately from the human-readable message and remediation.

## core/log.ts

[`src/core/log.ts`](api-report/README.md#src-core-log)

Send structured diagnostics to stderr only. Reserve stdout for protocol frames. Redact fields before emission and use UTC timestamps.

## core/redact.ts

[`src/core/redact.ts`](api-report/README.md#src-core-redact)

**Which function applies where.** `redactValue` is default-deny, so it is for
*structured diagnostics only* — log fields, journal records, error details.
It must **never** be applied to `ToolResult.data`: an allowlist would gut every
upstream payload (video ids, cover URLs, …). `mcp/result` scrubs the serialized
result with **`redactText`** before truncation instead. A consumer that needs
default-deny over tool data would be a contract change, not a local decision.

**The field allowlist is a shared resource.** It lives inside
`src/core/redact.ts`. A task that logs a *new* structured field name must add
that name to the allowlist, or its value silently becomes `[REDACTED]`. Because
`redact.ts` is owned by TB-4, later tasks request the addition through the
integrator (same process as a contract change) rather than editing the file.

## core/json.ts

[`src/core/json.ts`](api-report/README.md#src-core-json)

**`canonicalJson` is a wire format, not an implementation detail.** Its output
feeds the plan digest that makes `plan_id` single-use and the journal duplicate
guard's title hash, so *any* behavior change silently invalidates every
`plan_id` already issued to a user. The decisions below are therefore part of
the frozen contract, not local choices of the owning task:

| Case | Behavior |
|---|---|
| Key ordering | ascending **UTF-16 code-unit** order; `localeCompare` and `Intl` are banned (environment-dependent) |
| Own property `=== undefined` | dropped — *absent ≡ undefined ≡ omitted* |
| `null` | a value, emitted as `null` — `{a:null}` ≠ `{}` |
| `undefined` at root or as an array element | **rejected** (mapping it to `null` would conflate it with a real `null`) |
| Array hole | **rejected** |
| `NaN`, `±Infinity` | **rejected** (`JSON.stringify` collapses all three to `null`) |
| `-0` | normalized to `0` — one number, one digest |
| Number form | ECMAScript `Number::toString` (shortest round-tripping decimal) |
| `bigint` | **rejected** — no lossless JSON number; quoting collides with the string |
| `Date` | **rejected**; `toJSON` is deliberately *not* consulted (would collide with its own ISO string). Timestamps are already ISO-8601 strings, CC-H2 |
| `Map`/`Set`/typed array/`RegExp`/`Error`/class instance/boxed primitive | **rejected** — `JSON.stringify` renders most as `{}`, making them all digest-identical |
| "Plain object" | prototype is `Object.prototype` **or** `null`; anything else is rejected |
| Function or symbol value | **rejected** |
| Own symbol-keyed property | rejects the **whole object** — nothing is silently dropped except contract-mandated `undefined` properties |
| Cycle | **rejected**, detected on the ancestor chain; a repeated *acyclic* reference is legal and serialized twice |
| Unicode | **never normalized** — NFC/NFD variants are distinct payloads upstream and stay distinct here |
| `__proto__`, `constructor` as keys | ordinary own keys, no special meaning |
| String escaping | `JSON.stringify`'s ES2019 well-formed escaping — output is always UTF-8-encodable |
| Depth | unbounded by design; an adversarially deep structure throws `RangeError` (a rejection, never a corrupted digest) |
| Getters | read **exactly once** |
| Rejection type | plain `TypeError` (`RangeError` for depth) — *not* `TikTokError`; core/json sits below the error taxonomy. Messages carry the JSON path (keys and indices only, never values) |

## core/clock.ts

[`src/core/clock.ts`](api-report/README.md#src-core-clock)

Every time-dependent module takes an injectable `Clock` (CC-H4 — tests never
sleep).

## core/net.ts

[`src/core/net.ts`](api-report/README.md#src-core-net)

The one listener-side helper both servers this package binds share — the MCP
HTTP transport (`mcp/http`) and the login loopback callback (`cli/login`). It
lives in `core/` because `mcp/` may not import `cli/`: until 2026-09-18 the same
one-liner existed in both layers (`mcp/http`'s `boundPortOf`, `cli/login`'s
`effectivePort`). Each caller binds a `host:port` and reads the address after
the awaited bind, so only the `AddressInfo` arm is ever taken in practice; the
type cannot say so, and the other two arms answer with the asked-for port
rather than with a port nothing is listening on. Split out as an ordinary
function so all three arms are decided by `test/net.test.ts` rather than
excluded from coverage.

## core/settings.ts

[`src/core/settings.ts`](api-report/README.md#src-core-settings)

An explicitly empty environment value counts as present. Validate settings together at startup. HTTP requires a bearer token even on loopback.

## core/config.ts (env file + profiles)

[`src/core/config.ts`](api-report/README.md#src-core-config)

Preserve unrelated lines and profiles on a credential update. Distinguish a missing file from an empty file and compare the snapshot under the writer lock before replacement.

## core/env-lock.ts

[`src/core/env-lock.ts`](api-report/README.md#src-core-env-lock)

**`settings.envFile` and `resolveEnvFilePath(env)` are the same answer, by
construction.** Two call sites reach the credential file two ways —
`api/context.ts` uses `ctx.settings.envFile ?? resolveEnvFilePath(env)`, while
`core/oauth`'s refresh path calls `resolveEnvFilePath(env)` outright — and that
asymmetry is deliberate, not drift. `core/settings` defines `envFile` as
`resolve(expandTilde(TT_ENV_FILE))`, which is character-for-character what
`resolveEnvFilePath` does with the same key, so the two agree for every env that
sets it and the `??` picks up the identical platform default for every env that
does not. `core/oauth` therefore does not need a `Settings` it would only use to
re-derive a path it can compute, and `api/context` does not need to drop a
`Settings` it already holds.

The invariant this rests on: **a caller builds `Settings` from the same env it
later passes down.** The composition roots do (`cli/index.ts`, `mcp/server.ts`
each load settings from one `env` object and thread that object onward). Anything
that mixes them — settings from a captured env, calls with `process.env` — makes
the two resolve differently, and the refresh then writes to a file the reader is
not watching. That is the bug to look for before "fixing" either side to match
the other.

## core/http.ts

[`src/core/http.ts`](api-report/README.md#src-core-http)

Bounded requests carry a concurrency limit and the runtime's host queues
together. Separate runtimes never wait for each other's slots. OAuth requests
bypass these queues.

**Failure codes (contract — callers and `mcp/result` branch on them).**
`egress_blocked` (kind `validation`, never retryable — also raised when a
redirect is refused, CC-B6); `network_ambiguous` (an `init` whose transport
failed or timed out — CC-B4/B5 — or that was answered without TikTok's
envelope: a `2xx`/`5xx` whose body is not JSON or not a JSON object, or a `5xx`
envelope without `error.code` — CC-B2/B5 — or an `ok` envelope whose `data`
is `null`, a scalar or an array — CC-B2; terminal, remediation points at the
publish journal, and the tool layer journals it `send_ambiguous`; a `4xx` and
an explicit `error.code` keep their normal mapping); `network_error` and `timeout` (retryable, `read`/`chunk` only);
`rate_limited` (CC-B8, carries the wait hint); `upstream_error` (a 5xx on a
chunk PUT; an `ok` envelope whose `data` is not an object on a non-init call,
CC-B2 — not retried); `invalid_params` (a non-positive duration option, a `GET` with a
body, an unencodable OAuth body).

**Retry ladder.** A failure that never produced a response — a blocked DNS
answer, a socket error, a per-attempt timeout — reaches the ladder as an
*outcome*, not as a throw, so the class decision governs it: `read` and `chunk`
retry it, `init` does not. A caller abort is never an outcome and unwinds
verbatim. Backoff is `min(500 · 2^(n-1), 8000)` plus up to 25 % jitter from
`random`; `Retry-After` (delta-seconds or HTTP-date) overrides it, capped at
30 s **and** at the remaining budget.

## core/oauth.ts

[`src/core/oauth.ts`](api-report/README.md#src-core-oauth)

The runtime owns the refresh promises, adopted tokens and spent-token
history. The webhook listener clears the same cache used by API calls. The **adopted set** is
the credential cache single-flight hands out. The **spent-token memo** records
every refresh token each profile has sent to TikTok: CC-F2 makes a
`TT_REFRESH_TOKEN` pinned in the MCP client's config win over the file forever, so
without the memo every refresh after the first would spend the same dead token
(every value, not only the last — after two rotations the pinned token is no
longer the latest spend, yet still dead). `revokeToken`
clears both — a memo left next to no credentials would make the next login's
first refresh look like a replay.

## api/* (shared context)

[`src/api/context.ts`](api-report/README.md#src-api-context) ·
[`src/api/embed.ts`](api-report/README.md#src-api-embed) ·
[`src/api/endpoints.ts`](api-report/README.md#src-api-endpoints) ·
[`src/api/media.ts`](api-report/README.md#src-api-media) ·
[`src/api/publish.ts`](api-report/README.md#src-api-publish) ·
[`src/api/upload.ts`](api-report/README.md#src-api-upload) ·
[`src/api/user.ts`](api-report/README.md#src-api-user) ·
[`src/api/video.ts`](api-report/README.md#src-api-video)

**The 401-refresh-and-replay lives here**, in `apiRequest` — not in `core/http`
and not in `core/oauth`, both of which ARCHITECTURE § 6 could be read as naming.
`core/http` classifies transport and upstream failures but knows nothing about
credentials; `core/oauth` owns the token but never sees a Display response. Only
this function sees both. A rejected access token buys **exactly one** forced
refresh and **exactly one** replay, for the `read` class only; a second rejection
is terminal.

## api/webhook.ts (signature + event decoding)

[`src/api/webhook.ts`](api-report/README.md#src-api-webhook)

Pure: no I/O, no clock beyond the `nowMs` argument (TIKTOK-API.md § 10).

## mcp/consent.ts

[`src/mcp/consent.ts`](api-report/README.md#src-mcp-consent)

`ConsentAsk` receives the proposed action and returns an explicit answer.
The server supplies this callback as `ToolCtx.confirm` when the client supports
form elicitation. A missing callback under required elicitation fails the
operation before dispatch. A refusal voids the plan. Cancellation or an
unavailable dialog leaves it unspent. The apply path rechecks the plan after
approval because the dialog can outlast the plan's validity.

## mcp/define.ts (tools-as-data)

[`src/mcp/define.ts`](api-report/README.md#src-mcp-define) ·
[`src/tools/index.ts`](api-report/README.md#src-tools-index)

`defineTool` rejects at import time: a name outside lowercase-snake
`tiktok_*`, an empty title/description, a package outside the configured set, duplicate or
empty scopes, an input schema that accepts unknown keys (CC-G1), and
`readOnlyHint && destructiveHint`.

`src/tools/index.ts` is the manifest-in-code: the ordered `PACKAGES` array is
the ONE source consumed by (1) server registration, (2) the manifest snapshot
test, (3) README generation, (4) the `server.json` sync check (the file is
hand-curated; only its "N tools" claim is compared).

## mcp/result.ts

[`src/mcp/result.ts`](api-report/README.md#src-mcp-result)

Return valid JSON within the result budget. Truncate at whole-item boundaries and mark omitted data. Never slice serialized JSON.

## mcp/errors.ts

[`src/mcp/errors.ts`](api-report/README.md#src-mcp-errors)

The catalog entries produced by the *registration wrapper* rather than by a
tool, plus the one `TikTokError` → envelope mapping (TOOLS.md § 3.0). Texts are
normative and substring-tested; nothing upstream is interpolated into a message
(trust boundary, § 5) — upstream detail lives in `log_id` / `details.api_code`.

## mcp/server.ts

[`src/mcp/server.ts`](api-report/README.md#src-mcp-server)

Tool registration, the call pipeline and the transports. The tool handlers are
installed on the **low-level `Server`**, not on `McpServer.registerTool`: the
latter installs its own argument validator that renders a schema failure as an
`McpError` with no `structuredContent`, which contradicts TOOLS.md §§ 2.1/2.3/3.0
(a rejected argument is a normal envelope with `ok: false`, not a protocol
error). zod's own `z.toJSONSchema(input, { target: 'draft-7', io: 'input' })`
converts `ToolSpec.input` for advertisement (`$schema` dropped; `io: 'input'`
describes what a caller sends, so defaulted fields are optional). The
prompt and resource handlers (TOOLS.md § 7) sit beside the tool handlers on the
same `Server`, look their specs up by name or URI through the same package gate,
and — for a read — run the bound tool through `callTool` below.

Call-pipeline rules that are contract, not implementation detail:

- The profile comes from the **parsed** `account`, not the raw arguments — a
  schema may trim or default it.
- `account` is compared as `canonicalProfileName(account)` (trim + upper-case),
  so `work` resolves profile `WORK`; the same rule applies to the
  `TT_LOCK_PROFILE` comparison, the `tiktok_list_publish_journal` filter and the
  `publish_id` completion's account context.
- An unknown `account` fails locally with `unknown_account`, echoing the
  caller's spelling as given; no request is sent.
- `TT_LOCK_PROFILE` is both the fallback profile and the only accepted one.
  The `account` argument stays in every schema; any other name answers
  `unknown_account`. The locked profile also bounds the two journal readers
  that take `account` as a filter — `tiktok_list_publish_journal` (and so
  `tiktok://publish/journal`) and the `publish_id` completion — to its own
  attempts; another filter value narrows them to nothing.
- `ServerRuntime.profiles()` failing is not a protocol fault on the listing
  surface: `src/index.ts` wraps the store read (`listingProfiles`) so an env
  file that cannot be read or parsed yields **no profiles** — every scoped tool
  and resource lists `[UNAVAILABLE: …]` and a scoped call answers the
  unconfigured `missing_scope` — instead of `tools/list` failing with `-32603`
  and the absolute env-file path. The credential watch keeps reading the store
  itself, so the failure is still what it logs.
- `completion/complete`: once the ref and argument are validated (those stay
  `-32602`), any failure computing candidates is logged as a
  `completion failed` warning and answered with the empty completion — never a
  JSON-RPC error carrying a local path.
- The scope check runs **before** `createContext`, so a denied call never
  touches the credential store.
- `data.meta.account` is stamped with the profile actually used, and a value the
  handler already set is never overwritten.
- An unknown tool name is a protocol error (`McpError`), not an envelope. So
  are an unknown prompt name (`Unknown prompt: <name>`), an invalid prompt
  argument, an unknown or malformed resource URI (`Unknown resource:
  <uri as sent>`), and a `completion/complete` ref that names none of the
  enabled prompts or resources, or an argument the ref does not declare —
  all `InvalidParams`, TOOLS.md § 7.
- `completion/complete` (TOOLS.md § 7.3) resolves the ref to a
  `CompletionSource` — `promptCompletion(enabledPrompt, argument.name)` for
  `ref/prompt`, `resourceCompletion(matchResourceRef(enabled, ref.uri),
  argument.name)` for `ref/resource` — and answers
  `complete(source, runtime, { value: argument.value, context:
  context?.arguments })`. The enabled lists are the same the list handlers
  serve, so a prompt or resource gated out with its package is unknown here
  too. Nothing is called and nothing is sent: every source is local.
- `resources/list` carries the enabled *concrete* specs; `resources/templates/list`
  carries every enabled spec (a `{name}` path parameter makes a spec a
  template, `mcp/resources.ts`). `resources/read` is `matchResource(enabled,
  parsed.uri)` — concrete equality first, then the templates, both in manifest
  order — then `callTool(match.spec.tool, resourceArgs(match, parsed), runtime,
  { signal })` followed by `resourceContents` — no second pipeline. A path no
  spec matches is `Unknown resource`. `resources/subscribe` parses and matches
  the URI exactly as a read does (same `Unknown resource` error) and hands it
  to the session's `mcp/subscriptions` hub, whose `read` is that same
  `callTool` and whose `send` is `server.sendResourceUpdated`;
  `resources/unsubscribe` always answers `{}`; `server.onclose` closes the hub.
  Capabilities are `{ tools: { listChanged: true }, prompts: {}, resources: {
  listChanged: true, subscribe: true }, completions: {}, logging: {} }` —
  `completions` because the SDK refuses a `completion/complete` handler
  without it.

## mcp/http.ts

[`src/mcp/http.ts`](api-report/README.md#src-mcp-http)

The Streamable HTTP transport (CC-G6, SECURITY.md § Transport, CONFIGURATION.md
§ Transport) — the second of the two transports `createServer` can be put on.
stdio stays the default because it opens no listening socket; this module is for
the deployments that need one, and almost all of it is about the two ways such a
socket is abused: an unauthenticated caller, and a page in the operator's browser
that found the port. It never learns which tools exist — the per-session
`McpServerHandle` comes from an injected factory.

Rules that are contract, not implementation detail:

- **The bearer is mandatory, loopback included** (SYN-31). `core/settings`
  refuses the configuration first; this module refuses again rather than trust
  that its caller validated it. The comparison runs over fixed-length SHA-256
  digests — `===` on the raw strings leaks the shared prefix through timing, and
  `timingSafeEqual` on raw bytes throws `RangeError` on a length mismatch, which
  is a length oracle with extra steps. A missing credential and a wrong one
  produce **byte-identical** 401s (`WWW-Authenticate: Bearer`), so probing cannot
  tell "no token" from "not that token". The token is passed to `registerSecret`
  at startup and reports as `<redacted>`.
- **Check order is part of the answer**: `Host`/`Origin` (403) → bearer (401) →
  path (404) → method (405, with `Allow: GET, POST, DELETE`) → the session. An
  unauthenticated prober therefore cannot map the surface — every path is 401
  until it holds the credential — and a rebound name is refused before the
  credential is even read.
- **`Host` is mandatory and `Origin` is not.** A request that names no authority
  cannot be checked against one; a request with no `Origin` is every non-browser
  MCP client. When `Origin` *is* present a browser is speaking and it must name
  this very server: a loopback bind pins the whole authority (hostname *and*
  bound port), a proxied bind pins the hostname only, since the port a browser
  sees is the proxy's.
- **One session, one runtime.** `sessionIdGenerator` mints a `randomUUID`, and
  `createHandle` is called once per accepted session: per-connection state
  (initialization, pending requests, progress tokens) is exactly what must not
  leak between callers. `DELETE` ends one session, `close()` ends all of them,
  and a POST that never completes initialization leaves no session behind.
  Every created handle is handed to `releaseHandle` exactly once when its
  transport closes, whichever of those three paths closed it; `src/index.ts`
  uses it to drop the handle from the credential-watch set, so that set tracks
  live sessions instead of growing with every dead one.
- **Once `close()` begins, nothing new is accepted.** Any request that
  arrives after it — including one for an existing session — is answered
  `503` with JSON-RPC `-32000` `Service Unavailable: the server is shutting
  down`.
- **`close()` drains, then tears down.** In-flight non-`GET` requests (`POST`,
  `DELETE`), and every JSON-RPC request whose handler has not yet sent its
  result or error, get up to `drainMs` (default 10 s) to finish; a request
  accepted before the shutdown — an `initialize` whose handle was still being
  created included — may complete during the drain. Counting requests, not
  only open responses, is what keeps a client that disconnected mid tool call
  from letting shutdown abort a running publish. A request stops being waited
  for when it is answered, when the client sends `notifications/cancelled` for
  its id, or when its transport closes. `GET` SSE streams are not waited
  for: they have no end. When the budget runs out a warning is logged
  (`pending`, `drain_ms`) and whatever is still in flight is aborted with its
  transport. Then the sessions are closed and the server is closed; a session
  whose creation finished after the teardown is closed again and answered
  `503`, and one whose `initialize` completes after the teardown emptied the
  session map is closed right away instead of registered. A `connect` failure
  releases the handle (no `onclose` runs for a transport that never
  connected), so `releaseHandle` still sees every handle exactly once.
  `close()` is idempotent and returns the same promise.
- **Bounded input and state** (module constants, not settings). A POST body
  is read here, capped at **4 MiB**: past it — or when a declared
  `content-length` already exceeds it, before any byte is read — the answer is
  `413` JSON-RPC `-32000` `Payload Too Large` with `connection: close`. A body
  that is not JSON is `400` `-32700` `Parse error: Invalid JSON`. At most
  **128** sessions are live; one more `initialize` is `503` `-32000`
  `Service Unavailable: too many open sessions`, refused, not queued. A
  session counts against the cap from the moment its `initialize` is admitted
  (`openSession` reserves the slot before `openReservedSession` awaits the
  handle and `connect`), so concurrent `initialize` requests cannot together
  open more than `maxSessions`. The reservation is released exactly once: as
  soon as the session is registered in the live map (from
  `onsessioninitialized`, before the `initialize` response is written — from
  then on the map counts it, so it is never counted twice), or on any earlier
  exit. A session
  with no request in flight and no open stream for **30 minutes** is closed
  lazily — when the next session is opened, with no timer — and its handle is
  released like any other close.
- **Known limits.** Without `allowedHosts`, off loopback the `Origin` check
  pins only the hostname to `Host`, and a rebound name makes both agree, so it
  does not stop DNS rebinding there — the bearer is the remaining layer. With
  `TT_HTTP_ALLOWED_HOSTS` set, a rebound name is not on the list and its
  `Host` is refused; `src/index.ts` warns at startup, and `doctor`'s
  `transport` check warns, when `TT_HTTP_INSECURE=1` runs without it on a
  non-loopback bind (on loopback neither `TT_HTTP_INSECURE=1` warning fires:
  the flag is redundant there). A request still in flight when the drain
  budget runs out is aborted.
- Session ids are **never logged as fields** — they are capability-bearing for
  the life of the session, and `core/redact`'s default-deny allowlist has no
  entry for them. The listening URL carries no credential and is safe to log.
- Refusals answer in the SDK's own shape (`{"jsonrpc":"2.0","error":{…},"id":null}`,
  code `-32000`, `-32001` for an unknown session), so a client needs no special
  case for this server.
- Nothing writes to stdout (CC-G3), and every time-dependent value (a session's
  `duration_ms`) comes from the injected `Clock`.

## mcp/webhook.ts (receiver + event log)

[`src/mcp/webhook.ts`](api-report/README.md#src-mcp-webhook)

Authenticate webhook deliveries with the signature over the original body and the current app secret. The exception to MCP bearer authentication applies only to the configured callback.

## mcp/plan-store.ts

[`src/mcp/plan-store.ts`](api-report/README.md#src-mcp-plan-store)

Each server runtime owns its outstanding plans. Sessions of the same runtime
share the store and its cap. Another runtime sees an unknown plan even when
the account, tool and payload match. A scheduled replay verifies its fresh
preview against the queue runner's own store.

**A plan is applicable on `[createdAt, createdAt + planTtlS·1000)`.** The bound is
exclusive at the top and shared by three call sites — `consumePlan`, the sweep in
`storePlan`, and `planExpiresAt()` in `mcp/plan.ts` — so the instant printed in the
`approval_required` hint is exactly the first instant the apply is refused. Age is
computed as `now - createdAt`, which a backwards clock (CC-H1) makes negative:
never expired, never a crash.

## mcp/plan.ts

[`src/mcp/plan.ts`](api-report/README.md#src-mcp-plan)

The glue around the store: digests, `TT_WRITE_MODE` step resolution, the local
publish bucket, and the normative texts. Pure or clock-driven — no network, no
filesystem, no `Date.now()`.

`next_token_at` and `retry_at` are absolute instants because § 5.2 forbids handing
a model relative arithmetic to carry across turns; `retry_after_s` accompanies it
for callers that want the number. Both are computed on the **bucket's** timeline
(`updatedAt + refill`), not from `now`, so under a backwards clock the two fields
still agree with each other.

## mcp/journal.ts

[`src/mcp/journal.ts`](api-report/README.md#src-mcp-journal)

Completion requests share folded attempts only within one runtime and
journal path. A change to either journal generation invalidates that entry.

Record the intent durably before dispatch. Preserve uncertain outcomes for reconciliation instead of interpreting them as safe retries.

## mcp/schedule.ts

[`src/mcp/schedule.ts`](api-report/README.md#src-mcp-schedule)

The local publish queue (TOOLS.md § 2.10). `schedule.json` beside the env
file, `{ v: 1, entries: [...] }`, mode `0600`, rewritten atomically under
`withEnvLock` (`schedule.json.lock`). A missing file is an empty queue; a file
that cannot be read or parsed throws `schedule_unreadable` (kind `config`) and
is never overwritten.

## mcp/lifecycle.ts

[`src/mcp/lifecycle.ts`](api-report/README.md#src-mcp-lifecycle)

The credential-store watch behind `notifications/tools/list_changed` (CC-A7,
TOOLS.md § 6.3). `tools/list` already rebuilds every description from the store
on every request, so an `[UNAVAILABLE: …]` marker is never stale *when asked* —
but nothing asks, so a `login` in a second terminal stays invisible to a running
client. This module notices, and hands the verdict to a plain callback: it never
touches a `Server`, and the composition root is what turns a change into
`McpServerHandle.notifyListChanged()` (which also covers the resource list,
TOOLS.md § 7.2 — a resource is only ever as available as its tool).

Rules that are contract, not implementation detail:

- The signal is **derived and compared**, never raw file activity. A token
  refresh rewrites the env file on its own schedule; a write that leaves the
  profile/scope picture identical must not notify.
- Availability is a **union across profiles** (§ 6.1), so the signature covers
  every profile, not only the active one.
- **Polling through the injected `Clock`** is the floor, not an optimisation:
  `fs.watch` misses the rename-replacement `persistProfilePatch` writes with, is
  unreliable on network homes (CC-H3) and cannot be driven by `mockClock`
  (CC-H4). The interval is also the debounce, and an unusable one falls back to
  the default with an `invalid_watch_interval` warning — same trade as
  `core/env-lock`'s `invalid_env_lock_duration`.
- **Nothing here throws into the server loop.** An unreadable or vanished store
  is a warning (once per transition into the degraded state) plus "no profiles";
  a rejecting `onChange` is a warning and the baseline still advances, so a lost
  notification is never retried forever. Markers are advisory and the call-time
  scope check remains authoritative.
- Wiring order is part of the contract: start **after** `connectStdio`
  (`sendToolListChanged()` throws `Not connected` without a transport) and stop
  **before** `server.close()`.

## mcp/completions.ts

[`src/mcp/completions.ts`](api-report/README.md#src-mcp-completions)

The mechanism behind `completion/complete` (TOOLS.md § 7.3): the sources a
prompt argument or a resource path parameter can complete from, and the one
function that turns a source and a typed prefix into the protocol's answer. A
source is **data on the spec** (`PromptArgumentSpec.completion`,
`ResourceSpec.completions`), so `tools/` declares what completes and never
codes how; the three kinds are all local — the credential store's profile
names, a fixed vocabulary, the write-ahead journal — and none reaches TikTok.
`account` splits the two sides: a prompt's `account` argument declares the
`profiles` source like any other argument, while on a resource the server owns
it — `defineResource` refuses a spec that names it and `resourceCompletion`
answers the `{?account}` variable of every resource from the profiles itself.
Nothing here touches a `Server`; `mcp/server` resolves the ref through
`promptCompletion` / `resourceCompletion` and calls `complete`. Imports
`core/` types and `mcp/journal.ts` only, so `mcp/prompts.ts` and
`mcp/resources.ts` can import the source type without a cycle.

## mcp/prompts.ts

[`src/mcp/prompts.ts`](api-report/README.md#src-mcp-prompts)

The mechanism behind `prompts/list` and `prompts/get` (TOOLS.md § 7.1). A prompt
is data the same way a tool is: a frozen spec with a pure `render`, gated with
the package of the tools it steers to, advertised through `describePrompt` and
answered through `getPrompt`. Nothing here touches a `Server`; `mcp/server`
installs the two handlers and looks the spec up by name. The specs themselves
live in `tools/prompts.ts` — `mcp/` must not import `tools/`.

## mcp/resources.ts

[`src/mcp/resources.ts`](api-report/README.md#src-mcp-resources)

The mechanism behind `resources/list`, `resources/templates/list` and
`resources/read` (TOOLS.md § 7.2). A resource is a **read-only tool exposed at a
URI** with a fixed argument set; the account rides in the query (`?account=`),
which is the only query key. A URI may also carry **path parameters** —
`{name}` segments after the host segment, `tiktok://publish/{publish_id}/status`
— and each one is a tool argument the read cannot default: a spec with one is a
*template*, listed by `resources/templates/list` only, and `resources/read`
binds the matching segment of the requested path to the argument of that name.
Nothing here calls anything: `mcp/server` parses the URI, matches it against the
enabled specs, runs the bound tool through `callTool` — the same pipeline as
`tools/call`, so gating, account resolution, scope check, redaction and
truncation are not duplicated — and hands the envelope to `resourceContents`.
The specs live in `tools/resources.ts`.

## mcp/subscriptions.ts

[`src/mcp/subscriptions.ts`](api-report/README.md#src-mcp-subscriptions)

The per-session state behind `resources/subscribe`, `resources/unsubscribe` and
`notifications/resources/updated` (TOOLS.md § 7.4). Framework-free: reading and
sending are injected, so `mcp/server` stays the only SDK-facing module.

- A subscription is **polled** when the hub has a clock, the spec has a
  `watch`, and it has not settled. Subscribing reads a silent baseline at once;
  one loop then sleeps `intervalMs` and re-reads every polled entry in turn.
  The loop exists only while something is polled.
- A read is compared by `canonicalJson({ ok, data minus watch.volatile, error:
  error.code })`; a difference from a previous baseline sends. The entry
  settles on `watch.settled(data)` or a failure with `retryable: false`.
- `notify` sends to each accepted entry and drops its baseline, so the next
  poll re-seeds silently.
- A read that throws, or a `send` that rejects, is logged as a warning; nothing
  rejects. A read answered after its entry was unsubscribed or the hub closed
  is dropped. `close` aborts the sleep, forgets every entry and awaits the loop
  and any read in flight, so nothing is sent after it resolves.

## tools/publish-common.ts

[`src/tools/publish-common.ts`](api-report/README.md#src-tools-publish-common)

Everything the four write tools do identically. `tiktok_post_video`,
`tiktok_upload_video_draft`, `tiktok_post_photos` and
`tiktok_upload_photos_draft` differ only in the payload they resolve and the
endpoint they hit; the result envelope, the write-only half of the § 3.0
catalog, the § 2.6.3 pipeline, the journal records and the failure
classification are one contract stated four times. Four copies would be four
places for the guarantee a refused duplicate rests on to drift, so they live
here and the tool modules read as payload plus glue.

All four publishing tools use `executeWrite` for immediate and scheduled
applies. Missing profiles and empty account identifiers return
`profile_not_found` before a plan can be minted or a write dispatched.
Draft uploads skip creator lookup because they can use an upload-only grant.

**The apply path's step order is contract, not implementation detail**
(TOOLS.md § 2.6.3): validate locally → **read** the local rate bucket without
spending (before any network, § 2.8) → re-resolve through the preview's own code
path against live `creator_info` → recompute the payload digest → verify the plan and request consent when applicable → recheck the plan →
duplicate guard → **peek** the rate token again → `consumePlan` → **take** the
rate token → journal the intent (fsync'd) → dispatch → journal the outcome. The
three calls of step 7 run with no `await` between them: the peek refuses an
emptied bucket with the plan still unspent, the consume comes before the take so
a plan lost to a concurrent apply during the duplicate guard's file read costs
no token, and the take cannot refuse what the peek allowed. The bucket is read early and spent
late on purpose: it exists to protect the *account* from too many real publishes,
and a call refused for a stale `plan_id`, a changed payload or a suspected
duplicate never reaches TikTok — burning a token on it would let a caller retrying
a bad `plan_id` lock itself out of publishing. There is no give-back path, because
`refill` banks the sub-interval remainder in `updatedAt` and returning a token
would return accrued time with it. `peekPublishToken` and `takePublishToken` share
one verdict function so the early read and the late take cannot disagree.
Verification and consumption are two calls into `mcp/plan-store` on purpose: the
duplicate guard's file read sits between them, so a `possible_duplicate` refusal
leaves the same `plan_id` appliable with `force: true`, while the plan is still
spent atomically before anything reaches the wire (CC-E7). `runPlanGuards` owns
steps 5–7 and `dispatchWrite` owns 8–9; a tool module that wrote its own order
would be re-deciding this.

**The dividing line inside a dispatch is `report`.** Before an init returns a
`publish_id`, `retryClass: "init"` has already turned every ambiguous transport
failure into `network_ambiguous` (journal `send_ambiguous`), and any remaining
`network` failure provably never left the process, so it is `network_unsent`
(journal `error`). After `report`, the attempt exists upstream whatever happened
to the bytes: the outcome is `upload_failed`, never `error`, which a reader would
take as "nothing was created" (CC-B4). A **caller cancellation** is the exception
on both sides (CC-G4): when the signal fires while the send is in flight — the
init or mid-upload — the init or the last chunk may have completed anyway, so it
is `network_ambiguous`, journaled `send_ambiguous` (after `report` with the
`publish_id` and `chunk`, and `details.publish_id` on the error), which the
duplicate guard counts and so blocks a blind retry. A signal that had already
fired before the send began carried no live request and stays `error`. The
second exception after `report` is a `network_ambiguous` thrown by
`uploadFile` — a transport failure on the final chunk, any later failure of a
final chunk one of whose attempts lost its answer, or a final-chunk `416`
reporting progress of exactly `total − 1` bytes, each of which may have
completed the upload: `classifyDispatch` records it as `send_ambiguous` with
`error_code: "network_ambiguous"`, the `publish_id` and the chunk, never
`upload_failed`.

## tools/publish-write.ts

[`src/tools/publish-write.ts`](api-report/README.md#src-tools-publish-write)

The video half of the write surface: `tiktok_post_video` (TOOLS.md § 3.10) and
`tiktok_upload_video_draft` (§ 3.11). Both sources ship — `"url"`
(`PULL_FROM_URL`) and `"file"` (`FILE_UPLOAD` through `api/upload.ts` under
`TT_MEDIA_ROOT`) — and one `resolveSource` serves four consumers: what the
preview shows, what the init sends, what the digest binds and what the journal
records.

**The `source` union is a flat strict object, not a `z.discriminatedUnion`.**
Both schemas expose `source: z.enum(["file","url"])` plus optional `file_path`
and optional `video_url`, and the mutual exclusion is an imperative check in the
handler that answers `invalid_params` for a missing or a mismatched field. A
discriminated union produces a JSON Schema with no top-level object shape, which
both `mcp/define`'s strictness contract and every model reading the manifest
depend on; the flat object plus the check is the same contract with a schema a
client can actually render. `plan_id` is validated the same way, against
`PLAN_ID_PATTERN` in the handler, because a `.refine()` would make the schema a
`ZodEffects` and cost the same shape. TOOLS.md § 3.10 records both.

**What the digest binds** (`mcp/plan`, § 2.6.2). Post:
`{ post_info, post_mode: "DIRECT_POST", source_info }`. Draft:
`{ post_mode: "MEDIA_UPLOAD", source_info }` — no `post_info`, because the inbox
init accepts none. For `source: "url"` the `source_info` is
`{ source: "PULL_FROM_URL", video_url }`; for `source: "file"` it is
`{ source: "FILE_UPLOAD", video_size, chunk_size, total_chunk_count,
resolved_path }`. `resolved_path` is digested although it is never sent
upstream: the user approved *this* file, and two different files of identical
size would otherwise share a digest and be interchangeable under one plan.

**The file path's two file-system checkpoints are both contract.**
`resolveMediaFile` + `planChunks` run at preview time, before the rate token is
spent, so the approved preview names the real resolved path, size and chunk
count; `verifyMediaFile` re-stats immediately before the first PUT, after the
init and after `report`, so a file swapped between preview and apply surfaces as
a rejection rather than as a silent upload of different bytes (CC-D3/CC-D4).
`position()` reports `chunk: done + 1` — `done` counts *accepted* chunks, so the
one that failed is the next one.

## tools/publish-photos.ts

[`src/tools/publish-photos.ts`](api-report/README.md#src-tools-publish-photos)

The carousel half: `tiktok_post_photos` (TOOLS.md § 3.12) and
`tiktok_upload_photos_draft` (§ 3.13). There is no `source` field and no
`"file"` branch — the photo endpoints pull from URLs only — so both tools are
`PULL_FROM_URL` and both go through `initPhotoPost`, which returns a
`publish_id` and no upload URL.

**Both cross-field rules are enforced before any network call**, on the preview
call and again on the apply call, ahead of `creator_info` and ahead of the init:
a `photo_cover_index` at or past `photo_urls.length` is `invalid_params` (zod
bounds the array, nothing in a flat schema can bound an index against it), and
every entry is put through `checkMediaUrl(url, "photo_urls[<i>]", prefixes,
false)`. Offenders are reported **one at a time, by index** — a model told which
entry is wrong fixes that entry, where a list of every offender invites a blind
re-send — and with `fileAlternative: false`, since photos have no `source:
"file"` to fall back to.

**What the digest binds:** `{ media_type: "PHOTO", post_mode, post_info,
source_info: { source: "PULL_FROM_URL", photo_images, photo_cover_index } }`,
built by the same function on both the preview and the apply path so the two
digests can differ only if the payload really did. The journal's
`title_excerpt` is cut from title **and** description joined: a carousel is
frequently untitled with all its text in the description, and excerpting only
the title would make every such journal line look identical to the person
reading it. (The duplicate guard matches on `payload_digest`, not the title.)

## tools/schedule.ts

[`src/tools/schedule.ts`](api-report/README.md#src-tools-schedule)

A scheduled apply consumes its plan and queues the approved request locally. Duplicate detection, rate spending and dispatch run when the job is due.

## tools/publish-batch.ts

[`src/tools/publish-batch.ts`](api-report/README.md#src-tools-publish-batch)

One batch approval covers up to ten entries. Apply each item through its own account, plan, quota and journal checks. Report failures per item and continue with the rest.

## tools/prompts.ts

[`src/tools/prompts.ts`](api-report/README.md#src-tools-prompts)

The prompt manifest (TOOLS.md § 7.1): the three write flows, each one `user`
text message, package `publish-write`; the array is what `src/index.ts` hands
to `createServer`. The sentences the flows share — approval, the plan's life,
the poll, the failure discipline — are module constants the three compose, so
they cannot drift apart. Every `tiktok_*` name in the text is checked against
`allTools()` by `test/tool-prompts.test.ts`.

Completion sources (TOOLS.md § 7.3) are declared on the shared argument
constants, never per prompt: every `account` argument carries
`{ kind: 'profiles' }` and every `privacy_level` argument
`{ kind: 'values', values: PRIVACY_LEVELS }` — the `api/publish.ts` tuple the
write tools' schema is built from, so the completion and the schema cannot
disagree. Every other argument is free text and declares nothing. The listed
shape on the wire stays `name`, `description`, `required`.

## tools/resources.ts

[`src/tools/resources.ts`](api-report/README.md#src-tools-resources)

The resource manifest (TOOLS.md § 7.2): six read tools, each exposed at a URI
as its *default* answer — `args: {}` — except where the default would block:
the status resource fixes `wait_for_completion: false`, because the tool's
default polls for up to ~60 s and a snapshot must return at once. The one
tool argument a read cannot default, `publish_id`, is a `{publish_id}` path
parameter, which makes that entry the manifest's one template.

## cli/index.ts (dispatch + process seams)

[`src/cli/index.ts`](api-report/README.md#src-cli-index)

CLI commands use the API layer for outbound HTTP requests and share the
runtime builder for DNS policy. The login command owns the OAuth flow.
Two rules govern dispatch and output.

1. **`runCli` returns the exit code; it never calls `process.exit`.** Only
   `src/index.ts` touches `process`. A subcommand that exits by itself cannot be
   asserted on, and it takes any pending write on stdout/stderr with it.
2. **Everything a subcommand needs from the outside world arrives through
   `CliDeps`** — argv, env, both streams, TTY-ness, clock, logger, prompt,
   browser, the loopback listener, entropy, `rename`. A test drives the whole
   login flow without a terminal, a socket, a browser, or `process.env`.

**`CliIo.errRaw` is a deliberate, single-call-site hole in redaction.**
`redactText` masks `client_key`, `state` and `code_challenge` by parameter name,
which is correct for a *logged* URL and fatal for one the operator has to open:
the masked form is not an authorization request. `errRaw` writes the consent URL
and nothing else. Adding a second call site is a contract change, not a local
decision — and the URL it prints carries no secret by construction (client key,
scopes, redirect URI, the CSRF `state` the browser is about to send anyway, and
the PKCE challenge, which is public by design; the verifier and the client
secret never enter it).

## cli/run-queue.ts

[`src/cli/run-queue.ts`](api-report/README.md#src-cli-run-queue)

`tiktok-mcp-ai run-queue [--dry-run]`. Builds the server's `ServerRuntime`
from the same env file and settings, ignoring the package selection; exits `1`
without touching the queue when `TT_WRITE_MODE=deny` or `TT_PACKAGES_READONLY`
(not under `--dry-run`). Exit `1` when any entry failed or expired or the
queue could not be read, `2` on an unknown option, else `0`.

## cli/doctor.ts (the check registry)

[`src/cli/doctor.ts`](api-report/README.md#src-cli-doctor)

`doctor` is the one command that runs when nothing else works, so its contract
is not `runDoctor` — it is the **shape of a check**. TASK-BREAKDOWN gives TC-3
the ordered check-list; a later task contributes a health check by adding a
`Check` to `DOCTOR_CHECKS`, never by editing another task's check or the runner.

Four rules bind:

1. **A check reports; it does not abort the report.** `runDoctor` wraps every
   `run` in its own `try`/`catch`, so a check that throws becomes one `fail` row
   and the remaining checks still run. Doctor's whole value is that it keeps
   reporting when things are broken.
2. **Only `fail` decides the exit code** (`fail > 0 → EXIT_FAILURE`). `warn` and
   `info` are readiness commentary — a gate that trips on "`TT_MEDIA_ROOT` is not
   set" is a gate nobody keeps.
3. **`DoctorContext.platform` is the seam, not `process.platform`.** CC-F3's two
   halves — the POSIX `chmod` offer and the Windows `icacls` remediation *text*,
   which is printed and never executed — must both be reachable on every CI leg.
   That is why `CliDeps` carries `platform`. `modulePath` is on the context for
   the same reason: the install check's npx-cache branch would otherwise be
   reachable only from a real `npx` run, and `import.meta.url` is not overridable.
4. **`--json` puts one document on stdout and nothing else.** No header, no rows,
   no summary — including on the path where the configuration could not be read,
   which reports the reason as the single finding of a synthetic `configuration`
   check rather than leaving a consumer to interpret an empty stream. The two
   exceptions are a usage error (stderr, exit 2) and `--help`, which still prints
   the usage text. `--json` also implies non-interactive: the CC-F3 offer is
   closed off exactly the way a non-TTY run closes it, because a machine consumer
   cannot answer a prompt. The flag changes the rendering, never the exit code.

## Test harness (test/helpers.ts — consumed by every task)

[`test/helpers.ts`](api-report/README.md#test-helpers)

Importing `test/helpers.ts` deletes every ambient `TT_` variable, so a developer
with `TT_ACCESS_TOKEN` exported runs the same suite CI does. The only opt-out is
`TIKTOK_MCP_TEST_INHERIT_ENV=1`, which the multi-process harness sets for its
children; it lives outside the `TT_` namespace on purpose, so it cannot be
mistaken for a product setting or stripped by its own loop.

## Extended harness (test/harness/*.ts)

[`test/harness/deferred.ts`](api-report/README.md#test-harness-deferred) ·
[`test/harness/fixtures.ts`](api-report/README.md#test-harness-fixtures) ·
[`test/harness/lock-child.ts`](api-report/README.md#test-harness-lock-child) ·
[`test/harness/mp4.ts`](api-report/README.md#test-harness-mp4) ·
[`test/harness/multi-process.ts`](api-report/README.md#test-harness-multi-process) ·
[`test/harness/rng.ts`](api-report/README.md#test-harness-rng) ·
[`test/harness/token-stub.ts`](api-report/README.md#test-harness-token-stub) ·
[`test/harness/upload-simulator.ts`](api-report/README.md#test-harness-upload-simulator)

A worker that *throws* is a reported `ChildOutcome` with `ok: false`, not a
harness error — "the loser sees `env_file_busy`" is the expected result of a
contention test. `runContendingChildren` rejects only if the barrier itself fails
or the canary fires.

`replayFixture` returns *both* directions from one call, which is not a
convenience: `core/http.ts` reads `globalThis.fetch` off the global at call time
and `src/api/*` exports no standalone response parser, so driving the api
function against a scripted stub is the only seam there is — and it is the seam
that makes the request assertion available in the same breath. A fixture that
records an upstream rejection is a legitimate recording, so an outcome with
`error` set is a pass; only a crash on *shape* is a failure.

---

## Change log

| Date | Change | Approved by |
|---|---|---|
| 2026-07-22 | Initial contracts derived from SYNTHESIS.md | design phase (pre-freeze) |
| 2026-07-23 | HintType narrowed by TA-1 | integrator (Wave-A sanctioned edit) |
| 2026-07-23 | `Hint` expanded with the TOOLS.md § 5.1 structured fields (wait/poll/approval/user_action/reauth); `ToolResult.error` gained `retryable`, `api_code`, `log_id` (CC-B9) | integrator (Wave-A sanctioned edit) |
| 2026-07-23 | Test harness: defined `FetchStub` (was referenced but undefined) + added `scriptFetch` builder | integrator (Wave-A sanctioned edit) |
| 2026-07-29 | `core/redact`: documented that `redactValue` is for structured diagnostics only and that `mcp/result` scrubs tool data with `redactText`; recorded the field allowlist as an integrator-mediated shared resource. No signature change (raised by TB-4) | integrator (Wave-B clarification) |
| 2026-07-29 | `createLogger` gained an optional `clock?: Clock` — additive, so every frozen call form still compiles; required because `Date.now` is lint-banned outside `core/clock.ts` and CC-H4 wants deterministic `ts` (raised by TB-3) | integrator (Wave-B approved deviation) |
| 2026-07-29 | `ToolResult.error`: replaced the top-level `api_code` with `details?: Record<string, unknown>` carrying `details.api_code`, resolving a direct conflict with TOOLS.md § 2.1. TOOLS.md wins — it is the client-visible wire shape frozen under semver (raised by TB-3) | integrator (Wave-B spec reconciliation) |
| 2026-07-29 | `canonicalJson`: pinned the 20 edge cases (key-order collation, `undefined`/`null`/hole handling, non-finite and `-0` numbers, bigint/`Date`/exotic-object rejection, cycles, Unicode, depth, rejection types) as contract rather than owner's choice. No signature change; digests depend on all of it (raised by TB-5) | integrator (Wave-B clarification) |
| 2026-07-29 | `scriptFetch` returns `RecordingFetchStub` (a `FetchStub` plus `.calls`) — additive, since it is still a `FetchStub` everywhere one is taken. TESTING.md requires a *recording* stub and `withFetch` returns the callback's value, so the recording had nowhere else to live. Added `RecordedCall` and `ScriptFetchExhaustedError` (raised by TB-6) | integrator (Wave-B approved deviation) |
| 2026-07-29 | `mockClock` returns the named `MockClock`, adding `pending()` and `setNow()` — additive. `pending()` is how a test asserts *nothing* is waiting; `setNow()` is the only seam that can step time backwards, which `core/clock.ts` documents as something deadline logic must tolerate and which `advance()` cannot express (raised by TB-6) | integrator (Wave-B approved deviation) |
| 2026-07-29 | Documented the frozen `BASELINE_*` constants, `TEST_LOG_ID`, the import-time `TT_` sanitizer and its `TIKTOK_MCP_TEST_INHERIT_ENV=1` opt-out, and added the § Extended harness block (`rng`, `deferred`, `upload-simulator`, `token-stub`, `multi-process`) as shared contract (raised by TB-6) | integrator (Wave-B sanctioned edit) |
| 2026-07-30 | `core/config`: defined `EnvFileSnapshot` and `EnvLine` (referenced throughout but never declared), plus the surface the CLI and OAuth already needed — `CONFIG_SCHEMA_VERSION`, `envKeyFor`, `normalizeProfileName`, `listProfiles`, `PersistOptions`. Recorded the nine error codes as contract, since callers branch on them (raised by TB-7) | integrator (Wave-B sanctioned edit) |
| 2026-07-30 | `core/config`: additive optional params on three frozen signatures — `resolveEnvFilePath(env?, platform?)`, `readProfile(name, snapshot, env?)`, `persistProfilePatch(path, profile, patch, opts?)`. Every previously frozen call form still compiles. `platform` and `env` are the only way to test OS-specific resolution and the CC-F2 overlay on a single CI leg; `opts` is where the `rename` seam for the CC-H3 ladder lives (raised by TB-7) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `core/config`: CC-H3 extended to the *read* half of read–merge–write. `persistProfilePatch` degraded only on a failed write, so an unreadable path (ENOTDIR/EACCES) threw and failed the tool call it was supposed to survive. A document that cannot be read must also not be overwritten. Startup callers still go through `readEnvFile` and still get the hard error (raised by TB-7) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `core/env-lock`: `EnvLockOptions` gained `logger?: Logger` and `random?: () => number` — additive, so every frozen call form still compiles. The contract *requires* a warning when a stale lock is broken, and a `core` module may not reach for a global sink; `random` is the seam that makes the 50–150 ms contention jitter deterministic (TESTING.md determinism rule 4). Exported `envLockDir(envFilePath)` so `doctor` can report a stale lock without duplicating the `<envfile>.lock` naming rule (raised by TB-8) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `core/env-lock`: recorded two behaviours the prose left open — an unusable duration option (`NaN`, negative, below the floor) falls back to the documented default with an `invalid_env_lock_duration` warning instead of throwing (CC-H3: lock trouble never costs a valid token), and one call may reclaim at most 3 stale locks before it waits like everyone else, which bounds a break-and-retry spin against a pathological `staleMs` with a live competitor. Error codes `env_file_busy`, `env_lock_unusable` and the `env_lock_heartbeat_too_slow` warning are contract — callers and `doctor` branch on them (raised by TB-8) | integrator (Wave-B sanctioned edit) |
| 2026-07-30 | `core/http`: `TtRequestOptions` gained `maxAttempts?`, `budgetMs?`, `logger?` and `random?`, and `PutChunkOptions` gained `clock?`, `lookup?`, `chunkRetries?`, `budgetMs?`, `logger?`, `random?` and `contentLength?` — all additive, so every frozen call form still compiles. The retry ladder is contract (CC-B3/B7) but was untestable without a deterministic jitter seam and a bounded attempt count (TESTING.md determinism rule 4); `budgetMs` is what `Retry-After` is capped against; a `core` module may not reach for a global sink; `contentLength` is mandated by TIKTOK-API § 4.6 and cannot be derived from a stream. `putChunk`'s inline options object was named `PutChunkOptions` and `Omit<TtRequestOptions,"retryClass">` was named `OauthRequestOptions` — same types, now referenceable (raised by TB-9) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `core/http`: recorded as contract what the prose left open — the failure codes callers branch on (`egress_blocked`, `network_ambiguous`, `network_error`, `timeout`, `rate_limited`, `upstream_error`, `invalid_params`), and that a non-replayable (stream) body forces a single chunk attempt, since re-sending an already-consumed stream would put a truncated range on the wire under a `Content-Range` that promises the full one (raised by TB-9) | integrator (Wave-B sanctioned edit) |
| 2026-07-30 | `core/http`: a transport failure, a blocked DNS answer and a per-attempt timeout now reach the retry ladder as outcomes instead of unwinding past it. They were thrown from inside the attempt callback, so `read` and `chunk` never retried them despite carrying `retryable: true` — CC-B3 and CC-B7 were unimplemented for exactly the failures they exist for. A caller abort still unwinds verbatim; `init` is unchanged and stays terminal (CC-B4/B5) (raised by TB-9) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `mcp/define`: recorded `AnyToolSpec`, `toolInput`, `accountArg`, `ACCOUNT_DESCRIPTION` and the `defineTool` rejection list; `src/tools/index.ts` gained the declared `ToolPackageSpec` / `PACKAGES` / `allTools` surface it was already described in prose. Additive — every frozen call form still compiles (raised by TC-4) | integrator (Wave-C sanctioned edit) |
| 2026-07-30 | `mcp/result`: `toToolContent` gained an optional third parameter (`TruncateOptions`, i.e. `TT_PRETTY_JSON`), and the module's real surface was recorded — `truncateResult` (the envelope *and* the mirroring text, so `structuredContent` and the text block cannot drift), `TruncationInfo`, `TruncatedResult`, `HINT_TYPES`, `RESULT_JSON_SCHEMA`, `ToolError`. The frozen `toToolContent(result, budget)` form still compiles (raised by TC-4) | integrator (Wave-C approved deviation) |
| 2026-07-30 | Added § `mcp/errors.ts` and § `mcp/server.ts` — new modules, no contract changed. `mcp/server` installs its handlers on the **low-level `Server`** instead of `McpServer.registerTool`, because the SDK's private validator renders a schema failure as an `McpError` without `structuredContent`, which contradicts TOOLS.md §§ 2.1/2.3/3.0 (`invalid_params` is a normal `ok: false` envelope). That adds a fourth runtime dependency, `zod-to-json-schema`, for schema advertisement (raised by TC-4) | integrator (Wave-C sanctioned edit) |
| 2026-07-30 | `core/settings`: added `settingVarName` and `knownSettingVars` (consumed by `doctor` and by the CONFIGURATION.md drift test) and documented that a secret is reported as `<redacted>`. `TT_HTTP_TOKEN` gained a shape — ≥16 chars of printable ASCII, no spaces: it was `z.string()`, which accepts everything, so the `<redacted>` branch was unreachable and a 1-char token failed at the first request instead of at startup. `docs/CONFIGURATION.md` updated in the same change (raised by TB-7) | integrator (Wave-B approved deviation) |
| 2026-07-30 | `core/oauth`: recorded the real surface — `CallSeams` (`logger`, `signal`, `timeoutMs`, `lookup`, `settings` next to the frozen `clock`), `BuildAuthUrlOptions.randomBytes`, `RefreshDeps` (`force`, `env`, `rename`), `RevokeDeps`, the second parameter on `revokeToken`, and `resetTokenCache`. All additive: every frozen call form still compiles. `randomBytes` and `rename` are the only seams that make a reproducible authorize URL and the CC-H3 degradation testable; `settings` carries the loopback `TT_OAUTH_BASE_URL` override the cross-process tests point at their stub (raised by TC-1) | integrator (Wave-C approved deviation) |
| 2026-07-30 | `core/oauth`: `force` now means "do not adopt the token this process already holds". A forced refresh is the 401 replay, so returning the same token the re-read under the lock found — which is what the file holds whenever no sibling has rotated — replayed exactly the token TikTok had just rejected. A *different* token on disk is still adopted for free, and a forced refresh that finds only its own gets the retryable `env_file_busy` instead. Also documented the per-process spent-token memo (CC-F2) and that `revokeToken` clears it (raised by TC-1) | integrator (Wave-C approved deviation) |
| 2026-07-31 | `cli/*`: added § `cli/index.ts` — `runCli`/`CliDeps`/`CliIo`/`ListenFn`, the 0/1/2 exit codes, `overlayEnvFile`, and the `runLogin`/`runDoctor` entry points. The layer had no contract at all; TC-3 compiles against this one without touching TC-2's files. Includes the `CliIo.errRaw` single-call-site redaction hole (raised by TC-2) | integrator (Wave-C approved deviation) |
| 2026-07-31 | `core/settings`: added `resolveEnabledPackages(settings)`, moved verbatim out of `mcp/server` (which now re-exports it under its contracted name — no consumer moves). `login` derives its least-privilege scope set from the same reduction and must reach it without loading the MCP SDK; two copies would be two things that have to stay equal (raised by TC-2) | integrator (Wave-C approved deviation) |
| 2026-08-02 | `api/*`: recorded the real read surface. `ApiContext.getAccessToken` gained `opts?: AccessTokenOptions` (`force`), `getUserInfo` and `queryVideos` gained a trailing `opts?`, and `ListVideosOptions` gained `fields`/`signal` — all additive, so every frozen call form still compiles. `force` exists because the 401 replay must not re-send the token TikTok just rejected; `signal` is how a cancelled tool call stops at the transport; `fields` is what lets the tool layer drop ungrantable fields before the request (CC-A7) instead of eating a scope error. Declared what was already exported but unrecorded: `createApiContext`/`CreateApiContextOptions`, `apiRequest`/`ApiRequestOptions`, `malformedPayload`, `readCredentialSnapshot`/`ProfileCredentialSummary`, `grantedScopes`, `maskOpenId`, and the frozen field/limit constants (`USER_FIELDS`, `USER_FIELD_SCOPES`, `VIDEO_FIELDS`, `DEFAULT_VIDEO_FIELDS`, `MIN_PAGE_SIZE`, `MAX_PAGE_SIZE`, `MAX_QUERY_IDS`) (raised by TC-5) | integrator (Wave-C approved deviation) |
| 2026-08-02 | `api/context`: recorded that ARCHITECTURE § 6's 401-refresh-and-replay is implemented in `apiRequest`, not in `core/http` or `core/oauth`. Neither of those can own it — `core/http` never sees a credential and `core/oauth` never sees a Display response — so the rule was documented in two places that could not enforce it. No signature change (raised by TC-5) | integrator (Wave-C clarification) |
| 2026-08-02 | `cli/index.ts`: `CliDeps` gained `platform?: NodeJS.Platform` — additive. CC-F3 has two halves (the POSIX `chmod` fix offer and the Windows `icacls` remediation *text*, which is printed and never executed); without the seam each half is reachable on one CI leg only, and a branch only one leg can reach is a branch only one leg tests. `core/config`'s `resolveEnvFilePath` already took the same seam (raised by TC-3) | integrator (Wave-C approved deviation) |
| 2026-08-02 | Added § `cli/doctor.ts` — `Severity`, `Finding`, `DoctorContext`, `Check`, `DOCTOR_CHECKS`, `parseDoctorArgs`, `renderFinding`, `renderSummary`. New module, no contract changed. The cross-task surface is the *check registry*: TASK-BREAKDOWN gives TC-3 the ordered list and lets a later task contribute a check by registering one, which only works if the `Check` shape, the report-don't-abort rule and the `fail`-only exit code are frozen (raised by TC-3) | integrator (Wave-C sanctioned edit) |
| 2026-08-02 | `core/config`: recorded that `settings.envFile` and `resolveEnvFilePath(env)` are the same expression (`resolve(expandTilde(TT_ENV_FILE))`) and therefore the same answer, so `api/context` holding a `Settings` and `core/oauth` not holding one is not drift. The invariant they both rest on — a caller builds `Settings` from the same env it passes down — is now written where either "fix" would be attempted. No signature change (raised by TC-5) | integrator (Wave-C clarification) |
| 2026-08-07 | `mcp/plan-store`: `storePlan` and `consumePlan` gained a trailing `options?: PlanStoreOptions` (`{ limits?: PlanLimits }`) — additive, so both frozen call forms still compile. The contract named `settings.planTtlS` / `settings.planMaxOutstanding` as governing TTL and cap but gave the functions no way to receive them, which left the store either reading `process.env` (it is a data structure, not a settings consumer) or hard-coding the defaults. Also recorded `PLAN_ID_PATTERN`, `DEFAULT_PLAN_TTL_S`, `DEFAULT_PLAN_MAX_OUTSTANDING`, `outstandingPlans`, `resetPlanStore`, the check order, and that the applicable window is half-open (raised by TD-2) | integrator (Wave-D approved deviation) |
| 2026-08-07 | Added § `mcp/plan.ts` — new module, no contract changed. It is where the digest rules, the `TT_WRITE_MODE` step resolution, the local publish bucket and the four normative catalog texts live, so that the one expression the apply step's security rests on (`sha256Hex(canonicalJson(resolved payload))`) exists once. `consumePlan`'s expiry boundary and `planExpiresAt`'s rendered instant are the same instant by construction (raised by TD-2) | integrator (Wave-D sanctioned edit) |
| 2026-08-07 | `api/context`: `ApiRequestOptions.fields` became optional and `retryClass?: RetryClass` was added; the 401-refresh-and-replay is now gated to the `read` class. Additive — every frozen call form still compiles. A publish endpoint takes no `fields` at all, and a request the contract said must always carry them would have sent `?fields=`, which TIKTOK-API.md § 3.1 calls malformed. `retryClass` is how a publish init opts out of the retry ladder (CC-B4/B5): a retried init can duplicate a post. The replay is gated for the same reason — an init that failed *after* spending a publish attempt must not be re-sent, even for a token TikTok rejected (raised by TD-1) | integrator (Wave-D approved deviation) |
| 2026-08-07 | `api/publish`: recorded the implemented surface. `getCreatorInfo` and `getPublishStatus` gained a trailing `opts?: { signal?: AbortSignal }` (additive, both frozen call forms still compile) and the three inits now return the named `PublishInitResult`. Declared what the frozen block left to the implementation but two later tasks must agree on: the pure resolvers `resolveVideoPostInfo` / `resolvePhotoPostInfo` returning `{ postInfo, derived }`, `validatePhotoSource`, `auditRestrictionsActive`, `isTerminalStatus`, and the `PRIVACY_LEVELS` / title-cap / photo-bound constants. Resolution is pure and separate from the network because the preview digests the resolved payload and the apply step must reproduce it byte for byte (`mcp/plan`); a resolver that could reach the network could not be re-run at apply time. `derived` carries env defaults and creator-forced values only — padding it with schema defaults buries the entries a human approver actually needs to read. The `fail_reason` → recovery prose of CC-E5 is deliberately absent: it belongs to the tool layer (raised by TD-1) | integrator (Wave-D sanctioned edit) |
| 2026-08-02 | `mcp/result`: `TruncationInfo.reason` widened to `"char_budget" \| "item_cap" \| "cursor_stuck"`. A `fetch_all` walk stops for two unrelated reasons and both were stamped `item_cap`, so the one machine-readable field said "resume for more" in the CC-C3 case where resuming returns the same page forever. The distinction was already in the prose hint and in the *absence* of `resume_cursor`; a caller had to infer it from a missing field. `docs/TOOLS.md` § 2.4 updated in the same change (raised by TC-5) | integrator (Wave-C approved deviation) |
| 2026-08-07 | `src/tools/index.ts`: added `describeAllTools(packages?)` and `ManifestEntry` — additive, `PACKAGES` and `allTools` are untouched. The generated artifacts (manifest snapshot, README table, later `server.json`) need the *described* tool, not the spec, and describing it required a profile; reading the ambient one would have made the snapshot a property of the machine that ran the generator. It therefore describes against a synthetic profile holding every declared scope, which is also why a generated description can never carry an `[UNAVAILABLE …]` marker (raised by TC-6) | integrator (Wave-C sanctioned edit) |
| 2026-08-07 | `cli/login.ts`: `PACKAGE_SCOPES` and `SCOPE_ORDER` became exports — additive, values unchanged. The scope column of TOOLS.md § 2 is asserted in two directions by `test/manifest.test.ts` (every scope a registered tool declares is requested by its package; every requested scope is one this server knows), and a gate that cannot read the table can only re-implement it. Deliberately *not* an equality gate: `user` requests the profile and stats scopes although `tiktok_get_user_info` declares only `user.info.basic`, because those gate optional fields and narrowing them would cost a re-login (raised by TC-6) | integrator (Wave-C sanctioned edit) |
| 2026-08-07 | `core/log.ts`: added `silentLogger`, the fallback behind every optional `logger?` in `core/*`. It was a private constant in `core/http.ts`, unreachable from any test and therefore an untestable default in the module the coverage floors treat as security-relevant; a level filter cannot replace it, since `createLogger({level:"error"})` still writes. Additive — no signature changed and `core/http` is the only current caller (raised by TC-6) | integrator (Wave-C sanctioned edit) |
| 2026-08-09 | Added § `tools/publish-write.ts` — new module, no contract changed. `PostVideoPreview`, `PostVideoApplied`, `PostVideoData` and the `postVideoTool` spec are frozen because the preview/apply envelope is cross-task surface: TD-6's draft and photo tools answer in the same two modes, and `doctor`'s journal reconciliation reads the same `journal: "recorded" \| "unavailable"` field. The § 2.6.3 step order is recorded with them — `verifyPlan` at step 5, the duplicate guard at 6, `consumePlan` at 7 — because the guarantee a refused duplicate rests on lives in that order rather than in any one signature. `PACKAGES` gains its first `publish-write` entry, which is an addition, not a change (raised by TD-4) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `mcp/plan-store`: added `verifyPlan(id, expect, clock, options?)` — everything `consumePlan` checks, *without* marking the plan used. Additive, and `consumePlan` is now its only caller, so the check order and the two codes callers see are unchanged. The execute pipeline verifies at step 5 but consumes at step 7 with the duplicate guard in between (TOOLS.md § 2.6.3); a `possible_duplicate` refusal has to leave the same `plan_id` appliable with `force: true`, which it cannot if verification spends it. A caller that verified still honours `consumePlan`'s verdict — a concurrent apply can win in the window the guard's file read opens. `PlanExpectation` and `ConsumeResult` name the shapes the two functions share (raised by TD-4) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `tools/publish.ts`: `journalOptions(ctx)` and `auditRestrictionsNote()` became exports — additive, values unchanged. Both are shared by the read and the write half of the publish package: the journal wiring (env file, `journalMaxBytes`, the call-bound logger) must be identical for the tool that appends an intent and the tool that lists it, and the SELF_ONLY warning is one normative text, not two. A copy in `publish-write.ts` would be a second thing that has to stay equal (raised by TD-4) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `mcp/define`: `ToolSpec` gained `scopesAnyOf?: readonly string[]`, checked *in addition to* `scopes`, which stays an AND — additive, every existing spec still compiles. TikTok grants `video.publish` and `video.upload` separately but answers `/publish/status/fetch/` for either, so `tiktok_get_publish_status` declares `scopes: []` plus the alternation instead of claiming to need both, which would mark it `[UNAVAILABLE]` on a draft-only installation (TOOLS.md § 3.6). `defineTool` rejects fewer than two alternatives (one alternative is an AND and belongs in `scopes`), duplicates, empty entries, and an overlap with `scopes` that would make the alternation vacuous; `unavailableMarker` and the call-time scope check require any one member and name the first as the remediation, so the suggested `login --scopes` line is always satisfiable; `ManifestEntry` carries it through to the generated artifacts (raised by TD-4) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `mcp/journal`: `checkDuplicate`'s return became the named `DuplicateCheck`, which gained `matched?: JournalAttempt` beside `matchedAttemptId` — additive, so the frozen return shape still destructures. The `possible_duplicate` refusal (TOOLS.md § 3.0) must name the profile, the timestamp, the outcome and the `publish_id` of the attempt it blocks on, none of which can be recovered from an attempt id without re-reading the file the guard has just read (raised by TD-4) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `mcp/journal`: added `JournalOptions` and a trailing `opts?: JournalOptions` on `appendIntent`, `appendOutcome` and `checkDuplicate`, with `readMerged` taking it intersected with its own `limit?` — additive, so every frozen call form still compiles. Same precedent as `PlanStoreOptions` in `mcp/plan-store`: the contract names the resolved env file, `settings.journalMaxBytes` and the package version as governing this module but gave the functions no way to receive them, which left them reading `process.env` themselves — a module the write path depends on deciding where it writes from ambient state (raised by TD-3) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `mcp/journal`: an absent journal file is not an error. A generation that does not exist (`ENOENT`) reads as "no records", so `journal_unreadable` is raised only for a file that exists and cannot be read — a fresh install answers the journal tool and the duplicate guard normally instead of failing every publish path until the first append. `journalExists()` is how a caller tells "empty" from "never used" for the two different empty-state messages. No signature change (raised by TD-3) | integrator (Wave-D clarification) |
| 2026-08-09 | `mcp/errors`: added `publishToolError(error)` — `toolErrorFrom` plus five remaps that only `/post/publish/*` can produce (`spam_risk_too_many_posts` → `daily_post_cap`, `reached_active_user_cap` → `active_user_cap`, `spam_risk_too_many_pending_share` → `pending_share_cap`, `url_ownership_unverified` → `url_prefix_unverified`, `invalid_publish_id` → `publish_not_found`). Additive: every non-publish tool keeps the plain mapping, and `log_id` / `details.api_code` survive the remap, so nothing upstream is lost by presenting the catalog code. Mapping these inside `toolErrorFrom` would have let an unrelated endpoint that happens to reuse a code inherit a publish-specific remediation (raised by TD-3) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | Signature blocks brought in line with the code they describe — no behaviour changed, nothing new decided. `ToolSpec.scopesAnyOf` and `ManifestEntry.scopesAnyOf`, `mcp/plan-store`'s `PlanExpectation` / `ConsumeResult` / `verifyPlan`, `mcp/journal`'s `JournalOptions` / `DuplicateCheck` / `JournalAttempt` / `resolveJournalPath` and the `opts?` parameters, and `mcp/errors`' `publishToolError` were all already ratified in the rows above but were still missing from the frozen listings. The blocks are what a later wave reads first, so a listing that omits a ratified member reads as a contract violation the next time someone uses it (raised by TD-4) | integrator (Wave-D clarification) |
| 2026-08-09 | `api/upload`: the 4 GiB cap is enforced by `planChunks`, not "by the caller" as this block said. TIKTOK-API.md § 4.6's normative pseudocode puts `if video_size > MAX_FILE: reject VALIDATION_ERROR` inside `plan()` and TESTING.md pins 4,294,967,297 as a `planChunks` boundary case, so the doc-comment was the only text that disagreed — and the one a caller reads first. The tool layer still checks before it plans, because that is where the real byte count is in hand for `file_too_large`'s normative text; nothing moved, a second gate was added under the first (raised by TD-5) | integrator (Wave-D spec reconciliation) |
| 2026-08-09 | `api/upload`: `planChunks` gained an optional `chunkSizeOverride` — additive, so the frozen call form still compiles and the production call site passes one argument. Vector V3 (50,000,123 bytes → `chunk_size` 10,000,000, five chunks) is TikTok's own worked example and is unreachable from `chunk_size = min(size, 64_000_000)`, which yields one chunk at that size; TESTING.md nevertheless requires V1–V8 asserted byte-exactly *against `planChunks`*, so without the parameter one of the eight canonical vectors could only be checked against a re-implementation of the planner. The override is validated like any other chunk size (bounds, 1–1000 count) (raised by TD-5) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `api/upload`: `uploadFile` owns the per-chunk retry loop, and gained `contentType?` and `random?` — additive. `core/http`'s `putChunk` disables its in-call retries for a `ReadableStream` body it cannot replay and defers to the caller re-reading the byte range, so the `1 + TT_CHUNK_RETRIES` ladder CC-B7/CC-D6 require had no owner. `uploadFile` streams each chunk with `fs.createReadStream(path, { start, end })`, passes `chunkRetries: 0`, and opens a fresh stream per attempt under a byte-identical `Content-Range`; buffering the range instead would satisfy the same contract but put a 128 MB final chunk in RSS. `contentType` overrides an extension→MIME map no document prescribes, falling back to `video/mp4` — TikTok validates the container by content (CC-D9) and reports a mismatch asynchronously as `fail_reason: file_format_check_failed`, so refusing locally would invent a catalog code § 3.0 does not have (raised by TD-5) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `api/upload`: added `resolveMediaFile`, `verifyMediaFile`, the `MediaFile` shape and the five byte constants (`MIN_WHOLE_BYTES`, `CHUNK_SIZE_BYTES`, `MAX_FILE_BYTES`, `MAX_CHUNK_COUNT`, `MAX_FINAL_CHUNK_BYTES`) — new exports beyond the frozen block, no contract changed. The CC-D8 containment check (realpath on both sides, a relative path resolved against `TT_MEDIA_ROOT` and never CWD) and the CC-D3/CC-D4 apply-time re-stat (size, mtimeMs, dev, ino) were mandated but homeless; `api/upload.ts` is where the file-system knowledge already lives, and in the tool layer both would exist twice, once in `tiktok_post_video` and once in `tiktok_upload_video_draft` (raised by TD-5) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `docs/TOOLS.md` § 3.0: added the write-tool code `file_empty` (not retryable) immediately after `file_not_found`. CC-D1 mandates that a zero-byte file be rejected locally at plan time, and no existing code's normative text is true for one — `file_not_found` says the path "does not exist or is not a regular file", which an empty file is. `resolveMediaFile` raises it; no signature changed (raised by TD-5) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | Added § `tools/publish-common.ts` — new module, no contract changed. `AccountBlock`, `CreatorBlock`, `ChunkSummary`, `SourceBlock`, `AppliedData`, `WritePreview`, `DraftPreview`, `ChunkPosition`, `DispatchOptions`, the write-only catalog constructors, the § 5 hints, `takeWriteToken`/`mintPlan`/`runPlanGuards`, `dispatchWrite` and `waitIfAsked`. The four write tools differ only in the payload they resolve and the endpoint they hit; the § 2.6.3 ordering, the journal records and the failure classification are one contract stated four times, and four copies would be four places for the guarantee a refused duplicate rests on to drift. `report` inside `DispatchOptions.send` is the whole classification — before it a failure is `network_unsent`/`network_ambiguous`, after it the attempt exists upstream and the outcome is `upload_failed`, never `error` (CC-B4) (raised by TD-6) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `tools/publish-write.ts`: `source: "file"` ships. The block said `"url"` only and pointed at "the draft tools" for the chunked upload; both video tools now take `file_path` under `TT_MEDIA_ROOT`, plan chunks at preview time and re-stat immediately before the first PUT (CC-D3/CC-D4). `PostVideoPreview` / `PostVideoApplied` are folded into `WritePreview` / `AppliedData` in `tools/publish-common.ts` — same members, one definition, because the three other write tools answer in them too; `PostVideoData` is unchanged as a name and as a shape. Added `UploadDraftData` and `uploadVideoDraftTool` (scopes `["video.upload"]`, so a draft-only authorization works and no `creator_info` pre-flight runs). `WritePreview.payload.source` widened from `{ type: "url"; url }` to the three-armed `SourceBlock`, and `AccountBlock.nickname` became optional — it comes from `creator_info`, which the draft tools never call (raised by TD-6) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `tools/publish-write.ts` / `tools/publish-photos.ts`: the `source` union is a **flat strict object**, not a `z.discriminatedUnion` — `source` enum plus optional `file_path` plus optional `video_url`, with the mutual exclusion checked imperatively in the handler. TOOLS.md § 3.9 said "discriminated on `source`" and the contract is unchanged, but a discriminated union produces a JSON Schema with no top-level object shape, which `mcp/define`'s import-time strictness probe and every manifest reader depend on. `plan_id` is checked against `PLAN_ID_PATTERN` in the handler for the same reason: a `.refine()` makes the schema a `ZodEffects` and costs the same shape. TOOLS.md §§ 3.9/3.9 updated in the same change to describe what ships (raised by TD-6) | integrator (Wave-D approved deviation) |
| 2026-08-09 | Added § `tools/publish-photos.ts` — new module, no contract changed. `PostPhotosData`, `UploadPhotosDraftData`, `postPhotosTool` (`video.publish`), `uploadPhotosDraftTool` (`video.upload`); `PACKAGES`' `publish-write` entry is now the four tools of TOOLS.md § 2, in § 3.9–3.12 order. Both carousel rules are enforced in the handler **before any network call**, on the preview and again on the apply: an out-of-range `photo_cover_index` (zod bounds the array, nothing in a flat schema bounds an index against it) and every `photo_urls[i]`, reported one at a time by index and without the `source: "file"` sentence, which would point at a branch the photo endpoints do not have. The photo draft carries a `post_info` where the video draft carries none (raised by TD-6) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `api/publish`: added `resolvePhotoDraftPostInfo({ title?, description? })` — the photo draft `post_info`, `derived: []`, no `CreatorInfo`. Not `resolvePhotoPostInfo` with optional arguments: a draft carries no privacy level and no toggles and must not grow defaults. It lives in `api/` anyway because it shares `PHOTO_TITLE_MAX` / `PHOTO_DESCRIPTION_MAX`, and a second copy of those limits is a second place for them to drift. Additive — no existing signature changed (raised by TD-6) | integrator (Wave-D sanctioned edit) |
| 2026-08-09 | `api/publish`: a `FILE_UPLOAD` init whose payload carries no `upload_url` now throws `malformedPayload(<init endpoint>, "upload_url string for a FILE_UPLOAD init")` instead of returning a `PublishInitResult` with the field absent. `uploadUrl` was optional for the honest reason that `PULL_FROM_URL` has none, which made the one case that cannot proceed without it indistinguishable from the one that never wants it — and the tool layer would only discover the hole after the publish attempt was already spent. `PULL_FROM_URL` is unchecked and unchanged (raised by TD-6) | integrator (Wave-D approved deviation) |
| 2026-08-09 | `docs/TOOLS.md` § 3.10: the draft `user_action` hint says "**Unopened** drafts expire", not "Unfinished". § 5.3's rendering and the tool description both already said "unopened", and the claim matters: TikTok expires a draft the user never opened, not one they opened and left unfinished, so the wrong word tells a user their in-progress edit is on a timer. § 5.3 is the normative rendering and two of the three sites already agreed. `docs/TIKTOK-API.md`'s scope table updated in the same change — `video.upload` listed `tiktok_post_photos` (MEDIA_UPLOAD), a tool that does not exist, where `tiktok_upload_photos_draft` does (raised by TD-6) | integrator (Wave-D spec reconciliation) |
| 2026-08-09 | Added § `mcp/lifecycle.ts` — new module, no contract changed; the preamble's note that it is deliberately absent now points at the § the task wrote. It exports a watcher and a plain `onChange`, not a `Server` call: the notification is the composition root's to send, and `mcp/lifecycle` importing `mcp/server` to send it would make an untestable module out of a decision that is one line at the call site. The signal is the *derived* `profileSignature`, never file activity — a token refresh rewrites the env file on its own schedule and firing `tools/list_changed` on every refresh would be a bug, not a feature. Polling through the injected `Clock` is the floor rather than an `fs.watch` optimisation: `persistProfilePatch` writes by rename-replacement (which `fs.watch` reports inconsistently), network homes do not deliver events at all, and a watch no `mockClock` can drive cannot be tested to CC-H4. The interval doubles as § 6.3's debounce, so it is floored at 500 ms and an unusable value warns and falls back like `core/env-lock`'s duration (raised by TE-6) | integrator (Wave-E sanctioned edit) |
| 2026-08-13 | Added § `mcp/http.ts` — new module, no contract changed. `TT_TRANSPORT=http` was documented as shipped (README § env table, CONFIGURATION.md § transport, SECURITY.md § Transport) while `src/index.ts` refused to start, so the § records the surface that closes the gap: `startHttpTransport`/`HttpTransportOptions`/`HttpTransportHandle`, `MCP_PATH`, and the exported `dnsRebindingRejection`/`OriginPolicy`. The refusal predicate is exported because the off-box branch of the `Host`/`Origin` policy is otherwise reachable only by binding off-box, which a test suite may not do. The check order (403 → 401 → 404 → 405), the byte-identical 401 for a missing and a wrong credential, and one `McpServerHandle` per session are contract rather than implementation: the first is what stops an unauthenticated caller from mapping the surface, the second is what stops it probing, and the third is what keeps two clients' initialization state apart (raised by TE-7) | integrator (Wave-E sanctioned edit) |
| 2026-08-13 | `mcp/plan`: `peekPublishBucket`, `takePublishToken` and `localRateLimitedError` gained a trailing `options?: RateBucketOptions` (`{ limits?: PublishRateLimits }`) — additive, so every frozen call form still compiles; `PUBLISH_BUCKET_CAPACITY` / `PUBLISH_BUCKET_REFILL_MS` are replaced by `DEFAULT_PUBLISH_RPM` plus `resolvePublishBucket(options)`, since the two numbers are derived from one setting and only ever meaningful together. Same precedent as `PlanStoreOptions`: CONFIGURATION.md advertises `TT_PUBLISH_RPM` and `core/settings` parses it, but the bucket had no way to receive it and hard-coded the default, so the setting silently did nothing. `capacity = rpm`, `refillMs = ceil(60_000 / rpm)` — whole milliseconds because `refill` banks the remainder *in* `updatedAt` (a fractional interval would drift over a session and put `retry_at` on instants `Date` truncates), rounded up so a non-divisor lands just under the configured rate rather than just over. The default 6 still resolves to capacity 6 / 10 000 ms, which a test asserts equals `loadSettings(baselineEnv()).publishRpm`. `refill` also clamps a bucket down to the current capacity, because the bucket map is process-wide while the rate arrives per call (raised by the TT_PUBLISH_RPM defect fix) | integrator (Wave-E approved deviation) |
| 2026-08-13 | § `cli/doctor.ts`: `parseDoctorArgs`'s flags gained `json: boolean`, and the module gained `DoctorReport`, `DoctorReportCheck` and `renderJsonReport` — plus `export` on `Tally`, which `renderSummary`'s frozen signature already named without declaring. All additive: every frozen call form still compiles and the human rendering is byte-identical. `--json` is what makes doctor a readiness gate for something other than a human, so a fourth rule now binds it: stdout carries exactly one document on every path that reaches it, including the path where the configuration could not be read, which reports the reason as a synthetic `configuration` check instead of pairing a non-zero exit with an empty stream. The document is snake_case (`exit_code`) to match the wire shape the tools already speak, and carries no timestamp or duration, so two runs of one configuration diff clean in CI. `--json` also implies non-interactive — the CC-F3 chmod offer would block a consumer with no way to answer it (raised by SYN-26) | integrator (round-2 finding) |
| 2026-08-13 | § `cli/doctor.ts` and § `cli/index.ts`: `DoctorContext` gained `readonly modulePath: string` and `CliDeps` an optional `modulePath?: string` (additive), carrying a 14th check — `install` — at the end of the runtime-surface group. It warns when the CLI is running out of the npx cache, because npx re-runs its own cached copy and `npm cache clean` does not touch it, so an operator can chase a bug the published version fixed weeks ago; the remediation spells out the cache-clear command for `ctx.platform` verbatim (`rm -rf ~/.npm/_npx`, `rd /s /q "%LOCALAPPDATA%\npm-cache\_npx"`) since neither path is derivable from the other. `modulePath` is a seam for rule 3's reason — `import.meta.url` is not overridable, so both branches would otherwise be reachable only from a real `npx` run on the matching platform. The match is on a path *segment*, so a project directory named `my_npx_tools` is not the cache, and a non-npx install answers `ok` rather than silently: "where is this running from" is the first thing a stale-install bug report has to establish (raised by SYN-38) | integrator (round-2 finding) |
| 2026-08-22 | Added § Extended harness `fixtures.ts` and recorded two deviations from TESTING.md's original fixture sketch, both in `scripts/lib/fixtures.ts`. **`response.headers` is part of the on-disk format**, which the sketch (status + body) did not call for: the chunked-upload path answers with a bare status, a `Content-Range` and no body at all, so a body-only fixture cannot express the one interaction most worth recording, and `Retry-After` is the same story on the retry path. **Replay goes through `globalThis.fetch`, not "the `api/` parsers"** — no standalone parser is exported and `core/http` reads the global at call time, so driving the api function against a scripted stub is the only seam; it is also what makes the request half of the contract free, which the sketch wanted as a separate mechanism. Two areas are exempt from replay by name with a reason (`auth`: form-encoded and outside the `{data,error}` envelope; `upload`: a pre-signed PUT on another origin) and still recorded, sanitized and secret-scanned — an unrouted endpoint inside a replayable area remains a loud failure, since a recorded interaction nobody replays looks exactly like a verified one (raised by the recorded-fixtures spine) | integrator (approved deviation) |
| 2026-08-22 | `core/redact`: `SENSITIVE_PARAM_RE`'s prefix class gained `"` and `'`. It required `?`, `&`, whitespace or `;` before the parameter name, so in the position a form body actually reaches a log line — quoted, as a JSON string or interpolated into a message — the *first* parameter was the one place the rule could not see, and a serialized OAuth body puts `client_key` and `code` exactly there. No signature change; the replacement still preserves the prefix, so `"access_token=…` stays well-formed. Found by the fixtures leak detector, which had the same gap and the same fix (raised by the recorded-fixtures spine) | integrator (defect fix) |
| 2026-08-31 | `mcp/result`: `wait_for_audit` removed from the `user_action` action vocabulary, which is now the runtime-enumerable `USER_ACTIONS` with `UserAction` derived from it (`Hint.action?: UserAction`, same five remaining members — every emitter and every existing call form still compiles). No code path ever emitted the member and none was meant to: the case it named is an unaudited app, and TOOLS.md § 4 (flow 2) already says that preview shows `privacy_level_options: ["SELF_ONLY"]`, `audit_restrictions_active: true` **and a `note` hint**, while § 5.1's `note` row lists "unaudited explanation" among what a note carries. `auditRestrictionsNote()` is therefore right as it stands, and retyping it to `user_action` would have been wrong twice over: it rides *alongside* the `approval_required` hint of a preview and next to a successful post, so a `user_action` there would tell a model to halt a flow that should continue, and passing TikTok's audit is a developer process of weeks rather than the next step in the call at hand. The package has never been published, so no client held the union. § 5.1's `user_action` row is reworded in the same change to state what separates the two types, and `test/result.test.ts` now walks `USER_ACTIONS` and fails on a member no `src/` path emits — the check whose absence let this survive. It exempts two members by name, `move_file` and `host_media`, which are the same shape of gap and are left as they are: unwired, but their cases are live in the § 3.0 catalog (`file_outside_media_root`, `url_prefix_unverified`), whose normative texts already say "move the file there" and "host the media under a verified prefix", so wiring or dropping them is a separate decision with its own evidence | integrator (defect fix) |
| 2026-09-01 | `tools/publish-common`: `move_file` and `host_media` are **wired**, not dropped — the two members the row above left exempt. New exports `moveFileHint(toolName)`, `hostMediaHint(toolName)`, `userActionHint(error, toolName)` and `localRefusal(error, toolName)`; no existing signature changed, `USER_ACTIONS` is unchanged in all three copies, and `test/result.test.ts` now walks it with an **empty** exemption map. Two adjacent rows reach opposite outcomes because § 5.1's test — "a step only the human/operator can take *next*, before this call can proceed" — is asked of the **flow the hint rides on**, not of how human the step sounds. `wait_for_audit` failed it: an unaudited app rides alongside a preview or a successful post, a flow that continues, and a `user_action` there tells a model to halt. These two pass it: `file_outside_media_root` and `url_prefix_unverified` are `retryable: false` refusals that end the call with nothing created, and neither moving a file nor re-hosting media is a branch the model can take for itself. That the catalog message already states the step is not an argument against the hint — § 5.2 rule 5 defines exactly that division of labour ("the error states cause + recovery, the hint operationalizes the recovery"), § 6 point 2 already mandates a `reauth`/`user_action` hint beside a `missing_scope` message that carries the whole recovery command, and the hint adds the machine-readable `action` a model branches on without parsing prose. The same test draws the boundary: the hint is attached at every tool-layer site where such a refusal becomes a result — the four `resolveSource` consumers and the two `checkSourceArgs` handlers in `tools/publish-write`, the two `checkCarousel` handlers in `tools/publish-photos`, and `dispatchWrite`'s **pre-init** branch, where an upstream `url_ownership_unverified` remaps to `url_prefix_unverified` — and deliberately **not** past an init, where the attempt exists upstream, the journal says `upload_failed` (CC-B4) and the next step is `tiktok_get_publish_status`, not a human. Layering forced the placement: `file_outside_media_root` is raised in `api/upload.ts`, which `import-x/no-restricted-paths` forbids from importing `Hint` at all, so the hint is keyed off the stable catalog code where the `ToolError` becomes a `ToolResult` — no error moved layers. Hint text names `TT_MEDIA_ROOT` and `TT_VERIFIED_URL_PREFIXES` but never the resolved path or the URL: § 5.2 rule 3 whitelists env-var names as server-owned template text and whitelists neither of those, which stay in `error.message`. TOOLS.md § 5.3 gains both renderings | integrator (contract decision) |
| 2026-09-01 | `core/settings`: `Settings.maxConcurrent` and the `TT_MAX_CONCURRENT` variable are **removed**. Breaking on the settings shape, observable to nobody: the field was parsed, defaulted to 4, type-checked and documented in four places (README env table, CONFIGURATION.md, `.env.example` via `scripts/gen-env-example.ts`, ARCHITECTURE.md § Transport item 4) as a "per-host concurrency semaphore" that was never built, and read by no line of `src/`. There is no `Promise.all`/`allSettled`/`race`/`any` anywhere in `src/api/` or `src/core/`, chunk PUTs run sequentially, and the only two in `src/` are shutdown paths (`index.ts`, `mcp/http.ts`) — so wiring the knob would have meant inventing a subsystem to justify a default, which is the wrong direction for a v1 contract. The knob goes; the truth stays. What actually bounds upstream pressure is the per-profile publish token bucket (`mcp/plan`, `TT_PUBLISH_RPM`), and ARCHITECTURE.md item 4 now says so — including the sentence a semaphore row let the document avoid: on the HTTP transport two sessions can have calls in flight at once, and v1 leaves that unbounded on purpose. `test/settings.test.ts` drops the field from the full-defaults object and substitutes `TT_PUBLISH_RPM` (also `decimalInt({ min: 1 })`, so `'0'` still fails) into the `cc-f6` aggregate, keeping four distinct invalid variables behind the `4 problems` assertion. | integrator (contract decision) |
| 2026-09-01 | Documentation brought in line with the parsers it describes, in the two places a reader would have been misled into a wrong call. (a) `TT_TOOL_PACKAGES` is **comma-separated**: `splitList` in `core/settings` splits on `,` and trims, so the "comma/space list" README stated in two places (env table and the packages section) promises a space-separated value that parses as one nonexistent package name and fails the whole config. CONFIGURATION.md already said "comma list"; README now agrees with it and with the code. (b) AUTH.md § Flow listed six default scopes including `video.upload`. The request is derived, not fixed: `PACKAGE_SCOPES` in `cli/login` unions the enabled packages' scopes in `SCOPE_ORDER`, and the default `TT_TOOL_PACKAGES=core` (`auth,user,video,publish`) yields **five** — `video.upload` arrives only with `publish-write`. `test/login.test.ts` has pinned the derived five since the scope selection landed, so the six-scope line was the only text in the repository that disagreed — and the one an operator reads before creating the app, which would have had them asking a sandbox for a scope its enabled packages cannot use. Both are wording fixes: no signature, no default and no code path changed. | integrator (contract decision) |
| 2026-09-02 | `mcp/result`: added `MAX_HINT_TOKEN_CHARS`, `hintToken`, `hintEnum` and `quotedHintToken`, and recorded `MAX_HINTS` / `MAX_HINT_CHARS`, which were exported but never declared here. Additive — no existing signature changed. TOOLS.md § 5.2 rule 3 forbade upstream interpolation absolutely while § 5.3's normative `poll` rendering inlines an upstream `publish_id`, and five hint constructors interpolated upstream-controlled values (`publish_id`, a deliberately unvalidated `status`, the whole `privacy_level_options` array) with nothing bounding their length: `MAX_HINT_CHARS` bound at exactly one runtime site, the pagination note, so the 300-character rule held only for fixtures that happened to be short. Rule 3 now states the two admissible classes and the condition on each — an opaque identifier that passes a shape check and is re-emitted as a structured field, and a member of a vocabulary this server owns *selected by* the upstream value — and these helpers are the single place both are enforced. `api/publish`'s "report an unrecognized status, never reject it" posture is untouched; the narrowing happens at the hint boundary. `docs/TOOLS.md` § 5.2 updated in the same change | integrator (post-0.7.0 defect fix) |
| 2026-09-02 | The § 5.2 rule 3 trust boundary is **extended past `hint.text`** to the two other channels a model reads as instruction: `error.message` and `data.fail_recovery`. No new admissible class, no new helper, no signature change — `tools/publish`'s `failRecovery`, and `tools/publish-common`'s `uploadInterruptedError` and `possibleDuplicateError`, now pass their upstream-originated values through `hintToken` exactly as a hint does. The defect was not that the rule was missing: § 3.0's Notes and `mcp/errors.ts`'s module docblock already claimed the boundary for `error.message`, and three tool-layer constructors quietly did not honour it — `failRecovery`'s *(unknown value)* branch quoted an unrecognized `fail_reason` into recovery prose, `uploadInterruptedError` inlined `publish_id` in two slots, `possibleDuplicateError` inlined `matched.publish_id` — with nothing that could notice. Extending it rather than leaving the error channel alone survives the strongest counter-argument, that an error is diagnostic and one which refuses to name the failure it complains about is worse: § 5.2 rule 5's division of labour ("the error states cause + recovery, the hint operationalizes the recovery") is about *content*, not trust, and all three values are name-shaped — an id, a failure code — never free prose, so nothing diagnostic is lost by dropping a value that is not name-shaped while the raw one stays one field away in `details.publish_id` or `data.fail_reason`, which the sanctioned variant points at by name. Refusal, not truncation, on this channel too: a clipped `publish_id` quoted back yields `invalid_publish_id`, and a clipped `fail_reason` would still render injected prose *inside* the server's own recovery sentence, which is the whole failure mode. The rule is written where a reader of the error catalog finds it — a new § 3.0 subsection "Upstream values in error and recovery text" with the three sanctioned variants, cross-referenced from § 5.2 rules 3 and 5 and from Appendix A — not smuggled into § 5.2, which governs § 5 only. `test/result.test.ts` gains a source walk over the `src/tools/` catalog messages that fails on an interpolated value no allow-list entry vouches for; `test/hint-guard.test.ts` gains poisoned-value sweeps for all three sites. The walk is scoped to `src/tools/` on purpose: two sites below the tool layer diverge — `core/http` appends up to `UPSTREAM_TEXT_MAX` (200) characters of upstream text to `upstream_error`/`oauth_error`, and `api/publish` joins the upstream privacy-option list into `privacy_level_unavailable` — and a repo-wide walk would have had to allow-list them, i.e. bless them. They are recorded as divergences in § 3.0 and in the walk's own docblock, and left as they are | integrator (post-0.7.0 defect fix) |
| 2026-09-02 | `mcp/result`: `MAX_HINT_CHARS` stays enforced at **one** runtime site — `elisionNote`, the pagination-cursor hint — and nowhere else; a general runtime clamp on `Hint.text` was considered and declined. Now that every hint text is a server template plus `hintToken`/`hintEnum`-admitted values, the resume cursor is the only unbounded value that reaches a hint, so an over-long hint anywhere else is a bug in *this server* rather than a length upstream chose, and CI can see it: `test/result.test.ts` walks the constructors and holds each under the cap. The counter-argument — nothing structurally stops a future constructor — was weighed against what a clamp would have to do with the over-long hint, and every answer is worse than the bug it prevents. Truncation cuts the *end* of the sentence, which is exactly where the negative imperative lives ("Do not re-post.", "Do not post again."), so a clamped hint reads as permission to do the one thing it was written to forbid; dropping the hint silently strands a model that was about to be told to poll; throwing turns an already-succeeded post into an error result. The decision and its reason are recorded on the constant's docblock and in TOOLS.md § 5.2 rule 1. The one real gap the question exposed is closed instead: `stillProcessingHint` was absent from the "widest hint" test, so `test/hint-guard.test.ts` now builds it end-to-end at `MAX_HINT_TOKEN_CHARS` and asserts the fit | integrator (contract decision) |
| 2026-09-09 | `tools/publish-common`: new exported types `AppliedResult`, `FailedDispatch`, `DispatchResult` and `WaitedResult`; `dispatchWrite` returns `DispatchResult` and `waitIfAsked` now takes one and returns `WaitedResult`. Additive at every call site — both were already `ToolResult<AppliedData>` and the new types are subtypes of it — so no caller changed and no test was rewritten. The change is a **coverage honesty** fix, not a feature: `ok` and the presence of `data` were two independent facts the type system could not relate, so `waitIfAsked` had to test `data === undefined` on a value that always had one, and the resulting dead arm was excluded with a `c8 ignore` rather than tested. Four exclusions across `tools/publish-write` and `tools/publish-photos` came from the same shape (`?? ''` and `?? []` on values a check upstream had already proved present) and are removed by the same reasoning; `checkSourceArgs` returns the narrowed `CheckedSource` (module-private, so not listed above) for the two `resolveSource` sites. **A branch that cannot be taken is a claim about the type, and the fix is to make the type say it** — an exclusion moves the branch out of the denominator and leaves the wrong type in place, which is how a 100% report and an untested line coexist. No zod schema, no `docs/tool-manifest.json` entry and no error text changed; error strings are byte-identical (raised by the ignore-hint census) | integrator (contract decision) |
| 2026-09-10 | `core/config`: added a private `errnoFor(err: unknown): string` beside `errnoOf`, and routed every warning and message site through it. **No exported signature changes** and no test was rewritten. The six sites each wrote the same `errnoOf(...) ?? 'unknown'` chain out by hand, and five of the six could not reach the fallback — `fs` always answers with an errno — so five whole lines were excluded from coverage with `c8 ignore`. The exclusions were wider than the claim: the line at the `saveEnvFile` catch also carried `errnoOf(cause) ?? errnoOf(err)`, and **both of those arms are driven by tests** (`cc-h3` ENOTDIR takes the cause arm, `cc-h3` `env_file_malformed` takes the own-code arm) — the hint was hiding covered code alongside the uncovered fallback. Written once, the chain has exactly one fallback and every arm sits on a path a test takes: the injected `rename` seam can reject with anything (CC-H3), and `test/login.test.ts:1414` already rejects with a codeless `Error`. The one arm nothing reached — a rejection that is not an `Error` at all — is now a test rather than an exclusion (`cc-h3 a rejection with no errno at all still warns with a code`), using the house `prefer-promise-reject-errors` disable that six other test files already use for the same reason. `config.ts` goes from six `c8 ignore` hints to **zero** at 100% branch coverage. The only behavioural difference is in text that was previously unreachable: the `env_file_unreadable` message's fallback reads `(unknown)` rather than `(unknown error)`, and it is now reachable. Same principle as the 2026-09-09 row: **a branch that cannot be taken is a claim about the code's shape, and the fix is to change the shape** — an exclusion moves the branch out of the denominator and leaves the duplication in place. | integrator (coverage honesty) |
| 2026-09-10 | `cli/login`: the § above gains the seam-split exports — `readLine`, `defaultPrompt`, `promptOf`, `spawnDetached`, `defaultOpenBrowser`, `openBrowserOf`, `callbackRequest`, `effectivePort` — and `journalPaths`, whose return type is now the tuple `readonly [string, string]` rather than `readonly string[]`. All additive except the tuple, which narrows a type nobody could widen: the function has always returned exactly the journal and its one rotation, and `--purge-journal` indexes both. The exports exist for the same reason `PACKAGE_SCOPES` does (2026-08-07 row) — a property a test cannot otherwise observe. Specifically: `deps.prompt ?? defaultPrompt` written inline has a fallback arm reachable only by *entering* it, which means reading the test runner's own stdin; returned by `promptOf` it is an identity `assert.equal` settles, and the exclusion shrinks from the whole `??` to the one line that binds `process.stdin`. Same split for the browser opener against `process.platform`. `cli/login.ts` goes from four `c8 ignore` hints to **two**, both correctly verdict-4 (`production seam default, replaced by injection in every test`), each naming its injection point in `test/login.test.ts`. No behaviour, no error text and no exit code changed. | integrator (coverage honesty) |
| 2026-09-18 | § `cli/index.ts`: new § entry `cli/prompt.ts` — `readLine`, `defaultPrompt`, `promptOf` move there from `cli/login.ts` and gain `ask`. Not a contract change for any caller: `login` and `doctor` still reach the prompt through `CliDeps.prompt`, and the three moved exports had existed for eight days. What changed is that the 2026-09-10 rows were written by two workers with exclusive file ownership, and each reduced the same seam the same way — `cli/doctor.ts` ended up with a byte-identical `readLine`, `defaultPrompt` and `ask`, its own excluded line, and its own copy of the `readLine` test. One seam, one home: `cli/doctor.ts` goes from two `c8 ignore` hints to **none**, `cli/login.ts` from two to **one** (the browser binding), and the prompt's single exclusion lives in the module that owns it. `test/prompt.test.ts` is the suite for the seam; the duplicate tests left `login.test.ts` and `doctor.test.ts`. | integrator (coverage honesty) |
| 2026-09-18 | § `cli/index.ts`: `packageVersion` gains its testable half, `versionAt(url)`. The last `c8 ignore start`/`stop` block in `src/` sat over `packageVersion`'s `catch`, with a docblock arguing — correctly — that the fallback is unreachable in a checked-out or an installed tree. The argument was right and the exclusion was still the wrong tool: what made the `catch` unreachable was not the code but the *choice of file*, which was fixed to `import.meta.url` inside the same function. With the URL as a parameter the read-and-parse is ordinary code, and `test/cli.test.ts` drives every degrading shape (missing file, not JSON, an array, `null`, no `version`, an empty one, a number) plus the one that carries a version. Same principle as the 2026-09-10 `core/config` row: a branch that cannot be taken is a claim about the code's shape, and the fix is to change the shape. `src/` now carries **15** hints and **0** block lines, down from 47 and 74 at the start of the round; `--version`'s output, cache and fallback value are unchanged. | integrator (coverage honesty) |
| 2026-09-18 | `api/publish` + `tools/publish-common`: the init result is now keyed on the source kind — `PublishInitResult<S extends VideoSource>` resolves to `{ publishId; uploadUrl: string }` for a FILE_UPLOAD and to `{ publishId; uploadUrl?: string }` for a PULL_FROM_URL, with `VideoPostInit<S>` / `DraftUploadInit<S>` and `initVideoPost<S>` / `initDraftUpload<S>` generic over the same `S` (`VideoSource` is unchanged as the union `PullFromUrlSource | FileUploadSource`, both now exported). Every existing call site compiles unchanged: the type parameter is inferred from `req.source`. The 2026-08-09 row made a FILE_UPLOAD init *throw* without an `upload_url`; the type now says so too, so the file branch of `videoSender` reads `started.uploadUrl` instead of `?? ''` behind an exclusion. In `DispatchOptions`, `send`'s `report` takes an `InitialisedUpload { publishId; position }` and the optional `position?` is gone: only a sender with chunks still to send ever reports (the URL video branch and `photoSender` resolve straight out of their init, which is their last throwable step), so an initialised failure always has a position to name and `classifyDispatch` no longer carries an unreachable `{ chunk: 0, total: 0 }` default. Journal records are unchanged (`chunk` was written on every real post-init path before). One test added, pinning behaviour that existed unpinned: an unwritable journal after an interrupted upload names the `publish_id` in its note (CC-B4). | integrator (coverage honesty) |
| 2026-09-18 | `core/redact`: additive export `redactRecord(record: Record<string, unknown>): Record<string, unknown>` — `redactValue`'s walk entered at the plain-object step, so it is the same nested default-deny, depth limit, cycle marking and key rules, and `redactRecord(r)` deep-equals `redactValue(r)` for every plain object `r` (pinned by an explicit fixture and a fast-check property). `core/log` applies it to a record's fields; the `else` arm that assigned a non-record result to `record.fields` was a backstop for a return type of `unknown`, not for any value the walk can produce, and is gone with its exclusion. `redactValue` is untouched. | integrator (coverage honesty) |
| 2026-09-18 | `core/oauth`: `isFresh`'s `Number.isFinite` guard removed as dead, not as unreachable. `Date.parse` yields a finite number or `NaN`, and `NaN - nowMs > skewS * 1_000` is already `false` — the guard's own answer — so input → output was identical with and without it, and the old docblock's claim that the bare subtraction "would say fresh for ever" was wrong. The invariant it guarded (every `TokenSet` expiry parses: `toTokenSet` renders with `toISOString`, `toCachedSet` copies a value `readProfile`'s `timestamp` guard has already parsed, CC-H2; no exported entry point takes a `TokenSet` from outside) is now stated in the docblock and pinned at the oauth boundary by a test that a stored `'tomorrow'` is `invalid_timestamp` before any request. `TokenSet` is unchanged. | integrator (coverage honesty) |
| 2026-09-18 | `mcp/http`: new export `boundPortOf(address: AddressInfo \| string \| null, fallback: number): number` — the bound-port narrowing split out of the bind so its two type-only arms (a pipe path, `null`) are decided by an ordinary function and tested directly, the same shape as `cli/login.ts`'s `effectivePort` (2026-09-10 row); the two are the same one-liner in two layers because `mcp/` may not import `cli/`, and a `core/` home for both is a later, separate move. Rejected: a `createServer?` injection on `HttpTransportOptions`, which nothing but that one arm would use. `requestPath` now takes `String(req.url)` under the same comment as `String(req.method)` five lines below. `core/http`: `assertAllowedUrl` keeps its signature over a module-private `checkAllowedUrl(url, kind): URL \| TikTokError`, so the egress logging wrapper narrows on `isTikTokError` instead of on a `catch (error: unknown)`; `withRetries` is a `while` over a failed outcome with `return outcome.value` after it. `mcp/journal`'s two readers and `core/http`'s fetch attempt nest `try { try … catch … } finally` — V8 leaves an uncovered continuation on a single-statement `try/catch/finally` whose catch always throws, and the nesting has the same semantics. No behaviour, log line, error or record changed anywhere in this row. `src/` now carries **2** hints (both `production seam default`) and **0** block lines. | integrator (coverage honesty) |
| 2026-09-18 | `core/config`: § above brought back into line with the code — `EnvFileSnapshot` has been `ExistingEnvFile \| MissingEnvFile`, discriminated on `exists`, since 2026-09-10 (`src/core/config.ts:161-207`, pinned by `test/config.test.ts:261`), and this document still showed the flat shape with `exists: boolean` and `mode?: number`. **The type is the change, recorded late**: `readEnvFile` builds exactly two literals and each either has a mode or cannot have one, so the optional field only ever manufactured the guard at `cli/doctor.ts`'s permissions check that nothing could reach (TESTING.md verdict 5 — fix the type, not the coverage). For a caller the difference is that `snapshot.mode` is a `number` once `snapshot.exists` has been narrowed and does not exist on the other arm; nobody read `mode` without checking `exists` first, so no call site changed. The two worklog notes that still listed this as an open verdict-2 item were stale. | integrator (docs drift) |
| 2026-09-18 | `core/net`: new module with one export, `boundPortOf(address: AddressInfo \| string \| null, fallback: number): number` — the bound-port narrowing that `mcp/http` (its 2026-09-18 row above) and `cli/login` (2026-09-10 row, as `effectivePort`) each carried as its own copy with its own docblock and its own three-arm test. **`mcp/http.boundPortOf` and `cli/login.effectivePort` are removed**: breaking on the export surface, observable to nobody but the two test files, which now leave the three-arm assertions to `test/net.test.ts` and keep their surface tests (an ephemeral bind advertises the OS-assigned port; `cc-a8` is still named by nine `login` tests). Body, both call sites and behaviour unchanged. The duplicate existed only because `mcp/` may not import `cli/`; `core/` is the layer both may import. `src/` still carries 2 hints. | integrator (dedup) |
| 2026-09-19 | `mcp/prompts`: new module (TOOLS.md § 7.1) — `PromptArgumentSpec`, `PromptArgs`, `PromptSpec` (a `tiktok_`-prefixed `name`, `package: ToolPackage`, `arguments`, `render(args): readonly PromptMessage[]`), `definePrompt` (rejects a malformed spec with `TikTokError` code `invalid_prompt_spec` at module load, like `defineTool`), `describePrompt` (the `prompts/list` entry), `validatePromptArgs` (an unknown or missing-required argument is `McpError` / `InvalidParams`, `Invalid arguments for prompt <name>: …`) and `getPrompt` (validate, then render). Mechanism only: no prompt is defined here. | integrator (Phase 4 slice 1) |
| 2026-09-19 | `mcp/resources`: new module (TOOLS.md § 7.2) — `RESOURCE_SCHEME` (`tiktok`), `RESOURCE_MIME_TYPE` (`application/json`), `ResourceSpec` (a `tiktok://` URI bound to one read-only `AnyToolSpec` plus fixed `args`), `ParsedResourceUri`, `defineResource` (`invalid_resource_spec`), `describeResource(spec, marker?)` / `describeResourceTemplate` (`${uri}{?account}`), `parseResourceUri` (`undefined` for any other scheme or query key), `resourceArgs` (the spec's `args` plus the optional `account`) and `resourceContents(uri, result, settings)` (the tool envelope, redacted and truncated by the same `truncateResult` as `tools/call`, as one JSON text content). A resource is a tool read through the unchanged `callTool` pipeline, never a second one. | integrator (Phase 4 slice 1) |
| 2026-09-19 | `tools/prompts` and `tools/resources`: new data modules — `postVideoGuidedPrompt` + `PROMPTS`, and `authStatusResource` / `userInfoResource` / `recentVideosResource` / `creatorInfoResource` + `RESOURCES`. Both frozen arrays are the one ordered source for `prompts/list`, `resources/list` and the TOOLS.md § 7 tables; entries are appended, never re-sorted. `tools/` depends on `mcp/`, never the reverse (layer map unchanged). | integrator (Phase 4 slice 1) |
| 2026-09-19 | `mcp/server`: additive `ServerOptions.prompts?` / `resources?` (default `[]`), new exports `enabledPrompts(prompts, settings)` and `enabledResources(resources, tools)` (the package gate applied to the two manifests, membership by tool *name*), the five `prompts/*` and `resources/*` handlers on the same low-level `Server`, and capabilities `{ tools: { listChanged: true }, prompts: {}, resources: { listChanged: true }, logging: {} }`. **`McpServerHandle.notifyToolListChanged()` is renamed `notifyListChanged()`** — breaking on the handle surface, observable to `src/index.ts` and the `server` / `lifecycle` tests only: one cause (a credential change) moves both lists, because a resource description carries its tool's `[UNAVAILABLE: …]` marker, so the handle emits `tools/list_changed` then `resources/list_changed` from one call. `mcp/lifecycle` is unchanged in code; its docblock names the new method. `src/` still carries 2 hints. | integrator (Phase 4 slice 1) |
| 2026-09-19 | `mcp/resources`: path parameters (TOOLS.md § 7.2, Phase 4 slice 2) — `ResourceSpec.uri` may carry `{name}` segments after the host segment, each a tool argument the read cannot default; `defineResource` rejects a `{name}` outside the argument-name grammar, in the host, repeated, named `account`, or fixed by `args` too (all `invalid_resource_spec`). New exports `ResourceMatch`, `resourceParams(spec)`, `isResourceTemplate(spec)` and `matchResource(specs, uri)` (concrete equality first, then the templates, both in manifest order; a `{name}` binds one non-empty segment, percent-decoded, a malformed escape is no match). **Signature change:** `resourceArgs(match: ResourceMatch, parsed)` replaces `resourceArgs(spec, parsed)` — `{ ...spec.args, ...params, account? }`. `describeResourceTemplate` is unchanged in code and now yields RFC 6570 proper for a template (`tiktok://publish/{publish_id}/status{?account}`). The braces of a template read verbatim are percent-encoded by the URL parser and decoded back, so that read reaches the tool with `publish_id: '{publish_id}'` — the tool, not the router, answers for an id TikTok does not know; pinned by a test rather than special-cased | integrator (Phase 4 slice 2) |
| 2026-09-19 | `mcp/server`: `resources/list` lists the enabled *concrete* specs only; `resources/templates/list` lists every enabled spec; `resources/read` resolves through `matchResource` over the enabled specs (kept as the ordered list `enabledResources` returns, not a map, because a template is matched, not looked up) and hands `resourceArgs(match, parsed)` to `callTool`. A path no spec matches — an empty segment, a malformed escape — is `Unknown resource: <uri as sent>` like any other unknown URI. No new option, no new export | integrator (Phase 4 slice 2) |
| 2026-09-19 | `tools/prompts` and `tools/resources`: two prompts and two resources appended — `postPhotosGuidedPrompt` (`tiktok_post_photos_guided`: `photo_urls` required as one comma/whitespace-separated string, `title`, `description`, `privacy_level`, `account`) and `uploadDraftGuidedPrompt` (`tiktok_upload_draft_guided`: `video`, `photo_urls`, `title`, `account`, all optional — exactly one of the two media, the other two situations render a question and no steps); `publishJournalResource` (`tiktok://publish/journal`, `args: {}`, where `?account=` is the tool's filter per § 2.2) and `publishStatusResource` (`tiktok://publish/{publish_id}/status`, the manifest's one template, `args: { wait_for_completion: false }` because the tool's default polls ~60 s). The shared sentences of the three flows are module constants; `PROMPTS` is video, photos, draft and `RESOURCES` ends with the template | Workers P2 and R2 (Phase 4 slice 2) |
| 2026-09-19 | `mcp/completions`: new module (TOOLS.md § 7.3, Phase 4 slice 3) — `COMPLETION_MAX` (100), `CompletionSource` (`profiles` \| `values` \| `publish_ids`), `CompletionRuntime` (the structural subset of `ServerRuntime`: `settings`, `log`, `profiles()`), `CompletionRequest`, `Completion` (`values`, `total`, `hasMore`, all three always), `completionSourceProblem(source)` and `complete(source, runtime, request)` — case-insensitive prefix, source order, cut at 100, `undefined` source ⇒ empty, locked profile alone under `TT_LOCK_PROFILE`, journal ids newest first and once, filtered by `context.account` exact-case. Every source is local; no TikTok call. Imports `core/` types and `mcp/journal` only | integrator (Phase 4 slice 3) |
| 2026-09-19 | `mcp/journal`: additive `journalOptionsFor(settings, logger)` — the one journal wiring (`envFile` when set, `journalMaxBytes`, the logger). `tools/publish.ts`'s exported `journalOptions(ctx)` now delegates to it with `ctx.api.settings` / `ctx.log` (values unchanged) and `mcp/completions` calls it for `publish_ids`, keeping the 2026-08-09 rule — the wiring "must be identical" for every reader and writer — true with a third consumer | integrator (Phase 4 slice 3) |
| 2026-09-19 | `mcp/prompts`: additive `PromptArgumentSpec.completion?: CompletionSource` (never on the wire); `definePrompt` also rejects a `values` source that lists nothing or repeats a value (`invalid_prompt_spec`); new export `promptCompletion(spec, argument)` — the declared source or `undefined`, an undeclared name throwing the `Invalid arguments for prompt <name>: unknown argument "…"` McpError of `validatePromptArgs` | integrator (Phase 4 slice 3) |
| 2026-09-19 | `mcp/resources`: additive `ResourceSpec.completions?: Record<string, CompletionSource>` (frozen by `defineResource`; a key must be a `{name}` of the URI and not `account`; a `values` source must list something and repeat nothing — all `invalid_resource_spec`); new exports `matchResourceRef(specs, uri)` (the spec whose `uri` or `${uri}{?account}` template equals the ref — a read URI, a query or an unlisted spec is `undefined`) and `resourceCompletion(spec, argument)` (`{ kind: 'profiles' }` for `account` on every spec, the declared source for a `{name}`, any other name ⇒ McpError `Invalid arguments for resource <spec.uri>: unknown argument "…"`). | integrator (Phase 4 slice 3) |
| 2026-09-19 | `mcp/server`: the `completion/complete` handler on the same low-level `Server` — `ref/prompt` through `promptCompletion` over the enabled prompts, `ref/resource` through `matchResourceRef` + `resourceCompletion` over the enabled resource specs, then `complete(source, runtime, { value, context: context?.arguments })`; an unknown or gated-out prompt is `Unknown prompt: <name>`, an unmatched ref uri `Unknown resource: <uri>`. Capabilities gained `completions: {}` (the SDK refuses the handler without it). No new option, no new export; `prompts/get` shares the prompt lookup | integrator (Phase 4 slice 3) |
| 2026-09-19 | `tools/prompts` and `tools/resources`: the shared `ACCOUNT_ARGUMENT` declares `{ kind: 'profiles' }` and `PRIVACY_ARGUMENT` `{ kind: 'values', values: PRIVACY_LEVELS }` (`tools/prompts` now imports `api/publish` for the tuple — allowed by the layer map); `uploadDraftGuidedPrompt` gained an optional `description` after `title` (photo draft: stated and passed when given; video draft: stated as not sent, one sentence for title, description or both); `publishStatusResource` declares `completions: { publish_id: { kind: 'publish_ids' } }`. `PROMPTS` / `RESOURCES` order unchanged | Worker P3 and integrator (Phase 4 slice 3) |
| 2026-09-23 | zod 3 → zod 4 (`^4.4.3`); `zod-to-json-schema` dropped (runtime dependencies 3 → 2). `mcp/server` advertises through zod's own `z.toJSONSchema(…, { target: 'draft-7', io: 'input' })`; `toolInput` now returns `z.ZodObject<…, z.core.$strict>` (the zod 4 spelling of the same strict object). No contract changed except two observable details: integer arguments now also advertise the safe-integer bound (`minimum`/`maximum` ±9007199254740991 in `docs/tool-manifest.json`), and the `invalid_params` detail reasons use zod 4's default wording, except a missing argument, which `mcp/errors`' `argumentErrorMap` renders as `required argument is missing` (was `Required`; zod 4's default `Invalid input: expected string, received undefined` read as a type mistake); the unknown-argument text is ours and unchanged. | integrator |
| 2026-09-23 | `api/context`: `TT_MAX_RETRIES` semantics — the read-class HTTP client is now built with `maxAttempts: 1 + settings.maxRetries`, so each idempotent read is tried once plus up to `TT_MAX_RETRIES` retries, like `TT_CHUNK_RETRIES`. It was applied as an attempt cap (the default `3` meant 3 attempts, 2 retries); the default `3` now allows up to 4 attempts and `0` disables retries. `core/http`'s own `maxAttempts` option and its default are unchanged; publish inits are still never retried | integrator |
| 2026-09-23 | `mcp/errors`: additive `unconfiguredProfileScopeError(profile, scope)` — the `missing_scope` a scoped tool returns when the profile has no stored credentials at all; `mcp/server`'s `checkScopes` uses it (with a `reauth` hint without `--scopes`) instead of `missingScopeError`, whose "authorized without scope" wording is false for a profile that was never authorized. Same code, not retryable; `details` gains `configured: false`. TOOLS.md § 3.0 gains the variant | integrator (round 4) |
| 2026-09-23 | `api/upload`: `uploadFile` gains the additive `identity?: FileIdentity` and pins the media file — one descriptor for every chunk and retry, identity checked against the verified one (`plan_mismatch`), in-place modification between chunks ⇒ `upload_interrupted`. `mcp/journal`: `checkDuplicate` extends its 256 KiB scan into the newest part of `.1` when the whole active generation fits the budget. No existing parameter changed | integrator (round 4) |
| 2026-09-23 | `mcp/server`: `ProfileInfo` gains the additive `authorized?: boolean` — `false` when the profile stores neither an access nor a refresh token or its record cannot be read; absent is treated as authorized. `checkScopes` now returns the unconfigured `missing_scope` form (plain `login --profile <p>`, `details.configured: false`) for such a profile too — DEFAULT before the first login, a profile with only app keys — not only for a name missing from the list. `api/upload`: chunk bodies are positional 1 MiB reads on the pinned descriptor instead of a FileHandle read stream (a destroyed stream closed the shared handle and broke retries; each stream leaked a `close` listener). `mcp/journal`: the `.1` extension of the duplicate scan is decided on raw bytes read versus the same descriptor's fstat size, not decoded text length, which failed open on invalid UTF-8 in a cut tail. No existing signature changed | integrator (round 4b) |
| 2026-09-24 | `core/config`: additive `canonicalProfileName(name)` (trim + upper-case, no validation); `normalizeProfileName` is built on it. `mcp/server`'s `resolveAccount` (incl. the `TT_LOCK_PROFILE` check), the `tiktok_list_publish_journal` filter and the `publish_id` completion now compare a caller-given `account` through it, so matching is case-insensitive; `unknown_account` echoes the caller's spelling. `core/http`: `isPrivateAddress` also refuses `192.88.99.0/24`, SIIT `::ffff:0:0:0/96` (by embedded IPv4), the rest of `0000::/8`, `2001::/23`, `3fff::/20` and `5f00::/16`. No existing signature changed | integrator (round 5) |
| 2026-09-24 | `mcp/prompts`: `PromptSpec` gains the additive `requires?: readonly ToolPackage[]`, validated by `definePrompt` (`invalid_prompt_spec`); `mcp/server`'s `enabledPrompts` keeps a prompt only when its `package` and every `requires` entry are enabled. `tools/prompts`: all three guided prompts declare `requires: ['publish']` and JSON-quote every rendered user value. `mcp/resources`: `parseResourceUri` also refuses userinfo, a port, tab/CR/LF, dot segments (plain or `%2e`), a non-literal query key, `account` without `=` and an empty pair; the value is percent-decoded only. `mcp/server`: `notifyListChanged` attempts both notifications and rethrows the first failure; a completion whose source fails is a warning plus the empty completion; `TT_LOCK_PROFILE` also bounds the journal filter and the `publish_id` completion. `mcp/http`: additive `HttpTransportOptions.maxSessions` / `sessionIdleMs` (test seams); 4 MiB body cap (413), `400 -32700` on unparsable JSON, 128-session cap (503), lazy 30-minute idle close. `mcp/lifecycle`: `stop()` also awaits a `poll()`-started read, and `poll()` after `stop()` resolves `false` — the documented contract now holds. `src/index.ts`: an unreadable env file lists as no profiles. No existing signature changed | integrator (round 5b) |
| 2026-09-24 | `core/settings`: additive `Settings.httpAllowedHosts?: readonly string[]` (`TT_HTTP_ALLOWED_HOSTS` — comma-separated bare host names, lowercased; no scheme, port or wildcard). `mcp/http`: `OriginPolicy` gains the additive `allowedHosts?: ReadonlySet<string>`, and `dnsRebindingRejection` refuses a `Host` or `Origin` hostname outside it; `HttpTransportOptions` gains the additive `drainMs?` (test seam, default 10 s), and `close()` now drains — new requests `503`, in-flight non-`GET` requests get the budget, `GET` streams are not waited for, the rest is aborted with a warning — before tearing the sessions down; still idempotent, same promise. `mcp/journal`: additive `foldedAttemptsCached(opts?)` (fold reused under a size/mtime/inode signature of both generations), which the `publish_ids` completion now reads through; the directory is fsync'd best-effort after a rotation and after a creating fsync'd append. No existing signature changed | integrator (round 6) |
| 2026-09-24 | `mcp/journal`: rotation now takes a cross-process lock of its own, `journal.ndjson.lock` — `withEnvLock` keyed on the journal path, so it never contends with the env-file lock and a publish never queues behind a token refresh. The unlocked size check stays the lock-free fast path; under the lock the size is re-checked, so a process that waited while another rotated does not rotate the fresh generation again. The wait is 2 s (`ROTATE_LOCK_WAIT_MS`); past it, or when the lock is unusable, the rotation is skipped with the existing `could not rotate the publish journal; it keeps growing` warning and the append proceeds. A crashed holder is reclaimed by env-lock's stale rule (15 s, mtime). Intent and outcome appends still take no lock. Closes the documented known limit that two processes rotating concurrently could discard one rotated generation. No signature changed | integrator (round 7) |
| 2026-09-24 | `mcp/http`: the drain now also counts JSON-RPC requests from arrival to answer (`trackCalls`, wrapped around the transport after `connect`), so a client that disconnected mid tool call no longer lets `close()` abort its running handler; an answer, a `notifications/cancelled` for the id, or the transport closing settles it, and the whole drain stays bounded by `drainMs` (`DEFAULT_DRAIN_MS`, 10 s). A session initialized after the teardown emptied the map is closed at once, and a `connect` failure releases the handle. `core/settings`: additive `canonicalHostName(value)` — `TT_HTTP_ALLOWED_HOSTS` entries are stored in WHATWG URL canonical form (lowercase, IPv6 compressed, `127.1` → `127.0.0.1`), IPv6 zone ids rejected; `mcp/http`'s `parseAuthority` canonicalizes the `Host` hostname the same way. `src/index.ts` / `doctor`: both `TT_HTTP_INSECURE=1` warnings fire only on a non-loopback bind. `core/env-lock`: additive `EnvLockOptions.label?: { lock, guards }` for the messages; journal rotation reports as the "journal rotation" lock guarding "the publish journal". `mcp/journal`: `foldedAttemptsCached` returns a frozen array. No existing signature changed | integrator (round 7) |
| 2026-09-25 | Round 8 fixes. **`mcp/plan-store`**: `PlanRecord` and `PlanExpectation` gain the additive `fileIdentity?: string` (`size:mtimeMs:dev:ino`, CC-D3) and `ConsumeFailure` gains `"file_changed"`, checked last — the identity is bound to the plan, never folded into the digest (the duplicate guard's key) and never sent upstream; `tools/publish-common` adds `fileChangedError()` (`plan_mismatch`, `details.reason: "file_changed"`, its own text). **`tools/publish-common`**: a caller cancellation that lands while the send is in flight — init or mid-upload — is `network_ambiguous` journaled `send_ambiguous` (mid-upload with `publish_id` and `chunk`; `networkAmbiguousError(publishId?)` is additive), so the duplicate guard blocks a blind retry (CC-G4); a cancel before the send began stays `error`. `runPlanGuards` step 7 is now peek the rate token → `consumePlan` → take the token, so a plan lost during the duplicate guard's file read costs no token. **`mcp/journal`**: `checkDuplicate(payloadDigest, profile, clock, opts?)` — the guard is per profile in canonical spelling (CC-F4) and `possible_duplicate` names the matched attempt's profile. **`mcp/server`**: `resolveAccount` treats a whitespace-only `account` as absent (the active or locked profile); `tiktok_list_publish_journal` with a blank `account` filters nothing. **`core/env-lock`**: breaking a stale lock renames it to a unique tombstone and deletes it only after verifying the tombstone is the directory whose age was measured, so a breaker that lost the race no longer deletes a successor's fresh lock. **`core/http`**: IPv6 egress refuses every address outside global unicast `2000::/3`. **`src/index.ts`**: the server's `createContext` reads the live `process.env` plus the env file for credentials instead of the startup overlay, so a rotated or revoked refresh token is never reused. **`cli/login`**: `login --revoke` exits 1 when the local clear fails. **`cli/doctor`**: reports the journal rotation lock (`journal.ndjson.lock`) and fails on an unreadable profile. **`core/config`**: the `.pre-schema<N>` backup is created 0600 (`open(…, 'wx', 0o600)`), never copied at the umask's mode then tightened. No frozen call form breaks | integrator (round 8) |
| 2026-09-25 | Round 9 fixes. **`tools/publish-common`**: `runPlanGuards` registers the in-flight entry before the duplicate-journal read (also under `force`) and releases it on every later refusal — journal duplicate, rate bucket, plan consume — so two concurrent identical publishes can no longer both pass the journal check. **`api/upload`**: a transport failure (`network_error` / `timeout`) on the final chunk throws `network_ambiguous`, since TikTok may have received the whole file; `classifyDispatch` records it as `send_ambiguous` with `error_code: network_ambiguous` (CC-G4) instead of `upload_failed`. On a `416` resync, `onProgress` fires only when the position advanced, and a resync to the end completes the upload. **`core/config`**: `applyUpdates` rewrites an existing case-variant line of a per-profile key in place, in the canonical upper-case spelling, and drops the other variants (CC-F4). **`core/redact`** callers: `client_secret` is registered for exact-value redaction in `readProfile` and `exchangeCode`, and `revokeToken` registers the access token before the request; `revokeToken` returns `RevokeOutcome`. **`core/oauth`**: with no refresh token on file or in the environment, `ensureFreshAccessToken` does not spend the in-memory one — it drops the cached set and throws `auth_expired`, so a server process never resurrects a profile another process revoked. **`core/env-lock`**: the stale-lock identity also compares the measured mtime, so inode reuse on a file system without birth time cannot make the breaker delete a live lock. **`mcp/http`**: the idle sweep skips a session with unanswered calls; a `Host` with an invalid port is `403`, not a bare `400`; during the drain a `notifications/cancelled` for an existing session is still delivered; a `POST` whose body completes after the drain began is `503`, not `404`. No frozen call form breaks | integrator (round 9) |
| 2026-09-25 | Round 10 fixes. **`api/upload`**: once an attempt at the final chunk lost its answer (`network_error` / `timeout`) and was replayed, any later failure of that chunk — `5xx` retries exhausted, or a terminal `403` / `404` / `400` — throws `network_ambiguous`, not `upload_interrupted` (CC-G4). A final-chunk `416` whose progress equals the last byte index (`total − 1`) throws `network_ambiguous` — until probe P-11 pins the unit it is every byte or all but one; progress ≥ `total` still completes. A `416` resync that moves the position calls `onProgress` for it even backwards, so a later failure names the right chunk; `tools/publish-write` keeps MCP progress monotonic. **`tools/publish-common`**: an exception thrown by the guards after the in-flight registration releases the entry. **`core/env-lock`**: a successor's lock moved aside by the stale-lock breaker is renamed back only onto a free path. **`mcp/http`**: a `Host` port with leading zeros is re-spelled canonically before the bound-port comparison. **`cli/login`**: the default profile is `TT_LOCK_PROFILE`, then `TT_ACTIVE_PROFILE`; a flag-looking separated value is a missing value; an invalid `--profile` is a usage error (exit 2) and the name is upper-cased; existing credentials with no TTY and no `--force` exit 2, a "no" at the prompt exits 1. **`core/config`**: the `unknown_profile` remediation names `tiktok-mcp-ai login --profile <name>`. **`core/settings`**: `TT_MAX_RETRIES` / `TT_CHUNK_RETRIES` max 10, `TT_TOKEN_REFRESH_SKEW_S` max 86400. **`api/user`**: `user: null` is a malformed payload. No signature changed | integrator (round 10) |
| 2026-09-26 | Round 11 fixes. **`mcp/journal`**: `appendLine` treats a short write (`bytesWritten` below the line's byte length) as a failed append — warn, `journal: "unavailable"`, the publish proceeds; an append to a file whose last byte is not `\n` (a torn line) first writes `\n`, so the fragment stays its own skipped line instead of swallowing the next record. **`mcp/plan-store`**: at the `TT_PLAN_MAX_OUTSTANDING` cap the oldest *used* plan is evicted before any live one. **`api/publish`**: a `2xx` init (video, inbox or photo) without a readable `publish_id` throws `network_ambiguous` (kind `network`, `cause` = the `malformedPayload` error) instead of `upstream_error`, so it is journaled `send_ambiguous` and the duplicate guard holds (CC-G4). **`core/oauth`**: `revokeToken` re-reads the profile under the env lock and also revokes an access token a concurrent refresh rotated in since the first read; `RevokeOutcome.upstream` reports that second call. No signature changed | integrator (round 11) |
| 2026-09-26 | Round 12 fixes. **`core/http`**: a publish init (retry class `init`) answered with a `2xx` or `5xx` whose body is not JSON or not a JSON object, or a `5xx` envelope without `error.code`, throws `network_ambiguous` (journaled `send_ambiguous`, like an init timeout); a `4xx` or an explicit error code keeps its mapping. **`api/video`**: a `videos[]` entry that is not an object with a string `id` is a malformed payload (`upstream_error`). **`core/settings`**: `TT_TOKEN_REFRESH_SKEW_S` max 43200. **`core/env-lock`**: new export `canonicalPath(path)`; the lock directory and the atomic write key on it, so a symlink and its target share one lock and a dangling link is written to its target (parent created, link kept); `doctor` reports the lock at the canonical path. **`mcp/server`**: `connectStdio` returns a `StdioSession` (`transport`, `drain(budgetMs, clock)`); `src/index` drains stdio calls in flight for up to 10 s on `SIGINT`/`SIGTERM` and closes at once on stdin EOF. **`cli/login`**: `--manual` with stdin ending before a paste exits 1. **`cli/doctor`**: `--profile` followed by a flag, or an invalid profile name, is a usage error (exit 2). **`tools/publish`**: `tiktok_list_publish_journal` `since` must be a date or a date-time with `Z` or an offset, else `invalid_params`. Signatures: `connectStdio` now returns `Promise<StdioSession>`; `canonicalPath` is a new, additive export | integrator (round 12) |
| 2026-09-26 | Round 13 fixes. **`mcp/server`**: `StdioSession.drain` gains the additive `signal?: AbortSignal` — it resolves at once when the signal is already aborted and as soon as it aborts mid-drain; `src/index.ts` passes one that stdin EOF aborts. From the first `drain` call on, a new JSON-RPC request is answered `-32000` `Service Unavailable: the server is shutting down` instead of started (the HTTP transport's `503`). `trackStdioCalls` counts requests per id, so a reused id still in flight keeps the drain open until its last answer; a `notifications/cancelled` settles every request under its id. **`mcp/http`**: `openSession` reserves a slot before the handle and `connect` are awaited, so concurrent `initialize` requests cannot together exceed `maxSessions`. **`core/env-lock`**: `canonicalPath` follows a dangling symlink chain hop by hop to its end (up to 40 links), so every link in the chain shares one lock and none is replaced by a regular file; a loop returns the path as given. **`core/http`**: a `429` whose body is empty, not JSON, or JSON that is not an object is `rate_limited` with the wait hint (CC-B8), not `upstream_error`. **`core/oauth`**: a refresh that settles after `resetTokenCache` removes its in-flight entry only if it is still its own. No other exported signature changes. | integrator (round 13) |
| 2026-10-01 | `api/upload`: `uploadFile` re-stats the pinned file once more when TikTok completes the upload (`201`, or a `416` resync to the end of the file); a size/mtime change there throws `network_ambiguous` ("modified during the upload"), not `upload_interrupted`, because the completed upload may be posted — the rewrite of the completing chunk was the one no pre-chunk check could see. No signature changes | integrator (round 14) |
| 2026-10-22 | `core/config`: `overlayEnvFile` gains the additive `platform?: NodeJS.Platform` (default `process.platform`). On win32 every `TT_`-prefixed environment key is copied under its upper-case spelling and shadows the file's key in any case, because the OS environment is case-insensitive there and the returned plain object is not. No other signature changes | integrator |
| 2026-10-24 | Added `api/media.ts` (`probeMediaFile`, `inspectMovie`, `checkMedia`, `MEDIA_LIMITS`, `ACCEPTED_CODECS`, `MAX_MOOV_BYTES`) and, in `tools/publish-common`, `MediaCheck`, `mediaPreflight` and `mediaPreflightNote`; `WritePreview` and `DraftPreview` gain the optional `media_check` — additive. The pre-flight is advisory (ROADMAP Phase 5, CC-D9): a local video file is probed at preview only, the result is not digested and not re-checked at apply, and a file TikTok would reject still gets a plan with one `note` hint, because TikTok remains the authority and a local refusal would invent a catalog code. § Extended harness gains `mp4.ts` | owner (Phase 5) |
| 2026-10-24 | `core/http`, `core/settings`: per-host concurrency (ARCHITECTURE § 6 item 4). `TtRequestOptions` and `PutChunkOptions` gain the additive `maxConcurrent?`; `OauthRequestOptions` now also omits it; new export `hostSlotsInUse()`. `Settings.maxConcurrent` / `TT_MAX_CONCURRENT` (default 4, `1`–`64`) return — this reverses the 2026-09-01 removal, now that the semaphore exists and the field is read: `api/context` passes it to every `ttRequest`, `api/upload` to every `putChunk`. A slot covers one attempt (released before a retry backoff), queueing is FIFO per hostname and outside the per-attempt timeout, an abort while queued rejects with the signal's reason, and `oauthRequest` and the `login` CLI's call stay unbounded so a token refresh can never deadlock behind the slots it unblocks. The `cc-f1` removed-variable tests in `test/config.test.ts` now use a fictional `TT_RETIRED_KNOB` | integrator |
| 2026-10-24 | `core/settings`: additive `Settings.webhookPath?` (`TT_WEBHOOK_PATH`, `/` plus 1–127 URL-safe characters, not `/mcp`, rejected unless `TT_TRANSPORT=http`) and `Settings.webhookToleranceS` (`TT_WEBHOOK_TOLERANCE_S`, default 300, `30`–`3600`). New modules `api/webhook` (signature verification, event decoding) and `mcp/webhook` (event log `webhooks.ndjson`, identity, receiver, `webhookRouteFor`). `mcp/http`: additive `HttpTransportOptions.webhook?` — the exact path is bearer-exempt, POST only, 64 KiB cap. New tool `tiktok_list_webhook_events` (`publish` package, closed-world, TOOLS.md § 3.8); TOOLS.md §§ 3.8–3.12 renumber to 3.9–3.13, and `mcp/server`'s `ACCOUNT_IS_FILTER` includes the new tool. No existing signature changed | integrator |
| 2026-10-24 | `core/oauth`: additive `forgetRevokedProfile` and `ForgetOutcome` — the local-only clear behind `authorization.removed`. `mcp/webhook`: `onEvent` may return a promise (still not awaited), plus `AUTHORIZATION_REMOVED`, `RevocationListenerOptions` and `revocationListener`, which `src/index.ts` passes to `webhookRouteFor` | integrator |
| 2026-10-24 | Resource subscriptions (TOOLS.md § 7.4). New module `mcp/subscriptions` (`createSubscriptionHub`, `DEFAULT_SUBSCRIPTION_POLL_MS`). `mcp/resources`: additive `ResourceSpec.watch?` and `ResourceWatch`. `mcp/server`: additive `ServerOptions.clock?` / `subscriptionPollMs?` and `McpServerHandle.notifyResourcesUpdated`; the `resources` capability gains `subscribe: true`. `tools/resources`: the status resource declares a `watch`; new exports `settledPublishStatus`, `isPublishStatusOf`. `src/index.ts` passes `systemClock` and forwards a webhook event with a `publish_id` to every session | integrator |
| 2026-10-27 | Scheduled publishing (TOOLS.md § 2.10). New modules `mcp/schedule` (store), `tools/schedule` (`RUN_AT_ARG`, `schedulePlanned`, `tiktok_list_scheduled`, `tiktok_cancel_scheduled`) and `cli/run-queue`. The four write tools: additive optional `run_at` and `ScheduledData` in their result union. `mcp/plan`: `run_at` joins the control fields. `mcp/server`'s `ACCOUNT_IS_FILTER` includes `tiktok_list_scheduled`. TOOLS.md §§ 3.9–3.13 renumber to 3.10–3.13 and 3.15; the new tools are §§ 3.9 and 3.14. No existing signature changed | integrator |
| 2026-10-27 | Batch publishing (TOOLS.md § 2.11). New module `tools/publish-batch` (`tiktok_publish_batch`, TOOLS.md § 3.15; `tiktok_get_video_analytics` renumbers to § 3.16). `mcp/define`: additive optional `ToolCtx.call`, set by `mcp/server`'s `callTool`. No existing signature changed | integrator |
| 2026-10-28 | DNS resolve-and-pin (SECURITY.md § DNS resolve-and-pin). `core/http`: new exports `pinnedAgent`, `pinnedLookup` and `outboundLookup`; with `lookup` set, each attempt passes an undici `Agent` pinned to the vetted answers as `fetch`'s `dispatcher`. `api/context`: additive `ApiContext.lookup?` and `CreateApiContextOptions.lookup?`, forwarded to `ttRequest` and the upload `putChunk`. `core/settings`: additive `Settings.dnsPin` (`TT_DNS_PIN`, default on). No existing signature changed | integrator |
| 2026-10-28 | DNS pin for `login` and `doctor` (roadmap H1). `cli/login`: new `LoginDeps` (`CliDeps` plus `lookup?`), and `runLogin` takes it. `cli/doctor`: new `DoctorDeps` (same shape), `runDoctor` takes it, and `DoctorContext` gains `lookup?` (`deps` is now `DoctorDeps`). Both pass `outboundLookup(settings.dnsPin, env, deps.lookup ?? dns.lookup)` to the token exchange, the display-name read, `--revoke`, the API probe and its refresh. Additive: every existing caller still compiles | integrator |
| 2026-10-28 | oEmbed tool (roadmap A11, TOOLS.md § 3.17). New modules `api/embed` (`parseVideoUrl`, `getEmbed`, `OEMBED_ENDPOINT`, `VIDEO_URL_MAX_CHARS`, `OEMBED_MAX_ANSWER_CHARS`, `VideoRef`, `EmbedAnswer`) and `tools/embed` (`tiktok_get_embed`). `core/http`: new `EgressKind` (`'api' \| 'upload' \| 'oembed'`), `assertAllowedUrl` takes it, and additive `TtRequestOptions.egress?` (`'api'` default, or `'oembed'`, which refuses a bearer). `core/settings`: `ToolPackage` gains `embed` (in `all`, not in `core`). Additive: every existing caller still compiles | integrator |
| 2026-10-29 | DNS pin for the token refresh behind `ApiContext` (roadmap H3). `api/context`: `createApiContext` forwards `CreateApiContextOptions.lookup` into the refresh deps of `getAccessToken`. `cli/doctor` drops its own refresh wrapper and relies on the context. No signature changed | integrator |
| 2026-11-07 | Test harness (roadmap REL-R2): `MockClock` gains `nextDeadline()`, and `test/helpers.ts` exports `runVirtual` — both additive. It replaces four local copies that added 500 ms per step whether or not anything was waiting, which let a plan expire during real I/O on a loaded machine (the cc-g7 `plan_not_found` failure). Time now moves only to the next pending sleep, and only while `process.getActiveResourcesInfo()` shows nothing real in flight, which also retires the `holdTime` option of the `api-upload` copy. Callback-API file requests, which that list omits, are counted through an `async_hooks` hook | integrator |
| 2026-11-07 | Retry class by endpoint table (roadmap ARC-R1, ARCHITECTURE § 6.3). New module `api/endpoints` (`ENDPOINTS`, `EndpointEntry`, `EndpointMethod`, `classifyEndpoint`, `effectiveRetryClass`): a `(method, path)` table decides the class — listed endpoints their class, `PUT` → `chunk`, other `GET` → `read`, every other non-GET (unknown included) → `init`. `api/context`: `ApiRequestOptions.retryClass` no longer defaults to `read`; it is a hint that may only make the table's class stricter, so an unlisted write is never retried or replayed after a 401. `api/embed` takes its class from the table. No signature changed | integrator |
| 2026-12-22 | `api/upload` (PLT-R8) enforces 4,000,000,000 bytes at file resolution and chunk planning. V8 covers 62 chunks including a final 96,000,000 bytes. | integrator |
| 2026-12-22 | PLT-R7 adds `player_url` to `tiktok_get_embed` results and optional `embed_product_id` and `embed_type` to `EmbedAnswer`. | integrator |
| 2026-12-22 | PLT-R6 makes webhook user IDs optional for portability and unknown events. Event names and legacy publish IDs are normalized on read. | integrator |
| 2026-12-22 | LGL-R2a adds `cancelRevokedPublishes` and an optional `cancelPending` listener hook for scoped schedule cancellation. | integrator |
| 2026-12-22 | LGL-R4a limits new `run_at` approvals to 7 days. Batch applies reject invalid times before consent or plan consumption. | integrator |
| 2026-12-22 | LGL-R4b adds `APPLY_AUDIT_NOTICE` and an optional public-post flag to `withConsentNote`. No audience is changed. | integrator |
