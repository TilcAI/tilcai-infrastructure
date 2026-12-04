# Chain indexer (INF-06)

Off by default (`CHAIN_INDEXER_ENABLED=false`): nothing is indexed, the routes answer 503 and the vault service
recovers exactly as before. Migration 14 is additive (`chain_cursors`, `chain_events`, `deposit_declarations`).

## What it does
- **Durable cursor per network/asset/vault.** A window's events and the cursor move are one transaction, and the cursor
  only passes blocks that already have `minConfirmations`. A 429, a timeout, a restart or a block that is not yet final
  leave it where the data ends; the API reads the index and never scans history.
- **Batches, timeouts, backoff.** Windows are at most the network's `maxLogRange`, at most 10 per target and pass (a long
  outage is caught up over several passes), each RPC call has a timeout, and a failed target backs off 5 s doubling to 5 min.
- **Dedupe** by `network + asset + vault + txHash + logIndex`: the same log seen twice (a rescan, a rewind, a declared
  deposit that the scan later finds) is one entry.
- **Classification without double counting.** A payout is `Transfer` + `Disbursed`, a withdrawal `Transfer` + `Withdrawn`:
  only `Disbursed`/`Withdrawn` count, the matching `Transfer` is stored as `TRANSFER_OUT` and left out of the totals. A
  `Transfer` into the vault is a `RECHARGE`. An outgoing `Transfer` that nothing explains is `TRANSFER_OUT_UNEXPLAINED`:
  visible in the ledger, never summed.
- **Reorganisations.** Each pass checks that the block behind the cursor is still the one it saw; if not, it rewinds
  128 blocks, deletes what it had indexed from there (declared deposits go back to `DECLARED`) and reads it again.
- **Deposits by hash are evidence, not credit.** `POST /v1/vault/deposits` records the claim; it counts only when the
  receipt succeeded, the token is the vault's asset, the destination is the vault, one transfer matches the declared
  amount and the block is final and canonical. Otherwise it stays `DECLARED` (not mined / not final yet) or becomes
  `REJECTED` (`REVERTED`, `NO_TRANSFER_TO_VAULT`, `AMOUNT_MISMATCH`). Credit and `VERIFIED` are written together.
- **Recovery beyond the node's 24 000-block window.** `VaultDisbursementService.recover` asks the index first for the
  `Disbursed` event of the obligation; whatever it names must still match the receipt, so the reservation stays
  uncertain until the evidence agrees. A miss falls back to the bounded node search as before.

## Routes (operator only, like the rest of `/v1/vault`)
`POST /v1/vault/deposits`, `GET /v1/vault/deposits/:id`, `GET /v1/vault/ledger?network&vault[&asset]` (totals and the
last events from the index; `chainAccessed: false`). INF-08 exposes this to the dashboard.

## Targets and start
Every EVM vault the runtime knows: the global per-network services and the registry's vaults (retired ones too, they may
still have work). A vault with no cursor starts at the head of the first pass, or at
`INDEXER_START_BLOCKS_JSON='{"<network>:<vaultAddress>": <block>}'` to index history; use the vault's creation block.

## Limits
- EVM only. Stellar vaults are not indexed; they keep the existing bounded search.
- An obligation older than the cursor's start block is not found in the index: it uses the bounded node search. Start
  the cursor earlier to cover it.
- Single scanner assumed (the worker). Two scanners cannot double count (unique key) but the cursor is last-writer-wins.
- A vault-to-vault transfer shows up once in each vault's ledger (a recharge for one, an unexplained outflow or a
  withdrawal for the other); a `Withdrawn` of another token is ignored.
- A 429 is treated like any failure (backoff); the window is not narrowed. Only the block just behind the cursor is
  compared for reorgs. A declaration whose transaction never becomes final stays `DECLARED`; there is no expiry.
- Nothing here was exercised against a real RPC or a fork: the tests use a scripted chain. INF-09 rehearses it.
