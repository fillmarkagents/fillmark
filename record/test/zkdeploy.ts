// Deploys FillmarkRecordVerifier on Base with the pinned values from the tested fixture, then
// proves agent 26144's published record on it: checkpoint, rollup proof at the checkpointed
// Ethereum block, submit. A rerun reuses the deployed contract and skips a record already kept.
// Fees always come from FEE_RPC (default BASE_RPC), so a rehearsal on an anvil fork pays what Base
// would charge rather than anvil's default 1 gwei tip.
// Usage: L1_RPC=<ethereum> BASE_RPC=<base> [FEE_RPC=<base>] [DEPLOY_STATE=<file> DEPLOY_OUT=<file>] tsx test/zkdeploy.ts
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, encodeAbiParameters, encodeDeployData, formatEther, formatGwei, http, keccak256, parseAbi, parseEventLogs,
  type Abi, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { nodeProof, rawHeader } from "./zkbase";

const KEY_FILE = "/etc/fillmark/zk_requestor_key";
const STATE = process.env.DEPLOY_STATE ?? "/etc/fillmark/record_verifier_base.json";
const FIXTURE = "../test/fixtures/record-verifier.json";
const ARTIFACT = "../out/FillmarkRecordVerifier.sol/FillmarkRecordVerifier.json";
const SOURCE = "../src/FillmarkRecordVerifier.sol";
const OUT = process.env.DEPLOY_OUT ?? "../deployments/8453-record-verifier.json";
const GAS_ORACLE: Address = "0x420000000000000000000000000000000000000F";
const AGENT = 26144n;

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC!, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) });
const feeSource = createPublicClient({ chain: base, transport: http(process.env.FEE_RPC ?? process.env.BASE_RPC!, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) });
const l1 = createPublicClient({ transport: http(process.env.L1_RPC!, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) });

async function main() {
  const fx = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const art = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  const abi = art.abi;
  const raw = readFileSync(KEY_FILE, "utf8").trim();
  const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  const wallet = createWalletClient({ account, chain: base, transport: http(process.env.BASE_RPC!) });
  if ((await pub.getChainId()) !== 8453) throw new Error("BASE_RPC is not Base mainnet");

  const p = fx.pinned;
  const pinned = {
    router: p.router, routerCodeHash: p.routerCodeHash, registry: p.registry, registryImpl: p.registryImpl, identity: p.identity,
    identityImpl: p.identityImpl, validator: p.validator, validatorCodeHash: p.validatorCodeHash, assetsDigest: p.assetsDigest,
  };
  const args = [fx.programVKey as Hex, pinned] as const;
  const ctor = (abi.find((x) => x.type === "constructor") as unknown as { inputs: never }).inputs;
  writeFileSync("/tmp/fillmark-verifier-ctor.txt", encodeAbiParameters(ctor, args as never));
  // EIP-1559 fees from Base itself: twice the latest base fee plus the tip Base suggests.
  const [head, tip] = await Promise.all([feeSource.getBlock(), feeSource.estimateMaxPriorityFeePerGas()]);
  const fees = { maxFeePerGas: 2n * head.baseFeePerGas! + tip, maxPriorityFeePerGas: tip };
  const txs: Hex[] = [];
  const ok = async (hash: Hex) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
    txs.push(hash);
    return r;
  };

  // 1. Deploy once.
  let address: Address;
  let block: bigint;
  const prior = existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as { address: Address; deployTx: Hex; block: string }) : null;
  if (prior) {
    address = prior.address;
    block = BigInt(prior.block);
    txs.push(prior.deployTx);
    if (((await pub.getCode({ address })) ?? "0x") === "0x") throw new Error(`${STATE} names ${address}, which has no code`);
    console.log(`reusing ${address} from ${STATE}`);
  } else {
    const data = encodeDeployData({ abi, bytecode: art.bytecode.object, args: args as never });
    const [balance, gas, l1Fee] = await Promise.all([
      pub.getBalance({ address: account.address }),
      pub.estimateGas({ account: account.address, data }),
      pub.readContract({ address: GAS_ORACLE, abi: parseAbi(["function getL1Fee(bytes) view returns (uint256)"]), functionName: "getL1Fee", args: [data] }),
    ]);
    // Deploy plus checkpoint plus a submit (1.95M gas on the fork), each with an L1 fee no larger than the deploy's.
    const need = 2n * ((gas + 100_000n + 2_400_000n) * fees.maxFeePerGas + 3n * l1Fee);
    console.log(`deployer ${account.address}: ${formatEther(balance)} ETH; deploy gas ${gas}; base fee ${formatGwei(head.baseFeePerGas!)} gwei, tip ${formatGwei(tip)} gwei; deploy L1 data fee ${formatEther(l1Fee)} ETH`);
    console.log(`budget for deploy, checkpoint and submit with 2x margin: ${formatEther(need)} ETH`);
    if (balance < need) throw new Error("STOP: the deployer does not hold enough ETH on Base; nothing was sent");
    const hash = await wallet.deployContract({ abi, bytecode: art.bytecode.object, args: args as never, ...fees });
    const r = await ok(hash);
    address = r.contractAddress!;
    block = r.blockNumber;
    writeFileSync(STATE, JSON.stringify({ address, deployTx: hash, block: block.toString() }, null, 1) + "\n", { mode: 0o644 });
    console.log(`deployed ${address} in ${hash}, Base block ${block}`);
  }

  // 2. What the contract holds is what was tested.
  const read = (functionName: string, a: unknown[] = []) => pub.readContract({ address, abi, functionName, args: a as never }) as Promise<unknown>;
  const want: [string, string][] = [
    ["programVKey", fx.programVKey], ["SP1_VERIFIER", fx.sp1Verifier], ["ROLLUP", fx.rollup], ["FEEDS", fx.feeds],
    ...Object.entries(pinned).map(([k, v]) => [k, v as string] as [string, string]),
  ];
  for (const [k, v] of want) {
    const got = String(await read(k));
    if (got.toLowerCase() !== v.toLowerCase()) throw new Error(`${k} is ${got}, not ${v}`);
  }
  console.log("contract values match the tested fixture");

  // 3. Prove agent 26144's record, unless it is already kept.
  const kept = (await read("recordOf", [AGENT])) as { blockNumber: bigint };
  if (kept.blockNumber === 0n) {
    const sim = await pub.simulateContract({ account, address, abi, functionName: "checkpoint", ...fees });
    const cr = await ok(await wallet.writeContract(sim.request));
    const [cp] = parseEventLogs({ abi, logs: cr.logs, eventName: "Checkpointed" }) as unknown as { args: { l1BlockHash: Hex } }[];
    const h = cp.args.l1BlockHash;
    const l1Block = await l1.getBlock({ blockHash: h });
    const l1Header = await rawHeader(l1Block.number);
    if (keccak256(l1Header) !== h) throw new Error("checkpointed header does not hash to the checkpoint");
    const node = await nodeProof(fx.assertion, l1Block.number);
    const conf = {
      l1Header, parentAssertionHash: fx.parentAssertionHash, sendRoot: fx.sendRoot,
      inboxPosition: BigInt(fx.inboxPosition), positionInMessage: BigInt(fx.positionInMessage), machineStatus: fx.machineStatus,
      endHistoryRoot: fx.endHistoryRoot, inboxAcc: fx.inboxAcc, accountProof: node.accountProof, storageProof: node.storageProof,
    };
    const s = await pub.simulateContract({ account, address, abi, functionName: "submit", args: [fx.publicValues, fx.proof, conf] as never, ...fees });
    const sr = await ok(await wallet.writeContract(s.request));
    console.log(`checkpoint at Ethereum block ${l1Block.number}; submit ${sr.transactionHash} used ${sr.gasUsed} gas`);
  } else {
    console.log(`agent ${AGENT} already has a record at block ${kept.blockNumber}`);
  }
  const rec = (await read("recordOf", [AGENT])) as { blockNumber: bigint; blockHash: Hex };
  const valid = await read("isValid", [AGENT]);
  if (rec.blockNumber !== 122083277n || valid !== true) throw new Error(`record is at ${rec.blockNumber}, valid ${valid}`);

  const record = {
    chainId: 8453, verifier: address, deployer: account.address, block: Number(block),
    source: { path: "src/FillmarkRecordVerifier.sol", sha256: createHash("sha256").update(readFileSync(SOURCE)).digest("hex") },
    programVKey: fx.programVKey, sp1Verifier: fx.sp1Verifier, rollup: fx.rollup, feeds: fx.feeds, pinned,
    firstRecord: { agentId: Number(AGENT), blockNumber: 122083277, blockHash: rec.blockHash, assertion: fx.assertion },
    txs,
  };
  writeFileSync(OUT, JSON.stringify(record, null, 2) + "\n");
  console.log(JSON.stringify(record, null, 1));
  console.log("BASE_DEPLOY_OK");
}
main().catch((e) => { console.error(String(e instanceof Error ? e.message : e).replace(/https?:\/\/\S+/g, "<rpc>")); process.exit(1); });
