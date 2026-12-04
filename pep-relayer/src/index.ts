import { config } from "./config.js";
import { HttpPepRpc } from "./pep-rpc.js";

/**
 * Stage 1 entry point: read-only node check. The polling service (DepositWatcher + VoucherIssuer + payouts) is wired
 * in a later stage, after the testnet run; see docs/pep/FORTSCHRITT.md.
 */
async function status(): Promise<void> {
  const rpc = new HttpPepRpc(config.pep.rpcUrl, config.pep.rpcUser, config.pep.rpcPassword);
  const info = await rpc.getBlockchainInfo();
  const peers = await rpc.getConnectionCount();
  console.log(JSON.stringify({
    chain: info.chain,
    blocks: info.blocks,
    headers: info.headers,
    // verificationprogress of this core version reports 1 during IBD, so measure against the header count
    syncedPercent: info.headers ? Math.round((info.blocks / info.headers) * 10000) / 100 : 0,
    initialBlockDownload: info.initialblockdownload ?? null,
    peers,
    confirmationsRequired: config.pep.confirmations,
  }, null, 2));
}

const cmd = process.argv[2] ?? "status";
if (cmd === "status") {
  status().catch((e) => {
    console.error(String(e));
    process.exit(1);
  });
} else {
  console.error(`unknown command ${cmd} (available: status)`);
  process.exit(2);
}
