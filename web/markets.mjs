import { ROOT, assetId, fromUnits } from './protocol.mjs';
import { assetActivity, pairTrades, pricePositions, priceText } from './market-data.mjs';

const tradeTime = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
const axisDate = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
const axisTime = new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'});
const integer = new Intl.NumberFormat();

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function readAsset(record) {
  const currency = record?.currency ?? record;
  const id = assetId(currency);
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || typeof currency.symbol !== 'string') return;
  const name = typeof record.name === 'string' && record.name ? record.name : currency.symbol;
  return {id, currency, name};
}

function tokenLabel(asset) {
  return asset.id === ROOT ? asset.currency.symbol : asset.currency.symbol + ' · ' + asset.id.slice(0, 6);
}

function tapHint(index, points) {
  return index >= 0 && index < points.length ? points[index] : points.at(-1);
}

function fillCount(count) {
  return integer.format(count) + (count === 1 ? ' fill' : ' fills');
}

function timeText(value) {
  return value === null ? '' : tradeTime.format(value);
}

function directionText(entry, baseAsset, quoteAsset) {
  return fromUnits(entry.baseValue, baseAsset.currency.decimals) + ' ' + baseAsset.currency.symbol +
    ' ↔ ' + fromUnits(entry.quoteValue, quoteAsset.currency.decimals) + ' ' + quoteAsset.currency.symbol;
}

function pairPrice(entry, baseAsset, quoteAsset) {
  return priceText(entry.price) + ' ' + quoteAsset.currency.symbol + ' / ' + baseAsset.currency.symbol;
}

function plotPrice(price) {
  const text = priceText(price, 6);
  if (!text.startsWith('<') && text.length <= 10) return text;
  return (Number(price.numerator) / Number(price.denominator)).toExponential(2);
}

function priceTicks(points) {
  if (!points.length) return [];
  const lower = (left, right) => left.numerator * right.denominator < right.numerator * left.denominator;
  let min = points[0].price;
  let max = min;
  for (const {price} of points) {
    if (lower(price, min)) min = price;
    if (lower(max, price)) max = price;
  }
  if (min === max) return [{position: 0.5, text: plotPrice(min)}];
  const ticks = [0, 1, 2, 3, 4].map((n) => ({
    position: n / 4,
    text: plotPrice({
      numerator: BigInt(4 - n) * min.numerator * max.denominator +
        BigInt(n) * max.numerator * min.denominator,
      denominator: 4n * min.denominator * max.denominator,
    }),
  }));
  return ticks.filter((tick, i) => i === 0 || tick.text !== ticks[i - 1].text);
}

function axisLabels(points, useTimes) {
  const first = points[0];
  const last = points.at(-1);
  if (useTimes) {
    const format = last.timestamp - first.timestamp < 86400000 ? axisTime : axisDate;
    const times = [first.timestamp, last.timestamp].map((time) => format.format(time));
    if (times[0] !== times[1]) return times;
  }
  return ['Block ' + integer.format(first.height), 'Block ' + integer.format(last.height)];
}

function lastSeen(entry) {
  const date = timeText(entry.timestamp);
  return 'Block ' + integer.format(entry.height) + (date ? ' · ' + date : '');
}

function compareAssets(a, b) {
  if (a.id === b.id) return 0;
  if (a.id === ROOT) return -1;
  if (b.id === ROOT) return 1;
  return a.currency.symbol.localeCompare(b.currency.symbol) || a.id.localeCompare(b.id);
}

// Decorative topographic contours. Empty markets never plot simulated prices.
function alpineScene() {
  const svg = (tag, attrs) => {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    return element;
  };
  const scene = svg('svg', {viewBox: '0 0 760 210', 'aria-hidden': true, fill: 'none', class: 'market-range'});
  for (const radius of [77, 98]) {
    scene.append(svg('circle', {cx: 380, cy: 119, r: radius, stroke: 'currentColor', opacity: .24,
      'stroke-dasharray': radius === 77 ? '3 7' : '1 12'}));
  }
  const ridge = 'M-20 155 L62 139 L100 121 L123 129 L153 114 L188 119 L244 77 L276 99 L302 92 L320 97 L380 42 L424 84 L443 78 L465 101 L490 110 L537 83 L544 89 L560 87 L619 127 L679 118 L786 157';
  const slopes = svg('g', {stroke: 'currentColor', 'stroke-linejoin': 'round'});
  for (let i = 0; i < 21; i++) {
    const t = i / 20;
    const d = ridge.replace(/(-?\d+) (\d+)/g, (_, x, y) => {
      const drift = Math.sin(x / 51) * 50 * t;
      return (+x + drift).toFixed(1) + ' ' + (+y + (210-y) * t + Math.sin(x/80 + 4*t)*17*t).toFixed(1);
    });
    slopes.append(svg('path', {d, opacity: i ? .56 * (1 - t) : .95, 'stroke-width': i ? 1 : 1.7}));
  }
  scene.append(slopes);
  for (const [x, y] of [[244,77], [380,42], [537,83]]) {
    scene.append(svg('circle', {cx:x, cy:y, r:4, fill:'currentColor', class:'summit-point'}));
    scene.append(svg('circle', {cx:x, cy:y, r:10, stroke:'currentColor', class:'summit-ring'}));
  }
  return scene;
}

function priceChange(start, end) {
  const initial = start.numerator * end.denominator;
  const delta = end.numerator * start.denominator - initial;
  const movement = delta < 0n ? -delta : delta;
  return (delta > 0n ? '+' : delta < 0n ? '−' : '') +
    priceText({numerator: movement * 100n, denominator: initial}, 2) + '%';
}

export function createMarkets({onPairChange = () => {}, onUsePair = () => {}} = {}) {
  const el = (id) => document.getElementById(id);
  const selects = [el('market-base'), el('market-quote')];
  const canvas = el('market-chart');
  const ctx = canvas.getContext('2d');
  const chartStyle = getComputedStyle(canvas);
  const legend = el('market-legend');
  const list = el('token-list');
  const search = el('token-search');
  const activity = el('market-activity');
  const usePair = el('market-use-pair');
  let catalogue = new Map();
  let swaps = [];
  let counts = new Map();
  let baseId;
  let quoteId;
  let points = [];
  let pair = [];
  let windowSize = 0;
  let levels = [];
  let axis = [];
  let coordinates = [];
  let activeIndex = -1;
  let keepPair = false;
  let status = 'loading';
  let partial = false;
  let frame;

  const figures = canvas.closest('.market-card').querySelector('.market-figures');
  const ranges = node('div', 'market-windows');
  ranges.setAttribute('role', 'group');
  ranges.setAttribute('aria-label', 'Chart history by number of fills');
  const delta = node('span', 'market-delta');
  el('market-price').after(delta);
  figures.querySelector('.market-stat-count span').textContent = 'Finalized fills';
  figures.append(ranges);
  for (const n of [10, 25, 50, 0]) {
    const button = node('button', null, n ? String(n) : 'All');
    button.type = 'button';
    button.value = String(n);
    button.title = n ? 'Last ' + fillCount(n) : 'All loaded fills';
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', () => {
      windowSize = n;
      activeIndex = -1;
      renderWindow();
    });
    ranges.append(button);
  }
  const empty = node('div', 'market-await');
  const heading = node('strong');
  const note = el('market-chart-note');
  const footer = note.parentElement;
  empty.append(alpineScene(), heading);
  canvas.before(empty);
  const flip = node('button', 'market-invert', '⇄');
  flip.type = 'button';
  flip.title = 'Invert market pair';
  flip.setAttribute('aria-label', flip.title);
  flip.addEventListener('click', () => choosePair(quoteId, baseId));
  selects[0].parentElement.querySelector('.pair-divider').replaceWith(flip);
  legend.setAttribute('aria-live', 'polite');

  function captions() {
    const base = catalogue.get(baseId);
    const quote = catalogue.get(quoteId);
    const latest = points.at(-1);
    flip.disabled = !base || !quote;
    figures.hidden = !latest;
    empty.hidden = Boolean(latest);
    heading.textContent = status === 'loading' ? 'Finding markets…' : status === 'error' ?
      'Market data unavailable' : !quote ? 'Waiting for a second asset' :
      partial ? 'No recent trades' : 'Waiting for the first trade';
    if (!latest && !quote) empty.append(note);
    else if (note.parentElement !== footer) footer.prepend(note);
    footer.hidden = !latest && !quote;
    const price = el('market-price');
    price.replaceChildren();
    if (latest) price.append(priceText(latest.price), node('span', 'market-unit',
      ' ' + quote.currency.symbol + ' / ' + base.currency.symbol));
    delta.hidden = points.length < 2;
    if (points.length >= 2) {
      delta.textContent = priceChange(points[0].price, latest.price);
      delta.dataset.direction = delta.textContent.startsWith('−') ? 'down' : 'up';
      delta.title = 'Change over ' + fillCount(points.length);
    }
    ranges.hidden = pair.length <= 10;
    for (const button of ranges.children) {
      button.hidden = Number(button.value) >= pair.length;
      button.setAttribute('aria-pressed', String(Number(button.value) === windowSize));
    }
    el('market-count').textContent = status === 'ready' || swaps.length ? integer.format(points.length) : '—';
    if (status === 'error') {
      el('market-chart-note').textContent = swaps.length ? 'Recent feed data may be out of date.' :
        'Finalized trade data is temporarily unavailable.';
    } else if (status === 'loading' && !swaps.length) {
      el('market-chart-note').textContent = 'Loading finalized trades…';
    } else if (!base || !quote) {
      el('market-chart-note').textContent = base && catalogue.size === 1 ?
        'Only ' + base.currency.symbol + ' is listed. New pairs will appear here.' :
        'A trading pair needs two listed assets.';
    } else if (!latest) {
      el('market-chart-note').textContent = partial ? 'No fills for this pair in the recent sample.' :
        'The first finalized trade sets the price.';
    } else {
      el('market-chart-note').textContent = partial ?
        'From the latest ' + integer.format(swaps.length) + ' finalized swaps.' :
        windowSize ? 'Last ' + fillCount(points.length) + ' for this pair.' : 'Prices from finalized swaps.';
    }
    canvas.hidden = !latest;
    if (latest) canvas.tabIndex = 0;
    else canvas.removeAttribute('tabindex');
    canvas.dataset.state = latest ? 'populated' : 'empty';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-describedby', latest ? 'market-chart-note market-legend' : 'market-chart-note');
    canvas.setAttribute('aria-label', latest ? base.currency.symbol + ' / ' + quote.currency.symbol +
      ' execution prices. Use arrow keys to inspect ' + fillCount(points.length) + '.' :
      'No execution prices to chart');
    usePair.disabled = !base || !quote;
    renderLegend();
  }

  function renderLegend() {
    const point = tapHint(activeIndex, points);
    legend.replaceChildren();
    if (point) {
      const base = catalogue.get(baseId);
      const quote = catalogue.get(quoteId);
      legend.append(node('strong', null, pairPrice(point, base, quote)),
        node('span', 'market-size', directionText(point, base, quote)),
        node('span', 'market-stamp', lastSeen(point)));
    }
    legend.hidden = !point;
  }

  function renderActivity() {
    const base = catalogue.get(baseId);
    const quote = catalogue.get(quoteId);
    if (!points.length) {
      const text = status === 'loading' ? 'Loading recent activity…' :
        status === 'error' ? 'The trade feed is temporarily unavailable.' :
        'No finalized trades to show.';
      activity.replaceChildren(node('li', 'market-empty', text));
      return;
    }
    const items = points.slice(-6).reverse().map((entry) => {
      const item = node('li', 'market-trade');
      const information = node('div');
      information.append(node('strong', 'market-trade__pair', directionText(entry, base, quote)),
        node('span', 'market-trade__meta', lastSeen(entry)));
      const rate = node('span', 'market-trade__price', pairPrice(entry, base, quote));
      item.append(information, rate);
      return item;
    });
    activity.replaceChildren(...items);
  }

  function chooseToken(id) {
    if (catalogue.size < 2) return;
    if (id !== ROOT && catalogue.has(ROOT)) {
      choosePair(id, ROOT);
    } else {
      const other = [baseId, quoteId, ...catalogue.keys()].find((value) => value && value !== id);
      choosePair(id, other);
    }
  }

  function renderTokens() {
    const needle = search.value.trim().toLowerCase();
    const focusedId = document.activeElement?.dataset.assetId;
    const assets = Array.from(catalogue.values()).filter((asset) =>
      [asset.currency.symbol, asset.name, asset.id].some((text) => text.toLowerCase().includes(needle)));
    if (!assets.length) {
      list.replaceChildren(node('li', 'market-empty', needle ? 'No matching assets.' : 'No assets to show.'));
      return;
    }
    const rows = assets.map((asset) => {
      const item = node('li', 'token-item');
      const button = node('button', 'token-row');
      button.type = 'button';
      button.title = asset.id;
      const chosen = asset.id === baseId;
      button.classList.toggle('selected', chosen);
      button.setAttribute('aria-pressed', String(chosen));
      button.addEventListener('click', () => chooseToken(asset.id));
      button.dataset.assetId = asset.id;
      button.disabled = catalogue.size < 2;

      const mark = node('span', 'token-mark');
      mark.setAttribute('aria-hidden', 'true');
      if (asset.id === ROOT) {
        const symbol = node('img');
        symbol.src = '/brand/iceroot-symbol.png';
        symbol.alt = '';
        mark.append(symbol);
      } else {
        mark.textContent = Array.from(asset.currency.symbol).slice(0, 2).join('');
      }

      const text = node('span', 'token-copy');
      const label = node('strong', 'token-name', asset.currency.symbol);
      const detail = asset.id === ROOT ? 'Native IceRoot coin' :
        (asset.name === asset.currency.symbol ? '' : asset.name + ' · ') + asset.id.slice(0, 8) + '…';
      text.append(label, node('span', 'token-meta', detail));

      const record = counts.get(asset.id);
      const summary = status === 'ready' || swaps.length ? fillCount(record?.count ?? 0) : '—';
      const metric = node('span', 'token-activity', summary);
      metric.title = partial ? 'Finalized fills in the recent sample' : 'Finalized fills';
      button.append(mark, text, metric);
      item.append(button);
      return item;
    });
    list.replaceChildren(...rows);
    if (focusedId) list.querySelector('[data-asset-id="' + focusedId + '"]')?.focus({preventScroll: true});
  }

  function scheduleChart() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(drawChart);
  }

  function drawChart() {
    coordinates = [];
    if (!ctx || !points.length || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const scale = Math.min(devicePixelRatio || 1, 3);
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '11px ' + chartStyle.getPropertyValue('--mono').trim();
    const axisWidth = axis.length ? Math.max(...axis.map(({text}) => ctx.measureText(text).width)) + 12 : 0;
    const left = 2 + axisWidth;
    const right = width - 12;
    const top = 12;
    const bottom = height - 28;
    const plotTop = top + 12;
    const plotBottom = bottom - 12;
    const priceY = (position) => plotBottom - (plotBottom - plotTop) * position;
    ctx.lineWidth = 1;
    ctx.strokeStyle = chartStyle.getPropertyValue('--line').trim();
    ctx.setLineDash([3, 5]);
    for (const level of axis.length === 1 ? [0.5] : [0, 0.25, 0.5, 0.75, 1]) {
      const y = priceY(level);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = chartStyle.getPropertyValue('--muted').trim();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const tick of axis) ctx.fillText(tick.text, left - 10, priceY(tick.position));

    const first = points[0];
    const last = points.at(-1);
    const useTimes = first.timestamp !== last.timestamp && points.every(({timestamp}, index) =>
      timestamp !== null && (index === 0 || timestamp >= points[index - 1].timestamp));
    const start = useTimes ? first.timestamp : first.height;
    const end = useTimes ? last.timestamp : last.height;
    coordinates = points.map((point, index) => {
      const offset = (useTimes ? point.timestamp : point.height) - start;
      return {
        x: start === end ? (left + right) / 2 : left + (right - left) * offset / (end - start),
        y: priceY(levels[index]),
      };
    });

    ctx.textBaseline = 'alphabetic';
    const [startLabel, endLabel] = axisLabels(points, useTimes);
    if (startLabel === endLabel) {
      ctx.textAlign = 'center';
      ctx.fillText(startLabel, (left + right) / 2, height - 6);
    } else {
      ctx.textAlign = 'left';
      ctx.fillText(startLabel, left, height - 6);
      ctx.textAlign = 'right';
      ctx.fillText(endLabel, right, height - 6);
      if (useTimes && end - start < 86400000 && end - start > 300000) {
        const splits = Math.min(5, Math.floor((right - left) / (ctx.measureText(startLabel).width * 2 + 12)));
        ctx.textAlign = 'center';
        for (let i = 1; i < splits; i++) {
          const label = axisTime.format(start + (end - start) * i / splits);
          ctx.fillText(label, left + (right - left) * i / splits, height - 6);
        }
      }
    }

    if (coordinates.length > 1) drawPriceLine(bottom);
    if (coordinates.length > 1 && coordinates.length < 24) {
      for (const coordinate of coordinates) drawPoint(coordinate, 2.4);
    }

    if (activeIndex >= 0 && activeIndex < coordinates.length) {
      const point = coordinates[activeIndex];
      ctx.beginPath();
      ctx.moveTo(point.x, top);
      ctx.lineTo(point.x, bottom);
      ctx.strokeStyle = chartStyle.getPropertyValue('--muted').trim();
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      drawPoint(point, 5);
    } else {
      drawPoint(coordinates.at(-1), 4);
    }
  }

  function drawPriceLine(bottom) {
    const [first] = coordinates;
    ctx.strokeStyle = chartStyle.getPropertyValue('--accent').trim();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (const {x, y} of coordinates.slice(1)) ctx.lineTo(x, y);
    ctx.save();
    ctx.shadowColor = ctx.strokeStyle;
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 1;
    ctx.stroke();
    ctx.restore();
    ctx.lineTo(coordinates.at(-1).x, bottom);
    ctx.lineTo(first.x, bottom);
    ctx.closePath();
    const gradient = ctx.createLinearGradient(0, 0, 0, bottom);
    gradient.addColorStop(0, ctx.strokeStyle);
    gradient.addColorStop(1, 'transparent');
    ctx.fillStyle = gradient;
    ctx.globalAlpha = .31;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  function drawPoint(point, radius) {
    if (radius >= 4) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius + 6, 0, 2 * Math.PI);
      ctx.fillStyle = chartStyle.getPropertyValue('--accent').trim();
      ctx.globalAlpha = .2;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.arc(point.x, point.y, radius, 0, 2 * Math.PI);
    ctx.fillStyle = chartStyle.getPropertyValue('--accent').trim();
    ctx.fill();
    ctx.strokeStyle = chartStyle.getPropertyValue('--surface').trim();
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function selectPoint(index) {
    if (activeIndex === index) return;
    activeIndex = index;
    renderLegend();
    scheduleChart();
  }

  function pickPoint(event) {
    if (!coordinates.length) return;
    const bounds = canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const distance = (point) => Math.abs(point.x - x) * 2 + Math.abs(point.y - y);
    let best = 0;
    for (let i = 1; i < coordinates.length; i++) {
      if (distance(coordinates[i]) <= distance(coordinates[best])) best = i;
    }
    selectPoint(best);
  }

  function renderPair() {
    pair = baseId && quoteId ? pairTrades(swaps, baseId, quoteId) : [];
    if (windowSize >= pair.length) windowSize = 0;
    renderWindow();
  }

  function renderWindow() {
    const selected = points[activeIndex]?.swap;
    points = windowSize ? pair.slice(-windowSize) : pair;
    levels = pricePositions(points);
    axis = priceTicks(points);
    activeIndex = selected ? points.findIndex((point) => point.swap === selected) : -1;
    captions();
    renderActivity();
    scheduleChart();
  }

  function syncSelections() {
    selects[0].value = baseId ?? '';
    selects[1].value = quoteId ?? '';
  }

  function populateSelectors() {
    for (const [index, select] of selects.entries()) {
      const placeholder = node('option', null, index === 0 ? 'Base asset' : 'Quote asset');
      placeholder.value = '';
      placeholder.disabled = true;
      const options = Array.from(catalogue.values(), (asset) => {
        const option = node('option', null, tokenLabel(asset));
        option.value = asset.id;
        option.title = asset.id;
        return option;
      });
      select.replaceChildren(placeholder, ...options);
      select.disabled = catalogue.size < 2;
    }
    syncSelections();
  }

  function setPair(base, quote) {
    if (base === quote || !catalogue.has(base) || !catalogue.has(quote)) return;
    keepPair = true;
    if (baseId !== base || quoteId !== quote) {
      activeIndex = -1;
      windowSize = 0;
    }
    baseId = base;
    quoteId = quote;
    syncSelections();
    renderPair();
    renderTokens();
  }

  function choosePair(base, quote) {
    keepPair = true;
    if (base === baseId && quote === quoteId) return;
    setPair(base, quote);
    if (baseId === base && quoteId === quote) onPairChange(baseId, quoteId);
  }

  function selectActivePair() {
    if (keepPair) return;
    for (const swap of swaps) {
      const gave = assetId(swap?.gave?.currency);
      const wanted = assetId(swap?.wanted?.currency);
      if (gave === wanted || !catalogue.has(gave) || !catalogue.has(wanted)) continue;
      [baseId, quoteId] = gave === ROOT ? [wanted, ROOT] : [gave, wanted];
      keepPair = true;
      return;
    }
  }

  function setAssets(records) {
    const assets = records.map(readAsset).filter(Boolean).sort(compareAssets);
    catalogue = new Map(assets.map((asset) => [asset.id, asset]));
    const ids = Array.from(catalogue.keys());
    if (!catalogue.has(baseId) || !quoteId) baseId = ids.find((id) => id !== ROOT) ?? ids[0];
    if (!catalogue.has(quoteId) || quoteId === baseId) quoteId = ids.find((id) => id !== baseId);
    selectActivePair();
    populateSelectors();
    renderTokens();
    renderPair();
  }

  function setTrades(rows, {totalCount = rows.length, nextOffset = null} = {}) {
    swaps = rows;
    partial = nextOffset !== null || totalCount > rows.length;
    counts = assetActivity(rows);
    status = 'ready';
    selectActivePair();
    syncSelections();
    renderPair();
    renderTokens();
  }

  function setLoadState(state) {
    status = state;
    captions();
    renderActivity();
    renderTokens();
    scheduleChart();
  }

  for (const [index, select] of selects.entries()) {
    select.addEventListener('change', () => {
      const next = select.value;
      if (index === 0) choosePair(next, next === quoteId ? baseId : quoteId);
      else choosePair(next === baseId ? quoteId : baseId, next);
    });
  }
  usePair.addEventListener('click', () => {
    if (baseId && quoteId) {
      keepPair = true;
      onUsePair(baseId, quoteId);
    }
  });
  search.addEventListener('input', renderTokens);
  canvas.addEventListener('pointermove', pickPoint);
  canvas.addEventListener('pointerdown', pickPoint);
  canvas.addEventListener('pointerleave', () => {
    if (document.activeElement !== canvas) selectPoint(-1);
  });
  canvas.addEventListener('focus', () => { if (activeIndex < 0) selectPoint(points.length - 1); });
  canvas.addEventListener('blur', () => selectPoint(-1));
  canvas.addEventListener('keydown', (event) => {
    if (!points.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const last = points.length - 1;
    const current = activeIndex < 0 ? last : activeIndex;
    const next = {
      ArrowLeft: Math.max(0, current - 1),
      ArrowRight: Math.min(last, current + 1),
      Home: 0,
      End: last,
    };
    selectPoint(next[event.key]);
  });
  new ResizeObserver(scheduleChart).observe(canvas);
  const theme = new MutationObserver(scheduleChart);
  for (const target of [document.documentElement, document.body]) {
    theme.observe(target, {attributes: true, attributeFilter: ['class', 'data-theme']});
  }
  document.fonts.ready.then(scheduleChart);
  setAssets([]);
  return {setAssets, setTrades, setPair, setLoadState};
}
