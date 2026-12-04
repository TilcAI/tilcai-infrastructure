# Tenants (SCA phase M1 · data and quotas: Jhamil · authentication and API: Omar)

A tenant is a third party (Optus is the first) that asks TilcAI to issue and sponsor accounts and to move
payments. It replaces the flat `TILCAI_API_KEYS` list: a key now says **who** is calling, **what** it may do
and **how much** sponsoring it may use per day. Plan ADR-13 and `fase SCA §7`.

```
ports.ts       TenantRegistry (what the API consumes) · TenantAdmin (what the CLI uses) · LEGACY_TENANT_ID
registry.ts    SqliteTenantRegistry: tenants, hashed keys, quota counters
quota.ts       consumeQuotaSql: the single statement that counts a unit or refuses
keys.ts        key generation, SHA-256, constant-time comparison
admin-cli.ts   `npm run tenant -- …`
../accounts/   SmartAccountRepository · DelegationRepository (same database, same rules)
```

## Keys

- Format `tilc_test_<43 chars>` (256 random bits). Only its **SHA-256** is stored, plus the first 14 characters as
  a hint for lists. The key is shown once, when it is issued.
- `authenticate(key)` finds the row by hash and compares the digests in constant time (also on a miss). A revoked
  key, a suspended tenant or an unknown key all answer `undefined`: the caller cannot tell them apart.
- Scopes: `payments`, `accounts:read`, `accounts:write`. The API checks them (`requirementOf` in `apps/api/server.ts`): `/v1/accounts`
  needs the accounts scopes, everything else `payments`, and the vault, the event log and the relayer status are
  reserved to the legacy tenant (the operator).

## The legacy tenant

Migration 5 creates `tenant_legacy` and gives it every quote and payment that existed. The keys in
`TILCAI_API_KEYS` are synced to it with scope `payments` **every time a process starts** (`createAppContext`):
new keys are added, keys removed from the variable are revoked, so rotating a key out of the list works as before.
Optipagos and optus-agentBE need no change. Its quota is 1 000 000 per day: today's sponsored burns and mints are
not limited per tenant.

## Quotas

One counter per tenant, UTC day and kind (`account`, `operation`). `consumeQuota` is **one SQL statement**: it counts
or refuses, so two requests (or two processes) cannot both take the last unit. A refusal leaves no trace. A suspended
or unknown tenant is a refusal. `usage(id)` reads today's counters without counting.

- Creating an account: use `SmartAccountRepository.insert(…, { chargeQuota: true })`. It stores the account and counts
  the quota **in the same transaction**: no quota → nothing stored; an idempotent replay or a conflict → nothing
  counted. Check the idempotency key first (`getByIdempotencyKey`) and answer a replay without inserting.
- Crosschain payments in `gasless`, `dev_gasless` and `account` mode: one unit per payment, reserved by the service right before the
  Relayer sends the burn (`CrosschainRepository.reserveSponsored`); `external` costs nothing. Rules, states and release policy:
  [`docs/sponsored-quota.md`](../../../docs/sponsored-quota.md).
- Any other sponsored action (a delegation, a UserOperation): call `consumeQuota(id, "operation")` right
  before asking the relayer.

## Isolation, for whoever writes the API

- Every read for a request goes through a `…ForTenant(tenantId, …)` method, or through the crosschain service with
  `tenantId`. Another tenant's object is **"not found"**, never "forbidden", so ids cannot be probed.
- `CrosschainPaymentService.quote / createPayment / getQuote / mustGet / view / attachBurn / submitAuthorization`
  take `tenantId` (last argument, or in the input). **If it is omitted the legacy tenant is assumed**: a call that
  forgets it fails closed (not found), it does not leak. The HTTP API still calls them without it; passing the
  authenticated tenant is part of the API work.
- `SmartAccountRepository.get / findByAddress / listDue` and `DelegationRepository.get / listDue` are for the worker
  and payment routing and are **not** scoped: never feed them an id from a request without checking `tenantId`.
- Idempotency keys are per tenant. Accounts: `UNIQUE(tenant_id, idempotency_key)`. Payments keep their global unique
  column, so a non-legacy tenant's key is stored as `<tenantId>:<key>` (clients cannot forge it: keys only allow
  letters, digits, `_` and `-`); the legacy tenant's keys are stored as sent so old replays still work.

## CLI

```sh
npm run tenant -- create --name Optus [--accounts-per-day 20] [--ops-per-day 200]
npm run tenant -- key --tenant tenant_… --label "backend" --scopes accounts:read,accounts:write
npm run tenant -- list            # tenants and key hints, never keys
npm run tenant -- revoke-key --key tenant_key_…
npm run tenant -- suspend --tenant tenant_…     # also: activate
```

It talks to the database directly (`DATABASE_PATH`), so run it where the file is. In a container:
`docker compose -f deploy/docker-compose.yml exec tilcai npm run tenant -- list` (not tried in a container yet).
Add `--json` for machine output. Defaults for a new tenant: 20 accounts and 200 sponsored operations per day.

## Business vault registry (INF-01)

`business-vaults.ts` implements `BusinessVaultAdmin` over the additive migration 13 registry. Administrative
registration grants no payment capability, changes no on-chain permission and performs no deployment or RPC call.
The payment routes and workers continue using their existing configuration.

```sh
npm run tenant -- vault-add --tenant <tenantId> --environment <testnet|mainnet> --network <CAIP-2> --asset <CAIP-19> --address <vaultAddress> --evidence '{"source":"operator-ticket","reference":"INF-01"}' [--relayer <publicRelayerId>] [--json]
npm run tenant -- vault-list --tenant <tenantId> [--json]
npm run tenant -- vault-retire --vault <vaultId> [--json]
```

All registration flags shown without brackets are required, including the explicit environment. Known network
environments must agree with `networks.ts`: C-Chain and Stellar pubnet are mainnet; Fuji, Monad testnet and Stellar
testnet are testnet. Identifiers must be CAIP-2/CAIP-19 for the same network; EVM assets must identify an ERC-20.
Address validation supports EVM, Stellar contracts and 32-byte Solana base58 addresses. Supporting an address
format does not announce a deployed vault or payment capability on that network.

Use the exported `canonicalizeVaultKey` for registration and future identity lookups. EVM asset IDs and vault
addresses are stored in lowercase, including when supplied in the mixed-case format used by INF-00/Core.
Other families preserve case exactly, including base58. One active vault is allowed per tenant/environment/network/
asset, and a network/address cannot belong to another tenant even after retirement. A tenant must exist and be
active to register; retirement is allowed while suspended. Retire the active vault before adding its replacement:
each new registration gets the next version; an old row cannot be reactivated, rewritten or deleted. Retiring
an already retired vault returns a clear error and makes no changes.

Evidence must be a JSON object of public audit metadata. Registration adds `verified:false` by default and rejects
`verified:true`: verification belongs to INF-05. Credentials and recognizable secrets are rejected; operators must
only supply non-secret references. CLI output never echoes the evidence object. No real Optipagos vault address is
seeded: its actual C-Chain registration requires a human operator with the real address and evidence.
A network/address imported under `tenant_legacy` by the historical backfill cannot be reassigned to another
tenant, even after retirement. An exclusive business vault (including Optipagos on C-Chain) needs a new address.

`BUSINESS_VAULTS_ENABLED=false` by default. It only controls the optional `syncLegacyVaults` startup import,
alongside the legacy key sync in `app-context.ts`. With the flag off, that import performs no registry reads or
writes. Schema migration/backfill and explicit offline administrative commands remain available; the flag does
not enable any payment, worker, HTTP or `/health` behavior. A sync failure is logged without raw configuration
or error contents and startup continues; the sync transaction rolls back all its additions on failure.

With the flag on, configured `VAULT_FUJI`, `VAULT_MONAD_TESTNET` and `VAULT_AVALANCHE_MAINNET` are imported under
`tenant_legacy`, using the same EVM USDC mapping as the backfill. Evidence is
`{"source":"env","variable":"<VARIABLE_NAME>","inferred":true,"verified":false}`. Public `RELAYER_*_ID` values
from the parsed configuration (including its public defaults) are metadata; empty IDs become NULL. No credential
or relayer API key is stored. Every existing network/address is skipped, including another tenant's or a retired
row. A different ACTIVE legacy vault for the same key is reported as a conflict without replacing or retiring it.
The result/log contains only `{added, skipped, conflicts:[{variable, network}]}`; conflicts need operator review.
`skipped` counts configured addresses already registered and configured Stellar vaults; empty variables do not
count. All eligible imports share one transaction, and repeated startup leaves the registry unchanged.

The historical backfill infers assets only for the three EVM networks in `networks.ts`. Malformed EVM vault
addresses, Stellar and unknown networks remain intact in `vault_disbursements` without a registry row.
`VAULT_STELLAR` and `VAULT_STELLAR_MAINNET` are also omitted by the environment sync: INF-00 has no agreed
CAIP-19 mapping for them, so none is invented. Earlier EVM addresses are retained as retired versions, ordered by
last historical observation with deterministic address tie-breaking; retirement timestamps are at least that
observation and the import time to tolerate clock skew. All inferred metadata remains unverified.

The deployed database was not inspected, so the actual number of omitted historical rows is unknown. On a
read-only restored copy, count them per network with:

```sql
SELECT network, count(*) AS omitted_disbursements, count(DISTINCT vault) AS omitted_addresses
FROM vault_disbursements
WHERE network NOT IN ('eip155:43113','eip155:43114','eip155:10143')
   OR length(vault) <> 42 OR vault NOT GLOB '0x*' OR substr(vault, 3) GLOB '*[^0-9a-fA-F]*'
GROUP BY network;
```

The migration fixtures cover two omitted non-EVM rows (Stellar and an unknown network), plus four malformed
EVM rows in a separate case; these are test counts, not instance measurements.

**Rollback.** Migration 13 is additive and the flag defaults to off. Payment code never reads this registry,
so returning to the preceding code version requires no database change: the old version ignores the extra
table. Removing the registry (its triggers, then the table) would be a manual operation on a restored copy,
never part of a deployment. Production database recovery uses a backup, following the existing
[deployment and restore documentation](../../../deploy/README.md); this change adds no production DROP step.

## Financial isolation and vault rotation (INF-03)

The vault service runs on Core 0.3.0's obligation/attempt aggregate (migration 12); INF-03 adds no second
state machine and **no migration**. What it fixes and guarantees:

- **Identity from the registry.** `business-vault-identity.ts` turns the tenant's ACTIVE registry entry into Core's
  `VaultIdentity`: `vaultId` is a hash of the registry slot (tenant, environment, network, asset), so it **stays
  the same across rotations**; `version` and `address` come from the row. Retired versions never resolve, and only
  EVM ERC-20 vaults resolve today (any other family fails instead of being guessed). The vault module still does
  not import the registry: it receives the identity through `VaultDeps.identity`.
- **Frozen at admission.** Every obligation stores the whole identity it was admitted under. A rotation never
  rewrites it, so IDs, amounts, attempts and events stay as they were (tested with two vaults on one network).
- **Replay before the active vault.** The tuple tenant/environment/operation/key is checked first, so a replay works
  after a rotation, with the new vault down, or with admission disabled. Two tenants can use the same key and the
  same commercial reference. A changed payload under the same key is `IDEMPOTENCY_CONFLICT`.
- **One payout per commercial reference.** `vault_payments` already has a unique index on
  (tenant, environment, external_ref), independent of the vault: after a rotation a new key with the same reference
  is `DUPLICATE` and nothing is sent. A test pins that index.
- **Capacity belongs to the physical vault** (network + address + asset), summed across tenants. FAILED obligations
  keep their HELD reservation until an explicit, verified release: `VaultDisbursementService.releaseReservation`
  (operator side, no route: INF-02 authorizes) accepts only a FAILED obligation with a HELD reservation, only
  from the service of its frozen vault, and only while the chain shows the id **unpaid** (`NO_LIABILITY`). It frees
  the capacity but never the commercial reference. `REFUND_CONFIRMED` needs a trusted refund adapter and is not offered. Admission re-reads the pending total inside the
  insert transaction, so two concurrent admissions cannot both take the last capacity.
- **The work queue is per vault.** `listDue` takes the vault: before, the service for the new vault listed every
  PENDING obligation of the network, including those frozen to the rotated-out vault, which it cannot process
  (`original vault adapter unavailable`); they filled its LIMIT and were retried forever.

**Not done here.** INF-04 builds one service per vault that still has registry entries *or* pending obligations (a
retired vault must keep a service until its work finishes) and selects it per request; INF-02 adds the
authorization boundary. A pre-Core-0.3 ledger (`vault_disbursements` rows) is still not converted: the repository
refuses to start until it is reconciled and archived. Tests use fictitious addresses and fake vaults; nothing was
run against the testnet instance.

## Tests

`test/unit/repository-sqlite.test.ts` runs `test/support/repository-contract.ts`, written only against the
interfaces: phase 2 runs the same suite against Postgres (ADR-04). `migration-3.test.ts` migrates a phase-1 database,
including two processes starting at once. `crosschain-tenancy.test.ts`, `tenant-cli.test.ts` and
`app-context-tenants.test.ts` cover the rest.

## Credential lifecycle (2026-11-01)

REST partners use one tenant per organization and one key per backend/environment. New
issued keys expire after 90 days by default, at most 365 days; testnet uses `tilc_test_`,
mainnet `tilc_live_`. Only hashes are stored. Operator commands run against the configured
DATABASE_PATH and TILCAI_ENV; API key delivery belongs in a secret manager.

```sh
npm run tenant -- create --name Fexpo
npm run tenant -- key --tenant tenant_ID --label backend --scopes payments --json
npm run tenant -- rotate-key --key tenant_key_ID --overlap-seconds 3600 --json
npm run tenant -- revoke-key --key tenant_key_ID
```

Use the actual IDs returned by the preceding command. Issue with `--expires-at` for a shorter
canonical UTC expiry (`YYYY-MM-DDTHH:mm:ss.sssZ`). Rotation inherits permissions, tenant and
environment. With zero overlap, the previous key stops immediately; with overlap (maximum 24h)
it expires at the earlier of its previous expiry and the new deadline. Validate the new key
before revoking the old one. Lost output cannot be recovered: issue another key and revoke
unusable credentials. No HTTP or MCP route can issue keys.

`GET /v1/auth/context` accepts any authenticated key, including accounts:read only, and returns
its own tenant, scopes, environment and safe credential metadata with Cache-Control: no-store.
It never returns the full key or hash. No new scope grants operator Vault/monitor access.
Explicit invalid Authorization never falls back to the unauthenticated loopback dev operator.

Migration 7 adds environment/expiry/last-use columns and append-only lifecycle events.
Existing issued keys retain no expiry until rotated, remain testnet credentials, and must be
reissued explicitly for mainnet. TILCAI_API_KEYS legacy keys stay bound to their configured
instance and remain an operator compatibility bridge; don't share them with partners. Removing
an env key from that configuration is required for durable revocation across restarts.

The authentication branch starts from fixes 73805cc. The unrelated QR development branch already
uses migration 6; this branch reserves that ID and uses 7. Reconcile the ordered migration list before merging both branches;
never edit an already applied migration in an existing installation. Export applied migration
IDs and schema from the target database before deployment.

See [decision and plan](../../../docs/third-party-auth-plan.md) and
[runbook](../../../docs/third-party-credentials.md) for the OAuth boundary and integration.

## Beta: EVM vault routing by tenant (INF-04)

The beta composes only EVM tenant vaults. No global vault service, automatic import of environment
vault addresses, global policy inheritance, Stellar account provider or EVM→Stellar CCTP sender is
composed. Historical adapters remain available as source for a future milestone, not as runtime fallbacks.
`BUSINESS_VAULTS_ENABLED` is ignored at startup; register tenant vaults explicitly with the admin CLI.
`VAULT_POLICY_JSON` is not used by the beta router.

`VAULT_REGISTRY_ROUTING=false` closes new admissions and active-vault reads; it never enables the
old global path. Registered frozen obligations remain accessible for GET and inspection through their
original identity. Writes also require explicit capabilities and, on mainnet, the transaction switch.
Before activation, inventory and resolve/archive historical global/Stellar obligations outside this runtime.
Do not rewrite their identities or allow an uncertain payment to be retried from a replacement vault.

- Admission resolves the ACTIVE tenant/environment/network/asset registry slot. A missing slot fails.
- The worker and inspection use the frozen tenant/vaultId/version/address/asset. Retired registered
  versions remain supported. Unregistered global identities cannot construct a runtime adapter.
- GET and inspection need no submitter. Status reports `relayer: null` when unavailable; admission
  still requires a sender. Inspection services close ADMIT/SUBMIT/RESUBMIT even with a relayer.
- `VAULT_TENANT_POLICIES_JSON` contains complete Capability objects, keyed by
  `tenantId:network:vaultId:version` (first priority) or `tenantId:network` (default).
  Every tenant, including the operator tenant, requires an explicit policy. No entry means all operations
  disabled. Restart API and worker after changing policy. A retired version can keep INSPECT while
  its writes are disabled independently of its replacement.
- Stellar vault/CCTP HTTP operations reject with NETWORK_OR_ASSET. `/v1/routes` advertises no
  CCTP routes. Health and readiness advertise/require EVM only. `stellar`, `xpay`, `e2e:gasless`
  and `mainnet:stellar` commands are retired. Direct vault CLI operations require `--vault` explicitly.

### Acceptance evidence and remaining phases

| INF-04 criterion | Evidence |
| --- | --- |
| Registry identity, no global fallback | `inf-04-routing.test.ts`: missing registration and frozen identity membership |
| HTTP → selection → SQLite → worker, two tenants | Shared HTTP handlers mounted with real registry authentication, tenant-scoped fixture keys, real router/services/repository and real worker; chain/relayer doubles |
| No foreign reads/reconcile or idempotency collisions | Same key/reference across both tenants; foreign IDs return 404; each chain receives exactly one payment |
| Retired version and independent capabilities | Rotation, accepted attempts, containment of retired version while replacement settles |
| Read without submitter, no timeout resend | GET with the composition root and mocked chain; accepted/unknown attempts stay visible |
| Quotas/backoff/readiness | Isolated queues and recovery tests; EVM readiness checks; Stellar rejection |

The two-tenant handler test exercises the router/service/worker, not the HTTP authorization boundary; that
boundary is INF-02, below. No test-only bypass is added to the production server.

BOB→USDC orchestration is INF-12 (#9), local wallet A→B is INF-11 (#8). Their completion is not claimed
by these vault-runtime tests. A→B must not spend a business vault's balance. Beta vault liquidity is
prefunded by the tenant or its provider; no automatic TilcAI credit or cross-tenant borrowing.
Generic historical deployment/preflight scripts under `contracts/soroban` and the full-protocol
`mainnet:preflight` / `relayer:check` tools are not beta capability gates. Use EVM `/ready` and the
tenant-specific Optipagos vault preflight; do not infer Stellar compatibility from archived tooling.

INF-09 rehearses historical-ledger recovery and migration, INF-10 installs/activates; neither was executed.

## Vault authorization (INF-02)

The vault routes (`/v1/vault/*`) stopped being operator-only and now use Core's scopes, which `TENANT_SCOPES` carries
(`payments`, `accounts:read`, `accounts:write`, `vault:read`, `vault:disburse`). `payments` is not treasury access, and no
vault scope grants operator access (`/v1/monitor`, `/v1/relayer` stay legacy-only and need `payments`).

| Route | Scope |
|---|---|
| `GET /v1/vault`, `GET /v1/vault/disbursements/:id`, `POST /v1/vault/disbursements/:id/inspect`, `GET /v1/vault/ledger`, `GET /v1/vault/deposits/:id` | `vault:read` |
| `POST /v1/vault/disbursements`, `POST /v1/vault/disbursements/:id/reconcile`, `POST /v1/vault/deposits` | `vault:disburse` |

- **Resources come from the credential's tenant only.** Disbursements are found by `(id, tenant)`; the vault of an
  admission is the tenant's registry vault (INF-04); the ledger and deposit declarations check that the vault (indexer
  target) and the declaration (`deposit_declarations.tenant_id`, migration 15) belong to the caller.
- **403 / 404 / 401.** A missing scope is 403. A resource that is someone else's answers exactly like one that does not
  exist (404, same body), for disbursements, ledgers, vaults and deposit declarations. A suspended tenant, a revoked or
  unknown key is 401.
- **Legacy.** Keys from `TILCAI_API_KEYS` carry only `payments` (they were stored before the vault scopes existed). The
  legacy tenant with `payments` keeps reaching the vault it always reached; any other tenant with only `payments` gets 403.
- **No global fallback.** The beta has no global vault at all (retired in INF-04): without `VAULT_REGISTRY_ROUTING`
  every `/v1/vault/*` request is 503 for every tenant, legacy included. With it on, a tenant without a registry
  vault for the slot gets 400 and nothing is sent; the legacy tenant reaches its vault through its backfilled
  registry row (INF-01), not a special case.
- Issuing: `tenant key --scopes vault:read,vault:disburse`. Real credentials are INF-10's.
