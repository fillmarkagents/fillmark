//! Minimal strict RLP decoding: canonical lengths only, no trailing bytes.

use alloc::vec::Vec;

#[derive(Debug, Clone, PartialEq)]
pub enum Item<'a> {
    Bytes(&'a [u8]),
    List(Vec<Item<'a>>, &'a [u8]),
}

impl<'a> Item<'a> {
    pub fn bytes(&self) -> Result<&'a [u8], &'static str> {
        match self {
            Item::Bytes(b) => Ok(b),
            Item::List(..) => Err("rlp: expected bytes"),
        }
    }
    pub fn list(&self) -> Result<&[Item<'a>], &'static str> {
        match self {
            Item::List(l, _) => Ok(l),
            Item::Bytes(_) => Err("rlp: expected list"),
        }
    }
}

fn be_len(b: &[u8]) -> Result<usize, &'static str> {
    if b.is_empty() || b[0] == 0 || b.len() > 4 {
        return Err("rlp: bad length");
    }
    Ok(b.iter().fold(0usize, |a, &x| (a << 8) | x as usize))
}

/// Decodes one item at the start of `data`; returns it and the bytes it used.
fn item(data: &[u8]) -> Result<(Item<'_>, usize), &'static str> {
    let p = *data.first().ok_or("rlp: empty")?;
    let take = |start: usize, len: usize| data.get(start..start + len).ok_or("rlp: short");
    match p {
        0x00..=0x7f => Ok((Item::Bytes(&data[..1]), 1)),
        0x80..=0xb7 => {
            let len = (p - 0x80) as usize;
            let b = take(1, len)?;
            if len == 1 && b[0] < 0x80 {
                return Err("rlp: non-canonical byte");
            }
            Ok((Item::Bytes(b), 1 + len))
        }
        0xb8..=0xbf => {
            let ll = (p - 0xb7) as usize;
            let len = be_len(take(1, ll)?)?;
            if len < 56 {
                return Err("rlp: non-canonical length");
            }
            Ok((Item::Bytes(take(1 + ll, len)?), 1 + ll + len))
        }
        0xc0..=0xf7 => {
            let len = (p - 0xc0) as usize;
            let body = take(1, len)?;
            Ok((Item::List(items(body)?, &data[..1 + len]), 1 + len))
        }
        0xf8..=0xff => {
            let ll = (p - 0xf7) as usize;
            let len = be_len(take(1, ll)?)?;
            if len < 56 {
                return Err("rlp: non-canonical length");
            }
            let body = take(1 + ll, len)?;
            Ok((Item::List(items(body)?, &data[..1 + ll + len]), 1 + ll + len))
        }
    }
}

fn items(mut body: &[u8]) -> Result<Vec<Item<'_>>, &'static str> {
    let mut out = Vec::new();
    while !body.is_empty() {
        let (it, used) = item(body)?;
        out.push(it);
        body = &body[used..];
    }
    Ok(out)
}

/// Decodes `data` as exactly one item.
pub fn decode(data: &[u8]) -> Result<Item<'_>, &'static str> {
    let (it, used) = item(data)?;
    if used != data.len() {
        return Err("rlp: trailing bytes");
    }
    Ok(it)
}

/// Big-endian unsigned integer of at most 32 bytes, as a 32-byte word.
pub fn word(b: &[u8]) -> Result<[u8; 32], &'static str> {
    if b.len() > 32 || (b.len() > 1 && b[0] == 0) {
        return Err("rlp: bad integer");
    }
    let mut w = [0u8; 32];
    w[32 - b.len()..].copy_from_slice(b);
    Ok(w)
}

pub fn uint(b: &[u8]) -> Result<u64, &'static str> {
    if b.len() > 8 || (b.len() > 1 && b[0] == 0) {
        return Err("rlp: bad integer");
    }
    Ok(b.iter().fold(0u64, |a, &x| (a << 8) | x as u64))
}
