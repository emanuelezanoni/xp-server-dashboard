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
- Safe default bind to `127.0.0.1`.

## Quick start with Docker Compose

```bash
cd /home/node/.openclaw/workspace/krusty-krab/repos/xp-server-dashboard
cp .env.example .env
cp config/services.example.yaml config/services.local.yaml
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
- delete services;
- reorder shortcuts with ↑/↓.

Every successful write:

1. validates the full catalog;
2. creates a backup under `config/backups/` or `CONFIG_BACKUP_DIR`;
3. atomically rewrites the YAML file;
4. refreshes the dashboard immediately.

Admin write APIs are enabled only when `AUTH_USERNAME` and `AUTH_PASSWORD` are set. The entire app is then protected by Basic auth, including `/api/config`; `/api/health` stays open for health checks. For localhost-only development, `ALLOW_UNAUTHENTICATED_WRITES=true` is available, but do not use it on LAN/tailnet/public binds.

## Configuration

The service catalog lives in YAML:

```yaml
services:
  - id: metrics
    name: Metrics
    description: Metrics dashboard
    url: http://host.docker.internal:3001
    icon: chart
    category: Observability
    proxy: true
    path: /proxy/metrics/
    accent: "#245edb"
```

Fields:

- `id`: stable URL-safe identifier using lowercase letters, numbers, and dashes.
- `name`: display name.
- `description`: card subtitle.
- `url`: upstream `http`/`https` target. Only configured targets are reachable; this is not an open proxy.
- `icon`: one of `crab`, `folder`, `chart`, `document`, `window`, `home`, `media`, `terminal`, `lock`.
- `category`: dashboard grouping.
- `proxy`: if `true`, the dashboard proxies the service under `path`; if `false`, `/go/:id` redirects to the target.
- `path`: local proxy mount path. Use a unique trailing-slash path outside reserved prefixes `/api` and `/assets`.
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

`/assets/clippy.png` is intentionally not bundled. If you have a licensed/original Clippy image, drop it into `src/public/assets/clippy.png` or mount/copy it there in Docker. Without it, the UI falls back to the local `clippy.svg` paperclip helper.

## Docker Compose notes

Compose mounts `./config` as writable `/app/config` so the Service Manager can persist YAML and backups. `SERVICES_FILE` names the catalog file inside that directory, defaulting to `services.local.yaml`.

If Docker CLI/daemon is unavailable, use the non-Docker start path above; the app itself does not need Docker.

## Security model

- Local-first: default port mapping is `127.0.0.1:8088:8080`.
- LAN/tailnet exposure is explicit through `DASHBOARD_BIND`.
- Reverse proxy is allowlist-only from YAML config.
- No discovery scan, no Docker socket mount, no host config edits.
- Admin writes require Basic auth by default.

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
npm run static:validate  # Docker/Compose/YAML safety checks without Docker daemon
npm run smoke            # starts the server, exercises auth, CRUD, YAML writes, dynamic proxy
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
