# Inspector security

The inspector moves full prompts, responses, tool arguments and results. Those hold user data and sometimes secrets. This document is the security model.

## Threat model

**Defended against:**

1. **A rogue listener.** Any process can bind the hub's fixed port before the real hub. Dormant apps would connect to it, and it could send `enable` and receive everything.
2. **A rogue app.** A process connects to the hub and feeds it false data, or tries to read the store.
3. **Other OS users** on the same machine reaching the port.
4. **Web pages** in your browser. Any page can send requests to `127.0.0.1`. WebSockets have no same-origin rule, and DNS rebinding can make a page's origin resolve to loopback.
5. **Capture where nobody asked for it**, such as a shipped build on an end user's machine.

**Not defended against:** malware running as your own OS user. It can already read your API keys, your files and process memory. Defending against it would add complexity without changing the outcome.

## The shared key

- On first run the hub generates 32 random bytes (`crypto.randomBytes`) and writes them to `~/.cortex/inspector/key`.
- The directory is created `0700` and the file `0600`. On Windows, file modes are ignored. The file sits in the user's profile, which other non-admin users can't read by default.
- The hub refuses to start if the key file is readable by group or others (POSIX), and says how to fix it.
- `cortex-inspector rotate-key` writes a new key. The hub notices within 2 seconds and drops connected apps, which reauthenticate on their next dial. Browser sessions keep their cookies; the MCP bearer follows the new key.

The key is a credential at rest. Nothing watches it, and it's read fresh on each dial attempt, so rotation and first-run creation take effect without restarting apps.

## Mutual authentication

Before any other message, both sides prove they hold the key without sending it:

```
app → hub   auth.challenge   { v, nonceA }                       (32 random bytes, base64)
hub → app   auth.response    { nonceH, proofH }                  proofH = HMAC-SHA256(key, "hub" ‖ nonceA ‖ nonceH)
app → hub   auth.confirm     { proofA }                          proofA = HMAC-SHA256(key, "app" ‖ nonceH ‖ nonceA)
hub → app   auth.ok
```

- The app verifies `proofH` with `crypto.timingSafeEqual` before sending anything else, including `hello`. A failure closes the socket. The app then waits a full backoff interval before dialing again.
- The hub verifies `proofA` the same way. An unauthenticated socket gets a 5-second deadline and a 4 KB message cap, then is closed.
- The role labels (`"hub"`, `"app"`) stop a reflection attack, where an attacker replays one side's proof as the other's.
- The protocol version travels in the challenge. On a mismatch the hub still runs the key check, so the app can prove itself and send `hello`. The hub then holds the connection open without creating a session or attaching: the app stops redialing, and the inspector shows it by name and pid, with which side to update (session list banner and MCP `list_sessions`), until it exits. Identity is trusted only after the key check, as for any app. If the handshake itself fails (a protocol that changed it), the hub can report only the version from the unauthenticated challenge, counted per retry. The app stays quiet in every case: the inspector's user needs to know, not the app or its consumer.
- Traffic isn't encrypted. Sniffing loopback traffic needs root, which is outside the threat model.

## No key, no dialing

A Cortex process only dials when the key file exists. On a machine where nobody has run the inspector, Cortex makes no connection attempts and opens nothing. That makes the default safe for shipped apps without each consumer having to configure anything.

Consumers can also turn the probe off entirely with `inspector: { enabled: false }`. Then it never dials, ignores `CORTEX_INSPECT`, and installs no instrumentation.

## Browser UI

- The hub binds `127.0.0.1` only, never `0.0.0.0`.
- Every HTTP and WebSocket request must carry a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`. This defeats DNS rebinding.
- WebSocket upgrades for the UI (`/live`) must carry an `Origin` matching the hub's own origin. App connections use `/app` with a custom `Upgrade: cortex-inspector` that browsers can't send, and require the HMAC handshake.
- When `cortex-inspector` starts, it opens the browser at `http://127.0.0.1:9737/#token=<one-time>`. The UI exchanges the token for an `HttpOnly`, `SameSite=Strict` session cookie, and the token is then spent. Other tabs and sessions get the URL from `cortex-inspector open`, which mints a fresh token. Running `cortex-inspector` while a hub is already up does the same. The CLI asks the running hub with `POST /api/link`, carrying `x-cortex-inspector-proof: <ts>.<HMAC-SHA256(key, "cortex-inspector:link:<ts>")>`. Reading the key file is the proof of same-user trust. The hub accepts a proof once, within 60 s of its timestamp, and refuses any request that carries an `Origin` header, so a web page can't ask even if it somehow had a proof.
- API responses carry no CORS headers, and the hub rejects requests carrying a foreign `Origin`.

## MCP

- **stdio** (`cortex-inspector mcp`, built): runs as a child of the agent tool, so it already has same-user trust. It calls the running hub with a bearer token derived from the key, `HMAC-SHA256(key, "cortex-inspector:mcp")`, or opens the store read-only when no hub runs.
- The hub accepts that bearer only on `GET /api/*` requests that carry no `Origin` header, compared in constant time. A page can't send it: a cross-origin request with `Authorization` needs a CORS preflight the hub never grants, and any `Origin` disqualifies it anyway. It can't attach, detach or set the selection; those stay behind the browser session cookie. The hub reads the current key when validating the bearer, so rotation does not require a restart.
- **HTTP** (`/mcp` on the hub, not built): would require the same bearer.

## Data handling

- Auth headers are never captured. `onResponse` headers pass through a redaction list (`authorization`, `x-api-key`, `cookie`, `set-cookie`, `proxy-authorization`, and any name containing `token`, `secret` or `key`).
- API keys travel in request options, not in the payload pi passes to `onPayload`. The probe still strips known credential fields from captured payloads as a second line of defense.
- `inspector.redact(record)` is a consumer hook to scrub content before it leaves the process or reaches disk.
- The store (`~/.cortex/inspector/store.db`) and recordings are owner-only. The store and its WAL files are created `0600`. Retention is capped by age and size (defaults: 14 days, 2 GB), configurable with `--retain-days` and `--retain-gb`, and applied on demand with `cortex-inspector prune`.

## Visibility

Attach and detach are reported to the consumer:
- `CortexAgent.onInspectorStateChange(listener)`, called with `'attached'` or `'detached'`
- a `logger.info` line

An app can use the callback to show an "inspector attached" indicator. Cortex Code does not currently show one in its status line.

## Residual risks

- **Port squatting as denial of service.** A squatter can stop the real hub from binding. No data leaks. The hub reports which process holds the port and accepts `--port`, and apps read the port from the key file's sidecar config (`~/.cortex/inspector/config.json`) when it's set.
- **Same-user malware.** Can read the key and impersonate the hub. Out of scope, as above.
