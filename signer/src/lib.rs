use std::fmt::Display;

#[cfg(target_arch = "wasm32")]
use heartwood_crypto::assets::{Swap, SwapOffer};
#[cfg(target_arch = "wasm32")]
use heartwood_crypto::transactions::builders::Builder;
use heartwood_crypto::transactions::types::Operation;
#[cfg(target_arch = "wasm32")]
use heartwood_crypto::transactions::{Authentication, Witness, verify_offer_witness};
use heartwood_crypto::transactions::{MemberKey, Transaction, TxRules, public_key_of};
use heartwood_crypto::utils::fee_floor::fee_floor;
use heartwood_primitives::address::Hrp;
#[cfg(target_arch = "wasm32")]
use heartwood_primitives::mldsa::{AfterAccept, CrossCheckPolicy, SIGNATURE_LEN, Sampling};
use heartwood_primitives::mldsa::{MlDsaSeed, self_test_has_passed, selftest};
use heartwood_primitives::signing::{ChainIdentity, SigningContext, SigningScope};
use heartwood_primitives::{Address, AnySecretKey, hex};
#[cfg(target_arch = "wasm32")]
use heartwood_primitives::{Amount, AnyPublicKey, AnySignature, AssetId, SchemeId};
use serde::Deserialize;
use serde_json::{Value, json};
#[cfg(not(target_arch = "wasm32"))]
use zeroize::Zeroizing;

pub const TESTNET_GENESIS: &str =
    "355df584875be7a1f2d5c581afc3e6cb161e70fc9ea114922336139c16a9f454";

pub type Result<T> = std::result::Result<T, String>;

fn message(error: impl Display) -> String {
    error.to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    network: String,
    chain_id: u64,
    genesis_hash: String,
}

impl Network {
    pub fn scope(&self) -> Result<SigningScope> {
        match (self.network.as_str(), self.chain_id) {
            ("testnet", 17668) if self.genesis_hash == TESTNET_GENESIS => {}
            ("devnet", 27668) => {}
            _ => return Err("The test signer requires IceRoot testnet or devnet".into()),
        }
        Ok(SigningScope {
            chain: ChainIdentity {
                chain_id: self.chain_id,
                genesis_hash: hex::decode_array(&self.genesis_hash).map_err(message)?,
                hrp: Hrp::Tice,
            },
            context: SigningContext::Chain,
        })
    }
}

pub fn rules() -> TxRules {
    let mut rules = TxRules::default();
    rules.seedbed.assets = true;
    rules.seedbed.swaps = true;
    rules
}

pub fn check_primitives() -> Result<()> {
    if !self_test_has_passed() {
        selftest::run().map_err(message)?;
    }
    Ok(())
}

pub struct Wallet(AnySecretKey);

impl Wallet {
    pub fn generate() -> Result<Self> {
        check_primitives()?;
        Ok(Self(AnySecretKey::MlDsa65(
            MlDsaSeed::generate().map_err(message)?,
        )))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_devnet_seed(seed: Zeroizing<[u8; 32]>) -> Result<Self> {
        check_primitives()?;
        Ok(Self(AnySecretKey::MlDsa65(MlDsaSeed::from_bytes(seed))))
    }

    pub fn address(&self) -> Address {
        Address::from_public_key(&public_key_of(&self.0))
    }

    pub fn member(&self) -> MemberKey<'_> {
        MemberKey {
            member: 0,
            secret: &self.0,
        }
    }

    #[cfg(target_arch = "wasm32")]
    fn offer(&self, network: &Network, input: &OfferInput) -> Result<String> {
        let scope = network.scope()?;
        let rules = rules();
        let maker_nonce = input.maker_nonce.parse().map_err(message)?;
        if input.carry_key != (maker_nonce == 0) {
            return Err("Unexpected maker authentication state".into());
        }
        let maker = self.address();
        let offer = SwapOffer::new(
            maker,
            AssetId::parse_hex(&input.give_asset).map_err(message)?,
            input.give_amount.parse().map_err(message)?,
            AssetId::parse_hex(&input.want_asset).map_err(message)?,
            input.want_amount.parse().map_err(message)?,
            input.expiry_height,
            maker_nonce,
        )
        .map_err(message)?;
        let builder = Builder::new(maker, 0, Amount::ZERO, &scope, &rules);
        let witness = builder
            .sign_offer(&offer, &[self.member()], input.carry_key)
            .map_err(message)?;
        let swap = Swap::new(offer, witness, rules.max_witness_entries).map_err(message)?;
        Ok(hex::encode(&swap.to_bytes()))
    }

    #[cfg(target_arch = "wasm32")]
    fn take(
        &self,
        network: &Network,
        input: &TakeInput,
        approved_fee: Option<&str>,
    ) -> Result<Value> {
        let scope = network.scope()?;
        let rules = rules();
        let (swap, nonce, fee) = preview(self.address(), &scope, &rules, input)?;
        let Some(approved_fee) = approved_fee else {
            return Ok(json!({ "fee": fee.to_string() }));
        };
        if approved_fee != fee.to_string() {
            return Err("The network fee changed. Review the swap again".into());
        }
        let builder = Builder::new(self.address(), nonce, Amount::new(fee), &scope, &rules);
        let unsigned = builder
            .swap(*swap.offer(), swap.witness().to_vec())
            .map_err(message)?;
        let transaction = builder.sign(&unsigned, &[self.member()]).map_err(message)?;
        Ok(transaction_json(&transaction))
    }
}

#[cfg(target_arch = "wasm32")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfferInput {
    give_asset: String,
    give_amount: String,
    want_asset: String,
    want_amount: String,
    expiry_height: u32,
    maker_nonce: String,
    carry_key: bool,
}

#[cfg(target_arch = "wasm32")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TakeInput {
    body: String,
    maker_key: Option<String>,
    taker_nonce: String,
    fees: Fees,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fees {
    min_fee: String,
    witness_allowance: u64,
    addon_bytes: u64,
}

impl Fees {
    pub fn for_transaction(&self, transaction: &Transaction<Operation>) -> Result<u128> {
        fee_floor(
            transaction.len() as u64,
            transaction.signature_count() as u64,
            self.witness_allowance,
            u128::from(self.addon_bytes),
            self.min_fee.parse().map_err(message)?,
        )
        .map_err(message)
    }
}

pub fn transaction_json(transaction: &Transaction<Operation>) -> Value {
    json!({
        "transaction": hex::encode(transaction.bytes()),
        "hash": hex::encode(&transaction.id().0)
    })
}

#[cfg(target_arch = "wasm32")]
fn read_swap(body: &str, rules: &TxRules) -> Result<Swap> {
    if body.len() > 2 * rules.max_transaction_bytes {
        return Err("Quote is too large".into());
    }
    let bytes = hex::decode(body).map_err(message)?;
    let swap = Swap::from_bytes(&bytes, rules.max_witness_entries).map_err(message)?;
    if swap.witness().len() != 1
        || swap.witness()[0].member != 0
        || hex::encode(&swap.to_bytes()) != body
    {
        return Err("Expected a canonical single-key offer".into());
    }
    Ok(swap)
}

#[cfg(target_arch = "wasm32")]
fn verify_maker(
    swap: &Swap,
    registered_key: Option<&str>,
    scope: &SigningScope,
) -> Result<AnyPublicKey> {
    check_primitives()?;
    let key = match (registered_key, swap.carried_key()) {
        (Some(key), None) => {
            let bytes = hex::decode(key).map_err(message)?;
            AnyPublicKey::from_bytes(SchemeId::MlDsa65, &bytes).map_err(message)?
        }
        (None, Some(key)) if Address::from_public_key(key) == *swap.offer().maker() => key.clone(),
        _ => return Err("Quote does not match the maker's account key on this chain".into()),
    };
    let policy = CrossCheckPolicy {
        transactions: Sampling { every: 0 },
        consensus_objects: AfterAccept,
    };
    verify_offer_witness(swap, &Authentication::Key(key.clone()), scope, &policy)
        .map_err(message)?;
    Ok(key)
}

#[cfg(target_arch = "wasm32")]
fn quote_terms(body: &str) -> Result<Value> {
    let swap = read_swap(body, &rules())?;
    let offer = swap.offer();
    Ok(json!({
        "offerId": hex::encode(offer.id().as_bytes()),
        "maker": offer.maker().to_text(Hrp::Tice),
        "makerNonce": offer.maker_nonce().to_string(),
        "expiryHeight": offer.expiry_height(),
        "giveAsset": hex::encode(offer.give_asset().as_bytes()),
        "giveAmount": offer.give_amount().to_string(),
        "wantAsset": hex::encode(offer.want_asset().as_bytes()),
        "wantAmount": offer.want_amount().to_string(),
    }))
}

#[cfg(target_arch = "wasm32")]
fn preview(
    taker: Address,
    scope: &SigningScope,
    rules: &TxRules,
    input: &TakeInput,
) -> Result<(Swap, u64, u128)> {
    let swap = read_swap(&input.body, rules)?;
    let key = verify_maker(&swap, input.maker_key.as_deref(), scope)?;
    if *swap.offer().maker() == taker {
        return Err("Use a different wallet to take this quote".into());
    }
    let nonce = input.taker_nonce.parse().map_err(message)?;
    // Use an address matching the placeholder key for the length-only transaction.
    // Actual signing always builds a fresh transaction with the real taker.
    let shape_sender = if nonce == 1 {
        Address::from_public_key(&key)
    } else {
        taker
    };
    let builder = Builder::new(shape_sender, nonce, Amount::ZERO, scope, rules);
    let unsigned = builder
        .swap(*swap.offer(), swap.witness().to_vec())
        .map_err(message)?;
    // The codec checks witness shape; a placeholder supplies its byte length before approval.
    let shape = Witness {
        scheme: SchemeId::MlDsa65,
        member: 0,
        public_key: (nonce == 1).then_some(key),
        signature: AnySignature::from_bytes(SchemeId::MlDsa65, &[0; SIGNATURE_LEN])
            .map_err(message)?,
    };
    let skeleton = Transaction::from_parts(&unsigned, &[shape], rules).map_err(message)?;
    let fee = input.fees.for_transaction(&skeleton)?;
    if skeleton.len() > 32768 || nonce == 0 {
        return Err("Unsupported swap size or nonce".into());
    }
    Ok((swap, nonce, fee))
}

#[cfg(target_arch = "wasm32")]
mod file;
#[cfg(target_arch = "wasm32")]
mod browser {
    use super::*;
    use wasm_bindgen::prelude::*;

    fn js_error(error: impl Display) -> JsError {
        JsError::new(&error.to_string())
    }

    #[wasm_bindgen]
    pub struct TestWallet(Wallet);

    #[wasm_bindgen]
    impl TestWallet {
        #[wasm_bindgen(constructor)]
        pub fn new() -> std::result::Result<TestWallet, JsError> {
            Wallet::generate().map(TestWallet).map_err(js_error)
        }

        pub fn address(&self) -> String {
            self.0.address().to_text(Hrp::Tice)
        }

        pub fn sign_quote(
            &self,
            network: &str,
            input: &str,
        ) -> std::result::Result<String, JsError> {
            let network = serde_json::from_str(network).map_err(js_error)?;
            let input = serde_json::from_str(input).map_err(js_error)?;
            self.0.offer(&network, &input).map_err(js_error)
        }

        pub fn review_take(
            &self,
            network: &str,
            input: &str,
        ) -> std::result::Result<String, JsError> {
            self.take(network, input, None)
        }

        pub fn sign_take(
            &self,
            network: &str,
            input: &str,
            approved_fee: &str,
        ) -> std::result::Result<String, JsError> {
            self.take(network, input, Some(approved_fee))
        }
    }

    impl TestWallet {
        fn take(
            &self,
            network: &str,
            input: &str,
            fee: Option<&str>,
        ) -> std::result::Result<String, JsError> {
            let network = serde_json::from_str(network).map_err(js_error)?;
            let input = serde_json::from_str(input).map_err(js_error)?;
            self.0
                .take(&network, &input, fee)
                .map(|result| result.to_string())
                .map_err(js_error)
        }
    }

    fn scope(network: &str) -> std::result::Result<SigningScope, JsError> {
        serde_json::from_str::<Network>(network)
            .map_err(js_error)?
            .scope()
            .map_err(js_error)
    }

    #[wasm_bindgen]
    pub fn valid_address(address: &str) -> bool {
        Address::parse(address, Hrp::Tice).is_ok_and(|a| a.to_text(Hrp::Tice) == address)
    }

    #[wasm_bindgen]
    pub fn verify_quote(
        network: &str,
        body: &str,
        maker_key: Option<String>,
    ) -> std::result::Result<String, JsError> {
        let swap = read_swap(body, &rules()).map_err(js_error)?;
        verify_maker(&swap, maker_key.as_deref(), &scope(network)?).map_err(js_error)?;
        inspect_quote(body)
    }

    #[wasm_bindgen]
    pub fn offer_file(network: &str, body: &str) -> std::result::Result<String, JsError> {
        scope(network)?;
        let swap = read_swap(body, &rules()).map_err(js_error)?;
        Ok(file::encode(&swap))
    }

    #[wasm_bindgen]
    pub fn offer_body(network: &str, text: &str) -> std::result::Result<String, JsError> {
        scope(network)?;
        file::decode(text).map_err(js_error)
    }

    #[wasm_bindgen]
    pub fn preview_take(
        network: &str,
        address: &str,
        input: &str,
    ) -> std::result::Result<String, JsError> {
        let taker = Address::parse(address, Hrp::Tice).map_err(js_error)?;
        let input = serde_json::from_str(input).map_err(js_error)?;
        let (_, _, fee) = preview(taker, &scope(network)?, &rules(), &input).map_err(js_error)?;
        Ok(fee.to_string())
    }

    #[wasm_bindgen]
    pub fn inspect_quote(body: &str) -> std::result::Result<String, JsError> {
        quote_terms(body)
            .map(|terms| terms.to_string())
            .map_err(js_error)
    }
}
