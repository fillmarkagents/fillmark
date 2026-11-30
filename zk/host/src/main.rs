//! fillmark-zk record <witness.json>    the record and its journal, computed natively
//! fillmark-zk execute <witness.json>   runs the SP1 program: cycles, prover gas, journal check
//! fillmark-zk vkey                     the program's verification key hash
//! fillmark-zk quote <witness.json>     prover gas, network prices and the requester's balance
//! fillmark-zk request <witness.json>   Groth16 proof on the Succinct Prover Network; writes
//!                                      <witness>.proof.json (needs NETWORK_PRIVATE_KEY)
mod witness_json;

use fillmark_zk_core::{journal, record};
use serde_json::json;
use witness_json::{hex_str, record_json, witness};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(String::as_str).unwrap_or("");
    if cmd == "vkey" {
        #[cfg(feature = "sp1")]
        return sp1::vkey();
    }
    let Some(path) = args.get(2) else {
        eprintln!("usage: fillmark-zk <record|execute|request> <witness.json> | fillmark-zk vkey");
        std::process::exit(2);
    };
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).expect("read witness")).expect("witness json");
    let w = witness(&v);
    let r = record(&w).unwrap_or_else(|e| panic!("record: {e}"));
    match cmd {
        "record" => println!("{}", serde_json::to_string_pretty(&json!({ "record": record_json(&r), "journal": hex_str(&journal(&r)) })).unwrap()),
        #[cfg(feature = "sp1")]
        "execute" => sp1::execute(&w, &journal(&r)),
        #[cfg(feature = "sp1")]
        "quote" => sp1::quote(&w),
        #[cfg(feature = "sp1")]
        "request" => sp1::request(&w, &journal(&r), path),
        _ => {
            eprintln!("unknown command {cmd} (execute, vkey and request need the sp1 feature)");
            std::process::exit(2);
        }
    }
}

#[cfg(feature = "sp1")]
mod sp1 {
    use super::*;
    use fillmark_zk_core::Witness;
    use sp1_sdk::network::NetworkMode;
    use sp1_sdk::prelude::*;
    use sp1_sdk::ProverClient;
    use std::time::{Duration, Instant};

    /// sha256 of the program file built with SP1's Docker image (see zk/README.md).
    const ELF_SHA256: &str = "6d447afbf63b5e13d991eb108489f669f39c732367deab106bb75ae511ac71ba";

    /// The program file from FILLMARK_ZK_ELF (default program/elf/fillmark-record), only if it
    /// is the pinned build.
    fn elf() -> Elf {
        use sha2::{Digest, Sha256};
        let path = std::env::var("FILLMARK_ZK_ELF").unwrap_or_else(|_| "program/elf/fillmark-record".into());
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read program file {path}: {e}"));
        let h = hex_str(&Sha256::digest(&bytes));
        assert_eq!(h, format!("0x{ELF_SHA256}"), "program file {path} is not the pinned build");
        Elf::Dynamic(bytes.into())
    }

    fn stdin(w: &Witness) -> SP1Stdin {
        let mut s = SP1Stdin::new();
        s.write(w);
        s
    }

    #[tokio::main]
    pub async fn vkey() {
        let client = ProverClient::builder().light().build().await;
        let pk = client.setup(elf()).await.expect("setup");
        println!("{}", json!({ "vkey": pk.verifying_key().bytes32() }));
    }

    #[tokio::main]
    pub async fn execute(w: &Witness, native: &[u8]) {
        let client = ProverClient::builder().light().build().await;
        let t = Instant::now();
        let (pv, report) = client.execute(elf(), stdin(w)).calculate_gas(true).await.expect("execute");
        assert_eq!(pv.as_slice(), native, "program output differs from the native record");
        println!("{}", json!({
            "cycles": report.total_instruction_count(), "gas": report.gas(), "seconds": t.elapsed().as_secs_f64(),
            "journalMatchesNative": true,
        }));
    }

    // PROVE has 18 decimals.
    fn prove_units(wei: u128) -> String {
        format!("{}.{:018}", wei / 10u128.pow(18), wei % 10u128.pow(18))
    }

    #[tokio::main]
    pub async fn quote(w: &Witness) {
        use sp1_sdk::network::proto::GetProofRequestParamsResponse;
        use sp1_sdk::SP1ProofMode;
        let light = ProverClient::builder().light().build().await;
        let (_, report) = light.execute(elf(), stdin(w)).calculate_gas(true).await.expect("execute");
        let gas = report.gas().expect("gas") as u128;
        let client = ProverClient::builder().network_for(NetworkMode::Mainnet).build().await;
        let balance = client.get_balance().await.expect("balance");
        let GetProofRequestParamsResponse::Auction(p) = client.get_proof_request_params(SP1ProofMode::Groth16).await.expect("params") else {
            panic!("no auction parameters");
        };
        let base_fee: u128 = p.base_fee.parse().expect("base fee");
        let max_pgu: u128 = p.max_price_per_pgu.parse().expect("max price");
        let floor: u128 = p.network_floor_price_per_pgu.parse().unwrap_or(0);
        // The SDK caps a request at base fee + gas limit x (server max price x 120%).
        let cap = base_fee + gas * max_pgu * 120 / 100;
        println!("{}", json!({
            "cycles": report.total_instruction_count(), "gasPGU": gas,
            "baseFee": prove_units(base_fee), "maxPricePerPGU": max_pgu.to_string(), "floorPricePerPGU": floor.to_string(),
            "atFloorPROVE": prove_units(base_fee + gas * floor), "capPROVE": prove_units(cap),
            "balancePROVE": prove_units(balance.to::<u128>()),
        }));
    }

    #[tokio::main]
    pub async fn request(w: &Witness, native: &[u8], path: &str) {
        let client = ProverClient::builder().network_for(NetworkMode::Mainnet).build().await;
        let pk = client.setup(elf()).await.expect("setup");
        let vk = pk.verifying_key().clone();
        let t = Instant::now();
        let proof = client
            .prove(&pk, stdin(w))
            .groth16()
            .timeout(Duration::from_secs(3600))
            .await
            .expect("network proof");
        let secs = t.elapsed().as_secs_f64();
        // Kept before any check, so a paid proof is never lost.
        proof.save(format!("{path}.sp1proof.bin")).expect("save proof");
        assert_eq!(proof.public_values.as_slice(), native, "proven output differs from the native record");
        client.verify(&proof, &vk, None).expect("proof does not verify");
        // What SP1VerifierGroth16 v6.1.0 on Base requires: its 4-byte key selector, exit code 0
        // and the public values hashed with sha256 (the SDK check also accepts blake3).
        let bytes = proof.bytes();
        assert_eq!(bytes.len(), 356, "unexpected Groth16 proof length");
        assert_eq!(bytes[..4], [0x43, 0x88, 0xa2, 0x1c], "proof is not for the v6.1.0 Groth16 verifier");
        let sp1_sdk::SP1Proof::Groth16(g) = &proof.proof else { panic!("not a Groth16 proof") };
        assert_eq!(g.public_inputs[1], proof.public_values.hash_bn254().to_string(), "public values not hashed with sha256");
        assert_eq!(g.public_inputs[2], "0", "exit code is not zero");
        let out = json!({
            "vkey": vk.bytes32(), "publicValues": hex_str(proof.public_values.as_slice()),
            "proof": hex_str(&proof.bytes()), "seconds": secs,
        });
        let file = format!("{path}.proof.json");
        std::fs::write(&file, serde_json::to_string_pretty(&out).unwrap()).expect("write proof");
        println!("{}", json!({ "verified": true, "seconds": secs, "vkey": vk.bytes32(), "proofFile": file }));
    }
}
