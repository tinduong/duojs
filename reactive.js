// Reactive core: observable / computed / effect (step 1) + deep reactive() Proxy (step 2)
let currentEffect = null;
const queue = new Set();
let flushing = false;

function schedule(fn) {
  queue.add(fn);
  if (!flushing) {
    flushing = true;
    queueMicrotask(() => {
      for (const job of queue) {
        queue.delete(job);
        try { job(); } catch (e) { console.error(e); }
      }
      flushing = false;
    });
  }
}

// A "dep" is the Set of effects that depend on one piece of state.
const track = (dep) => { if (currentEffect) { dep.add(currentEffect); currentEffect.deps.add(dep); } };
const forget = (run) => {                        // drop an effect from every dep it joined
  for (const dep of run.deps) { dep.delete(run); if (!dep.size) dep.onEmpty?.(); }
  run.deps.clear();
};

export function observable(value) {
  const dep = new Set();
  const read = () => { track(dep); return value; };
  read.set = (next) => {
    if (Object.is(next, value)) return;
    value = next;
    dep.forEach(schedule);
  };
  return read;
}

// Runs fn now and again whenever something it read changes. Returns a stop() function.
export function effect(fn) {
  const run = () => {
    if (run.stopped) return;
    forget(run);                               // forget old dependencies
    const prev = currentEffect;
    currentEffect = run;
    try { fn(); } finally { currentEffect = prev; }
  };
  run.deps = new Set();
  run();
  return () => {
    run.stopped = true;
    forget(run);
  };
}

export function computed(fn) {
  const result = observable(undefined);
  effect(() => result.set(fn()));
  return result;
}

// Run fn without subscribing the current effect to anything it reads.
export function untracked(fn) {
  const prev = currentEffect;
  currentEffect = null;
  try { return fn(); } finally { currentEffect = prev; }
}

// ---- deep reactive Proxy ----------------------------------------------------
const proxies = new WeakMap();   // raw -> proxy
const raws = new WeakMap();      // proxy -> raw
const depsOf = new WeakMap();    // raw -> Map(key -> dep)
const ITERATE = Symbol('iterate');

const isObj = (v) => v !== null && typeof v === 'object' &&
  (Array.isArray(v) || Object.prototype.toString.call(v) === '[object Object]');
export const toRaw = (v) => (raws.has(v) ? raws.get(v) : v);

const eqDepsOf = new WeakMap();  // raw -> Map(key -> Map(value -> dep)): see equalsTracked()

function depFor(target, key) {
  let m = depsOf.get(target);
  if (!m) depsOf.set(target, (m = new Map()));
  let d = m.get(key);
  if (!d) m.set(key, (d = new Set()));
  return d;
}
const trackKey = (t, k) => track(depFor(t, k));
// Notify everyone who read t[k], plus effects that only asked "is t[k] equal to X?" for the old or new value.
function triggerKey(t, k, old, next) {
  depsOf.get(t)?.get(k)?.forEach(schedule);
  const byValue = eqDepsOf.get(t)?.get(k);
  if (byValue) { byValue.get(old)?.forEach(schedule); byValue.get(next)?.forEach(schedule); }
}

// `obj[key] === expected` as an effect dependency. Instead of re-running whenever obj[key] changes, the effect
// re-runs only when the old or the new value is `expected`. A list of 1,000 rows that each ask
// "am I the selected one?" then wakes 2 effects on a selection change, not 1,000.
export function equalsTracked(obj, key, expected) {
  const t = toRaw(obj), desc = Object.getOwnPropertyDescriptor(t, key);
  if (!currentEffect || !desc || !('value' in desc)) return obj[key] === expected;   // getters etc.: plain tracked read
  expected = toRaw(expected);
  let keys = eqDepsOf.get(t); if (!keys) eqDepsOf.set(t, (keys = new Map()));
  let byValue = keys.get(key); if (!byValue) keys.set(key, (byValue = new Map()));
  let dep = byValue.get(expected);
  if (!dep) { byValue.set(expected, (dep = new Set())); dep.onEmpty = () => byValue.get(expected) === dep && byValue.delete(expected); }
  track(dep);
  return desc.value === expected;
}

const handlers = {
  get(t, k, receiver) {
    if (typeof k === 'string') trackKey(t, k);
    const v = Reflect.get(t, k, receiver);   // receiver=proxy, so getters are tracked too
    return isObj(v) ? reactive(v) : v;
  },
  has(t, k) { trackKey(t, k); return Reflect.has(t, k); },
  ownKeys(t) { trackKey(t, Array.isArray(t) ? 'length' : ITERATE); return Reflect.ownKeys(t); },
  set(t, k, v, receiver) {
    v = toRaw(v);
    const had = Object.hasOwn(t, k);
    const old = had ? t[k] : undefined;
    const oldLen = Array.isArray(t) ? t.length : 0;
    const ok = Reflect.set(t, k, v, receiver);
    if (!had) {
      triggerKey(t, k, undefined, v); triggerKey(t, ITERATE);
      if (Array.isArray(t) && t.length !== oldLen) triggerKey(t, 'length');
    } else if (!Object.is(old, v)) {
      triggerKey(t, k, old, v);
      if (Array.isArray(t) && k !== 'length') triggerKey(t, ITERATE);     // an element was replaced
      if (Array.isArray(t) && k === 'length') {          // truncated: notify removed indexes
        for (let i = v; i < oldLen; i++) triggerKey(t, String(i));
      }
    }
    return ok;
  },
  deleteProperty(t, k) {
    const had = Object.hasOwn(t, k), old = t[k];
    const ok = Reflect.deleteProperty(t, k);
    if (had && ok) { triggerKey(t, k, old, undefined); triggerKey(t, ITERATE); }
    return ok;
  },
};

// The items of a list for a loop (:each). Depends on the length and on any element being replaced, with two deps
// instead of one per index, so a 10,000-row list does not allocate 10,000 deps.
export function items(list) {
  const t = toRaw(list);
  if (t === list || !Array.isArray(t)) return Array.from(list);
  trackKey(t, 'length'); trackKey(t, ITERATE);
  return t.map((v) => reactive(v));
}

// Wrap an object/array (deeply, lazily) so reads are tracked and writes notify.
export function reactive(obj) {
  if (!isObj(obj) || raws.has(obj)) return obj;
  let p = proxies.get(obj);
  if (!p) { p = new Proxy(obj, handlers); proxies.set(obj, p); raws.set(p, obj); }
  return p;
}
