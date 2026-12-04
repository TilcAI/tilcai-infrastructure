export const MIGRATIONS: ReadonlyArray<{ id: number; sql: string }> = [
  {
    id: 1,
    sql: `
CREATE TABLE route_quotes (
  id TEXT PRIMARY KEY,
  source_network TEXT NOT NULL,
  destination_network TEXT NOT NULL,
  source_domain INTEGER NOT NULL,
  destination_domain INTEGER NOT NULL,
  pay_to TEXT NOT NULL,
  destination_amount_atomic TEXT NOT NULL,
  burn_amount_atomic TEXT NOT NULL,
  max_fee_atomic TEXT NOT NULL,
  fee_bps_hundredths TEXT NOT NULL,
  finality INTEGER NOT NULL,
  burn_token TEXT NOT NULL,
  mint_recipient TEXT NOT NULL,
  destination_caller TEXT NOT NULL,
  hook_data TEXT NOT NULL,
  preflight_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE crosschain_payments (
  id TEXT PRIMARY KEY,
  quote_id TEXT NOT NULL REFERENCES route_quotes(id),
  state TEXT NOT NULL,
  uncertain INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL,
  payer TEXT,
  order_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  source_network TEXT NOT NULL,
  burn_tx_hash TEXT,
  burn_block TEXT,
  cctp_nonce TEXT,
  message TEXT,
  attestation TEXT,
  fee_executed_atomic TEXT,
  mint_submitter TEXT,
  mint_submission_id TEXT,
  mint_requested_at TEXT,
  mint_tx_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT NOT NULL,
  last_error TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
-- One burn can satisfy at most one payment; one CCTP nonce at most one settlement.
CREATE UNIQUE INDEX ux_payments_burn ON crosschain_payments(source_network, burn_tx_hash) WHERE burn_tx_hash IS NOT NULL;
CREATE UNIQUE INDEX ux_payments_nonce ON crosschain_payments(cctp_nonce) WHERE cctp_nonce IS NOT NULL;
CREATE INDEX ix_payments_due ON crosschain_payments(state, next_check_at);
-- A route quote is consumed by exactly one payment attempt.
CREATE UNIQUE INDEX ux_payments_quote ON crosschain_payments(quote_id);

CREATE TABLE payment_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL REFERENCES crosschain_payments(id),
  from_state TEXT,
  to_state TEXT NOT NULL,
  note TEXT NOT NULL,
  data_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX ix_events_payment ON payment_events(payment_id, seq);

CREATE TABLE payment_receipts (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL UNIQUE REFERENCES crosschain_payments(id),
  order_id TEXT,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    id: 2,
    sql: `
ALTER TABLE crosschain_payments ADD COLUMN burn_submission_id TEXT;
ALTER TABLE crosschain_payments ADD COLUMN burn_auth_json TEXT;
ALTER TABLE crosschain_payments ADD COLUMN burn_requested_at TEXT;
`,
  },
  {
    id: 3,
    sql: `
CREATE TABLE vault_disbursements (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  uncertain INTEGER NOT NULL DEFAULT 0,
  network TEXT NOT NULL,
  vault TEXT NOT NULL,
  to_address TEXT NOT NULL,
  amount_atomic TEXT NOT NULL,
  reference TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  submission_id TEXT,
  requested_at TEXT,
  from_block TEXT NOT NULL,
  tx_hash TEXT,
  block_number TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT NOT NULL,
  last_error TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
-- What is being paid (an order, a purchase) gets at most one payout per vault. A failed one
-- (proven unpaid) does not block a new attempt.
CREATE UNIQUE INDEX ux_vault_disbursements_reference ON vault_disbursements(vault, reference)
  WHERE reference IS NOT NULL AND state <> 'FAILED';
CREATE INDEX ix_vault_disbursements_due ON vault_disbursements(state, next_check_at);

CREATE TABLE vault_disbursement_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  disbursement_id TEXT NOT NULL REFERENCES vault_disbursements(id),
  from_state TEXT,
  to_state TEXT NOT NULL,
  note TEXT NOT NULL,
  data_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX ix_vault_events_disbursement ON vault_disbursement_events(disbursement_id, seq);
`,
  },
  {
    id: 4,
    sql: `
-- Everything worth showing on the monitoring dashboard, in the order it happened. The table is
-- the source of truth: tilcai-web receives copies and can always be refilled from here.
CREATE TABLE monitor_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  severity TEXT NOT NULL,
  subject TEXT,
  summary TEXT NOT NULL,
  data_json TEXT NOT NULL,
  -- An external notification delivered twice (a relayer webhook retry) is stored once.
  dedupe_key TEXT UNIQUE,
  at TEXT NOT NULL
);
CREATE INDEX ix_monitor_events_type ON monitor_events(type, seq);
CREATE INDEX ix_monitor_events_at ON monitor_events(at);

-- One row per destination of the events: how far it has been sent and when to try again.
CREATE TABLE monitor_sinks (
  name TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  last_delivered_at TEXT,
  updated_at TEXT NOT NULL
);

-- Conditions that are wrong right now (vault without funds, relayer down…).
CREATE TABLE monitor_alerts (
  code TEXT PRIMARY KEY,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  since TEXT NOT NULL
);

-- QR Simple mock: the state a real provider (Vendis) would keep on its side.
CREATE TABLE qr_mock_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE qr_mock_codes (
  qr_id INTEGER PRIMARY KEY,
  token_id INTEGER NOT NULL REFERENCES qr_mock_tokens(id),
  device_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  modify_amount INTEGER NOT NULL,
  is_multi_use INTEGER NOT NULL,
  description TEXT NOT NULL,
  payload TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_qr_mock_codes_status ON qr_mock_codes(status, expires_at);

CREATE TABLE qr_mock_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qr_id INTEGER NOT NULL REFERENCES qr_mock_codes(qr_id),
  amount_cents INTEGER NOT NULL,
  payer_name TEXT NOT NULL,
  payer_bank TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  callback_state TEXT NOT NULL,
  callback_attempts INTEGER NOT NULL DEFAULT 0,
  callback_next_at TEXT,
  callback_last_error TEXT,
  callback_delivered_at TEXT
);
CREATE INDEX ix_qr_mock_payments_qr ON qr_mock_payments(qr_id, id);
CREATE INDEX ix_qr_mock_payments_callback ON qr_mock_payments(callback_state, callback_next_at);
`,
  },
  {
    // SCA phase M1 (fase SCA §7.2, plan ADR-13): third parties, their keys and quotas, issued accounts and delegations.
    // Written as migration 3 on the SCA branch; it is 5 here because the vault (3) and the monitor and QR mock (4)
    // reached main first. A development database that ran it as 3 on that branch has to be recreated.
    // Phase-1 rows are not rewritten: `tenant_id` is added with a default, so every existing quote and payment
    // belongs to the legacy tenant, which owns the keys of TILCAI_API_KEYS (see TenantAdmin.syncLegacyKeys).
    id: 5,
    sql: `
CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','SUSPENDED')),
  quota_accounts_per_day INTEGER NOT NULL CHECK (quota_accounts_per_day >= 0),
  quota_sponsored_ops_per_day INTEGER NOT NULL CHECK (quota_sponsored_ops_per_day >= 0),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_tenants_name ON tenants(lower(name));

-- Owner of everything created before tenants existed. Its quota is far above any real use: today's
-- sponsored burns and mints are not limited per tenant.
INSERT INTO tenants (id, name, status, quota_accounts_per_day, quota_sponsored_ops_per_day, created_at)
VALUES ('tenant_legacy', 'legacy', 'ACTIVE', 1000000, 1000000, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Only the SHA-256 of a key is stored. "env" keys mirror TILCAI_API_KEYS and follow it; "issued" ones come from the CLI.
CREATE TABLE tenant_api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  key_hash TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'issued' CHECK (source IN ('issued','env')),
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE UNIQUE INDEX ux_tenant_api_keys_hash ON tenant_api_keys(key_hash);
CREATE INDEX ix_tenant_api_keys_tenant ON tenant_api_keys(tenant_id);

-- One counter per tenant, UTC day and kind. Incremented only through a single statement that also checks the quota.
CREATE TABLE tenant_usage (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('account','operation')),
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (tenant_id, day, kind)
) WITHOUT ROWID;

CREATE TABLE smart_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  external_ref TEXT NOT NULL,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  owner_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('DEPLOYING','ACTIVE','FAILED')),
  code_ref TEXT NOT NULL,
  salt TEXT NOT NULL,
  deploy_submission_id TEXT,
  deploy_tx_hash TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
-- One address per network (EVM addresses compare ignoring case); one external ref per tenant and network;
-- one creation key per tenant (two tenants may reuse the same key without seeing each other).
CREATE UNIQUE INDEX ux_accounts_address ON smart_accounts(network, lower(address));
CREATE UNIQUE INDEX ux_accounts_external_ref ON smart_accounts(tenant_id, network, external_ref);
CREATE UNIQUE INDEX ux_accounts_idempotency ON smart_accounts(tenant_id, idempotency_key);
CREATE INDEX ix_accounts_due ON smart_accounts(state, next_check_at);
CREATE INDEX ix_accounts_tenant ON smart_accounts(tenant_id, created_at);

CREATE TABLE account_delegations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES smart_accounts(id),
  rule_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('AWAITING_OWNER','SUBMITTED','ACTIVE','REVOKING','REVOKED','FAILED')),
  onchain_ref TEXT,
  sign_request_json TEXT,
  submission_id TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
-- One on-chain rule per account; one creation key per account when the client sends one.
CREATE UNIQUE INDEX ux_delegations_onchain ON account_delegations(account_id, onchain_ref) WHERE onchain_ref IS NOT NULL;
CREATE UNIQUE INDEX ux_delegations_idempotency ON account_delegations(account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX ix_delegations_due ON account_delegations(state, next_check_at);
CREATE INDEX ix_delegations_account ON account_delegations(account_id, created_at);

-- Events of an account and of its delegations. Insert-only: the triggers below refuse UPDATE and DELETE.
CREATE TABLE account_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES smart_accounts(id),
  delegation_id TEXT REFERENCES account_delegations(id),
  from_state TEXT,
  to_state TEXT NOT NULL,
  note TEXT NOT NULL,
  data_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX ix_account_events_account ON account_events(account_id, seq);
CREATE TRIGGER trg_account_events_no_update BEFORE UPDATE ON account_events
BEGIN SELECT RAISE(ABORT, 'account_events is insert-only'); END;
CREATE TRIGGER trg_account_events_no_delete BEFORE DELETE ON account_events
BEGIN SELECT RAISE(ABORT, 'account_events is insert-only'); END;

-- An account never changes tenant, network, address or external reference.
CREATE TRIGGER trg_accounts_identity BEFORE UPDATE ON smart_accounts
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.network IS NOT OLD.network
  OR lower(NEW.address) IS NOT lower(OLD.address) OR NEW.external_ref IS NOT OLD.external_ref
BEGIN SELECT RAISE(ABORT, 'smart_accounts identity is immutable'); END;

-- Quotes and payments get their tenant. The default gives every existing row to the legacy tenant without
-- rewriting it. A column added with a non-NULL default cannot carry a REFERENCES clause, so the triggers
-- stand in for the foreign key and make the tenant immutable.
ALTER TABLE route_quotes ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_legacy';
ALTER TABLE crosschain_payments ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_legacy';
CREATE INDEX ix_quotes_tenant ON route_quotes(tenant_id, created_at);
CREATE INDEX ix_payments_tenant ON crosschain_payments(tenant_id, created_at);

CREATE TRIGGER trg_quotes_tenant_insert BEFORE INSERT ON route_quotes
WHEN NOT EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id)
BEGIN SELECT RAISE(ABORT, 'unknown tenant'); END;
CREATE TRIGGER trg_quotes_tenant_immutable BEFORE UPDATE OF tenant_id ON route_quotes
WHEN NEW.tenant_id IS NOT OLD.tenant_id
BEGIN SELECT RAISE(ABORT, 'tenant_id is immutable'); END;
CREATE TRIGGER trg_payments_tenant_insert BEFORE INSERT ON crosschain_payments
WHEN NOT EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id)
BEGIN SELECT RAISE(ABORT, 'unknown tenant'); END;
CREATE TRIGGER trg_payments_tenant_immutable BEFORE UPDATE OF tenant_id ON crosschain_payments
WHEN NEW.tenant_id IS NOT OLD.tenant_id
BEGIN SELECT RAISE(ABORT, 'tenant_id is immutable'); END;
`,
  },
  {
    // QR collections: the gateway over Banco Económico, Red Enlace ATC (QR Simple, QR MLD) and the mock.
    id: 6,
    sql: `
CREATE TABLE qr_collections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  reference TEXT,
  provider TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  description TEXT NOT NULL,
  single_use INTEGER NOT NULL,
  modify_amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  status_message TEXT,
  expires_at TEXT NOT NULL,
  image_base64 TEXT NOT NULL,
  attempts_json TEXT NOT NULL,
  paid_amount_cents INTEGER,
  paid_at TEXT,
  payer_name TEXT,
  payer_bank TEXT,
  payer_account TEXT,
  bank_reference TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  checked_at TEXT,
  UNIQUE (provider, provider_ref)
);
CREATE UNIQUE INDEX ux_qr_collections_reference ON qr_collections(tenant_id, reference) WHERE reference IS NOT NULL;
CREATE INDEX ix_qr_collections_due ON qr_collections(status, checked_at);
`,
  },
  {
    // N-14: the sponsored-operation quota is reserved per payment right before the Relayer sends the burn.
    // The ordinal is provisional: coordinate with N-09 (also touches this file) before merging. Rollback: DROP TABLE sponsored_holds
    // (the counters in tenant_usage keep whatever the holds had counted; they reset with the UTC day).
    id: 7,
    sql: `
CREATE TABLE sponsored_holds (
  payment_id TEXT PRIMARY KEY REFERENCES crosschain_payments(id),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  day TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('HELD','CONSUMED','RELEASED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_sponsored_holds_tenant_day ON sponsored_holds(tenant_id, day, state);
`,
  },
  {
    id: 8,
    sql: `
ALTER TABLE tenant_api_keys ADD COLUMN environment TEXT NOT NULL DEFAULT 'testnet' CHECK(environment IN ('testnet','mainnet'));
ALTER TABLE tenant_api_keys ADD COLUMN expires_at TEXT;
ALTER TABLE tenant_api_keys ADD COLUMN last_used_at TEXT;
CREATE TABLE tenant_key_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT NOT NULL REFERENCES tenant_api_keys(id),
  kind TEXT NOT NULL CHECK(kind IN ('issued','revoked','rotated')),
  at TEXT NOT NULL
);
CREATE TRIGGER trg_key_events_no_update BEFORE UPDATE ON tenant_key_events
BEGIN SELECT RAISE(ABORT, 'tenant_key_events is insert-only'); END;
CREATE TRIGGER trg_key_events_no_delete BEFORE DELETE ON tenant_key_events
BEGIN SELECT RAISE(ABORT, 'tenant_key_events is insert-only'); END;
`,
  },
  {
    // 9: 6 is qr_collections, 7 sponsored_holds (N-14) and 8 the tenant credentials. Two migrations with one id would
    // leave the second one never applied on a database that ran the first; the runner applies whatever id is missing.
    // The pending events a receiver lost to MONITOR_PENDING_MAX_DAYS, until it is told (JSON SinkGap).
    id: 9,
    sql: `
ALTER TABLE monitor_sinks ADD COLUMN gap_json TEXT;
`,
  },
  {
    // Base58 is case-sensitive. Keep the existing EVM identity rule, without folding future Solana accounts.
    id: 10,
    sql: `
DROP INDEX ux_accounts_address;
CREATE UNIQUE INDEX ux_accounts_address ON smart_accounts(
  network, CASE WHEN network LIKE 'eip155:%' THEN lower(address) ELSE address END
);
DROP TRIGGER trg_accounts_identity;
CREATE TRIGGER trg_accounts_identity BEFORE UPDATE ON smart_accounts
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.network IS NOT OLD.network
  OR NEW.external_ref IS NOT OLD.external_ref
  OR (CASE WHEN OLD.network LIKE 'eip155:%' THEN lower(NEW.address) IS NOT lower(OLD.address)
           ELSE NEW.address IS NOT OLD.address END)
BEGIN SELECT RAISE(ABORT, 'smart_accounts identity is immutable'); END;
`,
  },
  {
    id: 11,
    sql: `
CREATE TABLE solana_issuances (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  external_ref TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  create_key TEXT NOT NULL UNIQUE,
  input_json TEXT NOT NULL,
  prepared_json TEXT NOT NULL,
  evidence_json TEXT,
  UNIQUE(tenant_id, external_ref),
  UNIQUE(tenant_id, idempotency_key)
);
`,
  },
  {
    id: 12,
    sql: `
CREATE TABLE vault_payments (
  id TEXT PRIMARY KEY, namespace TEXT NOT NULL UNIQUE,
  tenant TEXT NOT NULL, environment TEXT NOT NULL, external_ref TEXT NOT NULL,
  network TEXT NOT NULL, vault TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
  revision INTEGER NOT NULL, capacity_revision INTEGER NOT NULL,
  UNIQUE(tenant,environment,external_ref)
);
CREATE TABLE vault_work (
  id TEXT PRIMARY KEY REFERENCES vault_payments(id), from_block TEXT NOT NULL,
  next_check_at TEXT NOT NULL, lease_until TEXT, lease_token TEXT
);
CREATE INDEX ix_vault_work_due ON vault_work(next_check_at,lease_until);
CREATE TABLE vault_payment_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, payment_id TEXT NOT NULL REFERENCES vault_payments(id), body TEXT NOT NULL
);
CREATE TRIGGER vault_events_immutable_update BEFORE UPDATE ON vault_payment_events
BEGIN SELECT RAISE(ABORT,'vault events are append-only'); END;
CREATE TRIGGER vault_events_immutable_delete BEFORE DELETE ON vault_payment_events
BEGIN SELECT RAISE(ABORT,'vault events are append-only'); END;
`,
  },
  {
    // INF-01: registry only. Payment admission and reconciliation keep using their existing configuration.
    id: 13,
    sql: `
CREATE TABLE business_vaults (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  environment TEXT NOT NULL CHECK (environment IN ('testnet','mainnet')),
  network TEXT NOT NULL CHECK (
    instr(network, ':') BETWEEN 4 AND 9
    AND substr(network, 1, instr(network, ':') - 1) NOT GLOB '*[^a-z0-9-]*'
    AND length(substr(network, instr(network, ':') + 1)) BETWEEN 1 AND 32
    AND substr(network, instr(network, ':') + 1) NOT GLOB '*[^a-zA-Z0-9_-]*'
  ),
  asset_id TEXT NOT NULL CHECK (
    substr(asset_id, 1, length(network) + 1) = network || '/'
    AND instr(substr(asset_id, length(network) + 2), ':') > 1
    AND length(asset_id) > length(network) + 3
    AND (network NOT LIKE 'eip155:%' OR asset_id = lower(asset_id))
  ),
  address TEXT NOT NULL CHECK (length(trim(address)) > 0),
  version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version > 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','RETIRED')),
  relayer_id TEXT,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  CHECK ((status = 'ACTIVE' AND retired_at IS NULL)
    OR (status = 'RETIRED' AND retired_at IS NOT NULL AND retired_at >= created_at))
);
CREATE UNIQUE INDEX ux_business_vaults_active
  ON business_vaults(tenant_id, environment, network, asset_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX ux_business_vaults_version
  ON business_vaults(tenant_id, environment, network, asset_id, version);
CREATE INDEX ix_business_vaults_address ON business_vaults(
  network, CASE WHEN network LIKE 'eip155:%' THEN lower(address) ELSE address END
);

-- Ownership covers every environment, asset and retired version. EVM folds case; base58 does not.
CREATE TRIGGER trg_business_vaults_owner BEFORE INSERT ON business_vaults
WHEN EXISTS (
  SELECT 1 FROM business_vaults v WHERE v.network = NEW.network AND v.tenant_id <> NEW.tenant_id
    AND (CASE WHEN NEW.network LIKE 'eip155:%' THEN lower(v.address) = lower(NEW.address)
              ELSE v.address = NEW.address END)
)
BEGIN SELECT RAISE(ABORT, 'business_vaults address belongs to another tenant'); END;

-- Guard before conflict resolution too: INSERT OR REPLACE must never erase an old version.
CREATE TRIGGER trg_business_vaults_preserve BEFORE INSERT ON business_vaults
BEGIN
  SELECT RAISE(ABORT, 'business_vaults id already exists')
    WHERE EXISTS (SELECT 1 FROM business_vaults WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'business_vaults version already exists') WHERE EXISTS (
    SELECT 1 FROM business_vaults WHERE tenant_id = NEW.tenant_id AND environment = NEW.environment
      AND network = NEW.network AND asset_id = NEW.asset_id AND version = NEW.version
  );
  SELECT RAISE(ABORT, 'business_vaults already has an active vault') WHERE NEW.status = 'ACTIVE' AND EXISTS (
    SELECT 1 FROM business_vaults WHERE tenant_id = NEW.tenant_id AND environment = NEW.environment
      AND network = NEW.network AND asset_id = NEW.asset_id AND status = 'ACTIVE'
  );
END;

CREATE TRIGGER trg_business_vaults_identity BEFORE UPDATE ON business_vaults
WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.environment IS NOT OLD.environment
  OR NEW.network IS NOT OLD.network OR NEW.asset_id IS NOT OLD.asset_id OR NEW.address IS NOT OLD.address
  OR NEW.version IS NOT OLD.version OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'business_vaults identity is immutable'); END;
CREATE TRIGGER trg_business_vaults_status BEFORE UPDATE ON business_vaults
WHEN (NEW.status IS NOT OLD.status AND NOT (OLD.status = 'ACTIVE' AND NEW.status = 'RETIRED'))
  OR (NEW.retired_at IS NOT OLD.retired_at
      AND NOT (OLD.status = 'ACTIVE' AND NEW.status = 'RETIRED' AND NEW.retired_at IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'business_vaults may only retire an active vault'); END;
CREATE TRIGGER trg_business_vaults_no_delete BEFORE DELETE ON business_vaults
BEGIN SELECT RAISE(ABORT, 'business_vaults must be retired, not deleted'); END;

-- BEGIN INF-01 BACKFILL (safe to repeat independently of schema creation).
-- Historical rows do not store asset/environment. Infer only the three EVM USDC mappings from
-- src/config/networks.ts; this is metadata, never on-chain verification. Other networks stay untouched.
-- Latest observed address is ACTIVE; earlier addresses remain as RETIRED versions. Retirement time is
-- at least the import time and last observation (tolerates clock skew), not an on-chain retirement date.
WITH pairs AS (
  SELECT network, lower(vault) AS address, min(created_at) AS first_seen_at, max(created_at) AS last_seen_at
  FROM vault_disbursements
  WHERE network IN ('eip155:43113', 'eip155:43114', 'eip155:10143')
    AND length(vault) = 42 AND vault GLOB '0x*' AND substr(vault, 3) NOT GLOB '*[^0-9a-fA-F]*'
  GROUP BY network, lower(vault)
), mapped AS (
  SELECT *, CASE network WHEN 'eip155:43114' THEN 'mainnet' ELSE 'testnet' END AS environment,
    CASE network
      WHEN 'eip155:43113' THEN 'eip155:43113/erc20:0x5425890298aed601595a70ab815c96711a31bc65'
      WHEN 'eip155:43114' THEN 'eip155:43114/erc20:0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e'
      WHEN 'eip155:10143' THEN 'eip155:10143/erc20:0x534b2f3a21130d7a60830c2df862319e593943a3'
    END AS asset_id
  FROM pairs
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY environment, network, asset_id ORDER BY last_seen_at, address) AS version,
    count(*) OVER (PARTITION BY environment, network, asset_id) AS versions
  FROM mapped
)
INSERT INTO business_vaults
  (id, tenant_id, environment, network, asset_id, address, version, status, relayer_id, evidence_json, created_at, retired_at)
SELECT 'business_vault_legacy:' || network || ':' || address, 'tenant_legacy', environment, network, asset_id,
  address, version, CASE WHEN version = versions THEN 'ACTIVE' ELSE 'RETIRED' END, NULL,
  json_object('source', 'backfill', 'inferred', json('true'), 'verified', json('false'),
              'assetSource', 'src/config/networks.ts', 'lastSeenAt', last_seen_at),
  first_seen_at, CASE WHEN version < versions THEN max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_seen_at) ELSE NULL END
FROM ranked r
WHERE NOT EXISTS (SELECT 1 FROM business_vaults v WHERE v.network = r.network AND lower(v.address) = r.address);
`,
  },
  {
    // INF-06: durable chain index. Additive: cursors, indexed events and deposit declarations. Nothing reads it unless
    // CHAIN_INDEXER_ENABLED is on, and no existing table changes.
    id: 14,
    sql: `
CREATE TABLE chain_cursors (
  network TEXT NOT NULL,
  asset TEXT NOT NULL,
  vault TEXT NOT NULL,
  start_block INTEGER NOT NULL CHECK (start_block >= 0),
  next_block INTEGER NOT NULL CHECK (next_block >= start_block),
  last_hash TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (network, asset, vault)
);
CREATE TABLE chain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  asset TEXT NOT NULL,
  vault TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL CHECK (log_index >= 0),
  block_number INTEGER NOT NULL CHECK (block_number >= 0),
  block_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('RECHARGE','PAYOUT','WITHDRAWAL','TRANSFER_OUT','TRANSFER_OUT_UNEXPLAINED')),
  counterparty TEXT NOT NULL,
  amount TEXT NOT NULL CHECK (amount NOT GLOB '*[^0-9]*' AND length(amount) > 0),
  disbursement_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('SCAN','DECLARED')),
  indexed_at TEXT NOT NULL,
  UNIQUE (network, asset, vault, tx_hash, log_index)
);
CREATE INDEX ix_chain_events_totals ON chain_events(network, vault, asset, kind);
CREATE INDEX ix_chain_events_block ON chain_events(network, vault, asset, block_number);
CREATE INDEX ix_chain_events_disbursement ON chain_events(network, vault, asset, disbursement_id) WHERE disbursement_id IS NOT NULL;
CREATE TABLE deposit_declarations (
  id TEXT PRIMARY KEY NOT NULL,
  network TEXT NOT NULL,
  asset TEXT NOT NULL,
  vault TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  amount TEXT NOT NULL CHECK (amount NOT GLOB '*[^0-9]*' AND length(amount) > 0),
  status TEXT NOT NULL CHECK (status IN ('DECLARED','VERIFIED','REJECTED')),
  reason TEXT,
  declared_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (network, asset, vault, tx_hash)
);
`,
  },
  {
    // INF-02: a deposit declaration belongs to the tenant that made it; reading it back checks that owner. Additive:
    // declarations that already exist belong to the legacy tenant, the only one that could declare before.
    id: 15,
    sql: `
ALTER TABLE deposit_declarations ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_legacy';
CREATE INDEX ix_deposit_declarations_tenant ON deposit_declarations(tenant_id, status);
`,
  },
];
