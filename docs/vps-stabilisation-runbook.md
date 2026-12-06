# VPS Stabilisation Runbook

Deployment-boundary changes prepared on 2026-12-06. These touch files the agent
must not modify (`docker-compose.prod.yml`, nginx, production), so they are
written here as apply-ready patches for the operator's terminal.

Companion code changes (already implemented and verified in this repo):
- `scripts/maintain-admin-dashboard-cache.mjs` — audience analytics moved into the
  15-min cache job (was computed on every admin dashboard request).
- `apps/web/app/api/admin/dashboard/route.ts` — reads `audience` from cache, live
  fallback only when absent.
- `prisma/schema.prisma` + `prisma/migrations/20261206000000_add_analytics_events_audience_index`
  — covering index for the audience queries.
- `apps/web/app/api/chat/stream/route.ts` — SSE streams now hard-capped at 1h.
- `apps/web/lib/trust.ts` / `trust-tier.ts` — spoofed Chrome UA (missing/divergent
  `sec-ch-ua`) no longer earns warm-IP trust.

---

## Phase 0 — Stabilise (stop the swap thrash)

### 1. Cap the web container's memory

In `docker-compose.prod.yml`, add a memory limit and Node heap flags to the
`web` service:

```yaml
  web:
    image: ${WEB_IMAGE:-ghcr.io/simonjamesodell/yehthatrocks-web:latest}
    restart: unless-stopped
    # Prevent the Next.js server from growing unbounded and starving the host
    # (observed at 1GB RSS → 2GB swap thrash, load ~6 on 2 vCPUs).
    mem_limit: 1g
    depends_on:
      db:
        condition: service_healthy
```

And in the `web.environment` block (next to `NODE_ENV: production`):

```yaml
      NODE_ENV: production
      # Cap the V8 heap and expose gc() so the memory-pressure-guard's
      # `global.gc()` call is effective (it is a silent no-op without this).
      NODE_OPTIONS: "--max-old-space-size=768 --expose-gc"
```

### 2. Restart the web container

After the config change, restart to reclaim the 11-day-old 1GB process:

```bash
ssh root@206.189.122.114
cd /srv/yehthatrocks
docker compose -f docker-compose.prod.yml up -d web
```

A clean boot drops the app to its documented ~300MB steady state.

### 3. Apply the audience index migration

The new index is applied by the normal migration flow on next deploy
(`docker/entrypoint.sh` runs `prisma migrate deploy`), or manually:

```bash
# on the server, after the new image is running:
docker exec yehthatrocks-web-1 npx prisma migrate deploy --schema /app/prisma/schema.prisma
```

Note: `CREATE INDEX` on the large `analytics_events` table consumes I/O while it
runs. MySQL 8.0 / MariaDB builds it online (no write lock), but run it off-peak.

---

## Phase 3 — Bot fighting (edge)

### 1. Cloudflare Bot Fight Mode (durable, highest leverage)

Traffic already flows through Cloudflare. Enable **Bot Fight Mode** (or a
Cloudflare Managed Challenge rule) for `yehthatrocks.com` in the Cloudflare
dashboard. This fingerprints the residential-proxy botnet at the CF layer —
before it reaches nginx or Node — using signals a UA string cannot spoof.

### 2. nginx stopgap: challenge the fixed Chrome/154 UA

The botnet's current tell is one exact, fixed UA string at ~89% of traffic.
Extend the existing proof-of-work challenge to that signature by appending to
`/etc/nginx/yehthatrocks-challenge.inc` (real Chrome installs vary their UA, so
an exact-match only catches the botnet):

```nginx
# Fixed-UA botnet signature: cookie-less request carrying the exact spoofed
# Chrome/154 string (89% of traffic on 2026-12-06) but no ytr_botok cookie and
# no session cookie. Send it to the same proof-of-work page as the walker.
set $ua_bot_challenge "";
if ($http_user_agent ~* "^Mozilla/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit/537\.36 \(KHTML, like Gecko\) Chrome/154\.0\.0\.0 Safari/537\.36$") {
    set $ua_bot_challenge "A";
}
if ($http_cookie !~ "ytr_botok=") {
    set $ua_bot_challenge "${ua_bot_challenge}B";
}
if ($http_cookie !~ "(ytr_access=|ytr_refresh=)") {
    set $ua_bot_challenge "${ua_bot_challenge}C";
}
if ($ua_bot_challenge = "ABC") {
    return 302 /__botchallenge;
}
```

Reload nginx: `nginx -t && systemctl reload nginx`.

This is a stopgap — the botnet can rotate its UA string. Cloudflare Bot Fight
Mode plus the existing behavioural classifier are the durable defences.

### 3. Emergency swarm lever (already wired up)

Raise PoW difficulty via env in `docker-compose.prod.yml`
(`POW_DIFFICULTY_BITS: 28`–`32`) and/or flip Cloudflare "Under Attack" mode. The
`cf-attack-watch` timer already auto-toggles attack mode from live signals.
