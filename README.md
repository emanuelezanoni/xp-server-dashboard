# XP Server Dashboard

A local-first Windows XP-themed dashboard for a private server: service shortcuts, optional allowlisted reverse proxy paths, live YAML editing, and a deeply unserious Clippy.

The goal is to stop memorizing `ip:port` pairs without touching real server configuration or exposing anything to the public internet.

## What works now

- Express web app serving a polished XP-style dashboard.
- YAML service catalog grouped by category.
- Live add/edit/delete/reorder from the Service Manager UI.
- Timestamped YAML backups before every write.
- Launcher shortcuts via `/go/:id`.
- Optional per-service reverse proxy under allowlisted paths such as `/proxy/metrics/`.
- Dynamic config-backed proxy routing; saved proxy changes do not need route remounts.
- Optional HTTP Basic auth; admin writes are locked unless auth is enabled.
- Docker and Docker Compose scaffold.
- Safe default bind to `127.0.0.1` (both `npm start` via `HOST` and the Compose port mapping).
- Green/red status dots from background probes of each configured service (`statusPath` optional, `STATUS_CHECKS=false` disables).
- Backup rotation (`BACKUP_KEEP`, default 50).
- WebSocket proxying with auth enforced on upgrades.
- Icons without guesswork: the Service Manager has an Icon picker (Automatic / App logo / Website icon / Image / Emoji) and says in words which source it is showing. Automatic = the [dashboardicons.com](https://dashboardicons.com) logo named like the service ID, else the site's own favicon (`<link rel="icon">`, web manifest, `/favicon.ico`), else 🪟. Logos and favicons are fetched server-side once and cached in `config/icons/`.
- Docker discovery (read-only): container state on every card, a Docker window with all containers, ports and host info, and one-click "Add" for containers that are not on the dashboard yet.
- Host discovery: web UIs running directly on the host (Webmin, Cockpit, a native AdGuard Home...) are found by a port scan of the host and listed in the same window (Server Apps), with "Add" too. If the Caddyfile is mounted, both kinds are adopted with their HTTPS subdomain instead of `host:port`.
- XP shell: working Start menu, taskbar with window buttons, tray health icon, balloon notifications when a service goes down or comes back, draggable windows.
- Explorer views (Tiles / Icons / Details), grouping, "problems first", search with `/` or `Ctrl+K` (Enter opens the first match), wallpapers, favicon (Clippy on Bliss, with a pixel-tuned variant that the SVG switches to at 16px) + installable web app manifest.

## Docker discovery

The dashboard never gets the Docker socket. A [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) sidecar exposes only `GET /containers` and `GET /info` and refuses every write (`POST=0`); the dashboard reaches it on an internal network via `DOCKER_HOST=tcp://docker-proxy:2375`. [`deploy/docker-compose.yml`](deploy/docker-compose.yml) has it wired in; for local builds use `docker compose --profile docker up` and set `DOCKER_HOST` in `.env`.

A container is offered for adoption when it has something to open: a published TCP port, an `xp.url` label, or a Caddy site in front of it. With `CADDYFILE` mounted, a container that publishes no port at all (a web app reachable only through Caddy, e.g. `reverse_proxy ledger:8090`) is matched by name and adopted with its HTTPS subdomain.

Services are matched to containers by `container:` (explicit), then by container name, Compose service name, image name, or a `<id>_`/`<id>-` prefix. Optional container labels:

```yaml
labels:
  xp.name: "Uptime Kuma"
  xp.url: "https://kuma.example.lan"
  xp.icon: "uptime-kuma"
  xp.category: "Monitoring"
  xp.description: "Status pages"
  xp.hide: "true"   # never suggest this container
```

Adopted containers get a category without labels too: well-known apps join the category their siblings already use in the catalog (Seerr goes where Jellyfin is, Prowlarr where Sonarr is), else their family name (Media, Downloads, Network, System, Productivity); unknown apps start with no category, never a catch-all "Docker" group.

`DOCKER_LINK_HOST` sets the host used for links to published ports (defaults to the hostname in the browser). The Docker view is admin-only (it needs sign-in).

## Host discovery

Apps installed on the host itself are invisible to Docker. The dashboard finds them with a TCP connect scan of one host (`HOST_SCAN_TARGET`, default `DOCKER_LINK_HOST`), then a single `GET /` on each open port (TLS first, certificates not verified: admin UIs are self-signed) to read the page title and name the app. Ports published by containers stay in the Docker rows; ports that do not speak HTTP, or answer `/` with an API error, are skipped; well-known non-web ports (SSH, DNS, databases, ...) are never probed. A full scan takes ~10 s on a LAN and is cached for 5 minutes (Refresh forces a new one). Admin-only, like the Docker view.

| Variable | Default | |
|---|---|---|
| `HOST_SCAN_TARGET` | `DOCKER_LINK_HOST` | Host to scan. Empty = host discovery off. |
| `HOST_SCAN_PORTS` | `1-65535` | Ports or ranges, e.g. `80,443,8000-10000`. |
| `HOST_SCAN_EXCLUDE` | | Ports never to touch. |
| `HOST_ADDRESSES` | | Other addresses of the same host (e.g. its Tailscale IP), so catalog URLs using them count as "already on the dashboard". |
| `HOST_SCAN` | `true` | `false` turns it off. |
| `CADDYFILE` | | Path of a read-only mounted Caddyfile. Site blocks and their `reverse_proxy` upstreams map host ports and containers to their HTTPS subdomain. |

## AI Usage (CodexBar)

Tools → AI usage (or `U`) opens a Task Manager-style window with the limits of your AI subscriptions
(session/weekly windows, reset countdowns, credits, provider incidents), one card per account. Two Claude
subscriptions show up as two cards.

All of it comes from the official [CodexBar](https://github.com/steipete/CodexBar) CLI, bundled in the image
(static musl build, version and sha256 pinned in the `Dockerfile`). The dashboard never calls a provider itself:

- **Usage:** `codexbar usage --json --status` (plus `--provider X --all-accounts` for providers with several
  accounts), cached for `CODEXBAR_REFRESH_SECONDS` (default 300), last good numbers served while refreshing.
- **Accounts tab:** built from `codexbar config providers --json`, so every provider CodexBar supports appears with
  the login routes it declares: token accounts (several logins per provider), API key, Cookie header, device-code
  sign-in (`codexbar config login`, e.g. Copilot), validated import (Claude Platform). Keys and cookies go to the CLI
  through stdin, never argv. Token accounts are written to CodexBar's documented config schema (the CLI has no
  command for them yet), privately and atomically.
- **Where secrets live:** `config/codexbar/config.json` next to the catalog, mode 0600, owned by the container user.
  No API ever returns a stored credential; the UI only learns "stored / not stored". Error text is scrubbed of
  anything token-shaped. All AI endpoints are admin-only (`/api/admin/ai/*`).
- **Upgrading CodexBar:** change `CODEXBAR_VERSION` and `CODEXBAR_SHA256` in the `Dockerfile` (the sha comes from
  the release's `.tar.gz.sha256` asset), push, pull. New providers appear in the Accounts tab without UI changes.
- `CODEXBAR=false` turns the feature off; `CODEXBAR_CONFIG` / `CODEXBAR_BIN` override paths.

Signing in works like the CodexBar app: it reuses the providers' own official logins. The image bundles Claude Code
and the OpenAI Codex CLI (pinned + sha256, used only to sign in). Each account gets a private home directory under
`config/codexbar/accounts/<id>/` (0700) where the official CLI keeps its login; CodexBar reads usage from there.

- **Claude:** *Sign in with Claude* runs `claude auth login`; the browser opens Anthropic's page, you approve, paste
  the code Claude shows. Claude Code renews its own token ahead of expiry.
- **ChatGPT / Codex:** *Sign in with ChatGPT* runs `codex login --device-auth`; you enter the shown code at
  auth.openai.com and it finishes by itself.
- **Copilot:** CodexBar's own GitHub device login.
- Several accounts per provider are fine (two Claude subscriptions = two sign-ins). Cookies, tokens and source
  overrides stay available under *Other ways to connect*.
- Who an account is (email, organization, plan) is read from the official CLI's own files in that account's home
  (`~/.claude.json`, the Codex `id_token` claims), so it shows up on every refresh. Two sign-ins that land on the same
  login are flagged.

What the window shows, tab by tab:

- **Usage:** one card per account with every window CodexBar reports (session, weekly, model-specific and extra
  windows), a pace marker where usage "should" be by now, the run-out estimate, a 24 h sparkline, bonus resets
  (*Limit Reset Credits*: count, expiry, a link to the provider page where you spend them; CodexBar never redeems
  them, neither does the dashboard), credits, extra-usage spend, code-review quota, plan renewal, provider status
  and CodexBar's detail sections. *All data* lists every field as a property sheet, with *Copy as JSON*.
- **Performance:** Task Manager graphs per window over 24 h / 7 days / 30 days, LED gauge, reset markers.
- **Events:** Event Viewer list of what happened: limits passed (50/75/90/100 %), limit resets, "runs out before
  the reset" pace warnings, bonus resets appearing or about to expire, sign-in problems, provider outages.
- **Options:** browser notifications (per kind, threshold), balloon tips, used vs remaining bars, countdown vs clock.

The server keeps watching every 5 minutes with no browser open (`src/ai-monitor.js`): readings go to
`config/codexbar/monitor.json` (0600, numbers and labels only, 35 days), transitions become events. Any open
dashboard tab or gadget turns new events into notifications; the event id is the notification tag, so several tabs
never double up. A minimal service worker (`/sw.js`) only shows notifications and focuses the dashboard on click:
no caching, no push service, nothing leaves the network.

**Gadget:** a small AI meter on the desktop (View → AI usage gadget; double-click its title to roll it up). It docks
at the right screen edge like the Vista sidebar: that column is taken out of the work area, so the main window
(maximized too) slides left and narrows instead of being covered. Drop it near the left edge to dock it there, or
anywhere else to let it float on top. When the screen is too narrow for the column plus a usable main window, the
docked gadget steps aside and the tray icon keeps the numbers. It also exists stand-alone at `/gadget`, a tiny page to keep in its own window or install as an app (Chrome/Edge:
Install page as app), with its own notification bell. The tray icon is a live two-bar meter (worst short and long
window) with the numbers in its tooltip.

## Backup

Tools → Backup (or `B`) shows how the server's daily backup went: result of every step, the last 14 days, size and number
of versions per copy, the log. A failed or missing backup puts a yellow bar on top of the services, a red dot on the tray
icon, a balloon, and (if ticked in the window) a browser notification while a dashboard tab is open.

The dashboard does not run backups and has no access to them. It reads the folder where the backup job leaves its report:

| File | Content |
|---|---|
| `status.json` | `{"time": "2026-12-26T03:34:10+01:00", "ok": true, "seconds": 106}`, written last. Required. |
| `last-run.md` | One `- step-name: ok`, `WARN (...)` or `FAILED (...)` line per step, above the first `## ` heading. |
| `last-run.log` | Emptied when a run starts. `[HH:MM:SS] <copy>: backup` followed by restic output gives sizes, snapshots and past days. |

Mount the folder read-only and set `BACKUP_REPORT_DIR` to its path in the container (empty = feature off). A job that
silently stops running leaves an old "ok" behind, so a report older than `BACKUP_MAX_AGE_HOURS` (default 26) is an alarm
too, also when the folder itself has become unreadable. Past days are kept in `config/backup-history.json`.

## Keyboard

`/` or `Ctrl+K` search · `Enter` open first match · `R` refresh status · `M` Service Manager · `D` Server Apps · `B` Backup · `1`/`2`/`3` Tiles/Icons/Details · `Esc` close.

## Deploy from the prebuilt image

Every push to `main` runs the tests and publishes `ghcr.io/emanuelezanoni/xp-server-dashboard:latest` (plus a `sha-xxxxxxx` tag). On the server, copy [`deploy/docker-compose.yml`](deploy/docker-compose.yml) into an empty folder, set the password in it, then:

```bash
docker compose up -d                          # first start; seeds config/services.yaml from the example
docker compose pull && docker compose up -d   # every update
```

No `.env`, no build, no checkout needed. To pin a version, replace `latest` with a `sha-...` tag.

## Build locally with Docker Compose

```bash
cp .env.example .env
# Optional: the container seeds config/services.local.yaml from the example on first start.
cp config/services.example.yaml config/services.local.yaml
# The container user must own ./config (check: stat -c '%u:%g' config); set DASHBOARD_UID/DASHBOARD_GID in .env if not 1000.
# edit .env: set AUTH_PASSWORD to a real long random value
# edit config/services.local.yaml: replace example hostnames/ports with your private LAN/tailnet targets
docker compose up --build
```

Then open:

```text
http://127.0.0.1:8088
```

For LAN/tailnet exposure, bind only to the desired private interface:

```bash
DASHBOARD_BIND=100.x.y.z docker compose up -d --build
```

Do **not** bind this to a public interface unless it is behind real auth and network controls.

## Quick start without Docker

```bash
npm install
SERVICES_CONFIG=./config/services.local.yaml AUTH_USERNAME=dashboard AUTH_PASSWORD='long-random-password' npm start
```

Then open:

```text
http://127.0.0.1:8080
```

If `SERVICES_CONFIG` is unset, the app prefers `config/services.local.yaml` when present and falls back to `config/services.example.yaml`.

## Live editing

Click **Manage services** in the toolbar.

You can:

- create a service;
- edit name, description, URL, category, icon, accent, proxy mode, and proxy path;
- jump straight to a shortcut's settings: right-click it (long-press on touch) → Settings…, or the ⚙️ on its tile;
- Cancel drops unsaved edits and reloads the last saved version (switching or closing with unsaved edits asks first);
- delete services;
- reorder shortcuts with ↑/↓.

Every successful write:

1. validates the full catalog;
2. creates a backup under `config/backups/` or `CONFIG_BACKUP_DIR`;
3. atomically rewrites the YAML file;
4. refreshes the dashboard immediately.

The whole admin API (`/api/admin/*`, `/api/reload`) is enabled only when `AUTH_USERNAME` and `AUTH_PASSWORD` are set; without them it returns 403, including reads, because it exposes upstream URLs. The entire app is then protected by Basic auth, including `/api/config`; `/api/health` stays open for health checks. Repeated failed logins from one address are rate-limited (429), and cross-origin state changes are rejected. For localhost-only development, `ALLOW_UNAUTHENTICATED_WRITES=true` is available, but do not use it on LAN/tailnet/public binds.

## Configuration

The service catalog lives in YAML:

```yaml
services:
  - id: metrics
    name: Metrics
    description: Metrics dashboard
    url: http://host.docker.internal:3001
    icon: grafana            # omit = automatic; or a logo slug, "favicon", a domain, an image URL, "emoji:chart"
    category: Observability
    container: grafana       # optional: Docker container name, auto-detected when omitted
    proxy: true
    path: /proxy/metrics/
    accent: "#245edb"
```

Fields:

- `id`: stable URL-safe identifier using lowercase letters, numbers, and dashes.
- `name`: display name.
- `description`: card subtitle.
- `url`: upstream `http`/`https` target. Only configured targets are reachable; this is not an open proxy.
- `icon`: empty/omitted = automatic (logo named like the id, then the service's favicon, then 🪟); a [dashboardicons.com](https://dashboardicons.com) slug (`sonarr`); `favicon`, a domain (`latex.example.org`) or a site URL for that site's favicon; an image URL or `/path`; or `emoji:<name>` with `<name>` one of `crab`, `folder`, `chart`, `document`, `window`, `home`, `media`, `terminal`, `lock`, `clip`, `globe`, `music`, `photo`, `download`, `shield`, `bell`, `tasks`, `mail`, `cloud`, `game`. Bare emoji names from older configs mean automatic.
- `category`: dashboard grouping.
- `proxy`: if `true`, the dashboard proxies the service under `path`; if `false`, `/go/:id` redirects to the target.
- `path`: local proxy mount path. Use a unique trailing-slash path outside reserved prefixes `/api` and `/assets`. Matching is on path-segment boundaries and the longest path wins, so `/proxy/a/b/` can coexist with `/proxy/a/`. `/proxy/a` redirects to `/proxy/a/`.
- `statusPath`: optional path appended to `url` for the status probe (e.g. `/health`). Any HTTP answer below 500 counts as up.
- Order: tiles, groups and the Start menu are arranged by name by default. `theme.sort: manual` keeps the catalog order (▲▼ in the Service Manager) instead; each browser can switch in View → Arrange. Pinned Start menu items are always the first 8 of the catalog.
- `local: true`: the app runs on the device you open the dashboard from (e.g. Syncthing at `http://127.0.0.1:8384`), not on the server. The server never probes or proxies it; your browser checks it instead (green if it answers, grey otherwise, never red) and the tile gets a 💻 badge. Local apps do not count in the server health totals. Browsers may block the check (Safari blocks `http://localhost` from an HTTPS page; recent Chrome may ask once for local-network access), which only leaves the dot grey.
- `bookmark: true`: a website that is not part of the server (docs, webmail, a shop). Listed under ⭐ Favorites (last section of the grid, its own entry in Places and the Start menu), linked straight to its URL, never probed, proxied or matched to a container, and left out of the health totals. For bookmarks `category` is an optional folder inside Favorites (`Favorites › Uni`). In the Service Manager: tick “Bookmark”.
- `accent`: optional `#rrggbb` card color.

`config/services.local.yaml` is gitignored on purpose. Keep real service names/URLs there; keep reusable examples in `config/services.example.yaml`.

### Theming and Clippy

The `theme` block can personalize the left Start-style panel and taskbar:

```yaml
theme:
  wallpaper: bliss
  clippy: true
  clippyImage: /assets/clippy.png
  startTitle: Krusty Krab Admin
  startSubtitle: LAN/tailnet services
  startAvatar: 🦞
  startHint: One tiny desktop for local services, proxy-safe shortcuts, and fewer cursed ip:port rituals.
  startButton: krusty
  taskTitle: Krusty Krab Control Panel
```

The original Clippy sprite assets (`clippy.png`, `clippy-map.png`, `clippy-agent.js`) are Microsoft property and are gitignored, so they are neither committed nor built into the Docker image. To use them locally, drop them into `src/public/assets/` (outside Docker) or bind-mount them. Without them the UI falls back to the bundled `clippy.svg` paperclip.

## Docker Compose notes

Compose mounts `./config` as writable `/app/config` so the Service Manager can persist YAML and backups. `SERVICES_FILE` names the catalog file inside that directory, defaulting to `services.local.yaml`; if it does not exist the app seeds it from the bundled example. The container runs as `DASHBOARD_UID:DASHBOARD_GID` (default 1000:1000), which must be able to write `./config`; if it cannot, the dashboard starts read-only and says so in the UI and logs. The image has a `HEALTHCHECK` on `/api/health`.

TLS is not terminated here. Put Caddy/Tailscale Serve/nginx in front for HTTPS, and set `TRUST_PROXY` so login rate limiting sees real client addresses: `true` only when the proxy is the sole path in, otherwise a hop list such as `uniquelocal` (trusts private-range proxies like Caddy on a Docker network).

If Docker CLI/daemon is unavailable, use the non-Docker start path above; the app itself does not need Docker.

## Security model

- Local-first: default port mapping is `127.0.0.1:8088:8080`.
- LAN/tailnet exposure is explicit through `DASHBOARD_BIND`.
- Reverse proxy is allowlist-only from YAML config.
- No discovery scan, no Docker socket mount, no host config edits.
- The admin API requires Basic auth by default (403 otherwise); WebSocket upgrades are authenticated too.

For serious/public exposure, put this behind Tailscale ACLs plus Caddy/Authelia/OAuth or equivalent. Tailscale/private LAN is the intended boundary; the dashboard is not a hardened internet-facing control plane.

## Development

```bash
npm install
npm run dev
```

Checks:

```bash
npm run check            # JS syntax checks
npm run config:fuzz      # service/catalog validation edge cases
npm run unit             # proxy matching, auth lockout, backup rotation, status probes
npm run static:validate  # Docker/Compose/YAML safety checks without Docker daemon
npm run smoke            # starts the server, exercises auth, CRUD, YAML writes, proxy, WebSocket auth, locked admin API
npm test                 # all of the above
```

Health check:

```bash
curl http://127.0.0.1:8080/api/health
```

Reload YAML edited outside the UI:

```bash
curl -X POST -u dashboard:long-random-password http://127.0.0.1:8080/api/reload
```
