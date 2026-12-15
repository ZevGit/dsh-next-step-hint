/**
 * Assertions for the Host half of next-step-hint.
 *
 * The plugin imports two host peers, so the test builds a scratch directory
 * (`test/.build`) containing a copy of `index.js`, its manifest, and stub
 * packages for `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-session-store`; the copy
 * resolves those stubs through ordinary Node resolution. Nothing here touches a
 * real session, provider, or the network — the model answer is canned and every
 * observable effect (log file, plugin record, prompt text) is checked directly.
 *
 * Run with `npm test`.
 */
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const build = join(here, '.build');

// --- scratch workspace -------------------------------------------------------
rmSync(build, { recursive: true, force: true });
mkdirSync(join(build, 'node_modules', '@deepseek-ai', 'dsh-llm'), { recursive: true });
mkdirSync(join(build, 'node_modules', '@deepseek-ai', 'dsh-session-store'), { recursive: true });
cpSync(join(root, 'index.js'), join(build, 'plugin.mjs'));
cpSync(join(root, 'package.json'), join(build, 'package.json'));
for (const [name, stub] of [
  ['dsh-llm', 'dsh-llm.mjs'],
  ['dsh-session-store', 'dsh-session-store.mjs'],
]) {
  const dir = join(build, 'node_modules', '@deepseek-ai', name);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0', type: 'module', exports: './index.js' }, null, 2),
  );
  cpSync(join(here, 'stubs', stub), join(dir, 'index.js'));
}

process.env.DSH_HOME = join(build, 'home');
const { apply } = await import('./.build/plugin.mjs');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// --- fake host ---------------------------------------------------------------
const LOG = join(process.env.DSH_HOME, 'logs', 'next-step-hint.log');
const FINISH = 'The work this session was doing is finished';
const handlers = {};
const warnings = [];
const prompts = [];
const projections = { goal: undefined, todos: undefined, title: undefined };
globalThis.__NS_RECORDS = [];

const ctx = {
  logger: { warn: (...args) => warnings.push(args.join(' ')) },
  llm: {
    prepareCall: async (config) => ({
      config: { provider: config.provider, model: config.model },
      stream: (params) => {
        prompts.push(params.messages[0].content[0].text);
        const behaviour = globalThis.__NS_BEHAVIOR ?? 'ok';
        return (async function* () {
          if (behaviour === 'throw') throw new Error('provider exploded');
          const text = behaviour === 'decline' ? '{"suggestion": null}' : '{"suggestion": "run the checks"}';
          yield { type: 'text', text };
        })();
      },
    }),
  },
  sessionProjections: { register: () => {}, stateOf: (_session, name) => projections[name] },
  on: (name, fn) => {
    handlers[name] = fn;
  },
  effect: (fn) => {
    const dispose = fn();
    if (typeof dispose === 'function') dispose();
  },
  inject: () => {},
  sessions: { get: () => undefined },
};
apply(ctx);

// --- helpers -----------------------------------------------------------------
const logLines = () => {
  try {
    return readFileSync(LOG, 'utf8').trim().split('\n');
  } catch {
    return [];
  }
};
const wait = () => new Promise((done) => setTimeout(done, 120));
const request = () => ({
  type: 'user/message',
  data: { content: [{ type: 'text', text: 'ship it' }], source: { kind: 'user' } },
});
const reply = () => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text: 'shipped' }] } },
});
const makeSession = (id) => ({
  id,
  header: {},
  log: [request(), reply()],
  requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
});
const recordsFor = (id) => globalThis.__NS_RECORDS.filter((record) => record.session === id);

let failures = 0;
const check = (label, condition, extra = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${extra === '' ? '' : ` :: ${extra}`}`);
  if (!condition) failures += 1;
};

/** Finish one turn; return the prompt it sent, or null when no call happened. */
const turn = async (session) => {
  const before = prompts.length;
  session.log.push(request(), reply());
  await handlers['session/event'](session, { type: 'turn/end' });
  await wait();
  return prompts.length > before ? prompts[before] : null;
};

// --- 1. load -----------------------------------------------------------------
const started = logLines().find((line) => line.includes('started version='));
check('startup line names the version', started !== undefined && started.includes(`started version=${version}`), started ?? 'none');
check('startup line names the log file', started !== undefined && started.includes(LOG));

// --- 2. an ordinary turn -----------------------------------------------------
globalThis.__NS_BEHAVIOR = 'ok';
projections.goal = { current: { goal: { phase: 'active' } } };
projections.todos = [];
const active = makeSession('sess-active');
const activePrompt = await turn(active);
check('an active goal predicts once', recordsFor('sess-active').length === 1, `${recordsFor('sess-active').length}`);
check('an active goal sends no wrap-up guidance', activePrompt !== null && !activePrompt.includes(FINISH));
check('a successful turn logs no failure', !logLines().some((line) => line.includes('session=sess-active')));

// --- 3. completed goal: one wrap-up, then ordinary suggestions again ---------
projections.goal = { current: { goal: { phase: 'complete' } } };
const goal = makeSession('sess-goal');
const firstTurn = await turn(goal);
const secondTurn = await turn(goal);
const thirdTurn = await turn(goal);
check('a completed goal asks for a wrap-up first', firstTurn !== null && firstTurn.includes(FINISH));
check('a completed goal keeps predicting afterwards', recordsFor('sess-goal').length === 3, `${recordsFor('sess-goal').length}`);
check(
  'the turns after the wrap-up are ordinary',
  secondTurn !== null && !secondTurn.includes(FINISH) && thirdTurn !== null && !thirdTurn.includes(FINISH),
);

// --- 4. a fully completed todo list behaves the same ------------------------
projections.goal = { current: { goal: { phase: 'active' } } };
projections.todos = [{ status: 'completed' }, { status: 'completed' }];
const todos = makeSession('sess-todos');
const todoFirst = await turn(todos);
const todoSecond = await turn(todos);
check('a completed todo list asks for a wrap-up first', todoFirst !== null && todoFirst.includes(FINISH));
check(
  'a completed todo list keeps predicting afterwards',
  todoSecond !== null && !todoSecond.includes(FINISH) && recordsFor('sess-todos').length === 2,
);

// --- 5. one open todo is not "finished" -------------------------------------
projections.todos = [{ status: 'completed' }, { status: 'in_progress' }];
const mixed = makeSession('sess-mixed');
const mixedPrompt = await turn(mixed);
check('an open todo suppresses wrap-up guidance', mixedPrompt !== null && !mixedPrompt.includes(FINISH));

// --- 6. every failure leaves a trace ----------------------------------------
projections.todos = [];
globalThis.__NS_BEHAVIOR = 'decline';
const decline = makeSession('sess-decline');
await turn(decline);
const declineLines = logLines().filter((line) => line.includes('session=sess-decline'));
check('a declined answer writes no record', recordsFor('sess-decline').length === 0);
check(
  'a declined answer is logged with what the model said',
  declineLines.some((line) => line.includes('reason=declined') && line.includes('suggestion')),
);

globalThis.__NS_BEHAVIOR = 'throw';
const thrown = makeSession('sess-throw');
await turn(thrown);
check(
  'a provider error is logged with the message',
  logLines().some((line) => line.includes('session=sess-throw') && line.includes('reason=error') && line.includes('provider exploded')),
);

globalThis.__NS_BEHAVIOR = 'ok';
projections.goal = undefined;
projections.todos = [];
const empty = { id: 'sess-empty', header: {}, log: [], requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) };
await handlers['session/event'](empty, { type: 'turn/end' });
await wait();
check(
  'a session with nothing to read is logged as no-exchange',
  logLines().some((line) => line.includes('session=sess-empty') && line.includes('reason=no-exchange')),
);

const noRoute = makeSession('sess-no-route');
noRoute.requestHeader = () => ({ config: undefined });
await turn(noRoute);
check(
  'a session with no model route is logged as no-route',
  logLines().some((line) => line.includes('session=sess-no-route') && line.includes('reason=no-route')),
);

check(
  'every logged failure carries a session id',
  logLines()
    .filter((line) => line.includes('reason='))
    .every((line) => /session=\S+/u.test(line)),
);
check('the app logger receives the same lines', warnings.some((line) => line.includes('reason=no-exchange')));

// --- 7. the log rotates instead of growing forever --------------------------
appendFileSync(LOG, `${'x'.repeat(600 * 1024)}\n`);
globalThis.__NS_BEHAVIOR = 'throw';
const rotated = makeSession('sess-rotate');
await turn(rotated);
const rotatedFile = readFileSync(LOG, 'utf8');
check('the log rotates past its size cap', rotatedFile.includes('session=sess-rotate') && rotatedFile.length < 600 * 1024);
check('the rotated file is kept next to it', readFileSync(`${LOG}.1`, 'utf8').length > 500 * 1024);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
