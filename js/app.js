// js/app.js
// Start-up file. It registers the routes, sets up the top bar, and starts the router.
// Read this file first to see every screen in the app.
import { CONFIG } from './config.js';
import { Router } from './router.js';
import { initTheme, setActiveNav, setCrumbs, setDemoMode } from './ui/chrome.js';
import { openShortcuts } from './components/shortcuts.js';
import { renderDashboard } from './screens/dashboard.js';
import { renderNewProject } from './screens/new-project.js';
import { renderOverview } from './screens/project-overview.js';
import { renderEditor } from './screens/segment-editor.js';
import { renderExport } from './screens/export.js';
import { renderQueue } from './screens/queue.js';
import { renderLive } from './screens/live.js';
import { renderQa } from './screens/qa.js';
import { renderScreening } from './screens/screening.js';
import { resetMockDb } from './mock/mock-api.js';

// Order matters: "/projects/new" must come before "/projects/:id"
const routes = [
  { path: '/', nav: 'projects', screen: renderDashboard },
  { path: '/projects/new', nav: 'projects', screen: renderNewProject },
  { path: '/projects/:id/qa', nav: 'projects', screen: renderQa },
  { path: '/projects/:id', nav: 'projects', screen: renderOverview },
  { path: '/projects/:id/export', nav: 'projects', screen: renderExport },
  { path: '/segments/:id', nav: 'projects', screen: renderEditor },
  { path: '/queue', nav: 'queue', screen: renderQueue },
  { path: '/live', nav: 'live', screen: renderLive },
  { path: '/screening/:token', nav: null, screen: renderScreening }
];

initTheme();
setDemoMode(CONFIG.USE_MOCK);
document.getElementById('helpBtn').onclick = () => openShortcuts();
document.getElementById('demoChip').onclick = () => {
  resetMockDb();
  location.hash = '#/';
  location.reload();
};

// Press "?" anywhere (except in a text field or dialog) to see the shortcuts
document.addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(e.target.tagName);
  if (e.key === '?' && !typing && !document.querySelector('dialog[open]')) openShortcuts();
});

const router = new Router(document.getElementById('view'), routes, {
  onChange: route => {
    setActiveNav(route?.nav);
    setCrumbs([]);
  }
});
router.start();
