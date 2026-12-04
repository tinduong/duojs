// ViewModel binding, components, lifecycle, services. No build step, no virtual DOM.
import { reactive, observable, effect, untracked, toRaw, items, equalsTracked } from './reactive.js';
import { prepareValidation } from './validation.js';
export { observable, computed, effect, untracked, reactive, toRaw } from './reactive.js';

const registry = new Map();                      // tag -> { VM, template }
export const elements = new Map();               // built-in tags with their own binder, e.g. <router-view>
export const bindHooks = [];                     // (el, scope, own) => void, run after an element's attributes are bound
const kebab = (s) => s.replace(/ViewModel$/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

// Optional base class: makes `this` reactive even inside the constructor (timers, fetch...).
export class ViewModel { constructor() { return reactive(this); } }

// Shared services: a plain class, one reactive instance per app. `store = inject(TodoStore)` in a ViewModel.
const services = new Map();
export function inject(Service) {
  if (!services.has(Service)) services.set(Service, reactive(new Service()));
  return services.get(Service);
}
export function provide(Service, instance) { services.set(Service, reactive(instance)); }   // swap in a fake for tests

// The view of a ViewModel: `static template = '<..>'`, an explicit string, or <template id="home"> for HomeViewModel.
export function viewHtml(VM, explicit) {
  const id = VM.tag || kebab(VM.name);
  const t = explicit ?? VM.template ?? document.getElementById(id);
  if (t == null) throw new Error(`[duo] no view for ${VM.name}: add <template id="${id}">`);
  return typeof t === 'string' ? t : t.innerHTML;
}
export function createInstance(VM) {
  const vm = reactive(new VM());
  prepareValidation(vm);                            // adds $errors / $valid / validate() when the class has `static rules`
  return vm;
}

// component(TodoItemViewModel)  ->  <todo-item>, template from <template id="todo-item">
// component(TodoItemViewModel, '<li>...</li>') -> template given as a string
export function component(VM, template) {
  registry.set(VM.tag || kebab(VM.name), { VM, template });
}

// ---- scope ------------------------------------------------------------------
// Names in an expression resolve to loop locals first, then the parent scope / the ViewModel.
const MISSING = Symbol('missing');
// The loop variables of one row: the item (fixed for the row) and its index (reactive, because rows can move).
class Locals {
  constructor(itemName, item, indexName, index) { Object.assign(this, { itemName, item, indexName, index, indexDep: null }); }
  has(k) { return k === this.itemName || k === '$index' || k === this.indexName; }
  get(k) {
    if (k === this.itemName) return this.item;
    return (this.indexDep ??= observable(this.index))();
  }
  set(k, v) { if (k === this.itemName) this.item = reactive(v); else this.setIndex(v); }
  setIndex(i) { this.index = i; this.indexDep?.set(i); }
}

class Scope {
  constructor(vm, locals = null, parent = null) { this.vm = vm; this.locals = locals; this.parent = parent; }

  raw(k) {                                          // the value of a name, or MISSING
    const { locals, parent, vm } = this;
    if (locals?.has(k)) return locals.get(k);
    if (parent) return parent.raw(k);
    const v = vm[k];
    if (v === undefined && !(k in vm)) return MISSING;
    return typeof v === 'function' ? v.bind(vm) : v;
  }
  has(k) {
    if (typeof k !== 'string' || k in Object.prototype) return false;
    return !!this.locals?.has(k) || (this.parent ? this.parent.has(k) : k in this.vm);
  }
  get(k) { const v = this.raw(k); return v === MISSING ? undefined : v; }
  set(k, v) {
    if (this.locals?.has(k)) this.locals.set(k, v);
    else if (this.parent) this.parent.set(k, v);
    else this.vm[k] = v;
  }

  // Used by compiled expressions (below). `r` reads a name; `q` is `name === expected` (see equalsTracked).
  r(k) {
    const v = this.raw(k);
    if (v !== MISSING) return v;
    if (k in globalThis) return globalThis[k];
    throw SLOW;
  }
  q(k, expected) {
    if (this.locals?.has(k)) return this.locals.get(k) === expected;
    if (this.parent) return this.parent.q(k, expected);
    if (k in toRaw(this.vm)) return equalsTracked(this.vm, k, expected);
    if (k in globalThis) return globalThis[k] === expected;
    throw SLOW;
  }

  // The scope as an object, for `with(scope)` expressions.
  get proxy() { return this._proxy ??= new Proxy(this, withHandler); }
}
const withHandler = {
  has: (s, k) => s.has(k),
  get: (s, k) => (typeof k === 'string' ? s.get(k) : undefined),
  set: (s, k, v) => { s.set(k, v); return true; },
};

// ---- expressions ------------------------------------------------------------
// Each expression string is compiled once. Plain reads (`row.label`, `select(row)`, `a ? b : c`) look their names up
// in the scope directly; `row.id === selected` additionally becomes a cheap "equals" dependency. Anything that
// assigns, or that the scanner is not sure about, runs as `with(scope)`, which handles every case.
const SLOW = Symbol('slow');                      // thrown by a compiled expression when a name is not in scope
const STRINGS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
const NOT_PLAIN = /[`\\/]|\.\.\.|=>|\+\+|--|(^|[^=!<>])=(?!=)|\b(function|class|delete|typeof|import|eval|arguments|with|yield|await)\b/;
const KEYWORDS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'this', 'void', 'new', 'in', 'of', 'instanceof', '$event', '$value']);
const PATH = '[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*';
const EQ_RIGHT = new RegExp(`(^|[(,:?{]|&&|\\|\\|)(\\s*)(${PATH})\\s*===\\s*([A-Za-z_$][\\w$]*)(?=\\s*($|[)\\],}:?]|&&|\\|\\|))`, 'g');   // row.id === selected
const EQ_LEFT = new RegExp(`(^|[(,:?{]|&&|\\|\\|)(\\s*)([A-Za-z_$][\\w$]*)\\s*===\\s*(${PATH})(?=\\s*($|[)\\],}:?]|&&|\\|\\|))`, 'g');   // selected === row.id

function compileFast(expr) {
  const strings = [];
  let src = expr.replace(STRINGS, (s) => `"\u0001${strings.push(s) - 1}\u0001"`);
  if (NOT_PLAIN.test(src)) return null;
  const eqNames = [];
  const eq = (name, path) => `$h.q(\u0002${eqNames.push(name) - 1}\u0002, ${path})`;
  src = src.replace(EQ_RIGHT, (_, pre, sp, path, name) => `${pre}${sp}${eq(name, path)}`)
           .replace(EQ_LEFT, (_, pre, sp, name, path) => `${pre}${sp}${eq(name, path)}`);

  const names = new Set();
  for (const m of src.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    const before = src.slice(0, m.index).trimEnd().slice(-1), after = src.slice(m.index + m[0].length).trimStart()[0];
    if (after === ':' && (before === '{' || before === ',')) continue;   // object key
    if (m[0] === '$h') continue;
    if (KEYWORDS.has(m[0])) continue;
    if (m[0] in Object.prototype) return null;
    names.add(m[0]);
  }
  const body = src.replace(/\u0002(\d+)\u0002/g, (_, i) => JSON.stringify(eqNames[i]))
                  .replace(/"\u0001(\d+)\u0001"/g, (_, i) => strings[i]);
  const decl = [...names].map((n) => `${n}=$h.r(${JSON.stringify(n)})`).join(',');
  try { return new Function('$h', '$event', '$value', `${decl ? `const ${decl};` : ''}return (${body}\n)`); }
  catch { return null; }                          // not a plain expression (statements...)
}
function compileSlow(expr) {
  try { return new Function('$s', '$event', '$value', `with($s){return (${expr}\n)}`); }
  catch { return new Function('$s', '$event', '$value', `with($s){${expr}\n}`); }  // statements
}

const compiled = new Map();                       // expression source -> { fast, slow }
function evaluate(expr, scope, $event, $value) {
  let c = compiled.get(expr);
  if (!c) compiled.set(expr, (c = { fast: compileFast(expr), slow: null }));
  try {
    if (c.fast) {
      try { return c.fast(scope, $event, $value); }
      catch (e) { if (e !== SLOW) throw e; c.fast = null; }   // a name is not in scope: let `with` decide (and report it)
    }
    return (c.slow ??= compileSlow(expr))(scope.proxy, $event, $value);
  } catch (e) { console.error(`[duo] error in "${expr}":`, e); }
}

// ---- lifecycle -----------------------------------------------------------------
// All optional methods on the ViewModel: onActivate() (props/params are set; may be async)
// -> view is rendered -> onAttached() ... later onDeactivate().
function activate(vm) {
  try { Promise.resolve(vm.onActivate?.()).catch(console.error); } catch (e) { console.error(e); }
}
const views = new Map();                          // view html -> prepared template
export function mountView(host, vm, html, own, slotted = []) {
  own.push(() => { vm.onDeactivate?.(); vm.$dispose?.(); });
  activate(vm);
  let view = views.get(html);
  if (!view) {
    const t = document.createElement('template');
    t.innerHTML = html;
    views.set(html, (view = { content: t.content, plan: compileTemplate(t.content) }));
  }
  host.replaceChildren(view.content.cloneNode(true));
  if (!host.style.display) host.style.display = 'contents';
  const scope = new Scope(vm);
  run(view.plan, host, scope, own);
  host.querySelector('slot')?.replaceWith(...slotted);
  vm.onAttached?.();
}

// ---- templates ----------------------------------------------------------------
// A template (the element of :each / :if, or a component's view) is prepared once: whitespace trimmed, binding
// attributes read and removed, and every binding listed as a step with the position of its node. Each copy of the
// template then only walks that list; nothing is parsed or searched again per row.

// Whitespace-only text nodes between elements are layout noise: drop them, except where they are visible spacing
// (between two inline things, e.g. two buttons or two spans) where they collapse to one space. <pre> etc. are untouched.
const INLINE = new Set('a abbr b bdi bdo br button cite code data dfn em i img input kbd label mark output q s samp select small span strong sub sup textarea time u var'.split(' '));
const KEEP_SPACE = new Set(['pre', 'textarea', 'script', 'style', 'template']);
const isInline = (n) => n.nodeType !== 1 || INLINE.has(n.localName) || n.localName.includes('-');
function trimSpace(node) {
  const parentInline = node.nodeType === 1 && isInline(node);
  for (let c = node.firstChild, next; c; c = next) {
    next = c.nextSibling;
    if (c.nodeType === 1) { if (!KEEP_SPACE.has(c.localName)) trimSpace(c); continue; }
    if (c.nodeType !== 3 || /\S/.test(c.data)) continue;
    const p = c.previousSibling, n = c.nextSibling;
    if ((p ? isInline(p) : parentInline) && (n ? isInline(n) : parentInline)) c.data = ' ';
    else c.remove();
  }
}

// Elements the plan does not walk into: they bind their own children (components, <router-view>, web components not
// defined yet) or build themselves from a template (:each, :if).
const SKIP = new Set(['script', 'style', 'template']);
const isOwnBinder = (n) => n.hasAttribute(':each') || n.hasAttribute(':if') || elements.has(n.localName) || registry.has(n.localName) || n.localName.includes('-');

function compileTemplate(root) {
  trimSpace(root);
  const steps = [], leaves = new Set();           // steps: [index of node in document order, bind function]
  let count = 0;
  const walk = (node) => {
    const index = count++;
    if (node.nodeType === 3) {
      if (node.data.includes('{{')) { const parts = node.data.split(/\{\{([\s\S]*?)\}\}/); steps.push([index, (n, s, own) => bindText(n, parts, s, own)]); }
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1 && (SKIP.has(node.localName) || isOwnBinder(node))) {
      leaves.add(index);
      if (!SKIP.has(node.localName)) steps.push([index, ownBinderStep(node)]);
      return;
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c);   // children first (so <select> has options)
    if (node.nodeType === 1) {
      for (const { name, value } of [...node.attributes]) {
        const step = attrStep(name, value);
        if (!step) continue;
        steps.push([index, step]);
        if (name !== 'name') node.removeAttribute(name);
      }
      if (bindHooks.length) steps.push([index, (n, s, own) => bindHooks.forEach((h) => h(n, s, own))]);
    }
  };
  walk(root);
  return { steps, leaves };
}

function attrStep(name, value) {
  if (name.startsWith('on:')) { const event = name.slice(3); return (n, s, own) => listen(n, event, value, s, own); }
  if (name === ':model' || name.startsWith(':model.')) { const mod = name.split('.')[1]; return (n, s, own) => bindModel(n, value, s, own, mod); }
  if (name.startsWith(':')) { const attr = name.slice(1); return (n, s, own) => bindAttr(n, attr, value, s, own); }
  if (name === 'name') return (n, s, own) => bindConvention(n, value, s, own);
  if (name === 'error') return (n, s, own) => bindError(n, value, s, own);
}

function ownBinderStep(node) {
  if (node.hasAttribute(':each')) { const spec = prepareEach(node); return (n, s, own) => startEach(n, spec, s, own); }
  if (node.hasAttribute(':if')) { const spec = prepareIf(node); return (n, s, own) => startIf(n, spec, s, own); }
  return (n, s, own) => bindElement(n, s, own);
}

// Bind a copy of a template: find its nodes in document order (skipping what the plan does not walk into), run the steps.
function run({ steps, leaves }, root, scope, own) {
  const nodes = [];
  for (let n = root; n;) {
    nodes.push(n);
    if (n.firstChild && !leaves.has(nodes.length - 1)) n = n.firstChild;
    else { while (n !== root && !n.nextSibling) n = n.parentNode; n = n === root ? null : n.nextSibling; }
  }
  for (const [i, bindStep] of steps) bindStep(nodes[i], scope, own);
}

// ---- binding ----------------------------------------------------------------
const fmt = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// For markup that is already in the page (not a template): bind it as it is, once.
function bind(node, scope, own) {
  if (node.nodeType === 3) { if (node.data.includes('{{')) bindText(node, node.data.split(/\{\{([\s\S]*?)\}\}/), scope, own); return; }
  if (node.nodeType !== 1 || SKIP.has(node.localName)) return;
  if (node.hasAttribute(':each')) return startEach(node, prepareEach(node), scope, own);
  if (node.hasAttribute(':if')) return startIf(node, prepareIf(node), scope, own);
  bindElement(node, scope, own);
}

function bindElement(node, scope, own) {
  if (elements.has(node.localName)) return elements.get(node.localName)(node, scope, own);
  if (registry.has(node.localName)) return bindComponent(node, scope, own);

  for (const child of [...node.childNodes]) bind(child, scope, own);   // children first (so <select> has options)
  if (node.localName.includes('-') && !customElements.get(node.localName)) {
    // third-party web component (and its child options) not loaded yet: wait, so we set real properties on upgraded elements
    let alive = true;
    own.push(() => { alive = false; });
    const tags = new Set([node.localName, ...[...node.querySelectorAll(':not(:defined)')].map((e) => e.localName)]);
    Promise.all([...tags].map((t) => customElements.whenDefined(t))).then(() => alive && bindAttrs(node, scope, own));
  } else bindAttrs(node, scope, own);
}

function bindAttrs(node, scope, own) {
  for (const { name, value } of [...node.attributes]) {
    const step = attrStep(name, value);
    if (!step) continue;
    step(node, scope, own);
    if (name !== 'name') node.removeAttribute(name);
  }
  bindHooks.forEach((h) => h(node, scope, own));
}

function bindText(node, parts, scope, own) {                   // parts: odd entries are expressions
  const single = parts.length === 3 && !parts[0] && !parts[2];
  own.push(effect(() => {
    const text = single ? fmt(evaluate(parts[1], scope)) : parts.map((p, i) => (i % 2 ? fmt(evaluate(p, scope)) : p)).join('');
    if (node.data !== text) node.data = text;
  }));
}

function bindAttr(el, name, expr, scope, own) {
  let prev = new Set();
  own.push(effect(() => {
    const v = evaluate(expr, scope);
    if (name === 'class') {
      const next = new Set(typeof v === 'string' ? v.split(/\s+/) : Array.isArray(v) ? v.flat() :
        Object.keys(v || {}).filter((k) => v[k]));
      next.delete('');
      prev.forEach((c) => next.has(c) || el.classList.remove(c));
      next.forEach((c) => prev.has(c) || el.classList.add(c));
      prev = next;
    } else if (name === 'style' && v && typeof v === 'object') Object.assign(el.style, v);
    else if (name in el && !(el instanceof SVGElement)) el[name] = el.localName.includes('-') ? v : v ?? '';   // property, not attribute
    else if (v === false || v == null) el.removeAttribute(name);
    else el.setAttribute(name, v === true ? '' : v);
  }));
}

function listen(el, spec, expr, scope, own) {
  const [event, ...mods] = spec.split('.');
  const keys = { enter: 'Enter', esc: 'Escape' };
  const fn = (e) => {
    for (const m of mods) if (keys[m] && e.key !== keys[m]) return;
    if (mods.includes('prevent')) e.preventDefault();
    const r = evaluate(expr, scope, e);
    if (typeof r === 'function' && /^[\w$.]+$/.test(expr)) r(e);   // on:click="save" -> save(event)
  };
  el.addEventListener(event, fn);
  own.push(() => el.removeEventListener(event, fn));
}

// Which property carries the value? checkbox/switch -> checked, md-switch -> selected, everything else -> value
function modelProp(el) {
  const custom = el.localName.includes('-');
  if (el.type === 'checkbox' || (custom && 'checked' in el)) return 'checked';
  if (custom && 'selected' in el && /switch/.test(el.localName)) return 'selected';
  return 'value';
}

function bindModel(el, expr, scope, own, prop) {
  const custom = el.localName.includes('-');
  const isRadio = !custom && el.type === 'radio';
  const field = /^[\w$]+$/.test(expr) ? expr : null;                    // a ViewModel field (validation applies)
  prop ||= modelProp(el);
  const events = custom ? ['input', 'change', 'sl-input', 'sl-change']          // native + Shoelace events
    : [prop === 'checked' || isRadio || el.localName === 'select' ? 'change' : 'input'];
  own.push(effect(() => {
    const v = evaluate(expr, scope);
    if (isRadio) el.checked = el.value === String(v);
    else if (prop === 'checked' || prop === 'selected') el[prop] = !!v;
    else { const s = custom ? v ?? '' : v == null ? '' : String(v); if (el[prop] !== s) el[prop] = s; }
  }));
  const touch = () => field && scope.get('$touch')?.(field);
  const fn = () => {
    let val = isRadio ? el.value : !custom && ['number', 'range'].includes(el.type) ? (Number.isNaN(el.valueAsNumber) ? null : el.valueAsNumber) : el[prop];
    if (custom && typeof val === 'string' && val !== '' && typeof evaluate(expr, scope) === 'number') val = +val;
    evaluate(`${expr} = $value`, scope, null, val);
    touch();                                                        // typing counts as touching
  };
  events.forEach((e) => el.addEventListener(e, fn));
  el.addEventListener('focusout', touch);                           // so does leaving the field
  own.push(() => { events.forEach((e) => el.removeEventListener(e, fn)); el.removeEventListener('focusout', touch); });

  const help = custom ? el.helpText : undefined;                    // validation feedback on the element
  own.push(effect(() => {
    const errs = field && scope.get('$errors');
    if (!errs || !(field in errs)) return;
    const msg = errs[field] || '';
    el.classList.toggle('invalid', !!msg);
    if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    if (!custom) return;
    if ('error' in el) { el.error = !!msg; if ('errorText' in el) el.errorText = msg; }   // Material Web
    else if ('helpText' in el) el.helpText = msg || help;                                  // Shoelace
  }));
}

// <span error="email"></span>: shows the first error of that field (hidden while there is none)
function bindError(el, field, scope, own) {
  el.classList.add('error');
  el.setAttribute('role', 'alert');
  own.push(effect(() => {
    const msg = scope.get('$errors')?.[field] || '';
    el.textContent = msg;
    el.hidden = !msg;
  }));
}

// Caliburn-style convention: name="x" -> field: two-way bind x; anything else: click calls x()
function bindConvention(el, name, scope, own) {
  if (!name || !scope.has(name.split('.')[0])) return;
  const field = ['input', 'select', 'textarea'].includes(el.localName) && !['button', 'submit'].includes(el.type);
  if (typeof evaluate(name, scope) === 'function') { if (!field) listen(el, 'click', name, scope, own); }
  else if (field || el.localName.includes('-')) bindModel(el, name, scope, own);
}

// :if builds the element (and binds its expressions) only while the condition is true.
function prepareIf(el) {
  const expr = el.getAttribute(':if');
  el.removeAttribute(':if');
  const template = el.cloneNode(true);
  return { expr, template, plan: compileTemplate(template) };
}
function startIf(el, { expr, template, plan }, scope, own) {
  const anchor = document.createComment('if');
  el.replaceWith(anchor);
  el.$anchor = anchor;                              // (:each uses $anchor/$node to keep order)
  let live = null;
  const hide = () => { if (live) { live.own.forEach((f) => f()); live.node.remove(); live = el.$node = null; } };
  own.push(effect(() => {
    const show = !!evaluate(expr, scope);
    if (!show) return hide();
    if (live) return;
    untracked(() => {
      const node = template.cloneNode(true);
      anchor.after(node);
      live = { node, own: [] };
      el.$node = node;
      run(plan, node, scope, live.own);
    });
  }));
  own.push(() => { hide(); anchor.remove(); });
}

// Indexes in a longest increasing subsequence of previous positions (new items are -1 and skipped).
function lisIndices(arr) {
  const pred = new Int32Array(arr.length).fill(-1), tails = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[tails[mid]] < v) lo = mid + 1; else hi = mid; }
    if (lo > 0) pred[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const seq = new Array(tails.length);
  for (let i = tails.length - 1, k = tails[i]; i >= 0; i--, k = pred[k]) seq[i] = k;
  return seq;
}

function prepareEach(el) {
  const m = el.getAttribute(':each').match(/^\s*\(?\s*([\w$]+)\s*(?:,\s*([\w$]+)\s*)?\)?\s+(?:in|of)\s+([\s\S]+)$/);
  if (!m) throw new Error(`[duo] bad :each="${el.getAttribute(':each')}"`);
  const [, itemName, indexName, listExpr] = m;
  el.removeAttribute(':each');
  const template = el.cloneNode(true);
  return { itemName, indexName, listExpr, template, plan: compileTemplate(template) };
}

// Rows are reused by item identity. New rows are bound off-document and inserted in one go; rows that stay are only
// moved when their position really changed; when every old row goes (replace all, clear) they are deleted as one range.
function startEach(el, { itemName, indexName, listExpr, template, plan }, scope, own) {
  const anchor = document.createComment(`each ${listExpr}`);
  el.replaceWith(anchor);
  let entries = [], generation = 0;

  const parts = (e) => { const a = e.el.$anchor, node = a ? e.el.$node : e.el; return { a, node, start: a || node }; };   // an :if row has an anchor and maybe a live node
  const stop = (e) => e.own.forEach((f) => f());
  const dispose = (e) => { stop(e); e.el.remove(); };
  own.push(effect(() => {
    const list = items(evaluate(listExpr, scope) ?? []);           // reads length + any replaced item: tracked
    const old = entries, gen = ++generation;
    let pool = null;                                                // old rows by item, to reuse
    if (old.length) {
      pool = new Map();
      for (let i = old.length - 1; i >= 0; i--) { old[i].oldIndex = i; old[i].nextSame = pool.get(old[i].item) ?? null; pool.set(old[i].item, old[i]); }
    }

    const stage = document.createDocumentFragment();                // new rows are built here, off-document
    let reused = 0;
    const next = untracked(() => list.map((item, i) => {
      const e = pool?.get(item);
      if (e) {
        pool.set(item, e.nextSame);
        e.gen = gen; reused++;
        if (e.index !== i) { e.index = i; e.locals.setIndex(i); }
        return e;
      }
      const locals = new Locals(itemName, item, indexName, i);
      const clone = template.cloneNode(true);
      stage.appendChild(clone);
      const entry = { item, locals, el: clone, own: [], index: i, oldIndex: -1, gen, nextSame: null };
      run(plan, clone, new Scope(null, locals, scope), entry.own);
      return entry;
    }));

    if (reused === 0 && old.length) {                               // nothing survives: drop the old rows as one range
      old.forEach(stop);
      const range = document.createRange();
      range.setStartBefore(parts(old[0]).start);
      range.setEndBefore(anchor);
      range.deleteContents();
    } else old.forEach((e) => e.gen === gen || dispose(e));

    const parent = anchor.parentNode;
    if (!reused) { parent.insertBefore(stage, anchor); entries = next; return; }
    if (next.length === old.length && next.every((e, i) => e === old[i])) return;   // nothing moved (an update)

    // put DOM nodes in list order, moving only the rows that are not part of the longest unchanged run
    const stable = new Set(lisIndices(next.map((e) => e.oldIndex)));
    let ref = anchor, i = next.length - 1;
    while (i >= 0) {
      if (stable.has(i)) { ref = parts(next[i]).start; i--; continue; }
      let j = i; while (j >= 0 && !stable.has(j)) j--;
      const frag = document.createDocumentFragment();
      for (let k = j + 1; k <= i; k++) { const { a, node } = parts(next[k]); if (a) frag.appendChild(a); if (node) frag.appendChild(node); }
      parent.insertBefore(frag, ref);
      ref = parts(next[j + 1]).start;
      i = j;
    }
    entries = next;
  }));
  own.push(() => { entries.forEach(dispose); anchor.remove(); });
}

function bindComponent(host, scope, own) {
  const { VM, template } = registry.get(host.localName);
  const inst = new VM();
  Object.defineProperty(inst, '$emit', {                            // child -> parent events
    value: (name, detail) => host.dispatchEvent(new CustomEvent(name, { detail })),
  });
  const vm = reactive(inst);
  prepareValidation(vm);

  // attributes on the tag: :prop="expr" (live), prop="text" (static), on:event="expr"
  for (const { name, value } of [...host.attributes]) {
    if (name.startsWith('on:')) listen(host, name.slice(3), value, scope, own);
    else if (name.startsWith(':')) {
      const p = name.slice(1);
      if (['class', 'style', 'hidden'].includes(p)) bindAttr(host, p, value, scope, own);
      else own.push(effect(() => { vm[camel(p)] = evaluate(value, scope); }));
    } else if (!['class', 'style', 'id'].includes(name)) vm[camel(name)] = value;
  }

  // content between the tags is bound in the PARENT scope and dropped into <slot>
  for (const child of [...host.childNodes]) bind(child, scope, own);
  mountView(host, vm, viewHtml(VM, template), own, [...host.childNodes]);
}

// ---- entry point --------------------------------------------------------------
export function mount(target, viewModel) {
  const root = typeof target === 'string' ? document.querySelector(target) : target;
  const vm = reactive(viewModel);
  prepareValidation(vm);
  const own = [() => { vm.onDeactivate?.(); vm.$dispose?.(); }];
  activate(vm);
  const scope = new Scope(vm);
  for (const child of [...root.childNodes]) bind(child, scope, own);
  vm.onAttached?.();
  return { vm, unmount: () => own.forEach((f) => f()) };
}
