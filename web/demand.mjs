import { ROOT, assetId } from './protocol.mjs';

const assetPattern = /^[0-9a-f]{64}$/;
const browserPattern = /^[0-9a-f]{32}$/;
const formatCount = new Intl.NumberFormat();
const chartLimit = 12;

function browserId(chain, asset, temporaryIds) {
  const key = 'iceroot-swap:demand:v1:' + chain + ':' + asset;
  try {
    const stored = localStorage.getItem(key);
    if (browserPattern.test(stored)) return stored;
  } catch {
    // Some browsers restrict local storage. Keep the identifier for this tab.
  }

  const temporary = temporaryIds.get(key);
  if (temporary) return temporary;

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  try {
    localStorage.setItem(key, id);
  } catch {
    temporaryIds.set(key, id);
  }
  return id;
}

function signalRows(snapshot) {
  if (snapshot?.window_hours !== 24 || !Array.isArray(snapshot.signals) ||
      !snapshot.signals.every((signal) =>
        typeof signal?.asset_id === 'string' && assetPattern.test(signal.asset_id) &&
        Number.isSafeInteger(signal.count) && signal.count > 0)) {
    throw new Error('The demand feed returned an invalid response.');
  }
  return snapshot.signals.slice().sort((a, b) => b.count - a.count || a.asset_id.localeCompare(b.asset_id));
}

function optionLabel(asset) {
  return asset.id === ROOT ? asset.symbol : asset.symbol + ' · ' + asset.id.slice(0, 8);
}

function renderRow(signal, asset, max) {
  const row = document.createElement('li');
  row.className = 'demand-row';

  const name = document.createElement('span');
  name.className = 'demand-name';
  name.textContent = asset ? optionLabel(asset) : signal.asset_id.slice(0, 8) + '…';
  name.title = signal.asset_id;

  const bar = document.createElement('meter');
  bar.className = 'demand-bar';
  bar.min = 0;
  bar.max = max;
  bar.value = signal.count;
  bar.setAttribute('aria-hidden', 'true');

  const count = document.createElement('span');
  count.className = 'demand-count';
  count.textContent = formatCount.format(signal.count) + (signal.count === 1 ? ' signal' : ' signals');
  row.append(name, bar, count);
  return row;
}

export function createDemand({read, publish, scope}) {
  const chart = document.getElementById('demand-chart');
  const state = document.getElementById('demand-state');
  const selector = document.getElementById('demand-asset');
  const form = document.getElementById('demand-form');
  const submit = document.getElementById('demand-submit');
  const feedback = document.getElementById('demand-feedback');
  const refreshButton = document.getElementById('demand-refresh');
  const temporaryIds = new Map();
  let assets = new Map();
  let signals = [];
  let readSequence = 0;
  let submitting = false;

  function chainScope() {
    const genesis = typeof scope === 'function' ? scope() : scope;
    return typeof genesis === 'string' && assetPattern.test(genesis) ? genesis : null;
  }

  function updateButtons() {
    const ready = Boolean(chainScope());
    selector.disabled = !ready || assets.size === 0 || submitting;
    submit.disabled = selector.disabled || !assets.has(selector.value);
    if (readSequence === 0) refreshButton.disabled = !ready;
  }

  function renderChart() {
    chart.hidden = signals.length === 0;
    const displayed = signals.slice(0, chartLimit);
    if (displayed.length > 6) chart.tabIndex = 0;
    else chart.removeAttribute('tabindex');
    chart.replaceChildren(...displayed.map((signal) =>
      renderRow(signal, assets.get(signal.asset_id), signals[0].count)));
  }

  function setState(text, status) {
    state.textContent = text;
    state.dataset.state = status;
  }

  function setFeedback(text, error = false) {
    feedback.textContent = text;
    feedback.dataset.error = String(error);
  }

  function setAssets(records) {
    const selected = selector.value;
    assets = new Map();
    for (const record of records) {
      const currency = record?.currency ?? record;
      const id = assetId(currency);
      if (typeof id === 'string' && assetPattern.test(id) && typeof currency.symbol === 'string') {
        assets.set(id, {id, symbol: currency.symbol});
      }
    }
    const ordered = Array.from(assets.values()).sort((a, b) =>
      a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
    const placeholder = new Option(ordered.length ? 'Select an asset' : 'No assets available', '');
    placeholder.disabled = true;
    const options = ordered.map((asset) => {
      const option = new Option(optionLabel(asset), asset.id);
      option.title = asset.id;
      return option;
    });
    selector.replaceChildren(placeholder, ...options);
    selector.value = assets.has(selected) ? selected : '';
    updateButtons();
    renderChart();
  }

  async function refresh() {
    if (!chainScope()) return;
    const sequence = ++readSequence;
    refreshButton.disabled = true;
    setState(signals.length ? 'Refreshing buy interest. Showing the previous totals.' :
      'Loading buy interest…', 'loading');
    try {
      const snapshot = await read();
      if (sequence !== readSequence) return;
      signals = signalRows(snapshot);
      renderChart();
      if (signals.length) {
        const total = signals.reduce((sum, signal) => sum + signal.count, 0);
        const shown = signals.length > chartLimit ? ' · Showing ' + chartLimit + ' of ' +
          formatCount.format(signals.length) + ' assets' : '';
        setState(formatCount.format(total) + (total === 1 ? ' signal' : ' signals') +
          ' in the last 24 hours' + shown, 'ready');
      } else {
        setState('No buy interest has been published in the last 24 hours.', 'empty');
      }
    } catch {
      if (sequence !== readSequence) return;
      setState(signals.length ? 'Demand data may be out of date.' : 'Demand data is temporarily unavailable.', 'error');
    } finally {
      if (sequence === readSequence) refreshButton.disabled = false;
    }
  }

  async function submitInterest(event) {
    event.preventDefault();
    const chain = chainScope();
    const asset = assets.get(selector.value);
    if (!chain || !asset || submitting) return;

    submitting = true;
    updateButtons();
    setFeedback('Publishing buy interest…');
    try {
      const result = await publish({
        asset_id: asset.id,
        browser_id: browserId(chain, asset.id, temporaryIds),
      });
      if (typeof result?.counted !== 'boolean') {
        throw new Error('Could not confirm whether buy interest was published. Try again.');
      }
      setFeedback(result.counted ? 'Buy interest published for ' + asset.symbol + '.' :
        'This browser has already signaled interest in ' + asset.symbol + ' in the last 24 hours.');
      await refresh();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Could not publish buy interest. Try again.', true);
    } finally {
      submitting = false;
      updateButtons();
    }
  }

  form.addEventListener('submit', submitInterest);
  selector.addEventListener('change', () => {
    setFeedback('');
    updateButtons();
  });
  refreshButton.addEventListener('click', refresh);
  updateButtons();
  return {setAssets, refresh};
}
