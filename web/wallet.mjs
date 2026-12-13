import {createWalletConnector} from './connect.mjs';
import {qrcode} from './qr.mjs';

const el = (id) => document.getElementById(id);
const dialog = el('wallet-link-dialog');
const approval = el('offer-approval');
const canvas = el('link-qr');
const open = el('open-wallet');
const labels = {connectSwap: 'Connect', signSwapOffer: 'Sign offer', takeSwapOffer: 'Take offer'};

function drawQR(url) {
  const code = qrcode(0, 'M');
  code.addData(url, 'Byte');
  code.make();
  const n = code.getModuleCount();
  canvas.width = canvas.height = (n + 8) * 6;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let y = 0; y < n; ++y) {
    for (let x = 0; x < n; ++x) {
      if (code.isDark(y, x)) ctx.fillRect(6 * (x + 4), 6 * (y + 4), 6, 6);
    }
  }
}

function onLink(info) {
  open.removeAttribute('href');
  canvas.width = 0;
  el('link-feedback').textContent = '';
  if (!info) return dialog.close();
  const {kind, method, url, code, expiresAt} = info;
  el('link-heading').textContent = labels[method] + ' · ' + kind + ' wallet';
  el('link-note').textContent = url
    ? 'Scan with your wallet or open the link. If the app does not open, paste the link in its Swap screen. Keep this link private and leave this tab open.'
    : 'Check the site and request in your browser wallet. Approve only the action you intended.';
  el('link-code').textContent = 'Match code ' + code + ' · Expires ' + new Date(expiresAt).toLocaleTimeString();
  el('native-link').hidden = !url;
  if (url) {
    open.href = url;
    drawQR(url);
  }
  dialog.showModal();
}

export const connector = createWalletConnector({onLink});
el('copy-wallet-link').onclick = async () => {
  try {
    await navigator.clipboard.writeText(open.href);
    el('link-feedback').textContent = 'Copied. Paste only into your wallet.';
  } catch {
    el('link-feedback').textContent = 'Copy unavailable. Scan the code or use Open wallet.';
  }
};
el('cancel-wallet').onclick = () => connector.cancel();
dialog.addEventListener('cancel', () => connector.cancel());

export function confirmOffer(rows, forBoard) {
  const list = el('offer-terms');
  list.replaceChildren();
  for (const [label, value, id] of rows) {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
    if (id) {
      const code = document.createElement('small');
      code.textContent = id;
      detail.append(code);
    }
    list.append(term, detail);
  }
  el('offer-release').textContent = forBoard
    ? 'Release to the requester’s inbox. The host can use the offer and the requester can share it. Removing a reply cannot revoke it.'
    : 'Share the signed link only with your intended trader. Anyone can forward a copy.';
  el('approve-offer').textContent = forBoard ? 'Sign and deliver' : 'Sign quote';
  approval.returnValue = '';
  approval.showModal();
  return new Promise((resolve) => {
    approval.addEventListener('close', () => resolve(approval.returnValue === 'approve'), {once: true});
  });
}
el('approve-offer').onclick = () => approval.close('approve');
el('back-offer').onclick = () => approval.close('back');

export function cancelApproval() {
  connector.cancel();
  if (approval.open) approval.close('back');
}
