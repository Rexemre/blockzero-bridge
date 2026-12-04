// Read-only check of a live Pepecoin node: RPC reachable, address rules agree with the node, listsinceblock works.
// Usage: PEP_RPC_URL=... PEP_RPC_USER=... PEP_RPC_PASSWORD=... npx tsx scripts/node-check.ts
import { config } from "../src/config.js";
import { HttpPepRpc } from "../src/pep-rpc.js";
import { isValidPepAddress } from "../src/pep-address.js";

const rpc = new HttpPepRpc(config.pep.rpcUrl, config.pep.rpcUser, config.pep.rpcPassword);
const samples = [
  "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii",
  "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc",
  "D9gJSGA76oDFjweTxSWEp7YgZ7ecJZhGeU",
  "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cij",
  "nYjNAGu22mfycvDezG9h4X8ynz2uKaoYPb",
];
let mismatch = 0;
for (const a of samples) {
  const node = (await rpc.validateAddress(a)).isvalid;
  const offline = isValidPepAddress(a, config.pep.network);
  if (node !== offline) mismatch++;
  console.log(`${a}  node=${node}  offline=${offline}`);
}
const s = await rpc.listSinceBlock(null, config.pep.confirmations);
console.log(`listsinceblock ok: ${s.transactions.length} wallet txs, lastblock ${s.lastblock.slice(0, 16)}…`);
console.log(mismatch === 0 ? "address rules agree with the node" : `MISMATCH in ${mismatch} address(es)`);
process.exit(mismatch === 0 ? 0 : 1);
