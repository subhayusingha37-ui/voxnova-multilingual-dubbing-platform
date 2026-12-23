// js/router.js
// A small hash router. The URL "#/projects/prj_1" opens the matching screen.
//
// Each screen is a function (ctx). It draws into ctx.root and may return a
// cleanup function. The cleanup runs before the next screen opens.
//
// ctx gives every screen:
//   params  { id: 'prj_1' }    values taken from the URL path
//   query   { lang: 'hi' }     values after the "?"
//   root    the element to draw into
//   go(p)   change the address, e.g. go('/queue')
//   signal  an AbortSignal that fires when the user leaves the screen
import { h } from './ui/dom.js';
import { emptyState } from './ui/states.js';

export class Router {
  constructor(outlet, routes, { onChange } = {}) {
    this.outlet = outlet;
    this.routes = routes.map(route => ({ ...route, ...compile(route.path) }));
    this.onChange = onChange;
    this.cleanup = null;
  }

  start() {
    window.addEventListener('hashchange', () => this.resolve());
    this.resolve();
  }

  go(path) {
    if (location.hash === `#${path}`) this.resolve();
    else location.hash = path;
  }

  resolve() {
    const raw = location.hash.replace(/^#/, '') || '/';
    const [pathPart, queryPart = ''] = raw.split('?');
    const path = pathPart.replace(/\/+$/, '') || '/';

    let route = null;
    let params = {};
    for (const candidate of this.routes) {
      const match = candidate.regex.exec(path);
      if (match) {
        route = candidate;
        params = Object.fromEntries(candidate.keys.map((key, i) => [key, decodeURIComponent(match[i + 1])]));
        break;
      }
    }

    // Close the previous screen first, then clear the outlet
    this.cleanup?.();
    this.cleanup = null;
    this.outlet.replaceChildren();
    this.outlet.scrollTop = 0;

    const controller = new AbortController();
    const ctx = {
      params,
      query: Object.fromEntries(new URLSearchParams(queryPart)),
      root: this.outlet,
      go: target => this.go(target),
      signal: controller.signal
    };

    this.onChange?.(route, ctx);

    if (!route) {
      this.outlet.append(emptyState({
        iconName: 'alert',
        title: 'Page not found',
        text: 'Check the address, or go back to the projects list.',
        action: h('a', { class: 'btn', href: '#/' }, 'Go to projects')
      }));
      this.cleanup = () => controller.abort();
      return;
    }

    try {
      const done = route.screen(ctx);
      this.cleanup = () => { controller.abort(); done?.(); };
    } catch (err) {
      console.error(err);
      this.cleanup = () => controller.abort();
      this.outlet.append(h('div', { class: 'banner tone-bad', role: 'alert' },
        `This screen could not be opened: ${err.message}`));
    }
  }
}

// Turns "/projects/:id" into a regex and a list of parameter names
function compile(pattern) {
  const keys = [];
  const source = pattern.replace(/:([a-zA-Z]+)/g, (_, key) => {
    keys.push(key);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${source}$`), keys };
}
