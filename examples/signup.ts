// Type-checked with:  npx tsc --noEmit   (strict mode). Plain classes need no base class; `extends ViewModel` adds typing.
import { ViewModel, mount, component, routes, inject, provide, navigate, router,
         required, email, minLength, min, matches, asyncRule, type Rules } from '../index.js';

class AuthService {
  user: string | null = null;
  login(name: string) { this.user = name; }
}
provide(AuthService, new AuthService());

const isTaken = async (name: string): Promise<boolean> => name === 'admin';

// With the base class: typed params / $errors / $valid / validate()
export class SignupViewModel extends ViewModel<{ plan: string }, 'username' | 'email' | 'age' | 'password' | 'confirm'> {
  username = ''; email = ''; age: number | null = null; password = ''; confirm = '';
  auth = inject(AuthService);

  static rules: Rules<SignupViewModel> = {
    username: [required(), minLength(3), async (v: string) => (await isTaken(v)) && 'That username is taken'],
    email:    [required(), email()],
    age:      [required(), min(18, 'You must be 18 or older')],
    password: [required(), minLength(8)],
    confirm:  [matches('password', 'Passwords must match'), asyncRule(() => Promise.resolve(''))],
  };

  async onActivate(): Promise<void> {
    const plan: string = this.params.plan;           // typed route param
    console.log(plan);
  }
  canDeactivate(): boolean { return !this.$dirty || confirm('Discard?'); }

  async signup(): Promise<void> {
    if (!(await this.validate())) return;
    this.auth.login(this.username);
  }
  get emailError(): string { return this.$errors.email; }          // typed field names
  get firstProblem(): string[] { return this.$allErrors.username; }
}

// Without it: a plain class works too
class CounterViewModel { count = 0; increment() { this.count++; } }

component(CounterViewModel, '<b>{{ count }}</b>');
const app = mount('#app', new CounterViewModel());
app.vm.increment();

const r = routes({
  '/': CounterViewModel,
  '/signup/:plan': SignupViewModel,
  '/lazy': () => import('./lazy.js'),
  '/area': { view: CounterViewModel, children: { '/': SignupViewModel } },
  '*': CounterViewModel,
}, { mode: 'hash' });
void r.navigate('/signup/pro', { replace: true });
void navigate('/');
console.log(router.route?.params);
