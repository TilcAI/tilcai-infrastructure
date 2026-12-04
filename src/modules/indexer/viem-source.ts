import { createPublicClient, http, type PublicClient } from "viem";
import type { EvmNetwork } from "../../config/networks.ts";
import type { Hex } from "../../shared/hex.ts";
import { viemChain } from "../crosschain/adapters/evm.ts";
import type { ChainLogSource, LogQuery, RawLog, TxReceipt } from "./ports.ts";

interface RpcLog {
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: Hex;
  address: Hex;
  topics: Hex[];
  data: Hex;
}

const toRaw = (l: RpcLog): RawLog => ({
  blockNumber: BigInt(l.blockNumber),
  blockHash: l.blockHash,
  txHash: l.transactionHash,
  logIndex: Number(BigInt(l.logIndex)),
  address: l.address,
  topics: l.topics,
  data: l.data,
});

/** EVM log source over viem. One request per range; a rate limit (429) or a timeout surfaces as an error, never as an empty list. */
export class ViemLogSource implements ChainLogSource {
  private readonly pub: PublicClient;

  constructor(net: EvmNetwork) {
    this.pub = createPublicClient({ chain: viemChain(net), transport: http(net.rpc, { retryCount: 0 }) }) as PublicClient;
  }

  head(): Promise<bigint> {
    return this.pub.getBlockNumber();
  }

  async blockHash(block: bigint): Promise<Hex | null> {
    try {
      return (await this.pub.getBlock({ blockNumber: block })).hash;
    } catch (e) {
      if (e instanceof Error && e.name === "BlockNotFoundError") return null;
      throw e;
    }
  }

  async logs(q: LogQuery): Promise<RawLog[]> {
    const params = { address: q.address, fromBlock: `0x${q.from.toString(16)}`, toBlock: `0x${q.to.toString(16)}`, topics: q.topics };
    const logs = (await this.pub.request({ method: "eth_getLogs", params: [params] } as never)) as RpcLog[];
    return logs.map(toRaw);
  }

  async receipt(txHash: Hex): Promise<TxReceipt | null> {
    try {
      const r = await this.pub.getTransactionReceipt({ hash: txHash });
      return {
        status: r.status,
        blockNumber: r.blockNumber,
        blockHash: r.blockHash,
        logs: r.logs.map((l) => ({ blockNumber: l.blockNumber, blockHash: l.blockHash, txHash: l.transactionHash, logIndex: l.logIndex, address: l.address, topics: l.topics as Hex[], data: l.data })),
      };
    } catch (e) {
      if (e instanceof Error && e.name === "TransactionReceiptNotFoundError") return null;
      throw e;
    }
  }
}
