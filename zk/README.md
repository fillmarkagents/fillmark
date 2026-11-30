# Fillmark zkVM record

Proves an ERC-8004 agent's Fillmark record from Robinhood Chain storage in SP1, against a
block that Ethereum has confirmed, as a Groth16 proof that SP1's verifier on Base accepts.
Anyone can rebuild the program from this folder with SP1's Docker image and get the same
program key, and anyone can check a published proof: against the verifier on Base, against
the rollup on Ethereum for its block, and against Fillmark's contracts and asset list.

The [record API](https://docs.fillmark.trade/api) builds the same numbers from logs. Checking
those means running the record code against an archive node. A proof here can be checked
without either.

## What the program proves

Given a block header and `eth_getProof` answers for that block, the program checks the
header hashes to the block hash and every storage value against the block's state root,
then computes the agent's record from those values only:

- The agent's identity owner and agent wallet, from the ERC-8004 Identity Registry.
- Every client the ERC-8004 Reputation Registry lists for the agent. Those that installed
  router v3 for the agent (their book's agent wallet is set) are counted.
- For each counted client, every router v3 stats entry of the agent: every asset in the
  list it is given, every size bucket, regular and extended sessions. That is fills, fills
  whose registry write failed, notional, total cost against the market and the worst fill.
  For a counted client, a fill is in the stats whether or not its feedback reached the
  registry.
- The realized profit and loss in the router's books, and gains booked but still held.
- The same totals for the counted client accounts whose owner in the Kernel ECDSA validator,
  at that block, is the agent's identity owner or agent wallet. Accounts on another validator
  or owned through other keys are not seen this way.

It commits the result as `abi.encode` of 33 words (1,056 bytes), version 1: the block hash,
number and time, the router, registry, identity and validator addresses with the router and
validator code hashes and the two registries' implementations, the digest of the asset
list, and the totals. Field order is in `core/src/lib.rs` (`journal`).

## Layout

- `core/`: the record logic shared by the program and the host: strict RLP, Merkle-Patricia
  proofs, the block header hash and the storage walk. No floating point, sums checked.
- `program/`: the SP1 program. `program/elf/fillmark-record` is the built program the host
  proves with.
- `host/`: the `fillmark-zk` command. `record` computes the record natively; with the `sp1`
  feature, `execute` runs the program, `vkey` prints its key, `quote` asks the Succinct
  Prover Network for prices and `request` asks it for a Groth16 proof.
- `proofs/`: published proofs, one JSON file per proof with the program key, the committed
  record and the proof bytes.
- `../record/test/zk*.ts`: the witness builder, the anchor and asset checks, the cross-check
  against the log-based record, and the proof check on Base.

## Rebuild the program

The program key depends only on the program file, and the program file is built the same
way everywhere with SP1's Docker image:

```sh
cd zk/program
cargo prove build --docker --tag v6.10.0 --locked --workspace-directory .. \
  --output-directory elf --elf-name fillmark-record
sha256sum elf/fillmark-record
# 6d447afbf63b5e13d991eb108489f669f39c732367deab106bb75ae511ac71ba
cd .. && cargo run --release -p fillmark-zk --features sp1 -- vkey
# {"vkey":"0x0067d4d97ef0fdbbb0d9c37a2b6ae7b46de18d717892c2db539cce8046476b48"}
```

The image is `ghcr.io/succinctlabs/sp1:v6.10.0`, digest
`sha256:9363a70004271de441e863612c7aefbbc5c36f371f111cd8abb1672fa5ea99f1`.
`program/.cargo/config.toml` strips local paths from the build. A build outside the image
gives a different file even with a toolchain of the same version, so the image is the
reference. The host refuses a program file with any other sha256.

## Prove a record

```sh
cd record && npm ci
RPC=<archive url> L1_RPC=<ethereum url> BASE_RPC=<base url> npx tsx test/zkl1.ts   # the newest confirmed block
RPC=<archive url> npx tsx test/zkassets.ts <block>                                  # asset list complete at it
RPC=<archive url> npx tsx test/zkwitness.ts /tmp/w.json <block>
cd ../zk && cargo run --release -p fillmark-zk -- record /tmp/w.json
NETWORK_PRIVATE_KEY=<requester key> cargo run --release -p fillmark-zk --features sp1 -- request /tmp/w.json
```

The block is the Robinhood Chain block of the newest assertion confirmed in the rollup on
Ethereum (`0x23A19d23e89166adedbDcB432518AB01e4272D94`), checked against the rollup's outbox
roots. `request` pays the Succinct Prover Network in PROVE from the requester's account,
saves the proof first, then checks the proven record equals the native one and that the
proof has the form SP1's Groth16 verifier on Base takes.

## Check a proof

```sh
cd record && npm ci
RPC=<robinhood archive url> L1_RPC=<ethereum url> BASE_RPC=<base url> \
  npx tsx test/zkverify.ts ../zk/proofs/<file>.json
```

It checks, and prints the record when all hold:

- `verifyProof` on SP1VerifierGroth16 v6.1.0 at `0xb69f2584CBcFf99a58C4e7002E8b89Af54a6f4e2`
  on Base (no owner, no upgrade) accepts the proof for the program key above, and refuses it
  with one byte of the record changed.
- The assertion named in the file was confirmed on Ethereum with the committed block hash,
  and the rollup's outbox holds that hash.
- The committed router, registry, identity and validator are router v3, the ERC-8004
  Reputation and Identity Registries and the Kernel ECDSA validator, and the asset digest is
  that of every token FillmarkFeeds registered up to the block.

The proof alone says only that the record follows from the state of a block with the
committed hash. The second and third checks make it Fillmark's record of a confirmed block.

## Scope

- Router v3 only. Fills through the retired routers v1 and v2 are not in the record.
- Clients come from the Reputation Registry's list for the agent. An account enters that
  list with its first accepted feedback, so an account whose every feedback was refused is
  not listed and is not counted. The registry refuses feedback from an account the agent's
  owner approved as an operator, so the owner can keep an account out of the list, and out
  of the agent's ERC-8004 record, from its first fill. Router v3 keeps no list of accounts in
  storage, so the proof cannot see such an account. Each of its fills emits
  `FeedbackFailed`, and the log-based record shows them.
- The asset list is an input. The program commits its digest; `test/zkassets.ts` checks it
  against every token FillmarkFeeds registered up to the block (the feeds are add-only).
- The record is as of a block Ethereum has confirmed. On 30 Nov 2026 the newest confirmed
  block was about six and a half days behind the chain's head.
- A contract that reads a proof must make the checks `test/zkverify.ts` makes.
- The program reads the storage slots of the deployed router v3 and the registry versions
  committed in the record. The registries can be upgraded by their owner, which is why their
  implementations are committed; a new implementation may need a new program.

## Why SP1

The first version was a RISC Zero program, to be proved on Boundless. Boundless was retired at
the end of November 2026, so the program moved to SP1 6.10.0 and the Succinct Prover Network, with the
same record logic in `core/`.
