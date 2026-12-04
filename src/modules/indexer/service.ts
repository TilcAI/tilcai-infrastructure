import { randomUUID } from "node:crypto";
import { decodeEventLog, erc20Abi, padHex, parseAbi, toEventSelector } from "viem";
import { DomainError } from "../../shared/errors.ts";
import type { Hex } from "../../shared/hex.ts";
import type { Logger } from "../../shared/log.ts";
import type { ChainEvent, ChainLogSource, DepositDeclaration, IndexTarget, RawLog } from "./ports.ts";
import type { CursorKey, SqliteChainIndex, Totals } from "./repository.ts";

/** The token movements of TilcaiVault.sol; the vault service's own ABI only carries what it calls. */
const VAULT_EVENTS = parseAbi([
  "event Disbursed(bytes32 indexed disbursementId, address indexed to, uint256 amount)",
  "event Withdrawn(address indexed token, address indexed to, uint256 amount)",
  "event OperatorChanged(address indexed previousOperator, address indexed newOperator)",
  "event LimitsChanged(uint256 maxPerDisbursement, uint256 dailyLimit)",
]);
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const lower = <T extends string>(v: T): T => v.toLowerCase() as T;

export interface IndexerOptions {
  /** Blocks a log needs on top of it before it is indexed or a deposit is credited. At least 1. */
  minConfirmations: number;
  /** Windows read per target and pass: a long outage is caught up over several passes, never in one burst. */
  maxBatches?: number;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** How far back a reorganisation deeper than the confirmations rewinds the cursor. */
  reorgRewindBlocks?: number;
}

export interface IndexerDeps {
  repo: SqliteChainIndex;
  /** Undefined when this runtime has no RPC for the network: the target is skipped, not failed. */
  source(network: string): ChainLogSource | undefined;
  /** Widest `eth_getLogs` range the network's RPC accepts. */
  logRange(network: string): number;
  targets(): Promise<IndexTarget[]>;
  clock: { now(): Date };
  log: Logger;
  options: IndexerOptions;
}

export interface DepositInput {
  network: string;
  vault: string;
  asset?: string;
  txHash: string;
  amountAtomic: string;
}

/**
 * Durable index of what happens to a vault's token: recharges, payouts and withdrawals, by network/asset/vault.
 *
 * - The cursor moves only with the events of the window it passes, in one transaction, and only over blocks that
 *   already have `minConfirmations`. A 429, a timeout or a restart leaves it where the data ends.
 * - The API reads the index; it never scans history.
 * - A deposit declared by hash is evidence, not credit: it counts once the receipt, token, destination, amount and
 *   finality check out, and a later scan of the same log does not count it again.
 */
export class ChainIndexer {
  private readonly skipped = new Set<string>();
  constructor(private readonly d: IndexerDeps) {}

  private get o() {
    return {
      maxBatches: this.d.options.maxBatches ?? 10,
      timeoutMs: this.d.options.timeoutMs ?? 15_000,
      backoffBaseMs: this.d.options.backoffBaseMs ?? 5_000,
      backoffMaxMs: this.d.options.backoffMaxMs ?? 300_000,
      rewind: BigInt(this.d.options.reorgRewindBlocks ?? 128),
      minConf: BigInt(Math.max(1, this.d.options.minConfirmations)),
    };
  }
  private now() {
    return this.d.clock.now().toISOString();
  }
  private withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("chain source timeout")), this.o.timeoutMs);
      timer.unref();
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  /** One worker pass: every target, then the declarations still waiting for finality. Each fails on its own. */
  async processDue(): Promise<number> {
    let done = 0;
    for (const target of await this.d.targets()) {
      if ((await this.scan(target)).ok) done++;
    }
    await this.verifyPending();
    return done;
  }

  async scan(target: IndexTarget): Promise<{ ok: boolean; indexed: number; nextBlock: bigint | null }> {
    const k = keyOf(target);
    const source = this.d.source(target.network);
    if (!source) {
      if (!this.skipped.has(target.network)) {
        this.skipped.add(target.network);
        this.d.log.warn("no RPC for this network: its vaults are not indexed here", { network: target.network });
      }
      return { ok: false, indexed: 0, nextBlock: null };
    }
    const now = this.now();
    let cursor = this.d.repo.cursor(k);
    if (cursor?.retryAt && cursor.retryAt > now) return { ok: false, indexed: 0, nextBlock: cursor.nextBlock };
    try {
      const head = await this.withTimeout(source.head());
      const safe = head - (this.o.minConf - 1n);
      if (!cursor) {
        this.d.repo.createCursor(k, target.startBlock ?? head, now);
        cursor = this.d.repo.cursor(k)!;
      }
      cursor = await this.checkReorg(source, k, cursor, now);
      const window = BigInt(Math.max(1, this.d.logRange(target.network)));
      let from = cursor.nextBlock;
      let indexed = 0;
      for (let batches = 0; batches < this.o.maxBatches && from <= safe; batches++) {
        const to = from + window - 1n < safe ? from + window - 1n : safe;
        const events = await this.window(source, target, from, to);
        const hash = await this.withTimeout(source.blockHash(to));
        if (!hash) throw new Error("block hash unavailable");
        this.d.repo.commit(k, events, to + 1n, hash, this.now());
        indexed += events.length;
        from = to + 1n;
      }
      return { ok: true, indexed, nextBlock: from };
    } catch (e) {
      this.backoff(k, cursor, e);
      return { ok: false, indexed: 0, nextBlock: cursor?.nextBlock ?? null };
    }
  }

  private backoff(k: CursorKey, cursor: { failures: number } | null, e: unknown) {
    const failures = (cursor?.failures ?? 0) + 1;
    const wait = Math.min(this.o.backoffMaxMs, this.o.backoffBaseMs * 2 ** Math.min(failures - 1, 16));
    // Never log the raw error: an RPC URL with a key can ride inside it.
    this.d.log.warn("chain index pass failed; backing off", { network: k.network, vault: k.vault, failures, waitMs: wait, error: e instanceof Error ? e.message.slice(0, 80) : "unknown" });
    if (cursor) this.d.repo.fail(k, failures, new Date(this.d.clock.now().getTime() + wait).toISOString(), this.now());
  }

  /** The block just behind the cursor must still be the one we saw; if not, the chain moved deeper than the confirmations. */
  private async checkReorg(source: ChainLogSource, k: CursorKey, cursor: NonNullable<ReturnType<SqliteChainIndex["cursor"]>>, now: string) {
    if (!cursor.lastHash || cursor.nextBlock <= cursor.startBlock) return cursor;
    const seen = await this.withTimeout(source.blockHash(cursor.nextBlock - 1n));
    if (!seen || seen.toLowerCase() === cursor.lastHash) return cursor;
    const back = cursor.nextBlock - this.o.rewind;
    const to = back > cursor.startBlock ? back : cursor.startBlock;
    this.d.log.warn("reorganisation deeper than the confirmations; rewinding the index", { network: k.network, vault: k.vault, fromBlock: Number(to) });
    this.d.repo.rewind(k, to, now);
    return this.d.repo.cursor(k)!;
  }

  private async window(source: ChainLogSource, t: IndexTarget, from: bigint, to: bigint): Promise<ChainEvent[]> {
    const vault = lower(t.vault);
    const asset = lower(t.asset);
    const [vaultLogs, incoming, outgoing] = [
      await this.withTimeout(source.logs({ address: vault, from, to, topics: [] })),
      await this.withTimeout(source.logs({ address: asset, from, to, topics: [TRANSFER, null, padHex(vault, { size: 32 })] })),
      await this.withTimeout(source.logs({ address: asset, from, to, topics: [TRANSFER, padHex(vault, { size: 32 })] })),
    ];
    return classify(t.network, asset, vault, vaultLogs, incoming, outgoing, "SCAN");
  }

  /** Totals and recent events straight from the index; no chain access. */
  summary(target: IndexTarget): { totals: Totals; cursor: ReturnType<SqliteChainIndex["cursor"]>; events: ChainEvent[] } {
    const k = keyOf(target);
    return { totals: this.d.repo.totals(k), cursor: this.d.repo.cursor(k), events: this.d.repo.events(k, 50) };
  }

  /**
   * The vault of this tenant. A vault that does not exist and a vault that belongs to someone else answer the same
   * way (`NOT_FOUND`), so the response never tells a caller which vaults other tenants have.
   */
  async target(tenantId: string, network: string, vault: string, asset?: string): Promise<IndexTarget> {
    const found = (await this.d.targets()).find(
      (t) => t.tenantId === tenantId && t.network === network && lower(t.vault) === lower(vault) && (!asset || lower(t.asset) === lower(asset)),
    );
    if (!found) throw new DomainError("NOT_FOUND");
    return found;
  }

  /**
   * Records the claim "this transaction recharged this vault". It credits nothing by itself: the credit is the
   * verified Transfer log, inserted with the same key the scan uses, so seeing it twice never counts it twice.
   */
  async declareDeposit(tenantId: string, input: DepositInput): Promise<DepositDeclaration> {
    if (!TX_HASH.test(input.txHash)) throw new DomainError("INVALID_INPUT", "txHash must be 32 bytes");
    if (!ADDRESS.test(input.vault)) throw new DomainError("INVALID_INPUT", "vault must be an address");
    if (!/^[1-9][0-9]{0,77}$/.test(input.amountAtomic)) throw new DomainError("INVALID_INPUT", "amountAtomic must be a positive integer");
    const t = await this.target(tenantId, input.network, input.vault, input.asset);
    const k = keyOf(t);
    const amount = BigInt(input.amountAtomic);
    const existing = this.d.repo.declaration(k, input.txHash as Hex);
    if (existing) {
      if (existing.amount !== amount) throw new DomainError("IDEMPOTENCY_CONFLICT", "that transaction was declared with another amount");
      return existing.status === "DECLARED" ? this.verify(existing) : existing;
    }
    const declaration: DepositDeclaration = {
      id: `dep_${randomUUID()}`, tenantId, network: t.network, asset: lower(t.asset), vault: lower(t.vault), txHash: lower(input.txHash as Hex),
      amount, status: "DECLARED", reason: null, declaredAt: this.now(), resolvedAt: null,
    };
    this.d.repo.insertDeclaration(declaration);
    return this.verify(declaration);
  }

  getDeclaration(tenantId: string, id: string): DepositDeclaration {
    const d = this.d.repo.declarationById(id);
    if (!d || d.tenantId !== tenantId) throw new DomainError("NOT_FOUND");
    return d;
  }

  async verifyPending(): Promise<void> {
    for (const d of this.d.repo.pendingDeclarations()) {
      try {
        await this.verify(d);
      } catch {
        this.d.log.warn("deposit verification failed; will retry", { declaration: d.id });
      }
    }
  }

  /** Terminal only once the receipt is final and canonical; until then it stays DECLARED and credits nothing. */
  private async verify(d: DepositDeclaration): Promise<DepositDeclaration> {
    const source = this.d.source(d.network);
    if (!source) return d;
    const receipt = await this.withTimeout(source.receipt(d.txHash));
    if (!receipt) return d;
    const head = await this.withTimeout(source.head());
    if (head - receipt.blockNumber + 1n < this.o.minConf) return d;
    const canonical = await this.withTimeout(source.blockHash(receipt.blockNumber));
    if (!canonical || lower(canonical) !== lower(receipt.blockHash)) return d;
    const done = (status: "VERIFIED" | "REJECTED", reason: string | null, events: ChainEvent[] = []) => {
      this.d.repo.resolve(d.id, status, reason, this.now(), events);
      return this.d.repo.declarationById(d.id)!;
    };
    if (receipt.status !== "success") return done("REJECTED", "REVERTED");
    const events = classify(d.network, d.asset, d.vault, [], receipt.logs.filter((l) => matchesTransferTo(l, d.asset, d.vault)), [], "DECLARED");
    const credits = events.filter((e) => e.kind === "RECHARGE");
    if (credits.length === 0) return done("REJECTED", "NO_TRANSFER_TO_VAULT");
    if (!credits.some((e) => e.amount === d.amount)) return done("REJECTED", "AMOUNT_MISMATCH");
    return done("VERIFIED", null, credits);
  }
}

const keyOf = (t: IndexTarget): CursorKey => ({ network: t.network, asset: lower(t.asset), vault: lower(t.vault) });

function matchesTransferTo(l: RawLog, asset: string, vault: string): boolean {
  return lower(l.address) === lower(asset) && l.topics[0] === TRANSFER && l.topics.length === 3 && lower(l.topics[2]!) === lower(padHex(vault as Hex, { size: 32 }));
}

/**
 * Turns the raw logs of one window into events. A payout moves tokens with a Transfer AND a Disbursed; a withdrawal
 * with a Transfer AND a Withdrawn. Only Disbursed/Withdrawn are counted, the matching Transfer is linked and left
 * out of the totals, so one fact is never two entries. Only a Transfer into the vault is a recharge.
 */
export function classify(network: string, asset: Hex, vault: Hex, vaultLogs: RawLog[], incoming: RawLog[], outgoing: RawLog[], source: "SCAN" | "DECLARED"): ChainEvent[] {
  const base = (l: RawLog) => ({ network, asset, vault, txHash: l.txHash, logIndex: l.logIndex, blockNumber: l.blockNumber, blockHash: l.blockHash, source });
  const events: ChainEvent[] = [];
  const explained: { txHash: Hex; to: string; amount: bigint; used: boolean }[] = [];
  for (const l of vaultLogs) {
    if (lower(l.address) !== lower(vault)) continue;
    try {
      const ev = decodeEventLog({ abi: VAULT_EVENTS, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "Disbursed") {
        events.push({ ...base(l), kind: "PAYOUT", counterparty: ev.args.to, amount: ev.args.amount, disbursementId: ev.args.disbursementId });
        explained.push({ txHash: l.txHash, to: lower(ev.args.to), amount: ev.args.amount, used: false });
      } else if (ev.eventName === "Withdrawn" && lower(ev.args.token) === lower(asset)) {
        events.push({ ...base(l), kind: "WITHDRAWAL", counterparty: ev.args.to, amount: ev.args.amount, disbursementId: null });
        explained.push({ txHash: l.txHash, to: lower(ev.args.to), amount: ev.args.amount, used: false });
      }
    } catch {
      // OperatorChanged, LimitsChanged or an event this version does not know: not a token movement.
    }
  }
  const transfer = (l: RawLog) => {
    try {
      const ev = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      return ev.eventName === "Transfer" ? ev.args : null;
    } catch {
      return null;
    }
  };
  for (const l of incoming) {
    if (lower(l.address) !== lower(asset)) continue;
    const t = transfer(l);
    if (!t || lower(t.to) !== lower(vault) || lower(t.from) === lower(vault)) continue;
    events.push({ ...base(l), kind: "RECHARGE", counterparty: t.from, amount: t.value, disbursementId: null });
  }
  for (const l of outgoing) {
    if (lower(l.address) !== lower(asset)) continue;
    const t = transfer(l);
    if (!t || lower(t.from) !== lower(vault) || lower(t.to) === lower(vault)) continue;
    const match = explained.find((x) => !x.used && lower(x.txHash) === lower(l.txHash) && x.to === lower(t.to) && x.amount === t.value);
    if (match) match.used = true;
    events.push({ ...base(l), kind: match ? "TRANSFER_OUT" : "TRANSFER_OUT_UNEXPLAINED", counterparty: t.to, amount: t.value, disbursementId: null });
  }
  return events;
}
