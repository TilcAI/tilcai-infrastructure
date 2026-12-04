import type { DatabaseSync } from "node:sqlite";
import { tx } from "../../db/sqlite.ts";
import type { Hex } from "../../shared/hex.ts";
import type { ChainEvent, ChainEventKind, Cursor, DepositDeclaration, DepositStatus, DisbursedIndex } from "./ports.ts";

export interface CursorKey {
  network: string;
  asset: Hex;
  vault: Hex;
}

export interface Totals {
  recharged: bigint;
  disbursed: bigint;
  withdrawn: bigint;
  /** Outgoing transfers no Disbursed/Withdrawn explains: never counted, shown so someone looks at them. */
  unexplainedOut: bigint;
}

type EventRow = Record<string, string | number | null>;
type DeclRow = Record<string, string | null>;

const lower = <T extends string>(v: T): T => v.toLowerCase() as T;

/** Block numbers are stored as INTEGER: far below 2^53 on every supported chain. */
export class SqliteChainIndex implements DisbursedIndex {
  constructor(private readonly db: DatabaseSync) {}

  cursor(k: CursorKey): Cursor | null {
    const r = this.db
      .prepare("SELECT start_block,next_block,last_hash,failures,retry_at FROM chain_cursors WHERE network=? AND asset=? AND vault=?")
      .get(k.network, lower(k.asset), lower(k.vault)) as { start_block: number; next_block: number; last_hash: string | null; failures: number; retry_at: string | null } | undefined;
    return r ? { startBlock: BigInt(r.start_block), nextBlock: BigInt(r.next_block), lastHash: r.last_hash as Hex | null, failures: r.failures, retryAt: r.retry_at } : null;
  }

  createCursor(k: CursorKey, start: bigint, now: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO chain_cursors(network,asset,vault,start_block,next_block,updated_at) VALUES(?,?,?,?,?,?)")
      .run(k.network, lower(k.asset), lower(k.vault), Number(start), Number(start), now);
  }

  /** The events of a window and the cursor move are one transaction: the cursor never passes data it does not hold. */
  commit(k: CursorKey, events: ChainEvent[], nextBlock: bigint, lastHash: Hex, now: string): void {
    tx(this.db, () => {
      this.insertEvents(events, now);
      this.db
        .prepare("UPDATE chain_cursors SET next_block=?,last_hash=?,failures=0,retry_at=NULL,updated_at=? WHERE network=? AND asset=? AND vault=?")
        .run(Number(nextBlock), lastHash.toLowerCase(), now, k.network, lower(k.asset), lower(k.vault));
    });
  }

  fail(k: CursorKey, failures: number, retryAt: string, now: string): void {
    this.db
      .prepare("UPDATE chain_cursors SET failures=?,retry_at=?,updated_at=? WHERE network=? AND asset=? AND vault=?")
      .run(failures, retryAt, now, k.network, lower(k.asset), lower(k.vault));
  }

  /** A reorganisation deeper than the confirmations: forget what was indexed from `toBlock` on and read it again. */
  rewind(k: CursorKey, toBlock: bigint, now: string): void {
    tx(this.db, () => {
      const gone = this.db
        .prepare("SELECT DISTINCT tx_hash FROM chain_events WHERE network=? AND asset=? AND vault=? AND block_number>=?")
        .all(k.network, lower(k.asset), lower(k.vault), Number(toBlock)) as { tx_hash: string }[];
      this.db
        .prepare("DELETE FROM chain_events WHERE network=? AND asset=? AND vault=? AND block_number>=?")
        .run(k.network, lower(k.asset), lower(k.vault), Number(toBlock));
      // A declaration whose evidence disappeared is a declaration again, to be verified against the new chain.
      for (const g of gone) {
        this.db
          .prepare("UPDATE deposit_declarations SET status='DECLARED',reason=NULL,resolved_at=NULL WHERE network=? AND asset=? AND vault=? AND tx_hash=? AND status='VERIFIED'")
          .run(k.network, lower(k.asset), lower(k.vault), g.tx_hash);
      }
      this.db
        .prepare("UPDATE chain_cursors SET next_block=max(start_block,?),last_hash=NULL,updated_at=? WHERE network=? AND asset=? AND vault=?")
        .run(Number(toBlock), now, k.network, lower(k.asset), lower(k.vault));
    });
  }

  /** Idempotent by network+asset+vault+txHash+logIndex: the same fact seen again is not a second credit. */
  insertEvents(events: ChainEvent[], now: string): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO chain_events(network,asset,vault,tx_hash,log_index,block_number,block_hash,kind,counterparty,amount,disbursement_id,source,indexed_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    let n = 0;
    for (const e of events) {
      const r = stmt.run(e.network, lower(e.asset), lower(e.vault), lower(e.txHash), e.logIndex, Number(e.blockNumber), lower(e.blockHash), e.kind, lower(e.counterparty), e.amount.toString(), e.disbursementId ? lower(e.disbursementId) : null, e.source, now);
      n += Number(r.changes);
    }
    return n;
  }

  totals(k: CursorKey): Totals {
    const rows = this.db
      .prepare("SELECT kind,amount FROM chain_events WHERE network=? AND asset=? AND vault=?")
      .all(k.network, lower(k.asset), lower(k.vault)) as { kind: ChainEventKind; amount: string }[];
    const t: Totals = { recharged: 0n, disbursed: 0n, withdrawn: 0n, unexplainedOut: 0n };
    for (const r of rows) {
      const a = BigInt(r.amount);
      if (r.kind === "RECHARGE") t.recharged += a;
      else if (r.kind === "PAYOUT") t.disbursed += a;
      else if (r.kind === "WITHDRAWAL") t.withdrawn += a;
      else if (r.kind === "TRANSFER_OUT_UNEXPLAINED") t.unexplainedOut += a;
    }
    return t;
  }

  events(k: CursorKey, limit = 100): ChainEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM chain_events WHERE network=? AND asset=? AND vault=? ORDER BY block_number DESC, log_index DESC LIMIT ?")
      .all(k.network, lower(k.asset), lower(k.vault), Math.min(Math.max(limit, 1), 500)) as EventRow[];
    return rows.map(toEvent);
  }

  findDisbursed(q: { network: string; vault: string; asset: string; disbursementId: Hex }) {
    const r = this.db
      .prepare("SELECT tx_hash,block_number,counterparty,amount FROM chain_events WHERE network=? AND asset=? AND vault=? AND kind='PAYOUT' AND disbursement_id=? ORDER BY block_number LIMIT 1")
      .get(q.network, q.asset.toLowerCase(), q.vault.toLowerCase(), q.disbursementId.toLowerCase()) as { tx_hash: string; block_number: number; counterparty: string; amount: string } | undefined;
    return r ? { txHash: r.tx_hash as Hex, blockNumber: BigInt(r.block_number), to: r.counterparty as Hex, amount: BigInt(r.amount) } : null;
  }

  declaration(k: CursorKey, txHash: Hex): DepositDeclaration | null {
    const r = this.db
      .prepare("SELECT * FROM deposit_declarations WHERE network=? AND asset=? AND vault=? AND tx_hash=?")
      .get(k.network, lower(k.asset), lower(k.vault), lower(txHash)) as DeclRow | undefined;
    return r ? toDeclaration(r) : null;
  }

  declarationById(id: string): DepositDeclaration | null {
    const r = this.db.prepare("SELECT * FROM deposit_declarations WHERE id=?").get(id) as DeclRow | undefined;
    return r ? toDeclaration(r) : null;
  }

  insertDeclaration(d: DepositDeclaration): void {
    this.db
      .prepare("INSERT INTO deposit_declarations(id,tenant_id,network,asset,vault,tx_hash,amount,status,reason,declared_at,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(d.id, d.tenantId, d.network, lower(d.asset), lower(d.vault), lower(d.txHash), d.amount.toString(), d.status, d.reason, d.declaredAt, d.resolvedAt);
  }

  /** Verified evidence and its events land together: no VERIFIED declaration without the credit, no credit without it. */
  resolve(id: string, status: DepositStatus, reason: string | null, now: string, events: ChainEvent[] = []): void {
    tx(this.db, () => {
      this.insertEvents(events, now);
      this.db
        .prepare("UPDATE deposit_declarations SET status=?,reason=?,resolved_at=? WHERE id=? AND status='DECLARED'")
        .run(status, reason, status === "DECLARED" ? null : now, id);
    });
  }

  pendingDeclarations(limit = 50): DepositDeclaration[] {
    return (this.db.prepare("SELECT * FROM deposit_declarations WHERE status='DECLARED' ORDER BY declared_at LIMIT ?").all(limit) as DeclRow[]).map(toDeclaration);
  }
}

function toEvent(r: EventRow): ChainEvent {
  return {
    network: r.network as string, asset: r.asset as Hex, vault: r.vault as Hex, txHash: r.tx_hash as Hex, logIndex: r.log_index as number,
    blockNumber: BigInt(r.block_number as number), blockHash: r.block_hash as Hex, kind: r.kind as ChainEventKind, counterparty: r.counterparty as Hex,
    amount: BigInt(r.amount as string), disbursementId: (r.disbursement_id as Hex | null) ?? null, source: r.source as "SCAN" | "DECLARED",
  };
}

function toDeclaration(r: DeclRow): DepositDeclaration {
  return {
    id: r.id!, tenantId: r.tenant_id!, network: r.network!, asset: r.asset as Hex, vault: r.vault as Hex, txHash: r.tx_hash as Hex, amount: BigInt(r.amount!),
    status: r.status as DepositStatus, reason: r.reason ?? null, declaredAt: r.declared_at!, resolvedAt: r.resolved_at ?? null,
  };
}
