import { encodeAbiParameters, padHex, toEventSelector } from "viem";
import type { ChainLogSource, LogQuery, RawLog, TxReceipt } from "../../src/modules/indexer/ports.ts";
import type { Hex } from "../../src/shared/hex.ts";

export const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
const DISBURSED = toEventSelector("Disbursed(bytes32,address,uint256)");
const WITHDRAWN = toEventSelector("Withdrawn(address,address,uint256)");
const pad = (a: string) => padHex(a as Hex, { size: 32 });
const amountData = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);
const lc = (a: string) => a.toLowerCase();

/** A chain scripted by the test: logs by block, a head, block hashes that change on a reorganisation, and failures on demand. */
export class FakeChain implements ChainLogSource {
  headBlock = 1000n;
  /** Widest range `logs` accepts, as a public RPC would. Wider = an error, like a real node. */
  maxRange = 100n;
  logCalls: LogQuery[] = [];
  /** 1-based number of the `logs`/`head` call that fails once with a rate-limit error. */
  failOnLogCall: number | null = null;
  failHead = false;
  private calls = 0;
  private all: RawLog[] = [];
  private txs = new Map<string, { status: "success" | "reverted"; block: bigint }>();
  private forkFrom = Number.MAX_SAFE_INTEGER;
  private forkId = 0;
  private txCounter = 0;

  hashOf(block: bigint): Hex {
    const fork = block >= BigInt(this.forkFrom) ? this.forkId : 0;
    return `0x${fork.toString(16).padStart(2, "0")}${block.toString(16).padStart(62, "0")}`;
  }
  newTx(): Hex {
    return `0x${(++this.txCounter).toString(16).padStart(64, "0")}`;
  }
  private push(block: bigint, tx: Hex, address: string, topics: Hex[], data: Hex): RawLog {
    const logIndex = this.all.filter((l) => l.blockNumber === block).length;
    const log: RawLog = { blockNumber: block, blockHash: this.hashOf(block), txHash: tx, logIndex, address: address as Hex, topics, data };
    this.all.push(log);
    if (!this.txs.has(tx)) this.txs.set(tx, { status: "success", block });
    return log;
  }
  transfer(block: bigint, token: string, from: string, to: string, amount: bigint, tx: Hex = this.newTx()): Hex {
    this.push(block, tx, token, [TRANSFER_TOPIC, pad(from), pad(to)], amountData(amount));
    return tx;
  }
  disbursed(block: bigint, vault: string, token: string, id: Hex, to: string, amount: bigint, tx: Hex = this.newTx()): Hex {
    this.push(block, tx, vault, [DISBURSED, id, pad(to)], amountData(amount));
    this.transfer(block, token, vault, to, amount, tx);
    return tx;
  }
  withdrawn(block: bigint, vault: string, token: string, to: string, amount: bigint, tx: Hex = this.newTx()): Hex {
    this.push(block, tx, vault, [WITHDRAWN, pad(token), pad(to)], amountData(amount));
    this.transfer(block, token, vault, to, amount, tx);
    return tx;
  }
  revert(tx: Hex) {
    this.txs.get(tx)!.status = "reverted";
  }
  /** Blocks from `from` on are replaced: their logs vanish and their hashes change. The test re-adds what the new fork holds. */
  reorg(from: bigint) {
    this.forkFrom = Number(from);
    this.forkId++;
    const gone = new Set(this.all.filter((l) => l.blockNumber >= from).map((l) => l.txHash));
    this.all = this.all.filter((l) => l.blockNumber < from);
    for (const tx of gone) this.txs.delete(tx);
  }

  async head() {
    if (this.failHead) throw new Error("429 Too Many Requests");
    return this.headBlock;
  }
  async blockHash(block: bigint) {
    return block <= this.headBlock ? this.hashOf(block) : null;
  }
  async logs(q: LogQuery) {
    this.calls++;
    this.logCalls.push(q);
    if (this.failOnLogCall === this.calls) {
      this.failOnLogCall = null;
      throw new Error("429 Too Many Requests");
    }
    if (q.to - q.from + 1n > this.maxRange) throw new Error("query exceeds max block range");
    return this.all.filter(
      (l) =>
        lc(l.address) === lc(q.address) &&
        l.blockNumber >= q.from &&
        l.blockNumber <= q.to &&
        q.topics.every((t, i) => t === null || (l.topics[i] !== undefined && lc(l.topics[i]!) === lc(t))),
    );
  }
  async receipt(tx: Hex): Promise<TxReceipt | null> {
    const t = this.txs.get(tx);
    if (!t) return null;
    return { status: t.status, blockNumber: t.block, blockHash: this.hashOf(t.block), logs: this.all.filter((l) => l.txHash === tx) };
  }
}
