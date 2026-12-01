# Bazaar Infrastructure

[English](README.md) | [中文](README.cn.md)

Docker Compose stacks, standalone dev/test PostgreSQL services, persistence/HA validation profiles, API deployment templates, and a single-instance Kubernetes PostgreSQL template. Run all commands from the repository root (prefix `docker compose` with `sudo` if required by your Docker daemon).

- **Full-Stack Overview**: [Root README](../README.md)
- **Backend Configuration & Roles**: [backend/README.md](../backend/README.md)
- **HA & Capacity**: [HA.md](HA.md) · [backend/CAPACITY.md](../backend/CAPACITY.md)

---

## Compose Entrypoints

| File / Service | Purpose | Storage & Endpoint |
|---|---|---|
| `compose.alpha.yaml` | Full Alpha stack (PostgreSQL, role bootstrap, migrate, Garage, API, archive worker, frontend) | Persistent volumes under `bazaar-alpha` |
| `compose.yaml` (`postgres`) | Host API development and local V2 seeding | Persistent volume under `bazaar-infra`, `127.0.0.1:5432` |
| `compose.yaml` (`postgres-test`) | Database integration and browser E2E tests | Ephemeral `1 GiB` tmpfs, `127.0.0.1:55432` (wiped on stop) |
| `compose.validation.yaml` | Migration, restart, and backup/restore drills | Persistent volume under `bazaar-validation`, `127.0.0.1:55433` |
| `compose.ha-validation.yaml` | Synchronous primary/standby replication & manual promotion | Ephemeral project, persistent volumes, dynamic loopback ports (cleaned on exit) |
| `compose.ha-auto.yaml` | 3 PostgreSQL + 3 etcd + Patroni + 2 fixed write proxies for automatic failover | Ephemeral project, 6 volumes, 2 fixed proxy ports (cleaned on exit) |

Volumes are isolated per Compose project; identical `bazaar_dev` database names do not share data. Never use `postgres-test` (tmpfs) to validate restart durability.

---

## Full Alpha Stack

```bash
bash infra/scripts/init-secrets.sh
node infra/scripts/bootstrap-garage.mjs
docker compose -f infra/compose.alpha.yaml up -d --build --wait
docker compose -f infra/compose.alpha.yaml ps
```

- `bootstrap-garage.mjs` starts independent `hot` and `cold` Garage containers, provisions buckets/keys and `hot` PUT CORS, and writes credentials into ignored `infra/.secrets/garage-app/`.
- Startup order: Garage bootstrap → PostgreSQL → role bootstrap → migrations → API & archive worker → frontend (`http://localhost:3000/zh-CN`).
- Override host ports via `POSTGRES_PORT`, `API_PORT`, and `FRONTEND_PORT` (keep `APP_ORIGIN` aligned with the browser URL).
- First startup creates no accounts or listings. To provision accounts from a `0600` JSON file (see [backend account format](../backend/README.md#local-accounts-and-v2-seed-data)):

```bash
docker compose -f infra/compose.alpha.yaml run --rm --no-deps -T \
  -e SEED_ACCOUNTS_FILE=/tmp/alpha-accounts.json migrate \
  sh -ec 'umask 077; cat > "$SEED_ACCOUNTS_FILE"; export DATABASE_URL="$(cat /run/config/migration_database_url)"; exec node scripts/provision-accounts.mjs' \
  < backend/.tmp/alpha-accounts.json
```

Stop the stack without deleting named volumes (omit `-v` when keeping data):
```bash
docker compose -f infra/compose.alpha.yaml down
```

### Isolated Media Restore Drill
With `postgres-test` running, execute `npm run test:media:restore` from `backend/`. It creates isolated `hot`/`cold` Garage containers, dumps/restores a test schema and both Garage `meta`/`data` volumes, verifies reads, and cleans up `bazaar-media-recovery` resources without touching dev or `bazaar-alpha` volumes.

---

## Dev & Test Databases

```bash
bash infra/scripts/init-secrets.sh                                    # Generates random secrets in infra/.secrets/ (idempotent)
docker compose -f infra/compose.yaml up -d --wait postgres            # Persistent dev DB (127.0.0.1:5432)
docker compose -f infra/compose.yaml --profile test up -d --wait postgres-test  # Ephemeral test DB (127.0.0.1:55432)
```

Stop services:
```bash
docker compose -f infra/compose.yaml --profile test stop postgres-test
docker compose -f infra/compose.yaml down
```

Database health checks only confirm TCP/SQL reachability; API readiness is checked via `POST /api/health/ready`.

---

## Persistence & Backup/Restore

### Automated Persistence & Restore Drill
```bash
docker compose -f infra/compose.validation.yaml up -d --wait postgres-validation
cd backend && npm run build && node scripts/with-persistence-db.mjs && npm run test:backup-restore
```
Stop afterwards with `docker compose -f infra/compose.validation.yaml stop postgres-validation`. Production still requires formal retention, off-site replication, RPO/RTO targets, and WAL/PITR policies.

### Manual Dev Database Export
```bash
mkdir -p infra/backups
(umask 077; set -o noclobber; docker compose -f infra/compose.yaml exec -T postgres \
  pg_dump -U bazaar_admin -d bazaar_dev -Fc > "infra/backups/bazaar-dev-$(date -u +%Y%m%dT%H%M%SZ).dump")
```
Verify exit status and test restoration into an empty database before treating any dump as a valid backup.

---

## HA & Failover Drills

Run from `backend/` (requires non-interactive `sudo -n docker compose`; creates and cleans up isolated projects without touching `bazaar_dev`):

- `npm run test:postgres-ha` — Manual primary/standby synchronous replication & promotion drill (report saved to `backend/.tmp/postgres-ha-report.json`).
- `npm run test:postgres-ha:auto` — Automatic Patroni failover, quorum loss, and old-primary demotion drill (requires building the Patroni validation image first; see [HA.md](HA.md)).
- `npm run test:capacity:ha` — Synchronous primary/standby load and fault-injection drills (see [backend/CAPACITY.md](../backend/CAPACITY.md) for pool sizing, measured results, and remaining production boundaries).

---

## Deployment Templates

### API-Only Compose (`compose.api.yaml`)
Orchestrates one-shot migrations, least-privilege API, and order-media archive worker without bundling PostgreSQL or Garage. Pre-provision independent `hot`/`cold` S3 endpoints and buckets (`bazaar-hot`, `bazaar-cold`), configure `GARAGE_HOT_ENDPOINT`, `GARAGE_HOT_PUBLIC_ENDPOINT` (with CORS for signed PUT + `Content-Type`), `GARAGE_COLD_ENDPOINT`, and the four `*_FILE` credential paths. Image build and rollback steps live in local `docs/ops/api-deployment-runbook.md`.

### Single-Instance Kubernetes PostgreSQL (`k8s/postgres/`)
Requires an existing cluster, `kubectl`, and a default `StorageClass`:

```bash
bash infra/scripts/init-secrets.sh
kubectl apply -f infra/k8s/postgres/namespace.yaml
kubectl -n bazaar-dev create secret generic postgres-credentials \
  --from-file=password=infra/.secrets/postgres_password
kubectl apply --dry-run=server -k infra/k8s/postgres
kubectl apply -k infra/k8s/postgres
kubectl -n bazaar-dev rollout status statefulset/postgres --timeout=300s
```

Create the Secret once; pause with `kubectl -n bazaar-dev scale statefulset/postgres --replicas=0` (preserves PVC and Secret). Single-replica only — no replication or automatic failover.

---

## Web3 Security Witness Storage Prerequisites

Before enabling the opt-in Web3 API or chain indexer, provision an independent persistent `WEB3_SECURITY_WITNESS_DIR` outside all business/security database backup/restore targets:

- Pre-created with `0700` permissions, owned by the runtime user, no symlinks, and shared with consistent POSIX locking/rename/fsync semantics across processes using the same ledger.
- First-time initialization is permitted only on an empty security ledger (see [backend/README.md](../backend/README.md)). Never auto-reinitialize a missing or stale witness after a database restore.
- Default Compose files leave Web3 disabled and do not mount witness volumes. Local `/tmp` directories are for isolated tests only and do not constitute an independent failure domain.
