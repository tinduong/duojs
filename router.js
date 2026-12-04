// Router: routes({ '/users/:id': UserViewModel, ... }) + <router-view>, links, guards, lazy routes.
import { reactive, effect, untracked, elements, bindHooks, viewHtml, createInstance, mountView } from './duo.js';

const state = reactive({ route: null });          // { url, path, params, query, instances[] } -- views react to it
let records = [], mode = 'history', base = '', token = 0, listening = false;

export const router = {
  navigate: (to, opts) => navigate(to, opts),
  back: () => history.back(),
  forward: () => history.forward(),
  get route() { return state.route; },            // reactive: usable in templates/effects
};
export const navigate = (to, opts = {}) => go(to, opts);

// ---- route table ------------------------------------------------------------------
const join = (a, b) => ('/' + a + '/' + b).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');

function flatten(table, parentPath, parentChain) {
  for (const [path, def] of Object.entries(table)) {
    const { view, children } = typeof def === 'function' ? { view: def } : def;
    const full = join(parentPath, path), chain = [...parentChain, view];
    if (children) { flatten(children, full, chain); continue; }
    const keys = [];
    const re = new RegExp('^' + full.split('/').map((seg) =>
      seg.startsWith(':') ? (keys.push(seg.slice(1)), '([^/]+)') :
      seg === '*' ? (keys.push('*'), '(.*)') : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$');
    records.push({ re, keys, chain, wild: full.includes('*') ? 1 : 0 });
  }
}

export function routes(table, opts = {}) {
  mode = opts.mode || 'history';
  base = (opts.base || '').replace(/\/$/, '');
  records = [];
  flatten(table, '', []);
  records.sort((a, b) => a.wild - b.wild);        // '*' always last
  if (!listening) {
    listening = true;
    addEventListener('popstate', () => go(here(), { popstate: true }));
    document.addEventListener('click', onClick);
  }
  go(here(), { replace: true });
  return router;
}

// ---- URLs -----------------------------------------------------------------------------
const here = () => mode === 'hash' ? location.hash.slice(1) || '/'
  : (location.pathname.slice(base.length) || '/') + location.search;
const hrefFor = (url) => (mode === 'hash' ? location.pathname + location.search + '#' + url : base + url);   // (full path: <base href> would break a bare '#/x')
function split(url) {
  const i = url.indexOf('?');
  let path = i < 0 ? url : url.slice(0, i);
  if (!path.startsWith('/')) path = '/' + path;
  return [path.replace(/(.)\/+$/, '$1'), i < 0 ? '' : url.slice(i + 1)];
}
function match(path) {
  for (const r of records) {
    const m = r.re.exec(path);
    if (m) return { r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
  }
}
async function load(r) {                          // lazy: () => import('./x.js') -> its default export (a class)
  for (let i = 0; i < r.chain.length; i++) {
    const v = r.chain[i];
    if (typeof v === 'function' && !v.prototype) {
      const mod = await v();
      r.chain[i] = mod.default ?? Object.values(mod).find((x) => typeof x === 'function' && x.prototype);
    }
  }
}

// ---- navigation ------------------------------------------------------------------------
async function go(to, { replace = false, popstate = false } = {}) {
  const id = ++token, cur = state.route;
  const [path, query] = split(to), url = path + (query ? '?' + query : '');
  const found = match(path);
  if (!found) { console.warn(`[duo] no route for ${path} (add a '*' route)`); return false; }
  const { r, params } = found;
  await load(r);
  if (id !== token) return false;
  if (cur && cur.url === url) return true;

  const cancel = () => {                          // put the address bar back
    if (popstate && cur) history.pushState(null, '', hrefFor(cur.url));
    return false;
  };
  const leaving = cur?.instances.at(-1);
  if (leaving?.canDeactivate && (await leaving.canDeactivate()) === false) return cancel();
  if (id !== token) return false;

  let reuse = true;                               // keep layouts that stay the same (nested routes)
  const created = [];
  const instances = r.chain.map((VM, i) => {
    const old = cur?.instances[i];
    if (reuse && old && i < r.chain.length - 1 && i < cur.instances.length - 1 && old.constructor === VM) return old;
    reuse = false;
    const inst = createInstance(VM);
    created.push(inst);
    return inst;
  });
  const q = Object.fromEntries(new URLSearchParams(query));
  for (const inst of instances) { inst.params = params; inst.query = q; }

  for (const inst of created) {                   // guards: canActivate() -> true | false | '/redirect'
    const res = await inst.canActivate?.();
    if (id !== token) return false;
    if (typeof res === 'string') return go(res, { replace: true, popstate });
    if (res === false) return cancel();
  }

  if (!popstate) {
    history[replace ? 'replaceState' : 'pushState'](null, '', hrefFor(url));
    if (!replace) scrollTo(0, 0);
  }
  state.route = { url, path, params, query: q, instances };
  return true;
}

// ---- <router-view> -------------------------------------------------------------------------
elements.set('router-view', (el, scope, own) => {
  let depth = 0;                                  // nested <router-view>s show the next level of the matched chain
  for (let p = el.parentElement?.closest('router-view'); p; p = p.parentElement?.closest('router-view')) depth++;
  let cur = null;
  const show = (inst) => {
    cur?.stop();
    el.replaceChildren();
    cur = null;
    if (!inst) return;
    const o = [];
    mountView(el, inst, viewHtml(inst.constructor), o);
    cur = { inst, stop: () => o.forEach((f) => f()) };
  };
  own.push(effect(() => {
    const inst = state.route?.instances[depth];
    if (inst !== cur?.inst) untracked(() => show(inst));
  }));
  own.push(() => cur?.stop());
});

// ---- links -------------------------------------------------------------------------------------
// <a href="/x">, <a route="/x">, :route="expr", any element with route="..." (e.g. <md-button route="/x">)
const target = (el) => (el.getAttribute('route') ?? el.getAttribute('href') ?? '').replace(/^#/, '');
const isLink = (el) => el.hasAttribute?.('route') || (el.localName === 'a' && /^(\/|#\/)/.test(el.getAttribute('href') || ''));

function onClick(e) {
  if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const el = e.composedPath().find((n) => n.nodeType === 1 && (n.hasAttribute('route') || (n.localName === 'a' && n.hasAttribute('href'))));
  if (!el || (el.target && el.target !== '_self') || el.hasAttribute('download')) return;
  let to = el.getAttribute('route');
  if (to == null) {
    const href = el.getAttribute('href') || '';
    if (href.startsWith('#')) { if (!href.startsWith('#/')) return; to = href.slice(1); }
    else {
      const u = new URL(el.href, location.href);
      if (u.origin !== location.origin || !u.pathname.startsWith(base)) return;
      to = u.pathname.slice(base.length) + u.search;
    }
  }
  e.preventDefault();
  go(to);
}

bindHooks.push((el, scope, own) => {              // adds class "active" to the link of the current page
  if (!isLink(el)) return;
  own.push(effect(() => {
    const cur = state.route?.path, [to] = split(target(el));
    if (el.localName === 'a' && el.hasAttribute('route')) el.setAttribute('href', hrefFor(target(el)));
    el.classList.toggle('active', !!cur && (to === '/' ? cur === '/' : cur === to || cur.startsWith(to + '/')));
  }));
});
