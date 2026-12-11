import { assetId, fromUnits } from './protocol.mjs';

const ASSET_ID = /^[0-9a-f]{64}$/;
const BASE_UNITS = /^[1-9][0-9]{0,38}$/;
const MAX_AMOUNT = 2n ** 128n - 1n;
const CHART_PRECISION = 1_000_000n;

function readAmount(amount) {
  const id = assetId(amount?.currency);
  const decimals = amount?.currency?.decimals;
  if (typeof id !== 'string' || !ASSET_ID.test(id) || !Number.isInteger(decimals) ||
      decimals < 0 || decimals > 18 || typeof amount.value !== 'string' ||
      !BASE_UNITS.test(amount.value)) return null;
  const value = BigInt(amount.value);
  return value <= MAX_AMOUNT ? {id, decimals, value} : null;
}

function readSwap(swap) {
  const height = swap?.block_identifier?.index;
  const gave = readAmount(swap?.gave);
  const wanted = readAmount(swap?.wanted);
  if (!Number.isSafeInteger(height) || height < 1 || !gave || !wanted || gave.id === wanted.id) {
    return null;
  }
  const stamp = swap.timestamp;
  const timestamp = Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= 8.64e15 ? stamp : null;
  return {swap, height, timestamp, gave, wanted};
}

// The feed arrives newest first, including the transaction order within a block.
export function pairTrades(rows, baseId, quoteId) {
  const trades = [];
  for (const row of rows.toReversed()) {
    const entry = readSwap(row);
    if (!entry) continue;
    const {swap, height, timestamp, gave, wanted} = entry;
    const [base, quote] = gave.id === baseId ? [gave, wanted] : [wanted, gave];
    if (base.id !== baseId || quote.id !== quoteId) continue;
    trades.push({
      swap, height, timestamp, baseValue: base.value, quoteValue: quote.value,
      price: {
        numerator: quote.value * 10n ** BigInt(base.decimals),
        denominator: base.value * 10n ** BigInt(quote.decimals),
      },
    });
  }
  return trades;
}

export function priceText({numerator, denominator}, fractionDigits = 8) {
  const precision = 10n ** BigInt(fractionDigits);
  const rounded = (numerator * precision + denominator / 2n) / denominator;
  if (rounded === 0n && numerator > 0n) return '<' + fromUnits(1n, fractionDigits);
  return fromUnits(rounded, fractionDigits);
}

function comparePrices(left, right) {
  return left.numerator * right.denominator - right.numerator * left.denominator;
}

export function pricePositions(trades) {
  if (!trades.length) return [];
  let min = trades[0].price;
  let max = min;
  for (const {price} of trades) {
    if (comparePrices(price, min) < 0n) min = price;
    if (comparePrices(price, max) > 0n) max = price;
  }
  const span = comparePrices(max, min);
  if (span === 0n) return trades.map(() => 0.5);
  return trades.map(({price}) => {
    const scaled = comparePrices(price, min) * max.denominator * CHART_PRECISION;
    return Number(scaled / (price.denominator * span)) / Number(CHART_PRECISION);
  });
}

export function assetActivity(rows) {
  const activity = new Map();
  for (const row of rows) {
    const entry = readSwap(row);
    if (!entry) continue;
    for (const {id} of [entry.gave, entry.wanted]) {
      const previous = activity.get(id);
      if (!previous) {
        activity.set(id, {count: 1, lastHeight: entry.height, lastTimestamp: entry.timestamp});
      } else {
        previous.count += 1;
        if (entry.height > previous.lastHeight) {
          previous.lastHeight = entry.height;
          previous.lastTimestamp = entry.timestamp;
        }
      }
    }
  }
  return activity;
}
