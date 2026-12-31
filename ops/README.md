# Operating a self-hosted Firecrawl renderer

A browser crash or a surge of rendering jobs can consume the memory needed by search and the research gateway. This fork runs the renderer on a separate host. Concurrent scrape requests share one Chromium relaunch after a crash. The sandbox sizing run below explains the two-worker default. [Component diagram and request path](ARCHITECTURE.md)

## What the fork changes on top of upstream

| Area | Change |
|---|---|
| `docker-compose.yaml` | External Redis (`REDIS_URL` required); `POSTGRES_PASSWORD` required; API published on `127.0.0.1` only; `restart: unless-stopped` + rotated logs everywhere; healthchecks for api and playwright; memory/CPU limits and `NUQ_WORKER_COUNT=2` sized for a 4 GB host; bundled Redis and FoundationDB moved behind profiles (`bundled-redis`, `fdb`). |
| `apps/playwright-service-ts` | Relaunches Chromium if it dies, single-flight so concurrent requests share one relaunch. |
| `apps/api` `/map` | Self-hosted link discovery: without fire-engine, `/map` returned nothing for sites with no sitemap. It now adds links from the start page (plus up to 2 more same-site pages) and a SearXNG `site:` query when `SEARXNG_ENDPOINT` is set. Knobs: `MAP_SELFHOST_DISCOVERY` (default `true`), `MAP_SELFHOST_DISCOVERY_MAX_PAGES` (default `3`). |
| `ops/selfhost-smoke.sh` | End-to-end smoke test of a deployment. |
| `ops/check-runtime-images.sh` | Checks node, waiting Debian updates and the browser version in the `api` and `playwright-service` images, and renders one page. |
| `ops/list-packages.cjs` | Read-only list of the Node packages inside an image. |
| `ops/check-image-packages.sh` | Fails when such a list holds a version the lock file does not name. |
| `ops/compare-api-images.sh` | Runs a new and an old `api` image in turn on one stack: smoke test, WebSocket check, start-up errors, memory. |

## Komodo environment

Required:

- `REDIS_URL`: the existing external Redis (unchanged).
- `POSTGRES_PASSWORD`: **new.** Password for the `nuq-postgres` queue database.
  It never leaves the compose network; any long random value works. Compose
  refuses to start without it.

Optional sizing knobs (defaults are for the 4 GB droplet):

| Variable | Default | Notes |
|---|---|---|
| `NUQ_WORKER_COUNT` | 2 | Scrape worker processes (~280 MB each). Upstream default 5. |
| `API_MEM_LIMIT` | 2304m | API container runs api + workers in one container. |
| `PLAYWRIGHT_MEM_LIMIT` | 1536m | |
| `PLAYWRIGHT_MAX_CONCURRENT_PAGES` | 4 | Concurrent pages in the shared Chromium. |
| `POSTGRES_MEM_LIMIT` / `RABBITMQ_MEM_LIMIT` | 512m / 384m | |
| `MAX_CPU` / `MAX_RAM` | 0.85 | Workers stop pulling jobs above these fractions. |

On an 8 GB droplet, `NUQ_WORKER_COUNT=4`, `API_MEM_LIMIT=4g`,
`PLAYWRIGHT_MAX_CONCURRENT_PAGES=8` is a reasonable step up.

## Measured footprint (sandbox, 2026-11-18, `upstream-sync` branch)

| | Idle | 40-page crawl peak |
|---|---|---|
| api (api + 2 nuq workers + extract/queue/prefetch/reconciler) | 1.41 GiB (1.75 GiB during startup) | 1.65 GiB |
| playwright-service | 0.21 GiB | 0.32 GiB |
| rabbitmq | 0.12 GiB | 0.14 GiB |
| nuq-postgres | 0.11 GiB | 0.10 GiB |
| **Total** | **~1.85 GiB** | **~2.2 GiB** |

At 1600 MB the API container was OOM-killed during startup; 2304 MB leaves ~0.6 GB headroom.

## What the smoke test verified (2026-11-27)

An isolated stack, built from source in GitHub Actions (workflow `verify-selfhost-smoke.yml`, [run 45946905080](https://github.com/j-zulick/firecrawl/actions/runs/45946905080), 2026-11-27 05:37 UTC), passed every check of `ops/selfhost-smoke.sh`. The tested revision has the same tree as `main` after this fork's history rewrite later that day.

| Check | Result |
|---|---|
| `GET /` | API up |
| `POST /v1/scrape` (markdown) | 9,222 characters |
| `POST /v2/scrape` (markdown + links) | 9,222 characters, 22 links |
| `POST /v2/map` | 10 links |
| v2 crawl | completed, 2/2 pages |
| v2 batch scrape | completed, 2/2 pages |
| invalid URL | rejected with HTTP 400 |

This covers the code paths: API, NuQ queue, workers, the separate Playwright renderer and link discovery. A production host still needs its own run after each deployment (see step 3 below), recorded with the revision and image IDs and with identifiers redacted.

## Upgrading from the Aug-2025 base (first deploy of `upstream-sync`)

The upstream architecture changed between the old base and now:

- There is **no separate `worker` container**. The `api` container runs a
  harness that starts the API and all workers as child processes.
- Jobs go through **NuQ**: two new containers, `rabbitmq` and `nuq-postgres`.
  Redis is still used (rate limits, caches, crawl state).
- `/v1/*` addresses switched themselves off on 2026-12-10 (HTTP 410), `/v2/*` is the current API. The smoke test
  covers both.

### Build and verify an isolated deployment

1. Record the current Git revision, Compose project name, image IDs and queue database backup before an upgrade. Use a separate test project with its own database, cache, volumes and available loopback port. Put the required settings in that project's environment.
2. Check out the candidate revision in the stack's build directory. If Komodo's stack has builds disabled, run `docker compose build api playwright-service` there **using the configured project name**, then run DeployStack. Check both the revision Komodo reports and the image IDs of the actual running containers. A successful deployment can still be serving an older local image.
3. From the checkout, run the smoke script against the isolated instance with Bash, curl and jq. The checked-in Compose default port is 3002. The script submits a two-page crawl and a two-URL batch to a scraper-test site. It checks that the v1 address answers 410, the v2 scrape response, map results, completed jobs and rejection of an invalid URL. Set `SMOKE_SEARCH=1` only for an instance with search configured.

   ```sh
   git rev-parse HEAD
   docker compose ps
   bash ops/selfhost-smoke.sh http://127.0.0.1:3002
   ```

   On a Linux host without jq, a disposable test client can use the same loopback endpoint:

   ```sh
   docker run --rm --network host -v "$PWD/ops/selfhost-smoke.sh:/smoke.sh:ro" alpine:3 \
     sh -c 'apk add -q --no-cache bash curl jq >/dev/null && bash /smoke.sh http://127.0.0.1:3002'
   ```

   Keep the revision, image IDs, timestamp, outcomes and final exit status in the deployment record. Redact identifiers before sharing. A green fork CI build covers configuration, shell checks and component tests. The deployed service needs its own successful smoke run.
4. Inspect the previous topology for orphaned worker containers. Stop only a positively identified obsolete worker after confirming that its queue has drained and the replacement passed its checks.

### When Komodo owns the checkout inside Periphery

Use the same isolated deployment checks above. In this variant, set `STACK_CHECKOUT` to the checkout inside your Periphery container and `COMPOSE_PROJECT_NAME` to the actual project in Komodo. Select your configured loopback port. The commands below show the default 3002.

1. Add `POSTGRES_PASSWORD` to the Komodo stack environment.
2. Merge the PR to `main`, build the changed images from Komodo's checkout, then run
   **DeployStack** in Komodo. DeployStack does not build (this procedure assumes `run_build: false`):
   without the build step the new compose runs the old images. The `api` build takes about
   10–15 minutes (Rust + Go + pnpm). Build with placeholder values; Komodo supplies the real
   environment at DeployStack:
   ```bash
   docker exec -w "$STACK_CHECKOUT" periphery sh -c '\
     REDIS_URL=redis://build-only POSTGRES_PASSWORD=build-only \
     docker compose -p "$1" -f docker-compose.yaml build api playwright-service' sh "$COMPOSE_PROJECT_NAME"
   ```
   After DeployStack, check that the running `api` container uses the image you just built
   (the two IDs match, and the image was created after the merge) and that Komodo's deployed
   commit matches `main`:
   ```bash
   docker image inspect "$COMPOSE_PROJECT_NAME-api" --format '{{.Id}} {{.Created}}'
   docker inspect --format '{{.Image}}' "$(docker ps -q \
     --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
     --filter 'label=com.docker.compose.service=api')"
   ```
3. Remove the old worker container, which Compose no longer manages. If it is left
   running, it keeps the old code and old image:
   ```bash
   docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
     --filter 'label=com.docker.compose.service=worker' --format '{{.Names}} {{.Status}}'
   # After checking the drained queue and the healthy replacement, retire only this obsolete worker.
   ```
4. Wait for `docker ps` to show `api` and `playwright-service` as `(healthy)`,
   then run the smoke test on the host. The API is published on
   `127.0.0.1:3002` by default (`PORT` in the Komodo env). The script
   needs `bash`, `curl` and `jq`. If the host has no `jq`, run it in a throwaway
   container on the host network:
   ```bash
   smoke_file=$(mktemp)
   docker exec periphery cat "$STACK_CHECKOUT/ops/selfhost-smoke.sh" > "$smoke_file"
   docker run --rm --network host -v "$smoke_file:/s.sh:ro" alpine:3 \
     sh -c 'apk add -q --no-cache bash curl jq >/dev/null && bash /s.sh http://127.0.0.1:3002'
   rm -f "$smoke_file"
   ```
   Record the commit (`docker exec periphery git -C "$STACK_CHECKOUT" log -1 --format=%h`)
   with the PASS/FAIL lines and the date.
   To test through an authenticating proxy you are authorized to use, pass its token:
   `FIRECRAWL_TOKEN=<token> bash ops/selfhost-smoke.sh https://firecrawl.example.com`.
   Add `SMOKE_SEARCH=1` if `SEARXNG_ENDPOINT` is configured.
5. Update the stack health check. It should
   expect `api`, `playwright-service`, `rabbitmq` and `nuq-postgres`, and no
   longer `worker`.

### Rollback

For a change that only rebuilds `api`: tag the image of the running container before the build, with the date, and go back by giving that image its name again.

```bash
# before the build, once; a tag that exists already is never moved
OLD="$COMPOSE_PROJECT_NAME-api:before-2026-12-30"
RUNNING=$(docker inspect --format '{{.Image}}' "$(docker ps -q \
  --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
  --filter 'label=com.docker.compose.service=api')")
docker image inspect "$OLD" >/dev/null 2>&1 || docker tag "$RUNNING" "$OLD"
docker image inspect --format '{{.Id}}' "$OLD"   # must equal $RUNNING before the build
# the way back
docker tag "$OLD" "$COMPOSE_PROJECT_NAME-api:latest"
```

Then recreate `api` from it and run the smoke test. `docker image prune -a` deletes a tagged image that no container uses, so check that no such clean-up is scheduled and that the tag still exists just before the deploy. Revert the pull request as well, or the next build brings the new version again.

For everything else:

Restore the last verified checkout and corresponding images, then redeploy using the same Compose project, existing queue data and compatible configuration. Verify database compatibility before switching between queue architectures. Repeat the version, container and smoke checks. Preserve the failed deployment record for diagnosis.

## Building locally

From a clean checkout, use a fresh Compose project and an unused host port. This shell sets temporary development values for the bundled Redis and the new database:

```sh
export COMPOSE_PROJECT_NAME=firecrawl-sandbox
export REDIS_URL=redis://redis:6379
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export PORT=3303
docker compose --profile bundled-redis up --build -d
bash ops/selfhost-smoke.sh "http://127.0.0.1:$PORT"
```
