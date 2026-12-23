// js/api/index.js
// Every screen imports `api` from here. Screens never need to know whether
// they talk to the demo data or to Flask. Set USE_MOCK in config.js to switch.
import { CONFIG } from '../config.js';
import { realApi } from './real.js';
import { mockApi } from '../mock/mock-api.js';

export const api = CONFIG.USE_MOCK ? mockApi : realApi;
