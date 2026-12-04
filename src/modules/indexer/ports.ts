import type { Hex } from "../../shared/hex.ts";

/** A log as the node returns it. `blockHash` is what lets the indexer notice a reorganisation. */
export interface RawLog {
  blockNumber: bigint;
  blockHash: Hex;
  txHash: Hex;
  logIndex: number;
  address: Hex;
  topics: Hex[];
  data: Hex;
}

export interface LogQuery {
  address: Hex;
  from: bigint;
  to: bigint;
  /** Position i filters topic i; `null` leaves it open. */
  topics: (Hex | null)[];
}

export interface TxReceipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  blockHash: Hex;
  logs: RawLog[];
}

/** What the indexer needs from a chain. The EVM adapter is viem; tests use a scripted chain. */
export interface ChainLogSource {
  head(): Promise<bigint>;
  /** Null when the node does not know that block (yet). */
  blockHash(block: bigint): Promise<Hex | null>;
  /** One range, at most the network's `maxLogRange` wide. Throws on a rate limit or a timeout: nothing partial. */
  logs(query: LogQuery): Promise<RawLog[]>;
  /** Null while the transaction is not mined. */
  receipt(txHash: Hex): Promise<TxReceipt | null>;
}

/** One vault of one network, whose token movements are indexed. Addresses are lower-case. */
export interface IndexTarget {
  /** Who owns this vault: only that tenant reads its ledger or declares deposits into it. */
  tenantId: string;
  network: string;
  asset: Hex;
  vault: Hex;
  /** First block to index when there is no cursor yet; absent = the head at the first pass. */
  startBlock?: bigint;
}

export type ChainEventKind = "RECHARGE" | "PAYOUT" | "WITHDRAWAL" | "TRANSFER_OUT" | "TRANSFER_OUT_UNEXPLAINED";

export interface ChainEvent {
  network: string;
  asset: Hex;
  vault: Hex;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
  kind: ChainEventKind;
  counterparty: Hex;
  amount: bigint;
  disbursementId: Hex | null;
  source: "SCAN" | "DECLARED";
}

export interface Cursor {
  startBlock: bigint;
  nextBlock: bigint;
  lastHash: Hex | null;
  failures: number;
  retryAt: string | null;
}

export type DepositStatus = "DECLARED" | "VERIFIED" | "REJECTED";

export interface DepositDeclaration {
  id: string;
  tenantId: string;
  network: string;
  asset: Hex;
  vault: Hex;
  txHash: Hex;
  amount: bigint;
  status: DepositStatus;
  reason: string | null;
  declaredAt: string;
  resolvedAt: string | null;
}

/** What the vault service reads to recover a payout the node's window no longer shows. */
export interface DisbursedIndex {
  findDisbursed(q: { network: string; vault: string; asset: string; disbursementId: Hex }): {
    txHash: Hex;
    blockNumber: bigint;
    to: Hex;
    amount: bigint;
  } | null;
}
