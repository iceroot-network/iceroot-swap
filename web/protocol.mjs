export const ROOT = '0'.repeat(64);
const HEX_ID = /^[0-9a-f]{64}$/;
const MAX_AMOUNT = 2n ** 128n - 1n;

export function toUnits(text, decimals) {
  const value = text.trim();
  if (value.length > 80 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) {
    throw new Error('Enter a positive amount using a decimal point, for example 1.25');
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > decimals) throw new Error('This asset allows ' + decimals + ' decimal places');
  const units = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (units === 0n || units > MAX_AMOUNT) throw new Error('Amount is outside the supported range');
  return units.toString();
}

export function fromUnits(value, decimals) {
  const digits = BigInt(value).toString().padStart(decimals + 1, '0');
  if (decimals === 0) return digits;
  return (digits.slice(0, -decimals) + '.' + digits.slice(-decimals)).replace(/\.?0+$/, '');
}

export function assetId(currency) {
  return currency?.metadata?.asset_id;
}

function toBase64(binary) {
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64(encoded, max) {
  if (encoded.length > max || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('Invalid swap link');
  }
  return atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
}

export function makeQuoteLink(origin, network, body) {
  const binary = String.fromCharCode(...body.match(/../g).map((value) => Number.parseInt(value, 16)));
  return origin + '#quote=' + network.genesisHash + '.' + toBase64(binary);
}

export function makeRequestLink(origin, network, terms) {
  return origin + '#request=' + network.genesisHash + '.' + toBase64(JSON.stringify(terms));
}

export function readLink(raw, kind, network) {
  const hash = new URL(raw.trim(), 'http://localhost').hash;
  const prefix = '#' + kind + '=' + network.genesisHash + '.';
  if (!hash.startsWith(prefix)) {
    throw new Error('This link is not a ' + kind + ' for the connected chain');
  }
  const encoded = hash.slice(prefix.length);
  if (kind === 'quote') {
    return Array.from(fromBase64(encoded, 45000), (byte) =>
      byte.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  }
  const values = JSON.parse(fromBase64(encoded, 512));
  if (!values || !HEX_ID.test(values.giveAsset) || !HEX_ID.test(values.wantAsset) ||
      values.giveAsset === values.wantAsset ||
      ![values.giveAmount, values.wantAmount].every((amount) =>
        typeof amount === 'string' && /^[1-9][0-9]{0,38}$/.test(amount) && BigInt(amount) <= MAX_AMOUNT)) {
    throw new Error('Invalid requested swap terms');
  }
  return values;
}

export function checkFunds(account, asset, amount, fee = '0') {
  const balances = new Map((account.balances ?? []).map((balance) =>
    [assetId(balance.currency), BigInt(balance.value)]));
  const units = BigInt(amount);
  const feeUnits = BigInt(fee);
  const haveRoot = balances.get(ROOT) ?? 0n;
  if (asset === ROOT ? haveRoot < units + feeUnits :
      ((balances.get(asset) ?? 0n) < units || haveRoot < feeUnits)) {
    throw new Error('Wallet balance does not cover the amount and ROOT fee');
  }
}
