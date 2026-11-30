//! Merkle-Patricia proof checks for eth_getProof answers.

use crate::rlp::{decode, Item};
use crate::Bytes;
use alloc::vec::Vec;

fn nibbles(key: &[u8; 32]) -> [u8; 64] {
    let mut n = [0u8; 64];
    for (i, b) in key.iter().enumerate() {
        n[2 * i] = b >> 4;
        n[2 * i + 1] = b & 15;
    }
    n
}

/// Compact (hex-prefix) path: the nibbles and whether the node is a leaf.
fn compact(p: &[u8]) -> Result<(Vec<u8>, bool), &'static str> {
    let first = *p.first().ok_or("mpt: empty path")?;
    let flag = first >> 4;
    if flag > 3 {
        return Err("mpt: bad path flag");
    }
    let mut out = Vec::with_capacity(p.len() * 2);
    if flag & 1 == 1 {
        out.push(first & 15);
    } else if first & 15 != 0 {
        return Err("mpt: bad path padding");
    }
    for b in &p[1..] {
        out.push(b >> 4);
        out.push(b & 15);
    }
    Ok((out, flag >= 2))
}

/// The value stored under `keccak(key)` in the trie with `root`, or None when the proof
/// shows the key is absent. `proof` indexes `nodes`, whose hashes the caller computed once;
/// every node is checked against the hash that points to it.
pub fn get(root: &[u8; 32], hashed_key: &[u8; 32], proof: &[u32], nodes: &[Bytes], hashes: &[[u8; 32]]) -> Result<Option<Vec<u8>>, &'static str> {
    let path = nibbles(hashed_key);
    let mut at = 0usize;
    let mut want: [u8; 32] = *root;
    let mut refs = proof.iter();
    // A child is either a 32-byte hash (the next proof node) or a node embedded in its parent.
    let mut embedded: Option<Vec<u8>> = None;
    loop {
        let e = embedded.take();
        let raw: &[u8] = match &e {
            Some(e) => e,
            None => {
                let i = *refs.next().ok_or("mpt: proof ended early")? as usize;
                if hashes.get(i).ok_or("mpt: bad node index")? != &want {
                    return Err("mpt: node hash mismatch");
                }
                &nodes[i].0
            }
        };
        let node = decode(raw)?;
        let items = node.list()?;
        let next: &Item = match items.len() {
            17 => {
                if at == 64 {
                    let v = items[16].bytes()?;
                    return Ok(if v.is_empty() { None } else { Some(v.to_vec()) });
                }
                let c = &items[path[at] as usize];
                at += 1;
                c
            }
            2 => {
                let (p, leaf) = compact(items[0].bytes()?)?;
                if at + p.len() > 64 || path[at..at + p.len()] != p[..] {
                    return Ok(None);
                }
                at += p.len();
                if leaf {
                    if at != 64 {
                        return Err("mpt: leaf before the end of the key");
                    }
                    return Ok(Some(items[1].bytes()?.to_vec()));
                }
                &items[1]
            }
            _ => return Err("mpt: bad node"),
        };
        match next {
            Item::Bytes(b) if b.is_empty() => return Ok(None),
            Item::Bytes(b) if b.len() == 32 => want.copy_from_slice(b),
            Item::List(_, enc) if enc.len() < 32 => embedded = Some(enc.to_vec()),
            _ => return Err("mpt: bad child reference"),
        }
        if refs.len() == 0 && embedded.is_none() {
            return Err("mpt: proof ended early");
        }
    }
}
