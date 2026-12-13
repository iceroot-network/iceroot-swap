//! Sign transfers and fixed-supply asset fixtures for a disposable development network.
use std::io::{self, Read};

use heartwood_crypto::transactions::builders::Builder;
use heartwood_crypto::transactions::codec::UnsignedTransaction;
use heartwood_crypto::transactions::types::Operation;
use heartwood_primitives::address::Hrp;
use heartwood_primitives::{Address, Amount, hex};
use iceroot_swap_signer::{Fees, Network, Result, Wallet, rules, transaction_json};
use serde::Deserialize;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    network: Network,
    seed: ZeroizingSeed,
    maker: String,
    taker: String,
    nonce: String,
    copper: String,
    nickel: String,
    transfer_fees: Fees,
    create_fees: Fees,
}

// Parse the disposable genesis seed once and wipe both representations on drop.
struct ZeroizingSeed(Zeroizing<[u8; 32]>);

impl<'de> Deserialize<'de> for ZeroizingSeed {
    fn deserialize<D: serde::Deserializer<'de>>(value: D) -> std::result::Result<Self, D::Error> {
        let seed = Zeroizing::new(String::deserialize(value)?);
        hex::decode_array(&seed)
            .map(|bytes| Self(Zeroizing::new(bytes)))
            .map_err(serde::de::Error::custom)
    }
}

fn fixture(input: Input) -> Result<Vec<serde_json::Value>> {
    let error = |error: heartwood_crypto::transactions::builders::BuildError| error.to_string();
    let scope = input.network.scope()?;
    if scope.chain.chain_id != 27668 {
        return Err("This fixture only signs for a local development network".into());
    }
    let wallet = Wallet::from_devnet_seed(input.seed.0)?;
    let maker = Address::parse(&input.maker, Hrp::Tice).map_err(|e| e.to_string())?;
    let taker = Address::parse(&input.taker, Hrp::Tice).map_err(|e| e.to_string())?;
    let next: u64 = input.nonce.parse().map_err(|_| "Invalid fixture nonce")?;
    let rules = rules();
    let sign = |nonce,
                fees: &Fees,
                make: &dyn Fn(&Builder<'_>) -> Result<UnsignedTransaction<Operation>>|
     -> Result<serde_json::Value> {
        let builder = Builder::new(wallet.address(), nonce, Amount::ZERO, &scope, &rules);
        let prototype = builder
            .sign(&make(&builder)?, &[wallet.member()])
            .map_err(error)?;
        let fee = fees.for_transaction(&prototype)?;
        let builder = Builder::new(wallet.address(), nonce, Amount::new(fee), &scope, &rules);
        let transaction = builder
            .sign(&make(&builder)?, &[wallet.member()])
            .map_err(error)?;
        Ok(transaction_json(&transaction))
    };
    let root = Amount::new(20_000_000_000_000_000_000);
    Ok(vec![
        sign(next, &input.transfer_fees, &|builder| {
            builder
                .transfer(&[(maker, root), (taker, root)])
                .map_err(error)
        })?,
        sign(next + 1, &input.create_fees, &|builder| {
            builder
                .asset_create(
                    "Swap Copper",
                    &input.copper,
                    2,
                    100_000,
                    None,
                    &[(maker, 30_000)],
                )
                .map_err(error)
        })?,
        sign(next + 2, &input.create_fees, &|builder| {
            builder
                .asset_create(
                    "Swap Nickel",
                    &input.nickel,
                    2,
                    100_000,
                    None,
                    &[(taker, 30_000)],
                )
                .map_err(error)
        })?,
    ])
}

fn main() -> Result<()> {
    let mut request = Zeroizing::new(String::new());
    io::stdin()
        .lock()
        .read_to_string(&mut request)
        .map_err(|error| error.to_string())?;
    let input = serde_json::from_str(&request).map_err(|error| error.to_string())?;
    let result = fixture(input)?;
    println!(
        "{}",
        serde_json::to_string(&result).map_err(|error| error.to_string())?
    );
    Ok(())
}
