// Type definitions for Duo.js (npm: duojs). Plain classes work as-is; `extends ViewModel` only adds typing.

// ---------- ViewModels ----------
/** Optional lifecycle + guard methods. Implement any of them on a plain class. */
export interface Lifecycle {
  /** Props / route params are set. Rendered right after the synchronous part; may be async. */
  onActivate?(): void | Promise<void>;
  /** View is rendered and in the DOM. */
  onAttached?(): void;
  /** View removed: clean up timers / listeners. */
  onDeactivate?(): void;
  /** Route guard: `true` allow, `false` cancel, `'/path'` redirect. */
  canActivate?(): boolean | string | Promise<boolean | string>;
  /** Route guard: return `false` to stay on the page (unsaved changes). */
  canDeactivate?(): boolean | Promise<boolean>;
}

/** Added to every instance whose class has `static rules` (also available without extending ViewModel). */
export interface Validated<F extends string = string> {
  /** First message per field, only after the field was touched or `validate()` ran ('' otherwise). */
  readonly $errors: { readonly [K in F]: string };
  /** Every message per field, always. */
  readonly $allErrors: { readonly [K in F]: string[] };
  readonly $touched: { readonly [K in F]: boolean };
  /** No field has an error and no async rule is running. */
  readonly $valid: boolean;
  /** An async rule is running. */
  readonly $pending: boolean;
  /** Some validated field differs from its initial value. */
  readonly $dirty: boolean;
  /** Marks every field touched, runs all rules (incl. async), resolves `true` when valid. */
  validate(): Promise<boolean>;
  /** Restores validated fields to their initial values and hides errors. */
  reset(): void;
  $validate(): Promise<boolean>;
  $reset(): void;
  /** Mark one field (or all) as touched. */
  $touch(field?: F): void;
}

/**
 * Optional base class: gives typed `params`, `query`, `$emit`, `$errors`, `$valid`, `validate()`.
 * `this` is reactive even inside the constructor.
 * Type the fields that have rules with the second argument: `extends ViewModel<{ id: string }, 'email' | 'age'>`
 */
export class ViewModel<P extends Record<string, string> = Record<string, string>, F extends string = string>
  implements Lifecycle, Validated<F> {
  /** Route params (`/users/:id` -> `{ id }`; `'*'` for the catch-all). */
  readonly params: P;
  /** Query string as an object. */
  readonly query: Record<string, string>;
  /** Components: raise an event the parent can listen to with `on:name="..."`. */
  $emit(name: string, detail?: unknown): void;
  readonly $errors: { readonly [K in F]: string };
  readonly $allErrors: { readonly [K in F]: string[] };
  readonly $touched: { readonly [K in F]: boolean };
  readonly $valid: boolean;
  readonly $pending: boolean;
  readonly $dirty: boolean;
  validate(): Promise<boolean>;
  reset(): void;
  $validate(): Promise<boolean>;
  $reset(): void;
  $touch(field?: F): void;
  onActivate?(): void | Promise<void>;
  onAttached?(): void;
  onDeactivate?(): void;
  canActivate?(): boolean | string | Promise<boolean | string>;
  canDeactivate?(): boolean | Promise<boolean>;
}

/** Any class usable as a ViewModel (no base class needed). */
export type ViewModelClass<T extends object = object> = (new () => T) & {
  /** Tag name override (default: class name without "ViewModel", kebab-case). */
  tag?: string;
  /** Inline view instead of `<template id="...">`. */
  template?: string;
  rules?: Rules<any>;
};

// ---------- app ----------
export interface MountedApp<T extends object> {
  vm: T;
  unmount(): void;
}
/** Bind a ViewModel to the DOM under `target`. */
export function mount<T extends object>(target: string | Element, viewModel: T): MountedApp<T>;
/** Register `<tag>` for a ViewModel class. The view is `<template id="tag">`, `VM.template` or the string given. */
export function component(VM: ViewModelClass, template?: string): void;

/** One shared reactive instance per service class. */
export function inject<T extends object>(Service: new () => T): T;
/** Replace the shared instance (tests, fakes). */
export function provide<T extends object>(Service: new () => T, instance: T): void;

// ---------- router ----------
export type LazyView = () => Promise<{ default: ViewModelClass } | Record<string, unknown>>;
export interface RouteGroup { view: ViewModelClass | LazyView; children: RouteTable; }
/** `'/users/:id'`, `'*'` ... mapped to a ViewModel class, a lazy `() => import()`, or a layout with children. */
export interface RouteTable { [path: string]: ViewModelClass | LazyView | RouteGroup; }

export interface RouterOptions {
  /** 'history' (default, needs a server fallback) or 'hash' (`#/path`, static hosting). */
  mode?: 'history' | 'hash';
  /** Path prefix the app is served under (history mode). */
  base?: string;
}
export interface NavigateOptions { replace?: boolean; }
export interface RouteState {
  url: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  /** Page ViewModels, outermost layout first. */
  instances: object[];
}
export interface Router {
  navigate(to: string, options?: NavigateOptions): Promise<boolean>;
  back(): void;
  forward(): void;
  /** Current route (reactive). */
  readonly route: RouteState | null;
}
export function routes(table: RouteTable, options?: RouterOptions): Router;
export function navigate(to: string, options?: NavigateOptions): Promise<boolean>;
export const router: Router;

// ---------- validation ----------
/** Returns an error message (string); anything else (`''`, `false`, `undefined`...) means valid. May be async. */
export type Rule<T = any, VM = any> = (value: T, vm: VM, field: string) => string | boolean | null | undefined | void | Promise<string | boolean | null | undefined | void>;
/** `static rules = { email: [required(), email()] }`: keys are the field names. */
export type Rules<VM> = { [K in keyof VM]?: Rule<VM[K], VM>[] };

export function required(message?: string): Rule;
export function email(message?: string): Rule<string>;
export function minLength(n: number, message?: string): Rule<string>;
export function maxLength(n: number, message?: string): Rule<string>;
export function min(n: number, message?: string): Rule<number | string | null>;
export function max(n: number, message?: string): Rule<number | string | null>;
export function pattern(re: RegExp, message?: string): Rule<string>;
/** The field must equal another field of the same ViewModel. */
export function matches(otherField: string, message?: string): Rule;
/** Mark a Promise-returning (non-`async`) function as an async rule. `async` functions are detected automatically. */
export function asyncRule<T = any, VM = any>(fn: Rule<T, VM>): Rule<T, VM>;

// ---------- reactivity (advanced) ----------
export function reactive<T extends object>(obj: T): T;
export function observable<T>(value: T): { (): T; set(next: T): void };
export function computed<T>(fn: () => T): () => T;
/** Runs now and whenever what it read changes. Returns stop(). */
export function effect(fn: () => void): () => void;
export function untracked<T>(fn: () => T): T;
export function toRaw<T>(value: T): T;
