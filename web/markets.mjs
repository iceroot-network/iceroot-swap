import { ROOT, assetId, fromUnits } from './protocol.mjs';
import { assetActivity, pairTrades, pricePositions, priceText } from './market-data.mjs';

const tones = 6;
const chartColors = {
  line: '#c8ed8b',
  grid: '#335447',
  muted: '#a6bfb0',
  fill: 'rgba(200, 237, 139, 0.18)',
  transparent: 'rgba(200, 237, 139, 0)',
  pointBorder: '#122e25',
};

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
  return [{position: 0, text: plotPrice(min)}, {position: 1, text: plotPrice(max)}];
}

function axisLabels(points, useTimes) {
  const first = points[0];
  const last = points.at(-1);
  if (useTimes) {
    const sameDay = new Date(first.timestamp).toDateString() === new Date(last.timestamp).toDateString();
    const format = sameDay ? axisTime : axisDate;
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

export function createMarkets({onPairChange = () => {}, onUsePair = () => {}} = {}) {
  const el = (id) => document.getElementById(id);
  const selects = [el('market-base'), el('market-quote')];
  const canvas = el('market-chart');
  const ctx = canvas.getContext('2d');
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
  let levels = [];
  let axis = [];
  let coordinates = [];
  let activeIndex = -1;
  let keepPair = false;
  let status = 'loading';
  let partial = false;
  let frame;

  function captions() {
    const base = catalogue.get(baseId);
    const quote = catalogue.get(quoteId);
    const latest = points.at(-1);
    el('market-price').textContent = latest ? pairPrice(latest, base, quote) : '—';
    el('market-count').textContent = status === 'ready' || swaps.length ? integer.format(points.length) : '—';
    if (status === 'error') {
      el('market-chart-note').textContent = swaps.length ? 'Recent feed data may be out of date.' :
        'Finalized trade data is temporarily unavailable.';
    } else if (status === 'loading' && !swaps.length) {
      el('market-chart-note').textContent = 'Loading finalized trades…';
    } else if (!base || !quote) {
      el('market-chart-note').textContent = 'The chart opens when two native assets are available.';
    } else if (!latest) {
      el('market-chart-note').textContent = partial ? 'No fills for this pair in the recent sample.' :
        'No finalized trades for this pair yet.';
    } else {
      el('market-chart-note').textContent = partial ?
        'Sampled from ' + integer.format(swaps.length) + ' recent finalized swaps across all pairs.' :
        'Execution prices from finalized swaps.';
    }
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
    legend.textContent = point ? pairPrice(point, catalogue.get(baseId), catalogue.get(quoteId)) + ' · ' +
      lastSeen(point) : '';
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

      const mark = node('span', 'token-mark', asset.currency.symbol.slice(0, 1));
      mark.dataset.tokenTone = String(Number.parseInt(asset.id.slice(0, 4), 16) % tones);
      mark.setAttribute('aria-hidden', 'true');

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
    if (!ctx || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const scale = Math.min(devicePixelRatio || 1, 3);
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '11px system-ui, sans-serif';
    const axisWidth = axis.length ? Math.max(...axis.map(({text}) => ctx.measureText(text).width)) + 12 : 0;
    const left = 12 + axisWidth;
    const right = width - 12;
    const top = 12;
    const bottom = height - 28;
    const plotTop = top + 12;
    const plotBottom = bottom - 12;
    const priceY = (position) => plotBottom - (plotBottom - plotTop) * position;
    ctx.lineWidth = 1;
    ctx.strokeStyle = chartColors.grid;
    ctx.setLineDash([2, 4]);
    for (let i = 0; i < 5; i++) {
      const y = priceY(i / 4);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    coordinates = [];
    ctx.fillStyle = chartColors.muted;
    if (!points.length) {
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const message = status === 'loading' ? 'Loading prices…' :
        status === 'error' ? 'Price history unavailable' : 'No price history';
      const y = (plotTop + plotBottom) / 2;
      ctx.fillStyle = chartColors.pointBorder;
      const backing = ctx.measureText(message).width + 30;
      ctx.fillRect((width - backing) / 2, y - 12, backing, 24);
      ctx.fillStyle = chartColors.muted;
      ctx.fillText(message, width / 2, y);
      return;
    }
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
    }

    if (coordinates.length > 1) drawPriceLine(plotTop, bottom);
    if (coordinates.length > 1 && coordinates.length < 24) {
      for (const coordinate of coordinates) drawPoint(coordinate, 2.4);
    }

    if (activeIndex >= 0 && activeIndex < coordinates.length) {
      const point = coordinates[activeIndex];
      ctx.beginPath();
      ctx.moveTo(point.x, top);
      ctx.lineTo(point.x, bottom);
      ctx.strokeStyle = chartColors.muted;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      drawPoint(point, 5);
    } else {
      drawPoint(coordinates.at(-1), 4);
    }
  }

  function drawPriceLine(top, bottom) {
    const [first] = coordinates;
    const last = coordinates.at(-1);
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, chartColors.fill);
    gradient.addColorStop(1, chartColors.transparent);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(first.x, bottom);
    for (const {x, y} of coordinates) ctx.lineTo(x, y);
    ctx.lineTo(last.x, bottom);
    ctx.fill();

    ctx.strokeStyle = chartColors.line;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (const {x, y} of coordinates.slice(1)) ctx.lineTo(x, y);
    ctx.stroke();
  }

  function drawPoint(point, radius) {
    ctx.beginPath();
    ctx.arc(point.x, point.y, radius, 0, 2 * Math.PI);
    ctx.fillStyle = chartColors.line;
    ctx.fill();
    ctx.strokeStyle = chartColors.pointBorder;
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
    points = baseId && quoteId ? pairTrades(swaps, baseId, quoteId) : [];
    levels = pricePositions(points);
    axis = priceTicks(points);
    const previous = activeIndex;
    activeIndex = previous >= 0 && previous < points.length ? previous : -1;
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
      const placeholder = node('option', null, index === 0 ? 'Select asset' : 'Select second asset');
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
    if (baseId !== base || quoteId !== quote) activeIndex = -1;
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
  setAssets([]);
  return {setAssets, setTrades, setPair, setLoadState};
}
