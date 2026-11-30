//! Witness JSON (hex strings, as record/test/zkwitness.ts writes it) and record JSON.
use fillmark_zk_core::{AccountProof, Asset, Bytes, Record, SlotProof, Witness};
use serde_json::{json, Value};
use std::collections::HashMap;

fn hex(v: &Value) -> Vec<u8> {
    let s = v.as_str().expect("hex string");
    let s = s.strip_prefix("0x").unwrap_or(s);
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect()
}
fn fixed<const N: usize>(v: &Value) -> [u8; N] {
    let b = hex(v);
    let mut out = [0u8; N];
    out[N - b.len()..].copy_from_slice(&b);
    out
}
fn h(b: &[u8]) -> String {
    let mut s = String::from("0x");
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

/// Each distinct trie node goes into `nodes` once; proofs become indexes into it.
pub fn witness(v: &Value) -> Witness {
    let mut nodes: Vec<Bytes> = Vec::new();
    let mut index: HashMap<Vec<u8>, u32> = HashMap::new();
    let mut refs = |list: &Value| -> Vec<u32> {
        list.as_array()
            .unwrap()
            .iter()
            .map(|x| {
                let b = hex(x);
                *index.entry(b.clone()).or_insert_with(|| {
                    nodes.push(Bytes(b));
                    (nodes.len() - 1) as u32
                })
            })
            .collect()
    };
    let accounts = v["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| AccountProof {
            address: fixed(&a["address"]),
            proof: refs(&a["proof"]),
            storage: a["storage"].as_array().unwrap().iter().map(|s| SlotProof { slot: fixed(&s["slot"]), proof: refs(&s["proof"]) }).collect(),
        })
        .collect();
    Witness {
        agent_id: v["agentId"].as_u64().expect("agentId"),
        router: fixed(&v["router"]),
        registry: fixed(&v["registry"]),
        identity: fixed(&v["identity"]),
        validator: fixed(&v["validator"]),
        assets: v["assets"].as_array().unwrap().iter().map(|a| Asset { ticker: a["ticker"].as_str().unwrap().to_string(), token: fixed(&a["token"]) }).collect(),
        header: Bytes(hex(&v["header"])),
        nodes,
        accounts,
    }
}

pub fn record_json(r: &Record) -> Value {
    let t = |t: &fillmark_zk_core::Totals| json!({ "fills": t.fills, "feedbackFails": t.feedback_fails, "notional": t.notional.to_string(), "sumCost": t.sum_cost.to_string(), "worst": t.worst.map(|x| x.to_string()) });
    json!({
        "agentId": r.agent_id, "blockHash": h(&r.block_hash), "blockNumber": r.block_number, "timestamp": r.timestamp,
        "router": h(&r.router), "routerCodeHash": h(&r.router_code_hash), "registryImpl": h(&r.registry_impl), "identityImpl": h(&r.identity_impl),
        "validatorCodeHash": h(&r.validator_code_hash), "assetsDigest": h(&r.assets_digest),
        "identityOwner": h(&r.identity_owner), "agentWallet": h(&r.agent_wallet),
        "clients": r.clients, "routerClients": r.router_clients, "all": t(&r.all), "ownAccounts": r.own_accounts, "own": t(&r.own),
        "realized": r.realized.to_string(), "held": r.held.to_string(),
    })
}

pub fn hex_str(b: &[u8]) -> String {
    h(b)
}
