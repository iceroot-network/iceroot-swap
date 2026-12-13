//! Keep the v1 integer maker nonce out of JavaScript's floating-point JSON parser.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Side {
    amount: String,
    asset_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct File {
    version: u8,
    maker: String,
    maker_nonce: u64,
    expiry_height: u32,
    give: Side,
    want: Side,
    offer_id: String,
    witness: String,
}

pub fn encode(swap: &Swap) -> String {
    let offer = swap.offer();
    let witness = &swap.to_bytes()[offer.unsigned_bytes().len()..];
    json!({
        "expiryHeight": offer.expiry_height(),
        "give": {"amount": offer.give_amount().to_string(), "assetId": hex::encode(offer.give_asset().as_bytes())},
        "maker": offer.maker().to_text(Hrp::Tice),
        "makerNonce": offer.maker_nonce(),
        "offerId": hex::encode(offer.id().as_bytes()),
        "version": 1,
        "want": {"amount": offer.want_amount().to_string(), "assetId": hex::encode(offer.want_asset().as_bytes())},
        "witness": hex::encode(witness),
    }).to_string()
}

pub fn decode(text: &str) -> Result<String> {
    if text.len() > 16384 {
        return Err("Offer file is too large".into());
    }
    let file: File = serde_json::from_str(text).map_err(|_| "Malformed offer file")?;
    let offer = SwapOffer::new(
        Address::parse(&file.maker, Hrp::Tice).map_err(message)?,
        AssetId::parse_hex(&file.give.asset_id).map_err(message)?,
        file.give.amount.parse().map_err(message)?,
        AssetId::parse_hex(&file.want.asset_id).map_err(message)?,
        file.want.amount.parse().map_err(message)?,
        file.expiry_height,
        file.maker_nonce,
    )
    .map_err(message)?;
    if file.version != 1 || file.offer_id != hex::encode(offer.id().as_bytes()) {
        return Err("Wrong offer version or ID".into());
    }
    let mut body = hex::encode(&offer.unsigned_bytes());
    body.push_str(&file.witness);
    let swap = read_swap(&body, &rules())?;
    if file.give.amount != offer.give_amount().to_string()
        || file.want.amount != offer.want_amount().to_string()
        || file.maker != offer.maker().to_text(Hrp::Tice)
        || file.give.asset_id != hex::encode(offer.give_asset().as_bytes())
        || file.want.asset_id != hex::encode(offer.want_asset().as_bytes())
        || swap.offer() != &offer
    {
        return Err("Noncanonical offer terms".into());
    }
    Ok(body)
}
