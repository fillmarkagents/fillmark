//! Fillmark agent record, computed from Robinhood Chain storage proofs.
//!
//! The same code runs natively (tests, the host) and inside the SP1 program. Every value
//! comes from a storage slot whose key this code derives itself; the witness only supplies
//! proofs, so a prover can leave things out (the run then fails) but cannot swap them.
#![no_std]
extern crate alloc;

pub mod mpt;
pub mod rlp;

use alloc::string::String;
use alloc::vec::Vec;
use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use tiny_keccak::{Hasher, Keccak};

pub type Address = [u8; 20];
pub type Word = [u8; 32];

pub fn keccak(data: &[u8]) -> Word {
    let mut k = Keccak::v256();
    let mut out = [0u8; 32];
    k.update(data);
    k.finalize(&mut out);
    out
}

// ---- storage layout (router v3 from forge inspect of the deployed source, registries from
// their verified ERC-7201 roots, Kernel's ECDSA validator slot 0) ----
const S_STATS: u64 = 4;
const S_BOOKS: u64 = 8;
const S_HOLDS: u64 = 10;
const S_LATER: u64 = 11;
const S_OUTS: u64 = 12;
const S_TOKENS: u64 = 13;
const REP_ROOT: Word = hex32("a03d7693f2b3746b2d03f163c788147b71aa82854399a21fdf4de143ba778300");
const REP_CLIENTS: u64 = 5;
const ID_ROOT: Word = hex32("a040f782729de4970518741823ec1276cbcd41a0c7493f62d173341566a04e00");
const ID_METADATA: u64 = 1;
const ERC721_ROOT: Word = hex32("80bb2b638cc20bc4d0a60d66940f3ab4a00c1d7b313497ca82fb0b4ab0079300");
const ERC721_OWNERS: u64 = 2;
/// ERC-1967 implementation slot of the two UUPS registries.
const IMPL_SLOT: Word = hex32("360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
/// Book.wallet (slot 3, offset 0): set when an account installs the router for an agent and
/// never cleared, so a zero wallet means the account never traded for this agent.
const BOOK_WALLET: u64 = 3;
/// Router v3 trade size buckets (bucketOf) and the regular/extended session flag.
const BUCKETS: u8 = 8;

const fn nib(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        b'a'..=b'f' => c - b'a' + 10,
        _ => panic!("bad hex"),
    }
}
const fn hex32(s: &str) -> Word {
    let b = s.as_bytes();
    let mut w = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        w[i] = (nib(b[2 * i]) << 4) | nib(b[2 * i + 1]);
        i += 1;
    }
    w
}

pub fn word_u64(v: u64) -> Word {
    let mut w = [0u8; 32];
    w[24..].copy_from_slice(&v.to_be_bytes());
    w
}
pub fn word_addr(a: &Address) -> Word {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}
fn add(w: &Word, v: u64) -> Word {
    let mut out = *w;
    let mut carry = v as u128;
    for i in (0..32).rev() {
        if carry == 0 {
            break;
        }
        let s = out[i] as u128 + (carry & 0xff);
        out[i] = s as u8;
        carry = (carry >> 8) + (s >> 8);
    }
    out
}
fn mapping(key: &Word, slot: &Word) -> Word {
    let mut b = [0u8; 64];
    b[..32].copy_from_slice(key);
    b[32..].copy_from_slice(slot);
    keccak(&b)
}
/// Unsigned field of `bytes` bytes at byte `offset` from the low end of a slot.
fn field(w: &Word, offset: usize, bytes: usize) -> u128 {
    w[32 - offset - bytes..32 - offset].iter().fold(0u128, |a, &x| (a << 8) | x as u128)
}
fn signed(v: u128, bytes: usize) -> i128 {
    let bits = bytes * 8;
    if bits == 128 {
        return v as i128;
    }
    if v >> (bits - 1) & 1 == 1 {
        (v as i128) - (1i128 << bits)
    } else {
        v as i128
    }
}
fn address_of(w: &Word) -> Address {
    let mut a = [0u8; 20];
    a.copy_from_slice(&w[12..]);
    a
}

// ---- witness ----

/// Bytes serialized as one blob (serde's bytes form) rather than a sequence of single bytes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Bytes(pub Vec<u8>);

impl AsRef<[u8]> for Bytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}
impl Serialize for Bytes {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bytes(&self.0)
    }
}
impl<'de> Deserialize<'de> for Bytes {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Bytes;
            fn expecting(&self, f: &mut core::fmt::Formatter) -> core::fmt::Result {
                f.write_str("bytes")
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Bytes, E> {
                Ok(Bytes(v.to_vec()))
            }
            fn visit_byte_buf<E: de::Error>(self, v: Vec<u8>) -> Result<Bytes, E> {
                Ok(Bytes(v))
            }
        }
        d.deserialize_byte_buf(V)
    }
}

/// A 32-byte word as one byte blob (9 serialized words instead of 32).
mod word_bytes {
    use super::Word;
    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};

    pub fn serialize<S: Serializer>(w: &Word, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bytes(w)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Word, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Word;
            fn expecting(&self, f: &mut core::fmt::Formatter) -> core::fmt::Result {
                f.write_str("32 bytes")
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Word, E> {
                v.try_into().map_err(|_| E::invalid_length(v.len(), &self))
            }
        }
        d.deserialize_bytes(V)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SlotProof {
    #[serde(with = "word_bytes")]
    pub slot: Word,
    /// Indexes into `Witness::nodes`, root first.
    pub proof: Vec<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AccountProof {
    pub address: Address,
    /// Indexes into `Witness::nodes`, root first.
    pub proof: Vec<u32>,
    pub storage: Vec<SlotProof>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Asset {
    pub ticker: String,
    pub token: Address,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Witness {
    pub agent_id: u64,
    pub router: Address,
    pub registry: Address,
    pub identity: Address,
    pub validator: Address,
    pub assets: Vec<Asset>,
    /// RLP of the Robinhood Chain block header the record is counted at.
    pub header: Bytes,
    /// Every trie node of the proofs, once; each is hashed once and proofs point into it.
    pub nodes: Vec<Bytes>,
    pub accounts: Vec<AccountProof>,
}

// ---- output ----

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Totals {
    pub fills: u64,
    pub feedback_fails: u64,
    pub notional: u128,
    pub sum_cost: i128,
    /// Highest cost per 1 USDG traded, 6 decimals (router v3 `worst`); None without fills.
    pub worst: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Record {
    pub agent_id: u64,
    pub block_hash: Word,
    pub block_number: u64,
    pub timestamp: u64,
    pub router: Address,
    pub router_code_hash: Word,
    pub registry: Address,
    /// The registries' UUPS implementations; an upgrade could move the slots read here.
    pub registry_impl: Address,
    pub identity: Address,
    pub identity_impl: Address,
    pub validator: Address,
    pub validator_code_hash: Word,
    pub assets_digest: Word,
    pub identity_owner: Address,
    pub agent_wallet: Address,
    /// Clients the reputation registry lists for the agent.
    pub clients: u64,
    /// Listed clients that installed the router for this agent (the ones counted).
    pub router_clients: u64,
    pub all: Totals,
    /// Accounts whose ECDSA owner is the agent's identity owner or agent wallet.
    pub own_accounts: u64,
    pub own: Totals,
    pub realized: i128,
    /// Gains booked but still held (7-day hold, later hold, units moved out).
    pub held: u128,
}

// ---- reading proven storage ----

struct State<'a> {
    state_root: Word,
    w: &'a Witness,
    hashes: Vec<Word>,
}

struct Contract<'a> {
    root: Word,
    code_hash: Word,
    p: &'a AccountProof,
    st: &'a State<'a>,
}

impl<'a> State<'a> {
    fn contract(&'a self, a: &Address) -> Result<Contract<'a>, &'static str> {
        let p = self.w.accounts.iter().find(|x| &x.address == a).ok_or("witness: account proof missing")?;
        let raw = mpt::get(&self.state_root, &keccak(a), &p.proof, &self.w.nodes, &self.hashes)?.ok_or("account absent")?;
        let acct = rlp::decode(&raw)?;
        let f = acct.list()?;
        if f.len() != 4 {
            return Err("bad account");
        }
        let mut root = [0u8; 32];
        root.copy_from_slice(f[2].bytes()?);
        let mut code_hash = [0u8; 32];
        code_hash.copy_from_slice(f[3].bytes()?);
        Ok(Contract { root, code_hash, p, st: self })
    }
}

impl Contract<'_> {
    fn load(&self, slot: &Word) -> Result<Word, &'static str> {
        let s = self.p.storage.iter().find(|x| &x.slot == slot).ok_or("witness: storage proof missing")?;
        match mpt::get(&self.root, &keccak(slot), &s.proof, &self.st.w.nodes, &self.st.hashes)? {
            None => Ok([0u8; 32]),
            Some(v) => rlp::word(rlp::decode(&v)?.bytes()?),
        }
    }
    /// Short Solidity string or bytes (under 32 bytes); None for a long one.
    fn short(&self, slot: &Word) -> Result<Option<Vec<u8>>, &'static str> {
        let w = self.load(slot)?;
        if w[31] & 1 == 1 {
            return Ok(None);
        }
        let len = (w[31] / 2) as usize;
        if len > 31 {
            return Err("bad short string");
        }
        Ok(Some(w[..len].to_vec()))
    }
}

/// Fields the record needs from the header: hash, state root, number, time.
pub fn header(raw: &[u8]) -> Result<(Word, Word, u64, u64), &'static str> {
    let h = rlp::decode(raw)?;
    let f = h.list()?;
    if f.len() < 15 {
        return Err("bad header");
    }
    let mut state_root = [0u8; 32];
    state_root.copy_from_slice(f[3].bytes()?);
    Ok((keccak(raw), state_root, rlp::uint(f[8].bytes()?)?, rlp::uint(f[11].bytes()?)?))
}

pub fn assets_digest(assets: &[Asset]) -> Word {
    let mut b = Vec::new();
    for a in assets {
        b.push(a.ticker.len() as u8);
        b.extend_from_slice(a.ticker.as_bytes());
        b.extend_from_slice(&a.token);
    }
    keccak(&b)
}

/// Tickers are short strings (1 to 31 bytes, so the length byte is exact); no token twice.
fn check_assets(assets: &[Asset]) -> Result<(), &'static str> {
    for (i, a) in assets.iter().enumerate() {
        if a.ticker.is_empty() || a.ticker.len() > 31 {
            return Err("asset ticker length");
        }
        if assets[..i].iter().any(|x| x.token == a.token || x.ticker == a.ticker) {
            return Err("asset listed twice");
        }
    }
    Ok(())
}

fn sum_u64(a: u64, b: u64) -> Result<u64, &'static str> {
    a.checked_add(b).ok_or("overflow")
}
fn sum_u128(a: u128, b: u128) -> Result<u128, &'static str> {
    a.checked_add(b).ok_or("overflow")
}
fn sum_i128(a: i128, b: i128) -> Result<i128, &'static str> {
    a.checked_add(b).ok_or("overflow")
}

fn stats_slot(agent: &Word, account: &Word, token: &Address, bucket: u8, ext: bool) -> Word {
    let mut pre = Vec::with_capacity(160);
    pre.extend_from_slice(agent);
    pre.extend_from_slice(account);
    pre.extend_from_slice(&word_addr(token));
    pre.extend_from_slice(&word_u64(bucket as u64));
    pre.extend_from_slice(&word_u64(ext as u64));
    mapping(&keccak(&pre), &word_u64(S_STATS))
}

/// The agent's record at the header's block, from proven storage only.
///
/// Counts every router v3 stats entry (all assets, buckets and sessions, as statsOf does) of
/// each client the reputation registry lists and that installed the router for this agent.
/// A fill whose feedback the registry refused is in these stats too, as a feedback failure.
pub fn record(w: &Witness) -> Result<Record, &'static str> {
    check_assets(&w.assets)?;
    let (block_hash, state_root, block_number, timestamp) = header(&w.header.0)?;
    let st = State { state_root, w, hashes: w.nodes.iter().map(|n| keccak(&n.0)).collect() };
    let router = st.contract(&w.router)?;
    let reg = st.contract(&w.registry)?;
    let id = st.contract(&w.identity)?;
    let val = st.contract(&w.validator)?;
    let agent = word_u64(w.agent_id);

    let identity_owner = address_of(&id.load(&mapping(&agent, &add(&ERC721_ROOT, ERC721_OWNERS)))?);
    let wallet_slot = {
        let base = mapping(&agent, &add(&ID_ROOT, ID_METADATA));
        let mut b = Vec::from(&b"agentWallet"[..]);
        b.extend_from_slice(&base);
        keccak(&b)
    };
    let agent_wallet = match id.short(&wallet_slot)? {
        Some(v) if v.len() == 20 => {
            let mut a = [0u8; 20];
            a.copy_from_slice(&v);
            a
        }
        _ => [0u8; 20],
    };

    let clients_slot = mapping(&agent, &add(&REP_ROOT, REP_CLIENTS));
    let n_clients = field(&reg.load(&clients_slot)?, 0, 8) as u64;
    let clients_base = keccak(&clients_slot);
    let mut out = Record {
        agent_id: w.agent_id,
        block_hash,
        block_number,
        timestamp,
        router: w.router,
        router_code_hash: router.code_hash,
        registry: w.registry,
        registry_impl: address_of(&reg.load(&IMPL_SLOT)?),
        identity: w.identity,
        identity_impl: address_of(&id.load(&IMPL_SLOT)?),
        validator: w.validator,
        validator_code_hash: val.code_hash,
        assets_digest: assets_digest(&w.assets),
        identity_owner,
        agent_wallet,
        clients: n_clients,
        ..Default::default()
    };
    for i in 0..n_clients {
        let client = address_of(&reg.load(&add(&clients_base, i))?);
        let cw = word_addr(&client);
        let mut kb = Vec::with_capacity(64);
        kb.extend_from_slice(&cw);
        kb.extend_from_slice(&agent);
        let book_key = keccak(&kb);
        let book = mapping(&book_key, &word_u64(S_BOOKS));
        if field(&router.load(&add(&book, BOOK_WALLET))?, 0, 20) == 0 {
            continue;
        }
        out.router_clients += 1;

        let mut t = Totals::default();
        for a in &w.assets {
            for b in 0..BUCKETS {
                for ext in [false, true] {
                    let slot = stats_slot(&agent, &cw, &a.token, b, ext);
                    let w0 = router.load(&slot)?;
                    let fills = field(&w0, 0, 4) as u64;
                    if fills == 0 {
                        continue;
                    }
                    let w1 = router.load(&add(&slot, 1))?;
                    t.fills = sum_u64(t.fills, fills)?;
                    t.feedback_fails = sum_u64(t.feedback_fails, field(&w0, 4, 4) as u64)?;
                    t.notional = sum_u128(t.notional, field(&w0, 8, 16))?;
                    let worst = signed(field(&w0, 24, 8), 8) as i64;
                    t.worst = Some(t.worst.map_or(worst, |x| x.max(worst)));
                    t.sum_cost = sum_i128(t.sum_cost, signed(field(&w1, 0, 16), 16))?;
                }
            }
        }
        out.realized = sum_i128(out.realized, signed(field(&router.load(&book)?, 0, 16), 16))?;
        let tok_slot = mapping(&book_key, &word_u64(S_TOKENS));
        let n_tok = field(&router.load(&tok_slot)?, 0, 8) as u64;
        let tok_base = keccak(&tok_slot);
        for j in 0..n_tok {
            let stock = router.load(&add(&tok_base, j))?;
            for (root, off) in [(S_HOLDS, 0usize), (S_LATER, 0), (S_OUTS, 16)] {
                let s = mapping(&stock, &mapping(&book_key, &word_u64(root)));
                out.held = sum_u128(out.held, field(&router.load(&s)?, off, 16))?;
            }
        }
        let owner = address_of(&val.load(&mapping(&cw, &[0u8; 32]))?);
        merge(&mut out.all, &t)?;
        if owner != [0u8; 20] && (owner == identity_owner || owner == agent_wallet) {
            out.own_accounts += 1;
            merge(&mut out.own, &t)?;
        }
    }
    Ok(out)
}

fn merge(a: &mut Totals, t: &Totals) -> Result<(), &'static str> {
    a.fills = sum_u64(a.fills, t.fills)?;
    a.feedback_fails = sum_u64(a.feedback_fails, t.feedback_fails)?;
    a.notional = sum_u128(a.notional, t.notional)?;
    a.sum_cost = sum_i128(a.sum_cost, t.sum_cost)?;
    if let Some(x) = t.worst {
        a.worst = Some(a.worst.map_or(x, |y| y.max(x)));
    }
    Ok(())
}

// ---- journal: abi.encode of the record, every field one 32-byte word ----

/// Version of the journal layout; a verifier must check it.
pub const JOURNAL_VERSION: u64 = 1;

fn int_word(v: i128) -> Word {
    let mut w = if v < 0 { [0xffu8; 32] } else { [0u8; 32] };
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}
fn uint_word(v: u128) -> Word {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

fn totals_words(t: &Totals, out: &mut Vec<Word>) {
    out.push(uint_word(t.fills as u128));
    out.push(uint_word(t.feedback_fails as u128));
    out.push(uint_word(t.notional));
    out.push(int_word(t.sum_cost));
    out.push(uint_word(t.worst.is_some() as u128));
    out.push(int_word(t.worst.unwrap_or(0) as i128));
}

/// Field order: version, agentId, blockHash, blockNumber, timestamp, router, routerCodeHash,
/// registry, registryImpl, identity, identityImpl, validator, validatorCodeHash, assetsDigest,
/// identityOwner, agentWallet, clients, routerClients, all (fills, feedbackFails, notional,
/// sumCost, hasWorst, worst), ownAccounts, own (same six), realized, held.
pub fn journal(r: &Record) -> Vec<u8> {
    let mut w: Vec<Word> = Vec::new();
    w.push(word_u64(JOURNAL_VERSION));
    w.push(word_u64(r.agent_id));
    w.push(r.block_hash);
    w.push(word_u64(r.block_number));
    w.push(word_u64(r.timestamp));
    w.push(word_addr(&r.router));
    w.push(r.router_code_hash);
    w.push(word_addr(&r.registry));
    w.push(word_addr(&r.registry_impl));
    w.push(word_addr(&r.identity));
    w.push(word_addr(&r.identity_impl));
    w.push(word_addr(&r.validator));
    w.push(r.validator_code_hash);
    w.push(r.assets_digest);
    w.push(word_addr(&r.identity_owner));
    w.push(word_addr(&r.agent_wallet));
    w.push(word_u64(r.clients));
    w.push(word_u64(r.router_clients));
    totals_words(&r.all, &mut w);
    w.push(word_u64(r.own_accounts));
    totals_words(&r.own, &mut w);
    w.push(int_word(r.realized));
    w.push(uint_word(r.held));
    w.concat()
}
