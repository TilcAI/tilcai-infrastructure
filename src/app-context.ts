import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { activeConfig, loadEnv, type Env } from "./config/env.ts";
import { networks, type EvmNetwork, type NetworkId, type NetworkRegistry } from "./config/networks.ts";
import type { Hex } from "./shared/hex.ts";
import { openDatabase } from "./db/sqlite.ts";
import { systemClock } from "./shared/clock.ts";
import { createLogger, type Logger } from "./shared/log.ts";
import { RelayerEvmSubmitter } from "./modules/crosschain/adapters/evm-relayer.ts";
import { sqliteCorrelate } from "./modules/monitor/correlate.ts";
import { WEB_SINK, WebForwarder } from "./modules/monitor/forwarder.ts";
import type { Correlate } from "./modules/monitor/relayer-webhook.ts";
import { SqliteMonitorRepository } from "./modules/monitor/repository.ts";
import { ResourceMonitor } from "./modules/monitor/resources.ts";
import { MonitorService } from "./modules/monitor/service.ts";
import { SqliteCollectionRepository } from "./modules/qrcollect/repository.ts";
import { QrCollectionService } from "./modules/qrcollect/service.ts";
import type { QrProvider } from "./modules/qrcollect/domain.ts";
import { AtcProvider, deriveWebhookSecret } from "./modules/qrcollect/providers/atc.ts";
import { BanecoProvider } from "./modules/qrcollect/providers/baneco.ts";
import { MockProvider } from "./modules/qrcollect/providers/mock.ts";
import { SqliteQrMockRepository } from "./modules/qrsimple/repository.ts";
import { QrSimpleMock } from "./modules/qrsimple/service.ts";
import { RelayerClient } from "./modules/relayer/client.ts";
import { ViemVault } from "./modules/vault/adapters/evm.ts";
import { SqliteVaultRepository } from "./modules/vault/repository.ts";
import { DISABLED_VAULT_POLICY, VaultDisbursementService } from "./modules/vault/service.ts";
import { VaultRouter } from "./modules/vault/router.ts";
import { ChainIndexer } from "./modules/indexer/service.ts";
import { SqliteChainIndex } from "./modules/indexer/repository.ts";
import { ViemLogSource } from "./modules/indexer/viem-source.ts";
import type { IndexTarget } from "./modules/indexer/ports.ts";
import { ReadOnlyVaultSubmitter } from "./modules/vault/read-only-submitter.ts";
import { parseCapabilityPolicy, type Capability } from "tilcai-core/payments";
import { DomainError } from "./shared/errors.ts";
import { SqliteBusinessVaultAdmin } from "./modules/tenants/business-vaults.ts";
import { resolveActiveVaultIdentity } from "./modules/tenants/business-vault-identity.ts";
import type { DelegationRepository, SmartAccountRepository } from "./modules/accounts/ports.ts";
import { EvmSmartAccountProvider } from "./modules/accounts/evm/provider.ts";
import type { AccountDeployer } from "./modules/accounts/ports.ts";
import { SqliteDelegationRepository, SqliteSmartAccountRepository } from "./modules/accounts/repository.ts";
import { AccountService } from "./modules/accounts/service.ts";
import { type TenantAdmin, type TenantId, type TenantRegistry } from "./modules/tenants/ports.ts";
import { SqliteTenantRegistry } from "./modules/tenants/registry.ts";

import { createFxService } from "./modules/fx/providers.ts";
import type { FxService } from "./modules/fx/service.ts";

/** Composition root: the only place that knows concrete adapters. */
export interface AppContext {
  fx: FxService;
  env: Env;
  runtime: ReturnType<typeof activeConfig>;
  nets: NetworkRegistry;
  db: DatabaseSync;
  log: Logger;
  relayer: RelayerClient;
  crosschain: null;
  /** Retired global services. Always empty in the beta runtime. */
  vault: VaultDisbursementService | null;
  /** Retired global service map; never used by the beta API or worker. */
  vaults: Partial<Record<NetworkId, VaultDisbursementService>>;
  /** Registry-only EVM routing; never falls back to a global vault. */
  vaultRouter: VaultRouter | null;
  /** INF-06: durable chain index and deposit declarations. Null unless CHAIN_INDEXER_ENABLED is on. */
  indexer: ChainIndexer | null;
  /** all | api | worker: which process this is. */
  role: string;
  /** The event log behind the dashboard in tilcai-web. */
  monitor: MonitorService;
  resources: ResourceMonitor;
  /** Pushes the event log to tilcai-web. Null until MONITOR_WEB_URL is configured. */
  forwarder: WebForwarder | null;
  /** Maps a relayer transaction to the payment or payout that sent it. */
  correlate: Correlate;
  /** QR Simple mock (Vendis API). Null unless QR_MOCK_ENABLED. */
  qrMock: QrSimpleMock | null;
  /** QR collection gateway: the mock when QR_MOCK_ENABLED, else the real providers with fallback. Null with none. */
  qrCollect: QrCollectionService | null;
  /** The secret ATC echoes in its webhook header (and the header's name). */
  qrWebhook: { header: string; secret: string };
  /** Fase SCA M1. Authentication and the HTTP API consume these (M1, Omar); the CLI uses `TenantAdmin`. */
  tenants: TenantRegistry & TenantAdmin;
  accounts: SmartAccountRepository;
  delegations: DelegationRepository;
  /** Issues smart accounts for tenants. Null until an active-network account factory is configured. */
  accountService: AccountService | null;
}

export function createAppContext(name: string, env: Env = loadEnv()): AppContext {
  const log = createLogger(name, env.LOG_LEVEL);
  const nets = networks(env);
  const runtime = activeConfig(env);
  const db = openDatabase(runtime.databasePath);
  const relayer = new RelayerClient(runtime.relayerUrl, runtime.relayerApiKey);
  const role = name === "tilcai" ? "all" : name;
  const monitorRepo = new SqliteMonitorRepository(db);
  const monitor = new MonitorService(monitorRepo, systemClock, log);

  const canSubmit = Boolean(runtime.relayerApiKey && runtime.transactionsEnabled);
  const evmSubmitters: Record<string, RelayerEvmSubmitter | null> = {};
  for (const n of nets.evm) {
    const relayerId = runtime.evmRelayers[n.id];
    evmSubmitters[n.id] = canSubmit && relayerId ? new RelayerEvmSubmitter(relayer, relayerId) : null;
  }
  // Existing operator credentials remain tenant-bound; they confer no global vault fallback.
  // A failed sync rolls back as a whole, revocations included: going on would serve keys the operator removed,
  // so no context is built and the process stops before it listens (fail closed).
  const tenants = new SqliteTenantRegistry(db, systemClock, env.TILCAI_ENV);
  try {
    log.info("legacy tenant keys synced", tenants.syncLegacyKeysSync(runtime.apiKeys));
  } catch (e) {
    log.error("could not sync TILCAI_API_KEYS with the legacy tenant", { error: e instanceof Error ? e.message : String(e) });
    db.close();
    throw new Error("TILCAI_API_KEYS could not be synced with the legacy tenant; refusing to start", { cause: e });
  }

  const accounts = new SqliteSmartAccountRepository(db, systemClock);
  const providers: Partial<Record<AccountDeployer["network"], AccountDeployer>> = {};
  const evmAccountProviders: Record<string, EvmSmartAccountProvider> = {};
  for (const n of nets.evm) {
    if (!n.accountFactory) continue;
    const provider = new EvmSmartAccountProvider(n, n.accountFactory, evmSubmitters[n.id] ?? null);
    evmAccountProviders[n.id] = provider;
    providers[provider.network] = provider;
    if (!evmSubmitters[n.id]) log.warn("EVM account factory is set but its relayer is not; accounts are issued but never deployed", { network: n.id });
  }
  const accountService =
    Object.keys(providers).length > 0
      ? new AccountService({ repo: accounts, providers, clock: systemClock, log, events: monitor, options: { pollMs: env.WORKER_POLL_MS, transactionsEnabled: runtime.transactionsEnabled } })
      : null;
  // Archived global/Stellar services are intentionally not composed in the beta.
  const crosschain = null;
  const vaults: AppContext["vaults"] = {};
  const vault = null;
  const chainIndex = env.CHAIN_INDEXER_ENABLED ? new SqliteChainIndex(db) : undefined;

  // INF-04: vault selection by the tenant's registry identity. The switch can close routing; it never restores a global service.
  let vaultRouter: VaultRouter | null = null;
  {
    const registry = new SqliteBusinessVaultAdmin(db);
    const tenantPolicies: Record<string, Capability> = Object.fromEntries(
      Object.entries(env.VAULT_TENANT_POLICIES_JSON ? (JSON.parse(env.VAULT_TENANT_POLICIES_JSON) as Record<string, unknown>) : {}).map(
        ([key, policy]) => [key, parseCapabilityPolicy(policy)],
      ),
    );
    vaultRouter = new VaultRouter({
      repo: new SqliteVaultRepository(db),
      registered: (identity, tenantId) => registry.containsIdentity(tenantId as TenantId, identity),
      resolve: (slot) => {
        if (!env.VAULT_REGISTRY_ROUTING) throw new DomainError("SERVICE_UNAVAILABLE", "vault registry routing disabled");
        const net = nets.evm.find((n) => n.id === slot.network);
        if (!net) throw new DomainError("INVALID_INPUT", `unknown network ${slot.network}`);
        return resolveActiveVaultIdentity(registry, { ...slot, tenantId: slot.tenantId as TenantId }, net.usdc.decimals);
      },
      build: (identity, tenantId, mode) => {
        if (!registry.containsIdentity(tenantId as TenantId, identity)) return undefined;
        const net = nets.evm.find((n) => n.id === identity.asset.network);
        const relayer = net ? evmSubmitters[net.id] : null;
        if (!net || (!relayer && mode === "full")) return undefined;
        // Every tenant needs an explicit policy; retired global policy is never inherited.
        const policy = tenantPolicies[`${tenantId}:${net.id}:${identity.vaultId}:${identity.version}`] ?? tenantPolicies[`${tenantId}:${net.id}`] ?? DISABLED_VAULT_POLICY;
        return new VaultDisbursementService({
          repo: new SqliteVaultRepository(db),
          vault: new ViemVault(net, identity.address as Hex),
          // Without a relayer the service only reads the chain: it cannot send and has every write operation closed.
          submitter: relayer ?? new ReadOnlyVaultSubmitter(),
          network: net,
          identity,
          tenantId,
          ...(chainIndex ? { index: chainIndex } : {}),
          policy: relayer && mode === "full" ? policy : { ...policy, admissionEnabled: false, submissionEnabled: false, resubmissionEnabled: false },
          transactionsEnabled: runtime.transactionsEnabled,
          clock: systemClock,
          log,
          events: monitor,
          options: { pollMs: env.WORKER_POLL_MS, minConfirmations: runtime.evmMinConfirmations },
        });
      },
      log,
    });
  }

  // INF-06: the worker indexes every vault this runtime knows (the global ones and the registry's, retired ones too).
  let indexer: ChainIndexer | null = null;
  if (chainIndex) {
    let starts: Record<string, number> = {};
    try {
      starts = env.INDEXER_START_BLOCKS_JSON ? (JSON.parse(env.INDEXER_START_BLOCKS_JSON) as Record<string, number>) : {};
    } catch {
      log.error("INDEXER_START_BLOCKS_JSON is not valid JSON; indexing starts at the head");
    }
    const sources = new Map<string, ViemLogSource>();
    const registry = new SqliteBusinessVaultAdmin(db);
    indexer = new ChainIndexer({
      repo: chainIndex,
      source: (network) => {
        const net = nets.evm.find((n) => n.id === network);
        if (!net) return undefined;
        if (!sources.has(network)) sources.set(network, new ViemLogSource(net));
        return sources.get(network);
      },
      logRange: (network) => nets.evm.find((n) => n.id === network)?.maxLogRange ?? 2000,
      targets: async () => {
        const found = new Map<string, IndexTarget>();
        // Every address comes from the registry now: the beta has no global vault (legacy included, backfilled by INF-01).
        const add = (tenantId: string, network: string, asset: string, vault: string) => {
          const key = `${network}:${vault.toLowerCase()}:${asset.toLowerCase()}`;
          const start = starts[`${network}:${vault.toLowerCase()}`];
          if (!found.has(key)) found.set(key, { tenantId, network, asset: asset.toLowerCase() as Hex, vault: vault.toLowerCase() as Hex, ...(Number.isSafeInteger(start) && start! >= 0 ? { startBlock: BigInt(start!) } : {}) });
        };
        for (const tenant of await tenants.list()) {
          for (const v of await registry.listVaults(tenant.id)) {
            const marker = `${v.network}/erc20:`;
            if (v.network.startsWith("eip155:") && v.assetId.startsWith(marker)) add(tenant.id, v.network, v.assetId.slice(marker.length), v.address);
          }
        }
        return [...found.values()];
      },
      clock: systemClock,
      log,
      options: { minConfirmations: runtime.evmMinConfirmations },
    });
  }

  const resources = new ResourceMonitor({
    role,
    db,
    databasePath: runtime.databasePath,
    relayer,
    relayerAuthenticated: Boolean(runtime.relayerApiKey),
    relayerIds: nets.evm.map((n) => runtime.evmRelayers[n.id]).filter((id): id is string => Boolean(id)),
    nativeUnits: Object.fromEntries(nets.evm.flatMap((n) => (runtime.evmRelayers[n.id] ? [[runtime.evmRelayers[n.id]!, n.nativeSymbol]] : []))),
    vault,
    usdcDecimals: nets.avalanche.usdc.decimals,
    primaryVaultNetwork: nets.avalanche.id,
    otherVaults: [],
    monitor: {
      head: () => monitorRepo.head(),
      sinks: () => monitorRepo.sinks(),
      oldestPendingAt: (afterSeq) => monitorRepo.oldestPendingAt(afterSeq),
      configuredSinks: monitorSinks(runtime),
      retentionDays: env.MONITOR_RETENTION_DAYS,
      pendingMaxDays: env.MONITOR_PENDING_MAX_DAYS,
    },
    now: systemClock.now,
  });
  const forwarder = runtime.monitorWebUrl
    ? new WebForwarder({
        repo: monitorRepo,
        url: runtime.monitorWebUrl,
        secret: runtime.monitorWebSecret,
        origin: { env: env.TILCAI_ENV, instance: hostname() },
        clock: systemClock,
        log,
      })
    : null;
  const qrMock = env.QR_MOCK_ENABLED
    ? new QrSimpleMock({
        repo: new SqliteQrMockRepository(db),
        clock: systemClock,
        log,
        events: monitor,
        config: {
          email: env.QR_MOCK_EMAIL,
          password: env.QR_MOCK_PASSWORD,
          publicUrl: env.QR_MOCK_PUBLIC_URL || `http://${env.API_HOST === "0.0.0.0" ? "127.0.0.1" : env.API_HOST}:${env.API_PORT}`,
          callbackUrl: env.QR_MOCK_CALLBACK_URL,
          payload: qrMockPayload(env),
        },
      })
    : null;
  if (qrMock && !env.QR_MOCK_CALLBACK_URL) log.warn("QR mock without QR_MOCK_CALLBACK_URL: payments are only visible by polling the QR status");

  const timeoutMs = env.QR_PROVIDER_TIMEOUT_MS;
  const webhookUrl = env.ATC_WEBHOOK_URL || (env.QR_PUBLIC_URL ? `${env.QR_PUBLIC_URL.replace(/\/+$/, "")}/v1/qr/webhooks/atc` : "");
  const qrWebhook = { header: "x-tilcai-webhook", secret: env.ATC_WEBHOOK_SECRET || deriveWebhookSecret(env.ATC_CLIENT_SECRET || "tilcai") };
  const atc = {
    baseUrl: env.ATC_BASE_URL,
    clientId: env.ATC_CLIENT_ID,
    clientSecret: env.ATC_CLIENT_SECRET,
    establishmentId: env.ATC_ESTABLISHMENT_ID,
    establishmentName: env.ATC_ESTABLISHMENT_NAME,
    // ATC requires a webhook on every QR; without a public URL the confirmation comes only by polling.
    webhookUrl: webhookUrl || "https://tilcai.invalid/v1/qr/webhooks/atc",
    webhookHeader: qrWebhook.header,
    webhookSecret: qrWebhook.secret,
    timeoutMs,
  };
  const realProviders: Record<string, QrProvider> = {
    baneco: new BanecoProvider({
      baseUrl: env.BANECO_BASE_URL,
      user: env.BANECO_USER,
      password: env.BANECO_PASSWORD,
      encryptionKey: env.BANECO_ENCRIPTION_KEY,
      paymentAccount: env.BANECO_PAYMENT_ACCOUNT,
      branchCode: env.BANECO_BRANCH_CODE,
      timeoutMs,
    }),
    "atc-simple": new AtcProvider("simple", atc),
    "atc-mld": new AtcProvider("mld", atc),
  };
  // The mock replaces the real providers; without it, QR_PROVIDERS gives the order (principal first).
  const qrProviders: QrProvider[] = qrMock
    ? [new MockProvider(qrMock, { email: env.QR_MOCK_EMAIL, password: env.QR_MOCK_PASSWORD })]
    : env.QR_PROVIDERS.map((id) => realProviders[id]!);
  const qrCollect =
    qrProviders.some((p) => p.configured())
      ? new QrCollectionService({
          repo: new SqliteCollectionRepository(db),
          providers: qrProviders,
          mode: qrMock ? "mock" : "live",
          clock: systemClock,
          log,
          events: monitor,
          options: { breakerThreshold: env.QR_PROVIDER_BREAKER_THRESHOLD, breakerCooldownMs: env.QR_PROVIDER_COOLDOWN_SECONDS * 1000 },
        })
      : null;
  if (!qrMock && qrCollect && !webhookUrl) log.warn("QR_PUBLIC_URL / ATC_WEBHOOK_URL not set: ATC payments are only seen by polling verify");
  return {
    fx: createFxService(env),
    env, runtime, nets, db, log, relayer, crosschain, vault, vaults, vaultRouter, indexer, role, monitor, resources, forwarder, correlate: sqliteCorrelate(db), qrMock, qrCollect, qrWebhook, tenants,
    accounts,
    accountService,
    delegations: new SqliteDelegationRepository(db),
  };
}

/** The receivers of the event log configured now: their pending events are kept when the log is pruned. */
export function monitorSinks(runtime: { monitorWebUrl: string }): string[] {
  return runtime.monitorWebUrl ? [WEB_SINK] : [];
}

/** The fixed content of the mock's QRs: QR_MOCK_PAYLOAD, else its file, else none (random). */
function qrMockPayload(env: Env): string {
  if (env.QR_MOCK_PAYLOAD) return env.QR_MOCK_PAYLOAD.trim();
  const file = env.QR_MOCK_PAYLOAD_FILE || (env.DATABASE_PATH === ":memory:" ? "" : join(dirname(env.DATABASE_PATH), "qr-mock-payload.txt"));
  return file && existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}
