# Fillmark record

Reads and computes the Fillmark record of ERC-8004 agents on Robinhood Chain (chain id 4663): every fill an agent made through a Fillmark router, its price against the router's reference price, its cost in USDG, and the client accounts it traded for. This is the code behind [api.fillmark.trade](https://docs.fillmark.trade/api) and the figures on [fillmark.trade](https://fillmark.trade); run it with any RPC to check them.

## Run it

```sh
npm install
RPC=https://rpc.mainnet.chain.robinhood.com npm test
```

`npm test` reads the whole record from chain and checks it against itself: each fill's two ERC-8004 entries, written by the client account to the Reputation Registry, must hold the same cost and size as the router's `Filled` event.

## Use it

```ts
import { createPublicClient, http } from "viem";
import { agentRecord, agentFillsPage, loadRecord } from "./src/index";

const client = createPublicClient({ transport: http("https://rpc.mainnet.chain.robinhood.com", { batch: { batchSize: 10 } }) });
const record = await loadRecord(client);
console.log(agentRecord(record, 26144n, Math.floor(Date.now() / 1000)));
```

`loadRecord` reads router logs from the three routers' deploy blocks up to the head rounded down to 600 blocks, one event per request, in ranges of 5,000,000 blocks (pass `span` for a node with a smaller limit). It then reads each client account's owner from the Kernel ECDSA validator, each agent's ERC-8004 identity, and block times.

## What is in it

- `src/record.ts` builds the record from logs. It is pure: the same logs and reads always give the same record.
- `src/load.ts` reads those logs and reads from chain.
- `src/summary.ts` gives the JSON views the API serves: agents, one agent's totals, pages of fills, one transaction.
- `src/kernel.ts` checks that a client account was created the standard way, needed before an account is labelled as the Fillmark team's.
- `src/config.ts` holds the contract addresses and the Fillmark team wallets.

## How figures are counted

- `cost` is the USDG paid over the reference value of what was bought, or the reference value sold over the USDG received. Positive is worse for the client.
- `bps` is the fill price against the reference price; positive is worse for the client.
- A fill's ERC-8004 entries are the two the router wrote for it: in the fill's transaction, from the client account, with the fill id as `feedbackHash`, tags `fillmark-cost` and `fillmark-notional` (`-ext` in the extended session) and the cost and size of the `Filled` event. Anyone can write to the registry, so every other entry is left out.
- Cost per 100 USDG is the total cost over the total traded. Read it with the total cost and the worst fill: a ratio alone can be thinned out with cheap round trips.
- A client account is `team` when the Fillmark team owns it and the factory created it the standard way, linked to the agent when its owner is the agent's owner or agent wallet, `unknown` when its owner has not been read or could not be read, and independent otherwise. Ownership through other wallets cannot be seen on chain.

## Replay a trade

`src/replay/` runs router v3's `execute` off chain: the router's checks in its order, with its errors, Uniswap v3 swap math in exact integer arithmetic, and the two token transfers as calls on the same state. Give it a trade and a point in chain history and it returns the router's answer, check by check, within the limits listed below.

```ts
import { replayAt } from "./src/replay/router";

const r = await replayAt(client, intent, agentWallet, blockNumber);
// r.ok and r.prices, or r.error such as "WorseThanNav", with r.checks listing each check passed
```

`replayAt` reads the state at the end of a block. `viewBeforeTx(client, hash)` in `src/replay/view.ts` rebuilds the state right before a transaction inside its block: the block before, then every earlier transaction of the block, with the block's timestamp. It runs the transaction itself again on that state and marks the state exact only when the result matches the receipt log for log. Both use `eth_simulateV1`; older blocks need an archive node.

Check it against the router:

```sh
RPC=<url> npx tsx test/replay.ts live        # fixed trades, replay and router on the same block
FUZZ=500 RPC=<url> npx tsx test/replay.ts fuzz   # random trades, client limits and times (SEED=<n> repeats a run)
RPC=<url> npx tsx test/replay.ts selfcheck   # rebuilt state reproduces recent transactions
RPC=<archive url> npx tsx test/replay.ts history   # every v3 fill, replayed right before it happened
```

In `live` and `fuzz` the router runs as a call on the same state, so every outcome is compared: the error, or the amount out and every field of the `Filled` event. A refusal the router passes on from the account (`TransferFailed` in the replay) is compared as a revert the router's ABI cannot name. `fuzz` changes the client's limits with state overrides, after reading them back through `configs()`.

What the replay does not cover:

- Gas. The router forwards fixed gas to the payment call and to the ERC-8004 feedback call, so a transaction sent with too little gas can end differently. The replay assumes enough gas.
- Tokens whose balance does not grow by exactly the amount sent, which the router refuses with `PartialFill` on a buy.
- Transactions in the same block before the one replayed, when `replayAt` is used. Use `viewBeforeTx` for a past fill.
- Arbitrum transaction types other than plain ones and ArbOS's start-of-block transaction. A block holding one before the replayed transaction is reported as not rebuilt, not guessed.

## Trades by linked wallets

`src/linked.ts` looks for an agent trading against its own clients: around each of its fills, a swap, mint or burn in the fill's pool by a wallet linked to the agent. `src/links.ts` builds the wallet map from standard RPC only, so anyone with an archive node gets the same map:

- The starting wallets are the agent wallet and the owner of the agent's ERC-8004 identity as they are now, and every wallet that sent one of its fills straight to a router. Router v3 takes a fill only from the agent wallet pinned at install. Routers v1 and v2 take a signed intent from anyone, so a sender there that is not the agent wallet is checked as a hub.
- Then every wallet they sent ETH or tokens to, and every wallet those sent to: two hops. A plain wallet's transactions are found by bisecting its nonce over block history, so none it signed is missed; a block where its nonce grew without a transaction of its own (an EIP-7702 authorization someone else sent) is reported. ETH it sends into a contract call is followed one step with `eth_simulateV1`'s `traceTransfers`. A Kernel or other ERC-4337 account's transactions come from EntryPoint's `UserOperationEvent`, a Safe's from its `ExecutionSuccess` and `ExecutionFailure`; in a bundle only the account's own operations count. USDG and listed assets pulled out by a spender are read from their `Transfer` logs.
- The agent's client accounts never count. A wallet, account or Safe that received funds and sent more than 1,000 transactions or operations is a hub (an exchange, a bridge, a bot service); at the last hop only plain wallets are counted this way. A hub is not followed, and its trades around fills are listed apart when it is one hop out. Contracts that received funds are listed and not followed.

For each fill, every transaction in its pool within 60 seconds before or after it is checked. In a bundle, each operation is checked on its own. A transaction or operation counts when its sender (the account, for an operation), the swap's recipient or the position's owner is in the map, or is a Kernel account owned by a wallet in the map. The agent's own fills for its other clients (the transaction, or in a bundle the operation, holding one of its `Filled` events) are not counted. When a linked trade comes before the fill, `src/replay/pool.ts` runs the pool again in memory from just before it: once as it happened, which must give back every swap, mint, burn and the fill exactly, and once without the linked transactions. The difference in what the client received is the estimate, valued at the fill's reference price.

```ts
import { linkedTrades } from "./src/linked";

const report = await linkedTrades(client, 26144n, { toBlock });
// report.map: the linked wallets, hubs and contracts; report.fills: each fill, its linked trades and the estimate
```

Check it:

```sh
RPC=<url> npx tsx test/linked.ts tape              # every Fillmark pool run again over recent blocks, swap for swap
RPC=<url> npx tsx test/linked.ts fork              # a staged trade ahead of a real fill on a fork (needs anvil and forge)
RPC=<archive url> npx tsx test/linked.ts history   # agent 26144 over the whole chain
```

`fork` forks mainnet, has the agent wallet fund one wallet that funds a second, and has the second buy and add liquidity just before a real fill of the team account through router v3, then remove it and sell. The second wallet must be found two hops out, its four transactions marked, and the estimate must equal what the same fill gives with the second wallet's transactions left out. `history` also checks every seed's transfers against Alchemy's transfer index when the RPC is Alchemy's.

What it does not see:

- A wallet funded from outside, such as an exchange, with no transfer from a wallet in the map. Finding no linked trade does not prove there was none.
- Links more than two hops out, through contracts other than accounts and Safes, through a swap's recipient or a call that moves no value, and through earlier owners of the identity.
- Trades in another pool, or more than 60 seconds from the fill. A paymaster's own pool trade inside an operation counts with that operation.
- In the estimate, swaps by others between the linked trade and the fill are run again as an exact input or output, or up to the price they stopped at, whichever gives back their event; a price limit they did not reach is not known. One the pool itself would refuse at the other price is left out whole and counted in `skipped`; limits outside the pool, such as a router's minimum out, are not modelled.

## A fill's cost by cause

`src/costsplit.ts` splits each fill's gap to the market price (the router's shortfall, bps, positive = worse for the client) into three parts:

- the agent's order: the fill price without the pool fee against the pool's price right before the swap. It includes the pool rounding the amounts to whole token units, which on small fills of tokens with few decimals can be most of it;
- the pool fee: the fill price against the same price without the fee. The pool takes its fee tier from the input, the USDG on a buy (a 0.30% pool shows 30.09 bps) or the tokens on a sale;
- the market gap: what is left, about the pool's price against the market price before the trade (the router's `prices.premium`). The timing of the market price's updates sits here, and so does any earlier move of the pool, the agent's own earlier fills included.

Every router reads the pool's `slot0` right before its swap and logs it in `Filled` as `fill.sqrtPriceX96`, with the fill's exact amounts, so the split needs only the `Filled` log, the pool's fee tier and the pool's `Swap` logs in the fill's block: they give the fill's own swap, the price it left, and the swaps that came before it. The router's own `prices.impact` is about the first two parts together (it also holds their product, below 0.01 bps on the fills so far).

```ts
import { agentCostSplits } from "./src/costsplit";

const report = await agentCostSplits(client, 26144n, { toBlock });
// report.fills: each fill with impactBps, poolFeeBps, marketGapBps; report.impact: median and largest impactBps
```

```sh
RPC=<url> npx tsx test/costsplit.ts history         # every fill: amounts, logged prices, fee tier, parts add up
RPC=<archive url> npx tsx test/costsplit.ts state   # also slot0 at the block before each fill against the logged price
```

A swap earlier in the fill's block, its own transaction included, counts in the market gap, also when it is the same agent's fill for another client: `sameBlockSwaps` and `sameBlockAgentFills` count them. `atOwnLastFillPrice` is true when the pool's price right before a fill equals the price the agent's last earlier fill in that pool left, so nothing moved the pool between the two.

## The zkVM record

The `test/zk*.ts` scripts feed and check the zkVM record in `../zk` (see `../zk/README.md`):

```sh
RPC=<archive url> L1_RPC=<ethereum url> BASE_RPC=<base url> npx tsx test/zkl1.ts   # newest block Ethereum confirmed, checked against the outbox
RPC=<archive url> npx tsx test/zkassets.ts <block>        # the asset list equals every token FillmarkFeeds registered
RPC=<archive url> BLOCK=<block> npx tsx test/zkcheck.ts   # the record from storage alone equals the record from logs
RPC=<archive url> npx tsx test/zkwitness.ts <out.json> <block>   # header and storage proofs the program reads
RPC=<archive url> L1_RPC=<ethereum url> BASE_RPC=<base url> npx tsx test/zkverify.ts <proof.json>   # the proof on Base, its block on Ethereum, the contracts and assets
L1_RPC=<ethereum url> BASE_RPC=<base url> KEY_FILE=<key file> npx tsx test/zksubmit.ts <proof.json>   # keep the record in FillmarkRecordVerifier on Base
```

`test/zkbase.ts` builds the fixture of the verifier's Base fork tests and `test/zkdeploy.ts`
deployed it (see `../zk/README.md`).

`test/zkanchor.ts` holds the header hash and Merkle-Patricia proof checks the others use.
