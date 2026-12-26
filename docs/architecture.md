# Architecture Notes

## Shape

```text
browser ── LAN/tailnet ── xp-server-dashboard ── allowlisted upstream services
                    │
                    └── writable YAML catalog + timestamped backups
```

The Node process has three boring jobs:

1. Serve the XP-themed static UI.
2. Keep a validated service catalog in `config/services.local.yaml`.
3. Proxy only services that are explicitly configured with `proxy: true`.

There is no Docker socket, host scan, system reverse-proxy edit, or magic discovery daemon.

## Modules

- `src/server.js` wires HTTP routes, static assets, and middleware.
- `src/config-store.js` owns YAML loading, validation, normalization, atomic writes, and backups.
- `src/auth.js` owns Basic auth and the write gate.
- `src/proxy-router.js` is a config-backed proxy dispatcher. Proxy changes take effect after saving/reloading config; Express routes do not need to be remounted per service.
- `src/status.js` probes configured services in the background and serves `/api/status` (up/down/unknown only, no URLs or error details).
- `src/backup.js` reads the report folder of the daily backup job (read-only), judges it (failed, late, unreadable) and keeps past days in `config/backup-history.json`.
- `src/public/app.js` renders the desktop and Service Manager UI.

This split is intentionally small so later providers can be added without turning `server.js` into seafood pasta.

## Live catalog editing

The Service Manager calls admin APIs:

- `GET /api/admin/config` returns the full catalog, including upstream URLs.
- `POST /api/admin/services` adds a service.
- `PUT /api/admin/services/:id` edits a service.
- `DELETE /api/admin/services/:id` removes a service.
- `POST /api/admin/services/reorder` persists card order.
- `POST /api/admin/config` replaces the whole catalog.
- `POST /api/reload` reloads YAML changed outside the UI.
- `GET /api/status` returns the latest probe results for every service.

All of `/api/admin/*` and `/api/reload` return 403 unless auth is configured (or `ALLOW_UNAUTHENTICATED_WRITES=true`), and non-GET requests with a foreign `Origin`/`Sec-Fetch-Site` are rejected.

Every write is validated, creates a timestamped backup, and then atomically replaces the YAML file.

Writes are enabled only when Basic auth is configured, unless `ALLOW_UNAUTHENTICATED_WRITES=true` is explicitly set for localhost-only development.

## Validation and boundaries

Service validation enforces:

- URL-safe lowercase ids;
- required `name` and `url`;
- `http`/`https` targets only;
- no credentials or fragments persisted in target URLs;
- unique service ids;
- unique proxy paths for proxied services;
- proxy paths outside reserved `/api` paths;
- small bounded text fields.

The dashboard is still designed for private networks. It intentionally allows LAN/tailnet upstream URLs because that is the point, but it does not expose a free-form proxy endpoint: requests are dispatched only to configured services.

## Authentication and network boundary

Recommended boundary:

- keep the default localhost bind for single-machine use;
- bind to a specific Tailscale/LAN address for trusted-device use;
- set `AUTH_USERNAME` and `AUTH_PASSWORD` before enabling live edits;
- use Tailscale ACLs or an external auth proxy for anything broader;
- do not expose this directly to the public internet.

Basic auth is a simple lock, not a public SaaS-grade control plane.

## Reverse proxy limits

Path-based proxying works for many simple apps. Some services assume they are mounted at `/` and may need one of these:

- upstream `root_url` / `base_url` configuration;
- `X-Forwarded-*` headers;
- subdomain-based routing instead of path routing;
- WebSocket support, enabled here; upgrades are authenticated in `server.js` before being handed to the proxy.

If an app behaves badly under `/proxy/name/`, keep it as a launcher first.

## Future provider seam

Possible next providers:

- read-only Docker Compose labels;
- Tailscale service bookmarks;
- manually curated groups from several YAML files;

Provider output should be normalized into the same service object before it reaches the UI/proxy layer.

## Non-goals

- No public exposure by default.
- No automatic host/service scanning.
- No Docker socket access.
- No writes to system reverse-proxy/firewall configs.
