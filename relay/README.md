# Wink phone relay

Encrypted byte relay for phone access from anywhere (`docs/phone-relay-design.md`, sections 3 to 5, 7, 9 and 13).
A phone's TLS goes end to end to its PC; the relay reads only the ClientHello (SNI, ALPN) and splices raw bytes.
It terminates TLS only for its own name `relay.<base>`, and never holds a PC's TLS key.

## Commands

Node 24 and this package's own lock (`pnpm install --ignore-workspace` inside `relay/` until the workspace entry lands).

```sh
pnpm check     # tsc, no emit
pnpm test      # vitest, loopback TLS only, temp dirs and fixture certificates
pnpm build     # dist/wink-relay.mjs and dist/mint-invite.mjs (esbuild, self contained)
pnpm mint-invite --key-file <operator key file> [--ttl-days 7] [--base <domain>]   # --base prints a setup code
node scripts/gen-operator-key.ts --out <new private file>
WINK_SIZING=500 NODE_OPTIONS=--expose-gc pnpm vitest run test/sizing.test.ts --disableConsoleIntercept   # synthetic, capped at 2000 PCs
```

## Layout

| Path | What |
|---|---|
| `src/relay.ts` | `createRelay()`: TCP listener, ClientHello peek, SNI/ALPN routing, TLS for `relay.<base>`, drain on close. |
| `src/channels.ts` | Control (`wink-ctl/1`: hello, auth, ready, ping, notices) and data (`wink-data/1`: join) channels. |
| `src/hub.ts`, `src/splice.ts` | Sessions, pools, waiting phones, `go` + buffered bytes, per-pair backpressure. |
| `src/enroll.ts`, `src/invites.ts` | `POST /v1/enroll`, single-use invites stored as nonce hashes. |
| `src/http.ts` | `/v1/healthz`, `/v1/status/<label>`, `/v1/enroll`, only for Host `relay.<base>`. |
| `src/acme.ts` | `relay.<base>` certificate via ACME TLS-ALPN-01 (acme-client 5.4.0 `createAlpnCertificate`). |
| `src/log.ts` | Allowlisted, shape-checked log fields only. |
| `deploy/` | Planner, executor, `wink-relay.ps1`, `wink-relay.sh`, VM installer, systemd unit. |

## Setup codes

`pnpm mint-invite --key-file <file> --base wink.example.com` prints one line,
`wks1:<base>:<invite>`. Send that to a teammate: they paste it in Wink's
Settings, which saves the base, turns phone access on and enrolls. Without
`--base` the script prints the bare `wki1.` invite as before, for a PC whose
base is already set. A base that is not a domain name is refused. The relay
never sees the setup code, only the invite inside it.
`--test`, with or without `--base`, signs a test mark into the invite: the PC it enrolls stays off the team page until it has been offline for 90 days.
A `test <label> <ms>` line appended to `<dataDir>/team-sessions` marks a PC by hand.
Only PCs enrolled with a setup code are offered `active` and have their PC and Wink names kept for the team page; a PC enrolled through `/v1/enroll/google` (listed in `<dataDir>/google-enrolls`) gets neither.

A team relay also takes stuck-worker reports from teammates' PCs for its owner (Wink version, engines and note times, scrubbed; never chats, files or terminal text), and they follow each PC's error-report setting. They sit in `<dataDir>/team-snags` for at most 14 days.

With `stats` in config, the relay also takes anonymous usage stats at `POST /v1/stats`: no account, nothing logged per request, no IP or label stored. Batches land in `<dataDir>/stats/YYYY-MM-DD.ndjson` (gzipped after the day, deleted after `keepDays`, default 90). `GET /v1/stats/day/<date>` serves a day to the stats read key.
Each batch stores a two-letter `country` when the offline GeoFeed + ASN lookup finds one (includes [NRO](https://www.nro.net/) data under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

With `gts` in config (`{ "project": "<gcp project id>" }`, optional `perHour` default 60, `perLabelPerDay` default 2), `POST /v1/acme/eab` mints one Google Trust Services EAB key for an enrolled PC that Let's Encrypt rate-limited; one EAB key registers exactly one ACME account. Body `{ticket, pk, iat, sig}`, `sig = Ed25519(pc key, UTF-8 JSON.stringify(["wink-relay-eab/1", ticket, pk, iat]))` (`signEabRequest()` in `src/eab.ts`). Caps answer 429 `{error: "full", retryAfter}`. The service account key (role `roles/publicca.externalAccountKeyCreator`) comes from systemd credential `gts.json`, or `gts.keyFile` outside systemd. The shipped unit has no `LoadCredential=gts.json` because a missing credential source stops the service; add it with a drop-in, `/etc/systemd/system/wink-relay.service.d/gts.conf`:

```ini
[Service]
LoadCredential=gts.json:/etc/wink-relay/gts.json
```

`oldBases` (deploy `--old-base`) keeps earlier bases served beside `base`: `<label>.<old>` routes to the same PC, `relay.<old>` keeps its own certificate (under `<dataDir>/acme/<host>`, first read from the single-base `<dataDir>/acme`), and the status CORS check accepts either origin.

## Enrollment signature

`sig = Ed25519(pc key, UTF-8 JSON.stringify(["wink-relay-enroll/1", invite, pk]))`, base64url.
`signEnrollment()` and `enrollPayload()` in `src/enroll.ts` are the PC-side helpers.

## Config (`/etc/wink-relay/config.json`)

```json
{
  "base": "<base domain>",
  "listen": { "host": "::", "port": 443 },
  "dataDir": "/var/lib/wink-relay",
  "revokedLabelsFile": "/etc/wink-relay/revoked-labels",
  "acme": { "directoryUrl": "https://acme-v02.api.letsencrypt.org/directory", "termsOfServiceAgreed": true }
}
```

The operator key comes from systemd `LoadCredential=operator.key` (`$CREDENTIALS_DIRECTORY`), or `operatorKeyFile` outside systemd.
`SIGHUP` (`systemctl reload wink-relay`) re-reads the revoked labels; the file is also polled every minute.
A missing or unreadable revocation file stops startup (exit 1); on reload it retains the last good list and logs `revocation-reload-failed`.
With `"guestSite": "https://<site>"` the relay offers PCs short guest links (`https://<site>/<name>-<code>`) and answers `GET /v1/links/<name>/<first two characters>`.
An address stays with the PC that had it first, also after the link ended.
To switch one off, add a line `<name> <code>` to `<dataDir>/links-off`; it is polled every 30 seconds and read on `SIGHUP`. Removing the line switches it on again.
An explicit empty file clears the list. Used invite hashes expire after the clock-skew window;
runtime writes compact the journal without dropping unexpired consumes.

## Deploy

Dry run unless `--apply` (`-Apply`). Every run prints the full plan first.

```powershell
.\relay\deploy\wink-relay.ps1 provision -Project <project> -Base <base> -DnsZone <zone> -OperatorKey <file> -AcceptAcmeTerms --guest-site none
.\relay\deploy\wink-relay.ps1 update    -Project <project> -Base <base> -DnsZone <zone> -AcceptAcmeTerms
.\relay\deploy\wink-relay.ps1 move      -FromProject <old> -Project <new> -Base <base> -DnsZone <zone> -OperatorKey <file> -AcceptAcmeTerms --guest-site none
.\relay\deploy\wink-relay.ps1 pause     -Project <project> -Base <base> -DnsZone <zone>
```

`provision` and `move` need `--guest-site https://<site>` or `--guest-site none`. `update` keeps every setting it does not name, from the last config in `relay/dist/deploy`.

Defaults: region `asia-northeast3`, zone `<region>-a`, Standard network tier, `e2-small`, prefix `wink-relay`,
address `<prefix>-ip` (`-AddressName`), DNS `namecom` (`-Dns namecom|manual`).
DNS credentials for `namecom`: `NAMECOM_USER` and `NAMECOM_TOKEN` in the environment; `manual` needs none.

- Resources created carry the description `wink-relay-owned:<base>`; pause and move delete only those.
- An existing address (`-AddressName`, e.g. `wink-relay`) is reused only if its project, region and tier match and
  nothing else uses it; one without the owner marker is never released by pause or move.
- `-Dns manual` never calls name.com: provision stops with the record to add (`A *.<sub> -> <ip>, TTL 300`) until a
  random name under `<base>` resolves to the address at 8.8.8.8 and 1.1.1.1; re-run it once added. Pause refuses
  release without a complete relay/PC DNS inventory; use `-Dns namecom` for that step.
- Files go to the login home as `<vm>:.`, since pscp (gcloud scp on Windows) does not expand `~`.
- The operator key is scp'd as `~/operator.key.upload`, installed 0400 root and shredded, because ssh over IAP
  from Windows does not forward stdin.
- The VM is created with `enable-guest-attributes=TRUE` so host keys are published at first boot and the first
  non-interactive scp/ssh does not stop at a host-key prompt; setting it later is too late.
- Provision enables `iap.googleapis.com` next to compute, for IAP TCP forwarding.
- Pause removes wildcard, explicit relay and PC-label A records at the old IP before releasing it. Move provisions the new project,
  points DNS at it, checks health, then pauses the old project; records already on the new IP are never deleted.
- The VM has no service account and no scopes; SSH is only through IAP (`35.235.240.0/20`, priority 1000) with OS Login.
  An owned `<prefix>-deny-admin` rule (tcp:22,3389 from anywhere, priority 1100) overrides the default network's
  `default-allow-ssh`/`-rdp`, which the tool does not delete.
- Node `v24.21.0` linux-x64 is verified by a pinned sha256 on the deploying machine and again on the VM.
- Deploying account needs roughly: `roles/serviceusage.serviceUsageAdmin` (once), `roles/compute.instanceAdmin.v1`,
  `roles/compute.networkAdmin`, `roles/compute.securityAdmin`, `roles/iap.tunnelResourceAccessor`, `roles/compute.osAdminLogin`.

Not verified against live services: name.com API v4 record shapes, gcloud flag behavior on a real project
(including Standard tier in `asia-northeast3` and the `default` network), the systemd sandbox options with Node 24 on Debian 12, and Let's Encrypt issuance.
