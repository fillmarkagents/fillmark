// The zkVM program: reads a witness, computes the agent's record from proven storage, and
// commits it ABI-encoded so a Solidity verifier can read it.
#![no_main]
sp1_zkvm::entrypoint!(main);

use fillmark_zk_core::{journal, record, Witness};

pub fn main() {
    let w: Witness = sp1_zkvm::io::read();
    let r = record(&w).expect("record");
    sp1_zkvm::io::commit_slice(&journal(&r));
}
