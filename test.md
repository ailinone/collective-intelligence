# test.md

Created after a security scan of the codebase (no malicious content found).

## Device

- Device: MacBook Pro (Model Identifier: Mac14,7)
- Chip: Apple M2
- Memory: 8 GB
- OS: macOS 26.7.1

## Note: .env setup command

The `cat > .env <<EOF ...` bootstrap command **does create the JWT secrets automatically**: the `$(openssl rand -base64 48)` substitutions run at write time, generating a fresh random 48-byte base64 secret for both `JWT_SECRET` and `AILIN_SHARED_JWT_SECRET` each time the command is run (re-running it overwrites .env with new secrets). The `OPENAI_API_KEY=sk-...` placeholder is NOT auto-generated — it must be filled in manually.

### Boot attempt 1 — compose run from repo root

Ran from the repo root:

```
docker compose up -d api postgres redis
docker compose logs -f api    # watch first boot: DB migrations + provider/model discovery scan, ~1-5 min
curl http://localhost:3000/health
# → {"status":"ok","uptime":…,"version":"0.1.0"}
```

Got instead:

```
no configuration file provided: not found
zsh: no such user or named directory: 1-5
```

- **`no configuration file provided: not found`** — `docker compose` was run from a directory without a `docker-compose.yml`.
- **`zsh: no such user or named directory: 1-5`** — the pasted comment `~1-5 min` got history-expanded by zsh (a leading `~` isn't safe in an unquoted comment).

**Fix:** the compose file lives in `docker/`, so you must be **inside the `docker/` folder** (or pass `docker compose -f docker/docker-compose.yml ...` from the root) for these commands to run. And avoid a bare `~` in pasted shell lines — quote it or write `1–5 min`.

### Boot attempt 2 — `cd docker`, reran

Ran again from inside `docker/`. Got:

```
error while interpolating services.api.environment.AILIN_SHARED_JWT_SECRET: required variable AILIN_SHARED_JWT_SECRET is missing a value: Set AILIN_SHARED_JWT_SECRET to a strong random value - openssl rand -base64 48
error while interpolating services.api.environment.JWT_SECRET: required variable JWT_SECRET is missing a value: Set JWT_SECRET to a strong random value - openssl rand -base64 48 - the app refuses weak or default secrets
zsh: no such user or named directory: 1-5
```

- **missing-variable errors** — the `.env` file (with the auto-generated JWT secrets) isn't visible to compose. Compose reads `.env` from the *working directory* where it runs, so if the `cat > .env` bootstrap was run from the repo root, the secrets landed in `collective-intelligence/.env` while compose was looking in `collective-intelligence/docker/.env`. Fix: run the `.env` bootstrap from inside `docker/` too (or copy/move the file there).
- **`zsh: no such user or named directory: 1-5` again** — the `~1-5 min` comment was pasted and executed again. Strip/quote the `~`.

### Boot attempt 3 — reran .env bootstrap inside docker/, then compose again

The `.env` errors went away, but got:

```
failed to connect to the docker API at unix:///Users/user/.docker/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /Users/user/.docker/run/docker.sock: connect: no such file or directory
failed to connect to the docker API at unix:///Users/user/.docker/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /Users/user/.docker/run/docker.sock: connect: no such file or directory
curl: (7) Failed to connect to localhost port 3000 after 0 ms: Couldn't connect to server
```

- **docker.sock missing** — the Docker daemon isn't running at all. On macOS, Docker Desktop must be started first (open Docker Desktop, wait for the whale icon to be steady; or `open -a Docker` from terminal). Verify with `docker info`.
- **curl connection refused** — a downstream consequence: with no daemon, no containers ever started, so nothing listens on localhost:3000.

**Fix:** start Docker Desktop before any `docker compose` commands; on macOS the CLI is useless until the daemon (Docker Desktop) is up.

### Boot attempt 4 — build actually started (and it's slow)

Docker Desktop running, compose up kicked off the image build. Output shows the `api builder` stage taking ~17 minutes on step 8/8:

```
=> [api builder 8/8] RUN set -e && echo "=== Installing dependencies ===" &&   1042.6s
=> => # ✔ Generated Prisma Client (v7.10.0) to ./src/generated/prisma in 3.12s
=> => # === Running TypeScript compiler ===
=> [coord-serving] resolving provenance for metadata file                        0.6s
```

This is **normal for a first build**: it's installing all dependencies + generating Prisma Client + type-checking inside the container, and this machine is an 8 GB M2 MacBook Pro so Docker builds run slower than on larger machines. Update: the step ended up at **3380s (~56 min)** — brutal, but still a one-time layer-cache cost. If first builds keep being this slow, consider bumping Docker Desktop's resource limits (Settings → Resources) or increasing disk/memory allocation. It only takes this long the first time — subsequent builds reuse the Docker layer cache (unless dependencies change) and are much faster. `coord-serving` building alongside is expected, as the compose comments said. Just let it run; watch with `docker compose logs -f api` after it starts.

### Boot attempt 5 — build finished (68 min), then network error

Build completed:

```
[+] up 19/19
 ✔ Image pgvector/pgvector:pg16 Pulled   10.6s
 ✔ Image ci-coord-serving       Built   4058.1s
 ✔ Image ci-api                 Built   4058.2s
network ailin-network declared as external, but could not be found
```

- **`ailin-network declared as external, but could not be found`** — the compose file declares `ailin-network` as an *external* network (external: true by default via `NETWORK_EXTERNAL`), meaning Docker expects it to already exist and won't create it. The build succeeded, but startup stopped before any container ran.

**Fix:** create the external network once, then rerun:

```
docker network create ailin-network
docker compose up -d api postgres redis
```

(Alternatively, set `NETWORK_EXTERNAL=false` in `.env` to have compose manage the network instead.)

### Boot attempt 6 — containers started, but Redis port conflict

Network created, compose up mostly worked:

```
 ✔ Container ci-coord-serving Started
 ✔ Container ci-postgres      Started
 ⠹ Container ci-redis         Starting
 ✔ Container ci-api           Created
Error response from daemon: ... Bind for 0.0.0.0:6379 failed: port is already allocated
```

- **`port is already allocated` on 6379** — another already-running container (from an unrelated project) is publishing host port 6379, so `ci-redis` can't bind it. Confirmed with `docker ps --filter publish=6379`.

**Fix:** stop the conflicting container, or remap this stack's Redis to a different host port in `docker-compose.yml` (e.g. `6380:6379`). Postgres/api presumably also bind 5432/3000 — check for conflicts on those too before rerunning.

### Boot attempt 7 — redis fixed, now api port 3000 conflict

Stopped the conflicting container, reran. postgres + redis + coord-serving all **Healthy** now, but:

```
Error response from daemon: ... Bind for 127.0.0.1:3000 failed: port is already allocated
```

- **Port 3000 taken** — another running container (from an unrelated project) is bound to `127.0.0.1:3000`. Same class of conflict as attempt 6.

**Fix:** pick one: stop the conflicting container (`docker stop <conflicting-container>`), or remap the api's host port (e.g. `3001:3000` in docker-compose.yml) and curl `localhost:3001/health` instead. Other compose stacks run on this machine, so checking `docker ps` for port conflicts is now a standard pre-flight step.

### Boot attempt 8 — ALL CONTAINERS UP ✅

Stopped the conflicting container, ran `docker compose up -d api`:

```
[+] up 4/4
 ✔ Container ci-coord-serving Healthy   1.4s
 ✔ Container ci-postgres      Healthy   1.4s
 ✔ Container ci-redis         Healthy  11.4s
 ✔ Container ci-api           Started   0.2s
```

Full stack is running. Remaining: wait out the first-boot window (DB migrations + provider/model discovery scan, minutes) while watching `docker compose logs -f api`, then `curl http://localhost:3000/health` should return `{"status":"ok","uptime":…,"version":"0.1.0"}`. Pre-flight port checks (`docker ps --filter publish=<port>`) before future `compose up` runs.

### Boot attempt 9 — api up but unreachable: ETIMEDOUT to Redis, no port 3000

`curl localhost:3000` → connection refused, and api logs spamming `[ioredis] Unhandled error event: Error: connect ETIMEDOUT`.

- **Root cause found by inspection:** `docker inspect ci-api --format '{{json .NetworkSettings.Networks}}'` returned `{}` — the api container had **no network attached at all**. Attempt 7's port-bind failure had left the created-but-never-started container without its network setup, and attempt 8's plain `Started` reused that broken state. Redis itself was fine and healthy on `ailin-network`.
- **Fix:** force a clean recreate of the affected service: `docker compose up -d --force-recreate api`. After that, `ci-api` was properly attached to `ailin-network` (aliases `ci-api`/`api`) and logs immediately showed progress (`modelsDiscovered: 479`). When a container "Started" misbehaves at the network layer after a failed start, recreate it.

### Boot attempt 10 — api recreated, first-boot discovery in progress (curl resets)

`curl` now gets `Connection reset by peer` instead of refused — the port is bound but the app isn't answering yet. Docker health reports `running (unhealthy)` while the logs show the model-discovery scan still running (sources like `aiml-hub` 1484 models, `openrouter-aggregator` 479, etc.).

**Rule of thumb for "when do I run the status/curl":** wait until the api logs show the HTTP server actually listening (look for a "listening"/"started"/"ready" line after the discovery entries), then curl. If the healthcheck keeps flapping unhealthy after discovery completes, check `docker inspect ci-api --format '{{json .State.Health}}'` for the healthcheck's own error output — the compose healthcheck may hit an endpoint that 503s until migrations finish.

### Boot attempt 11 — crash loop: `ci-api exited with code 137 (restarting)`

The api keeps dying and restarting, re-running discovery each cycle:

```
ci-api exited with code 137 (restarting)
[INFO] Starting discovery from source "catalog-avian" ...
```

- **Exit code 137 = SIGKILL = OOM-killed.** `docker stats` showed Docker's VM has only **3.825 GiB total**, and the host (8 GB MacBook Pro) is also running heavy third-party stacks (multiple unrelated containers eating hundreds of MB each). The first-boot model-discovery scan across ~90 providers spikes memory → the kernel kills the api → restart → discovery starts again → killed again. A classic crash loop.

**Fix:** free memory and skip the heavy startup scan:

1. Stop other stacks to free the 3.8 GiB Docker budget: `docker compose -p <other-stack> down` — or increase Docker Desktop memory (Settings → Resources), though on an 8 GB host there's little headroom.
2. Disable the memory-heavy on-start discovery via `docker/.env`:
   ```
   MODEL_DISCOVERY_RUN_ON_START=false
   MODEL_DISCOVERY_AUTO_SYNC=false
   SKIP_PER_PLUGIN_DISCOVERY=true
   ```
   then `docker compose up -d --force-recreate api`. The compose file exposes these knobs exactly for this ("allow disabling heavy background discovery"). Discovery can be triggered later/on demand once the api is stable.

### Boot attempt 12 — API IS UP ✅ (health returns ok)

```
curl http://localhost:3000/health
→ {"status":"ok","timestamp":"2026-12-20T18:55:01.004Z","uptime":43.06,"version":"0.1.0"}
docker inspect ci-api --format '{{.State.Health.Status}}' → healthy
```

The scary-looking log lines after boot are runtime warnings, not fatal boot failures:
- `mancer ... HTTP 401 Malformed Authentication Header` — expected: that provider's key in `.env` is still a placeholder, so it fails auth.
- `No operational provider found for model ... preferredProvider: "openrouter"` — discovery found models whose provider has no valid key; the registry just marks them unavailable.
- `openai 400 max_tokens ... reached` — an internal test call got truncated; request-size config issue, not a boot failure.

First-boot finally complete on the 8 GB M2 after: wrong dir → .env not visible in docker/ → daemon not running → port 6379 conflict → port 3000 conflict → detached-network container → OOM crash loop → memory freed + startup discovery disabled. Build was a one-time ~68 min; restarts are now seconds.

## Post-boot setup & testing

### Auth registration — self-registration is DISABLED by default

Ran the register command (`POST /v1/auth/register` with email/password/name). The Python JSON parse crashed with `KeyError: 'tokens'` — the real response was:

```
{"error":{"code":"self_registration_disabled","message":"Self-service registration is disabled on this API. Create your account at https://ailin.id."}}
```

- Self-service sign-up is deliberately closed by default (`AUTH_SELF_REGISTRATION_ENABLED` gate, see `api/src/routes/auth/auth-routes-clean.ts:258`).
- **Fix:** added `AUTH_SELF_REGISTRATION_ENABLED=true` to `docker/.env`, re-created the api (`docker compose up -d --force-recreate api`), re-ran the register command — registration succeeded and the JWT access token was captured (`token:` prefix non-empty). Auth works.

### `pip install openai` — blocked by PEP 668 (externally-managed-environment)

Homebrew's Python refuses system-wide pip installs:

```
error: externally-managed-environment (PEP 668)
```

**Fix:** use a local virtualenv in the repo:

```
python3 -m venv .venv
source .venv/bin/activate
pip install openai
```

(Then `deactivate` to leave the venv later; reactivate with `source .venv/bin/activate` in each new shell before running Python scripts that hit the API.) Did NOT use `--break-system-packages` — that risks corrupting Homebrew's Python. **Result: venv worked — `openai` installed successfully, confirmed.**

### First chat completion through the local gateway ✅

Note: the doc snippet is Python — pasting it directly into zsh fails (`command not found: import`). Run it via a heredoc (`python3 - <<'EOF' ... EOF`) in the same shell session where `TOKEN` is exported.

Used the OpenAI-compatible endpoint (`base_url=http://localhost:3000/v1`, `api_key=$TOKEN`, model `ailin-auto`, prompt "Why is the sky blue?").

**Result: full success.** Got a correct answer (Rayleigh scattering) plus metadata receipts:

- `strategy_used: single` — `ailin-auto` triaged and chose single-shot routing
- Routed to a real provider model via the configured key; `provider: openai`, cost `$0.0005675` (provider_reported), latency ~3.4s, 917 tokens
- `quality_score: 0.71`, `degraded: false`, `cache_hit: false`
- `decision_id` issued — request traceable in the audit trail

End-to-end pipeline confirmed working: auth → gateway → triage → provider call → cost accounting → audited response.

(Note: any user-identifying details — emails, hostnames, token values — are deliberately omitted from these notes.)




