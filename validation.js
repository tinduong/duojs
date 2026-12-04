// Validation for ViewModels (think IDataErrorInfo, but declarative):
//   static rules = { email: [required(), email()], confirm: [matches('password')] }
// gives every instance: $errors, $allErrors, $touched, $valid, $pending, $dirty, validate(), reset(), $touch().
import { reactive, effect, untracked } from './reactive.js';

// ---- rules: (value, vm, field) => message string | anything else = valid | Promise of the same ---------------------------
const empty = (v) => v == null || v === '' || v === false || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
const ok = (test, msg) => (v) => (empty(v) || test(v) ? '' : msg);        // optional-friendly: empty values pass (add required())

export const required = (msg = 'This field is required') => (v) => (empty(v) ? msg : '');
export const email = (msg = 'Enter a valid email address') => ok((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), msg);
export const minLength = (n, msg = `Must be at least ${n} characters`) => ok((v) => String(v).length >= n, msg);
export const maxLength = (n, msg = `Must be at most ${n} characters`) => ok((v) => String(v).length <= n, msg);
export const min = (n, msg = `Must be at least ${n}`) => ok((v) => Number(v) >= n, msg);
export const max = (n, msg = `Must be at most ${n}`) => ok((v) => Number(v) <= n, msg);
export const pattern = (re, msg = 'Invalid format') => ok((v) => re.test(String(v)), msg);
export const matches = (other, msg = 'Values do not match') => (v, vm) => (v === vm[other] ? '' : msg);
export const asyncRule = (fn) => Object.assign((...a) => fn(...a), { async: true });   // for rules that return a Promise but aren't `async` functions

const isAsync = (r) => r.async === true || r.constructor?.name === 'AsyncFunction';
const message = (r) => (typeof r === 'string' ? r : '');          // only strings are errors (false/true/undefined = fine)
const DELAY = 250;                                                          // debounce for async rules (ms)

// Called by the framework for every ViewModel instance whose class has `static rules`.
export function prepareValidation(vm) {
  const rules = vm.constructor?.rules;
  if (!rules || Object.hasOwn(vm, '$valid')) return;
  const fields = Object.keys(rules);
  const st = reactive({ touched: {}, sync: {}, asyn: {}, pending: {}, submitted: false });
  const initial = Object.fromEntries(fields.map((f) => [f, structuredCloneSafe(vm[f])]));
  const timers = {}, seq = {};
  const syncRules = (f) => rules[f].filter((r) => !isAsync(r));
  const asyncRules = (f) => rules[f].filter(isAsync);
  const all = (f) => [...(st.sync[f] || []), ...(st.asyn[f] || [])];
  const shown = (f) => st.touched[f] || st.submitted;
  const check = (f) => syncRules(f).map((r) => message(r(vm[f], vm, f))).filter(Boolean);

  async function runAsync(f) {                    // resolves to this field's async error messages
    const mine = (seq[f] = (seq[f] || 0) + 1), value = vm[f], out = [];
    st.pending[f] = true;
    for (const r of asyncRules(f)) {
      try { const m = message(await r(value, vm, f)); if (m) out.push(m); } catch (e) { console.error(e); }
    }
    if (mine === seq[f]) { st.asyn[f] = out; st.pending[f] = false; }
    return out;
  }

  const stops = fields.map((f) => effect(() => {  // re-validates whenever the field (or a field a rule reads) changes
    const errs = check(f);                        // (tracked: reads the field and anything the rules read)
    untracked(() => {
      st.sync[f] = errs;
      clearTimeout(timers[f]);
      seq[f] = (seq[f] || 0) + 1;
      st.asyn[f] = [];                            // the old async verdict belongs to the old value
      if (errs.length || !asyncRules(f).length) { st.pending[f] = false; return; }
      st.pending[f] = true;
      timers[f] = setTimeout(() => runAsync(f), DELAY);
    });
  }));

  const def = (k, d) => Object.defineProperty(vm, k, { configurable: true, ...d });
  const view = (get) => Object.defineProperties({}, Object.fromEntries(fields.map((f) => [f, { enumerable: true, get: () => get(f) }])));
  def('$errors', { value: view((f) => (shown(f) ? all(f)[0] || '' : '') ) });     // first message, only once touched/submitted
  def('$allErrors', { value: view((f) => all(f)) });                               // every message, always
  def('$touched', { value: view((f) => !!shown(f)) });
  def('$valid', { get: () => fields.every((f) => !st.pending[f] && !all(f).length) });
  def('$pending', { get: () => fields.some((f) => st.pending[f]) });
  def('$dirty', { get: () => fields.some((f) => JSON.stringify(vm[f]) !== JSON.stringify(initial[f])) });

  const touch = (f) => { if (f) st.touched[f] = true; else fields.forEach((x) => (st.touched[x] = true)); };
  async function validate() {                     // marks everything touched; resolves true when there are no errors
    st.submitted = true;
    touch();
    const results = await Promise.all(fields.map(async (f) => {
      const errs = (st.sync[f] = check(f));
      if (errs.length) { st.asyn[f] = []; return errs; }
      clearTimeout(timers[f]);
      return asyncRules(f).length ? runAsync(f) : [];
    }));
    return results.every((r) => !r.length);
  }
  function reset() {                              // back to the values the ViewModel started with, errors hidden
    fields.forEach((f) => { clearTimeout(timers[f]); seq[f] = (seq[f] || 0) + 1; vm[f] = structuredCloneSafe(initial[f]); });
    st.touched = {}; st.asyn = {}; st.pending = {}; st.submitted = false;
  }
  def('$touch', { value: touch });
  def('$validate', { value: validate });
  def('$reset', { value: reset });
  if (!('validate' in vm)) def('validate', { value: validate });   // a ViewModel's own validate()/reset() wins
  if (!('reset' in vm)) def('reset', { value: reset });
  def('$dispose', { value: () => { stops.forEach((s) => s()); Object.values(timers).forEach(clearTimeout); } });
}

function structuredCloneSafe(v) {
  try { return structuredClone(v); } catch { return v; }
}
