// An independent API process using the same SQLite file as the other test process.
import { openDatabase } from "../../src/db/sqlite.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";
import { QrCollectionService } from "../../src/modules/qrcollect/service.ts";
import { CollectionError, type ProviderQr, type QrProvider } from "../../src/modules/qrcollect/domain.ts";
import { noEvents } from "../../src/modules/monitor/domain.ts";
import { silentLogger } from "../../src/shared/log.ts";

const db = openDatabase(process.argv[2]!);
let finish!: (value: ProviderQr) => void;
const provider: QrProvider = {
  id: "baneco", label: "synthetic", configured: () => true,
  generate(req) {
    process.send!({ type: "generate", reference: req.reference });
    return new Promise((resolve) => { finish = resolve; });
  },
  async status() { return { state: "PENDING", message: null, payments: [] }; },
};
const service = new QrCollectionService({ repo: new SqliteCollectionRepository(db), providers: [provider], mode: "live", clock: { now: () => new Date(Date.now() + Number(process.argv[3] ?? 0)) }, events: noEvents, log: silentLogger });
process.on("message", async (msg: { type: string }) => {
  if (msg.type === "finish") { finish({ providerRef: "synthetic-bank", imageBase64: "qr", expiresAt: null }); return; }
  if (msg.type !== "start") return;
  try {
    const c = await service.create({ tenantId: "tenant-a", reference: "ORDER-1", amount: "12.50", description: "Compra" });
    process.send!({ type: "result", id: c.id });
  } catch (e) {
    process.send!({ type: "result", code: e instanceof CollectionError ? e.code : "UNEXPECTED", message: e instanceof Error ? e.message : String(e) });
  }
});
process.send!({ type: "ready" });
