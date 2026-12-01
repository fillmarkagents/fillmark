# Fillmark zkVM record

Proves an ERC-8004 agent's Fillmark record from Robinhood Chain storage in SP1, against a
block that Ethereum has confirmed, as a Groth16 proof that SP1's verifier on Base accepts.
Anyone can rebuild the program from this folder with SP1's Docker image and get the same
program key, and anyone can check a published proof: against the verifier on Base, against
the rollup on Ethereum for its block, and against Fillmark's contracts and asset list.
FillmarkRecordVerifier on Base makes these checks on chain, with the asset list pinned at its
deploy, and keeps the newest proven record of each agent, where any Base contract can read it.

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
  and the rollup still holds it as confirmed.
- The committed router, registry, identity and validator are router v3, the ERC-8004
  Reputation and Identity Registries and the Kernel ECDSA validator, and the asset digest is
  that of every token FillmarkFeeds registered up to the block.

It also reports what FillmarkRecordVerifier on Base keeps for the agent: this record (valid
or retired), a record at another block, or none.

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
  FillmarkRecordVerifier on Base makes them, except that it cannot list FillmarkFeeds' tokens
  on Base: it pins the asset digest and relies on `retire` (below) for a token added later.
- The program reads the storage slots of the deployed router v3 and the registry versions
  committed in the record. The registries can be upgraded by their owner, which is why their
  implementations are committed; a new implementation may need a new program.

## The verifier on Base

`src/FillmarkRecordVerifier.sol`, deployed at `0x8142A4E2E5f4c12BbeC2D4355FF11f10c4AA9457`
on Base (8453). It has no owner, cannot be upgraded and holds no funds. `submit` keeps a
record only when all of these hold:

1. SP1VerifierGroth16 v6.1.0 (`0xb69f2584CBcFf99a58C4e7002E8b89Af54a6f4e2`) accepts the proof
   for the pinned program key, and the record is version 1 and 1,056 bytes long.
2. The rollup on Ethereum holds, as confirmed, an assertion that ends at the record's block
   hash. The verifier rebuilds the assertion hash from the record's block hash and the
   assertion's other fields, as Arbitrum's `RollupLib` does, and reads the assertion's status
   from the rollup's storage with a Merkle-Patricia proof against an Ethereum header. That
   header must hash to the Ethereum block Base's `L1Block` predeploy holds, or to one stored
   earlier with `checkpoint()`. Assertions that ended in an error are refused.
3. The record's router, registries, implementations, validator, code hashes and asset digest
   are the values pinned at deploy.
4. Its block is later than the agent's kept record, and earlier than any retirement (below).

Anyone can call `submit`, `checkpoint` and `retire`. `recordOf(agentId)` returns the kept
record as the same 33 words the proof commits, and `isValid(agentId)` says whether it is from
a block before any retirement. A record is as of its block: a reader that needs a recent
figure should check `blockNumber` or `timestamp`, since nobody is obliged to submit a newer one.

### Submit a record

```sh
cd record && npm ci
L1_RPC=<ethereum url> BASE_RPC=<base url> KEY_FILE=<file holding the sender's key> \
  npx tsx test/zksubmit.ts ../zk/proofs/<file>.json
```

It reads the assertion's fields from its `AssertionCreated` event, sends `checkpoint()`, builds
the rollup proof at the checkpointed Ethereum block and sends `submit`. Base moves to a new
Ethereum block about every 12 seconds, and the checkpoint keeps a proof built against an older
one valid. It sends nothing when the verifier already keeps the agent at that block or a later
one. Agent 26144's first record took 1,346,029 gas; the first record of an agent writes 33
storage slots, a later one rewrites them.

A proof can be submitted at any time after its assertion is confirmed. The rollup's outbox
also maps each send root to a block hash, but a later assertion with the same send root
overwrites that entry (measured on mainnet: about 32 minutes after the proof's assertion), so
the verifier reads the assertion's own status, which stays confirmed.

### When FillmarkFeeds adds a token

FillmarkFeeds only adds tokens and keeps no list of them, so neither the program nor the
verifier can see that a list is complete; the verifier pins the digest of the list it was
deployed with. Once Feeds holds a token outside that list, records leave the new token's fills
out. `retire` closes that gap: given the pinned list, a token not in it and a confirmed
Robinhood Chain block at which Feeds holds the token (with the same rollup proof as `submit`
and a storage proof of the token's Feeds entry), it sets `retiredAt` to that block when no
retirement is set yet or the block is lower than the current `retiredAt`. From then on
`submit` refuses records at or after `retiredAt`, and `isValid` is false for a kept record at
or after it.

Fillmark's procedure for a new token: right after the first assertion that covers the
token's addition is confirmed, call `retire` at that assertion's block, then deploy a new
verifier with the new list and submit records to it. Records always come from blocks that end
a confirmed assertion, so retiring at the first one after the addition leaves no record that
missed the token marked valid.

### Trust

- The proof system: SP1's Groth16 verifier, called directly at its own address, which has no
  owner. A soundness bug in it would need a new verifier.
- Robinhood Chain's rollup on Ethereum (`0x23A19d23e89166adedbDcB432518AB01e4272D94`): its
  owner can upgrade it or confirm assertions outside the normal challenge process. A block
  the rollup marks confirmed is taken as Robinhood Chain's.
- Base's view of Ethereum: `L1Block` is written by Base's protocol.
- Someone calling `retire`: after FillmarkFeeds adds a token, records stay valid, and new
  ones can be submitted, until `retire` is called. Fillmark calls it as described above, and
  anyone else can.
- The registries: their owner can upgrade them; a new implementation changes the committed
  implementation, which this verifier refuses.
- The formats: a change to Ethereum's header encoding or state trie, or to the rollup's storage
  layout, would need a new verifier.

### Why Base

Robinhood Chain is an Arbitrum Nitro chain that settles directly to Ethereum (not to Arbitrum
One), with BoLD for disputes. Its rollup on Ethereum records which of its blocks are confirmed,
so a contract on another chain can trust a Robinhood Chain block once it can read Ethereum's
state. Base exposes the newest Ethereum block hash it has seen through its `L1Block` predeploy,
written by Base's own protocol, so a Base contract can check an Ethereum header against it and
read any Ethereum storage from there with Merkle proofs. On Arbitrum One a contract can read
its own chain's block hashes through `ArbSys`, but no Ethereum block hash; getting one there
needs a contract on Ethereum and a paid message across the bridge for every update. SP1's
Groth16 verifier is also deployed on Base without an owner.

### Deploy

`record/test/zkbase.ts` builds the test fixture from live chains and `record/test/zkdeploy.ts`
deployed the verifier with the fixture's pinned values, then checkpointed and submitted agent
26144's proof. `deployments/8453-record-verifier.json` is its record. `test/RecordVerifier.t.sol`
covers acceptance, a checkpoint after Base moves on, changed records and headers, another
assertion, an errored one, the same block twice, the pinned code, retirement at a confirmed
block (and the lowest block kept), and refusals at a pending assertion, for a listed token
or another list.

## Why SP1

The first version was a RISC Zero program, to be proved on Boundless. Boundless was retired at
the end of November 2026, so the program moved to SP1 6.10.0 and the Succinct Prover Network, with the
same record logic in `core/`.
