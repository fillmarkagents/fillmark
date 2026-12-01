// Submits a published zkVM record proof to FillmarkRecordVerifier on Base. It checkpoints the
// Ethereum block hash Base holds, proves at that Ethereum block that the rollup keeps the proof's
// assertion as confirmed, and submits. Nothing is sent when the verifier already keeps a record
// of the agent at that block or a newer one.
// Usage: L1_RPC=<ethereum> BASE_RPC=<base> KEY_FILE=<file holding the sender's key>
//        [VERIFIER=<address>] [FEE_RPC=<base>] tsx test/zksubmit.ts <proof.json>
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, hexToBigInt, http, keccak256, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { assertionFields, nodeProof, rawHeader } from "./zkbase";
import { RECORD_VERIFIER, decodeJournal } from "./zkverify";

const abi = parseAbi([
  "struct Confirmation { bytes l1Header; bytes32 parentAssertionHash; bytes32 sendRoot; uint64 inboxPosition; uint64 positionInMessage; uint8 machineStatus; bytes32 endHistoryRoot; bytes32 inboxAcc; bytes[] accountProof; bytes[] storageProof; }",
  "function checkpoint() returns (bytes32)",
  "function submit(bytes publicValues, bytes proof, Confirmation c)",
  "function recordOf(uint256) view returns (bytes32[33])",
  "function retiredAt() view returns (uint256)",
  "function programVKey() view returns (bytes32)",
  "event Checkpointed(bytes32 l1BlockHash)",
  "event RecordProven(uint256 indexed agentId, uint256 blockNumber, bytes32 blockHash, bytes32 assertionHash)",
]);
const L1_BLOCK: Address = "0x4200000000000000000000000000000000000015";
const l1BlockAbi = parseAbi(["function number() view returns (uint64)"]);
const rpc = (url: string) => http(url, { retryCount: 5, retryDelay: 600, timeout: 60_000 });

async function main() {
  const file = process.argv[2];
  if (!file || !process.env.KEY_FILE) throw new Error("usage: KEY_FILE=<key file> tsx test/zksubmit.ts <proof.json>");
  const address = (process.env.VERIFIER ?? RECORD_VERIFIER) as Address;
  const pub = createPublicClient({ chain: base, transport: rpc(process.env.BASE_RPC!) });
  const feeSource = createPublicClient({ chain: base, transport: rpc(process.env.FEE_RPC ?? process.env.BASE_RPC!) });
  const l1 = createPublicClient({ transport: rpc(process.env.L1_RPC!) });
  const raw = readFileSync(process.env.KEY_FILE, "utf8").trim();
  const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  const wallet = createWalletClient({ account, chain: base, transport: rpc(process.env.BASE_RPC!) });
  if ((await pub.getChainId()) !== 8453) throw new Error("BASE_RPC is not Base mainnet");

  const p = JSON.parse(readFileSync(file, "utf8")) as { vkey: Hex; publicValues: Hex; proof: Hex; anchor?: { assertion: Hex; l1ConfirmBlock: string } };
  if (!p.anchor) throw new Error("the proof file names no confirmed assertion");
  const vkey = await pub.readContract({ address, abi, functionName: "programVKey" });
  if (p.vkey !== vkey) throw new Error(`proof is for program ${p.vkey}, the verifier takes ${vkey}`);
  const record = decodeJournal(p.publicValues);
  const agent = BigInt(record.agentId);
  const block = BigInt(record.blockNumber);

  const keptBlock = async () => hexToBigInt((await pub.readContract({ address, abi, functionName: "recordOf", args: [agent] }))[3]);
  const before = await keptBlock();
  if (before >= block) {
    console.log(`verifier ${address} keeps agent ${agent} at block ${before}; nothing sent`);
    console.log("ZK_SUBMIT_DONE");
    return;
  }
  const retiredAt = await pub.readContract({ address, abi, functionName: "retiredAt" });
  if (retiredAt !== 0n && block >= retiredAt) throw new Error(`verifier is retired from block ${retiredAt}`);
  const fields = await assertionFields(p.anchor.assertion, record.blockHash as Hex, BigInt(p.anchor.l1ConfirmBlock));

  // The full submit, simulated first against the Ethereum block Base holds now, so a proof the
  // verifier would refuse costs no transaction.
  const confirmation = async (l1Number: bigint) => {
    const l1Header = await rawHeader(l1Number);
    const node = await nodeProof(p.anchor!.assertion, l1Number);
    return {
      l1Header, parentAssertionHash: fields.parentAssertionHash, sendRoot: fields.sendRoot,
      inboxPosition: BigInt(fields.inboxPosition), positionInMessage: BigInt(fields.positionInMessage),
      machineStatus: fields.machineStatus, endHistoryRoot: fields.endHistoryRoot, inboxAcc: fields.inboxAcc,
      accountProof: node.accountProof, storageProof: node.storageProof,
    };
  };
  const at = await pub.getBlockNumber();
  const held = await pub.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "number", blockNumber: at });
  await pub.simulateContract({ account, address, abi, functionName: "submit", args: [p.publicValues, p.proof, await confirmation(held)], blockNumber: at });

  // Fees from Base itself: twice the latest base fee plus the tip it suggests.
  const [head, tip] = await Promise.all([feeSource.getBlock(), feeSource.estimateMaxPriorityFeePerGas()]);
  const fees = { maxFeePerGas: 2n * head.baseFeePerGas! + tip, maxPriorityFeePerGas: tip };
  const ok = async (hash: Hex) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return r;
  };

  // The Ethereum block hash Base holds now, kept so the proof below still lands later.
  const cp = await pub.simulateContract({ account, address, abi, functionName: "checkpoint", ...fees });
  const cr = await ok(await wallet.writeContract(cp.request));
  const [ev] = parseEventLogs({ abi, logs: cr.logs, eventName: "Checkpointed" });
  const h = ev.args.l1BlockHash;
  const l1Block = await l1.getBlock({ blockHash: h });
  const c = await confirmation(l1Block.number);
  if (keccak256(c.l1Header) !== h) throw new Error("checkpointed header does not hash to the checkpoint");
  const s = await pub.simulateContract({ account, address, abi, functionName: "submit", args: [p.publicValues, p.proof, c], ...fees });
  const sr = await ok(await wallet.writeContract(s.request));
  const [proven] = parseEventLogs({ abi, logs: sr.logs, eventName: "RecordProven" });
  if (!proven || proven.args.agentId !== agent || proven.args.blockNumber !== block) throw new Error("no RecordProven for this record");
  const kept = await pub.readContract({ address, abi, functionName: "recordOf", args: [agent] });
  if (("0x" + kept.map((w) => w.slice(2)).join("")).toLowerCase() !== p.publicValues.toLowerCase()) throw new Error("the verifier keeps a different record");
  console.log(`checkpoint ${cr.transactionHash} at Ethereum block ${l1Block.number}; submit ${sr.transactionHash}, ${sr.gasUsed} gas`);
  console.log(`verifier ${address} keeps agent ${agent} at block ${block}`);
  console.log("ZK_SUBMIT_DONE");
}
main().catch((e) => { console.error(String(e instanceof Error ? e.message : e).replace(/https?:\/\/\S+/g, "<rpc>")); process.exit(1); });
