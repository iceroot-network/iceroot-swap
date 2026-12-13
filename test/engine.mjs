import {chromium, firefox, webkit} from 'playwright';

const engines = {chromium, firefox, webkit};
const name = process.env.SWAP_TEST_BROWSER || 'chromium';
if (!Object.hasOwn(engines, name)) throw new Error('Choose chromium, firefox or webkit');
export const engine = engines[name];
