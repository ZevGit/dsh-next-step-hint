/**
 * Host half of the next-step hint bundle.
 *
 * After every turn ends, this plugin asks the session's own model for the one
 * message the user is most likely to send next, appends it to the session log as
 * an ignorable plugin record, and the `nextStep` projection carries it to the
 * Client, which renders it as ghost text inside the composer.
 *
 * Codex's "composer predictions" shape: the suggestion is produced by the
 * system after the response, never by the agent deciding to call a tool.
 *
 * The Client also pulls whenever it is about to show a Session and has no
 * suggestion for it: the Host answers with the suggestion that Session already
 * recorded — so switching away and back cannot lose it — and writes a fresh one
 * when the Session never had any.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';

/** Ignorable log record carrying one suggestion; readers that skip it lose nothing. */
const RECORD_TYPE = 'plugin:dsh-next-step-hint/suggestion';
const PROJECTION_KEY = 'nextStep';
/**
 * Revision of the prediction prompt.
 *
 * A recorded suggestion carries the revision that produced it, so changing the
 * prompt does not leave every older Session showing a sentence written under the
 * previous contract: a mismatched revision is regenerated on sight.
 */
const PROMPT_REVISION = 'codex-1';
/** The contract's own limit: one line, at most this many characters. */
const MAX_SUGGESTION_CHARS = 240;
/** Browser RPC channel the Client pulls a Session's suggestion through. */
const CHANNEL = '/dsh-next-step-hint';
/**
 * Output budget for one prediction.
 *
 * Sized for the sentence, not for the model: a provider that ignores the cheap
 * effort below still spends this allowance on its reasoning trace first, and a
 * budget that only fits the sentence would come back cut in half.
 */
const MAX_OUTPUT_TOKENS = 700;
/**
 * Where a failed prediction is reported.
 *
 * The app logger writes wherever the process was started (a terminal when it was
 * launched from one, nowhere anyone can find when it came from Finder), so the
 * failure also lands in this file: one line per turn that produced no ghost text,
 * carrying the session id, which keeps "why is the composer empty" answerable
 * after the fact.
 */
const LOG_PATH = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'logs', 'next-step-hint.log');
/** Rotate once the file outgrows this, so it cannot grow without bound. */
const LOG_MAX_BYTES = 512 * 1024;

/**
 * Append one diagnostic line, rotating the file when it is full.
 *
 * Never throws: logging must not be the reason a prediction fails.
 * @param line - the entry, without a trailing newline.
 */
function writeLog(line) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    try {
      if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`);
    } catch {
      // No file yet; there is nothing to rotate.
    }
    appendFileSync(LOG_PATH, `${line}\n`);
  } catch {
    // A missing or read-only home directory costs the diagnostic, nothing else.
  }
}
/**
 * Cheapest reasoning levels, best first.
 *
 * A prediction is one line of completion, so thinking buys nothing and costs
 * the whole output budget: left on the model's own default effort, the trace
 * eats the token allowance and the visible sentence arrives cut in half. Only
 * a level the model itself advertises is ever requested, so this can never
 * turn into an unsupported-effort rejection.
 */
const CHEAP_EFFORTS = ['off', 'minimal', 'low'];
/**
 * A prediction is a background nicety: give the provider room for a slow call
 * rather than throwing away a suggestion that was nearly finished. Measured
 * calls land between five and twenty-five seconds.
 */
const TIMEOUT_MS = 90000;
const MAX_EXCHANGE_CHARS = 3000;
/** How many of the user's own requests ground the prediction. */
const MAX_RECENT_REQUESTS = 3;
/** Budget for the requests before the latest one. */
const MAX_OLDER_REQUEST_CHARS = 600;
/** Budget for the session topic line. */
const MAX_TOPIC_CHARS = 200;
/** The finished turn's task list, as prompt lines. */
const MAX_TASK_ITEMS = 24;
const MAX_TASK_CHARS = 400;

/**
 * What the prompt asks for once the session's work is finished.
 *
 * The prediction contract is the same; only the question changes — from "what is
 * next on the list" to "what is still missing before this can be called done".
 * `{reason}` names the signal that fired, so the answer cannot drift back into
 * new work.
 */
const FINISH_GUIDANCE = [
  'The work this session was doing is finished: {reason}.',
  '',
  'Suggest how the user would close it out — the one step that is still missing:',
  'review the changes, run the checks, commit and push, or report it done. Name',
  'the concrete step and, when the context names files or checks, use them. If',
  'the reply already committed and pushed, or nothing at all is left, use null.',
].join('\n');

/** Services this plugin registers with. */
export const inject = ['llm', 'sessionProjections', 'sessions'];

/**
 * The prediction prompt.
 *
 * This is Codex's composer-prediction prompt (`prompt_suggestion.txt`, the
 * Desktop fallback shipped in openai/codex) adapted in two ways: the session
 * context arrives as a digest rather than as a forked conversation, and the
 * answer is a JSON object instead of prose, so a decline and an empty answer
 * cannot be confused. Every sentence that does load-bearing work is kept —
 * predicting the user's own next message, the prior over operations on material
 * already produced, the "preserve the deliverable" and "no new agenda" guards,
 * and the hard one-line/240-character contract.
 */
const SYSTEM = [
  'This is an app-generated request for a suggested next user message. The user',
  'did not write this message.',
  '',
  "Your suggestion will appear in the user's empty message composer. They can",
  'accept it, edit it, or ignore it; it will not be sent automatically.',
  '',
  'Predict this user’s next message from the session context below: the topic',
  'and standing goal, the task list the finished turn worked from, the requests',
  'the user themselves sent, and the reply that just finished.',
  '',
  'Before choosing a new content question, consider whether they want an',
  'operation on material already produced. The object may be the assistant’s own',
  'answer, a draft, a list, a comparison, or an external artifact. They may want',
  'to reuse it in a different form, make it easier to read or copy, obtain more',
  'items of the same kind, retry an earlier response after discussing its flaw,',
  'or make one precise change. Choose such a move only when the user’s purpose,',
  'prior reactions, or intended use supports it.',
  '',
  'Preserve the actual object and requested deliverable: an adjacent explanation',
  'or extra content is a different action. Keep the necessary linked',
  'requirements, without inventing observations or a new agenda. The goal and the',
  'task list define the work — never switch to unrelated work, never widen the',
  'scope beyond them, and never ask for anything already reported as done.',
  'Answer what the reply left open: if it asked a question, proposed options, or',
  'reported something unfinished, respond to exactly that.',
  '',
  'Set suggestion to exactly one natural message in the user’s voice, in the',
  'language of the conversation, addressed to the assistant. Name the next',
  'concrete step; when the context names a file, symbol, step, or identifier, use',
  'it. One line, at most 240 characters. No alternatives, no explanation, no',
  'quotes, no markdown.',
  '',
  'Reply with JSON only, matching exactly this schema:',
  '{"type":"object","properties":{"suggestion":{"type":["string","null"]}},"required":["suggestion"],"additionalProperties":false}',
  'Use null only if every concrete next move is arbitrary.',
].join('\n');

/**
 * Validator for the projection's state and wire value.
 *
 * The projection registry only ever calls `parse` on these. The framework's own
 * projections use zod; this stays dependency-free for that one call.
 */
const nextStepSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object') return null;
    const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
    if (prompt === '') return null;
    return typeof value.rev === 'string' ? { prompt, rev: value.rev } : { prompt };
  },
};

/** Read a small JSON request body from a `node:http` request. */
async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 64 * 1024) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Join one message's text blocks, or null when it carries none. */
function messageText(message) {
  if (message === null || typeof message !== 'object') return null;
  const content = message.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (block) =>
        block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text === '' ? null : text;
}

/** Keep one text within `max` characters, preserving both of its ends. */
function truncate(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.6);
  return `${text.slice(0, head)}\n…[middle omitted]…\n${text.slice(-(max - head))}`;
}

/**
 * Trim one side of the exchange to the prediction's input budget.
 *
 * Both ends are kept on purpose: a request opens with the ask, while a reply
 * closes with the summary and the "what is next" the prediction is grounded in.
 * Cutting only the head would throw away exactly the part that matters.
 */
function bounded(text) {
  return truncate(text, MAX_EXCHANGE_CHARS);
}

/**
 * Whether one logged `user/message` is the human's own text.
 *
 * The log also carries everything the harness injects into the user's seat —
 * time and runtime snapshots, background-job notices, subagent settlements,
 * skill catalogs — and those usually arrive *after* the human's own message, so
 * a plain backwards search hands the predictor a bookkeeping notice instead of
 * the request it means to continue. Every injected message names itself in
 * `source.kind`; the human's own text is `user`. A missing label counts as the
 * human's, so a different or older writer stays usable.
 * @param message - one `user/message` payload.
 * @returns true when the text is the human's own.
 */
function isHumanRequest(message) {
  const kind = message?.source?.kind;
  return kind === undefined || kind === 'user';
}

/**
 * The human's most recent requests, oldest first, and the reply that just
 * finished — the surface the prediction is grounded in.
 *
 * Several requests, not just the last one: a single exchange can sit on a
 * detour, while the run of recent requests shows the line the session is
 * actually on.
 * @param session - the session whose turn just ended.
 * @returns both sides, or null when either is missing.
 */
function lastExchange(session) {
  const log = session.log;
  const requests = [];
  let assistant = null;
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index];
    if (event === undefined) continue;
    if (assistant === null && event.type === 'assistant/message') {
      assistant = messageText(event.data?.message);
      continue;
    }
    if (event.type !== 'user/message' || !isHumanRequest(event.data)) continue;
    const text = messageText(event.data);
    if (text === null) continue;
    requests.push(text);
    if (requests.length >= MAX_RECENT_REQUESTS) break;
  }
  if (assistant === null || requests.length === 0) return null;
  requests.reverse();
  return {
    requests: requests.map((text, index) =>
      index === requests.length - 1 ? bounded(text) : truncate(text, MAX_OLDER_REQUEST_CHARS),
    ),
    assistant: bounded(assistant),
  };
}

/**
 * Apply the contract's own limits to one proposed sentence.
 *
 * The model is asked for a single line of at most 240 characters; an answer that
 * breaks either is dropped rather than trimmed, because half a sentence is
 * exactly the failure the limit exists to prevent.
 * @param value - the `suggestion` member, of any type.
 * @returns the sentence, or null when it is not one.
 */
function contractLine(value) {
  if (typeof value !== 'string') return null;
  const oneLine = value.replace(/\s+/gu, ' ').trim();
  if (oneLine === '' || [...oneLine].length > MAX_SUGGESTION_CHARS) return null;
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(oneLine)) return null;
  return oneLine;
}

/**
 * Find the answer object in what the model wrote.
 *
 * The contract asks for the bare object, but a model that wraps it in a fence or
 * in one sentence of prose still states it somewhere: read the whole answer, and
 * failing that the first object inside it.
 * @param text - the assembled answer.
 * @returns the object carrying `suggestion`, or null.
 */
function answerObject(text) {
  const embedded = /\{[\s\S]*\}/u.exec(text);
  for (const candidate of [text, embedded === null ? undefined : embedded[0]]) {
    if (candidate === undefined) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object' && 'suggestion' in parsed) return parsed;
    } catch {
      // Not this one.
    }
  }
  return null;
}

/**
 * Normalize the model's answer into one sendable line, or null when it declines.
 *
 * The answer is a JSON object, so "no usable next message" is `null` rather than
 * a sentinel word that could also be a sentence. A model that answers with the
 * bare sentence instead is still read, through the same limits.
 * @param blocks - the assembled answer blocks.
 * @returns the sentence, or null.
 */
function suggestionFrom(blocks) {
  const text = blocks
    .filter(
      (block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (text === '') return null;
  const body = text
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
  const answer = answerObject(body);
  if (answer !== null) return contractLine(answer.suggestion);
  const unquoted = body
    .replace(/^["'“”「『]+/u, '')
    .replace(/["'“”」』]+$/u, '')
    .trim();
  if (/^none[.!]?$/iu.test(unquoted)) return null;
  return contractLine(unquoted);
}

/**
 * Register the turn observer and the projection the Client reads.
 * @param ctx - registrant context carrying the LLM and projection services.
 */
export function apply(ctx) {
  /** Model route per session, captured from the request the Session actually made. */
  const routes = new Map();
  // One line at load: "did the Host half even start, and which version" should
  // be answerable from the log rather than inferred from an empty composer.
  try {
    const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    writeLog(`${new Date().toISOString()} started version=${manifest.version} log=${LOG_PATH}`);
  } catch {
    writeLog(`${new Date().toISOString()} started version=unknown log=${LOG_PATH}`);
  }
  /** In-flight prediction per session: the controller that cancels it and the promise its callers join. */
  const inFlight = new Map();
  /**
   * Sessions already walked to their end.
   *
   * Once the wrap-up has been suggested, a finished session keeps producing that
   * same "still to do" line at every later turn — which is exactly the nagging
   * this list prevents. The entry is dropped as soon as the session is on open
   * work again.
   */
  const closed = new Set();

  const cancel = (sessionId) => {
    const record = inFlight.get(sessionId);
    if (record === undefined) return;
    inFlight.delete(sessionId);
    record.controller.abort();
  };

  /**
   * The line the session is on: its standing goal when it has one, plus the
   * topic it was titled with — the anchors a suggestion must not drift from.
   * @param session - the session whose turn just ended.
   * @returns one line per available anchor.
   */
  const mainLine = (session) => {
    const lines = [];
    const current = ctx.sessionProjections.stateOf(session, 'goal')?.current;
    const objective = current?.goal?.objective;
    if (typeof objective === 'string' && objective.trim() !== '') {
      const phase = typeof current.goal.phase === 'string' ? current.goal.phase : 'unknown';
      lines.push(`Main goal (${phase}): ${truncate(objective.trim(), MAX_TASK_CHARS)}`);
    }
    const title = ctx.sessionProjections.stateOf(session, 'title');
    if (typeof title === 'string' && title.trim() !== '') {
      lines.push(`Session topic: ${truncate(title.trim(), MAX_TOPIC_CHARS)}`);
    }
    return lines;
  };

  /**
   * The task list the finished turn left behind, plus the task still open in it.
   *
   * The `todos` projection only clears on `turn/start`, so at `turn/end` it
   * still holds the list the turn worked from — the plan the user's next
   * message is naturally about.
   * @param session - the session whose turn just ended.
   * @returns prompt lines for the list and the next open task, either of which is null.
   */
  const taskList = (session) => {
    const todos = ctx.sessionProjections.stateOf(session, 'todos');
    if (!Array.isArray(todos)) return { list: null, next: null };
    const items = todos.filter(
      (todo) =>
        todo !== null &&
        typeof todo === 'object' &&
        typeof todo.content === 'string' &&
        todo.content.trim() !== '',
    );
    if (items.length === 0) return { list: null, next: null };
    const list = items
      .slice(0, MAX_TASK_ITEMS)
      .map((todo) => {
        const status = typeof todo.status === 'string' ? todo.status : 'unknown';
        return `- [${status}] ${truncate(todo.content.trim(), MAX_TASK_CHARS)}`;
      })
      .join('\n');
    const open =
      items.find((todo) => todo.status === 'in_progress') ?? items.find((todo) => todo.status === 'pending');
    return { list, next: open === undefined ? null : truncate(open.content.trim(), MAX_TASK_CHARS) };
  };

  /**
   * Whether the session's work is finished, and which durable signal says so.
   *
   * Completion is read from the session's own records, never guessed from the
   * reply's wording: the goal reaching phase `complete`, or a task list whose
   * every item is `completed`. Both projections survive to `turn/end`, which is
   * exactly when the suggestion is produced.
   * @param session - the session whose turn just ended.
   * @returns whether it is finished, and a phrase naming the signal.
   */
  const workState = (session) => {
    const current = ctx.sessionProjections.stateOf(session, 'goal')?.current;
    const phase = typeof current?.goal?.phase === 'string' ? current.goal.phase : null;
    if (phase === 'complete') return { finished: true, reason: 'the goal is complete' };
    const todos = ctx.sessionProjections.stateOf(session, 'todos');
    const items = Array.isArray(todos)
      ? todos.filter((todo) => todo !== null && typeof todo === 'object' && typeof todo.status === 'string')
      : [];
    if (items.length > 0 && items.every((todo) => todo.status === 'completed')) {
      return { finished: true, reason: 'every task on the list is completed' };
    }
    return { finished: false, reason: null };
  };

  /**
   * The state handed to `predict` when no wrap-up guidance is due.
   *
   * A completed goal or a fully checked task list stays that way in the session
   * log, and the user keeps typing into the same session afterwards. Silence
   * would be wrong there — they are still working — so the completion only buys
   * one wrap-up suggestion; the predictions after it are ordinary ones.
   */
  const OPEN = { finished: false, reason: null };

  /**
   * Say why a prediction produced nothing, to the app logger and to the file.
   *
   * A missing suggestion that leaves no trace is indistinguishable from a plugin
   * that never loaded — which is exactly how a completed goal looked until
   * 5.1.1, and how a failing provider call still looks.
   * @param session - the session that got no suggestion.
   * @param origin - `turn` for a turn-end prediction, `pull` for a client pull.
   * @param reason - the short cause, stable enough to grep for.
   * @param detail - an optional hint: the error text, the model's raw answer.
   */
  const note = (session, origin, reason, detail) => {
    const line = `${new Date().toISOString()} session=${session.id} origin=${origin} reason=${reason}${detail === undefined ? '' : ` detail=${detail}`}`;
    ctx.logger?.warn?.(`next-step-hint: ${line}`);
    writeLog(line);
  };

  /**
   * Ask the session's own model for the next user message and record it.
   * @param session - the session whose turn just ended, or the one being shown.
   * @param route - provider and model the session itself last ran on.
   * @param finished - whether the work is done, and the signal that says so.
   * @param origin - `turn` for a turn-end prediction, `pull` for a client pull.
   * @returns the accepted suggestion, or null when the model declined or the call failed.
   */
  const predict = (session, route, finished, origin) => {
    cancel(session.id);
    const exchange = lastExchange(session);
    if (exchange === null) {
      note(session, origin, 'no-exchange', 'no user request and reply to ground the line');
      return Promise.resolve(null);
    }
    const anchors = mainLine(session);
    const tasks = taskList(session);
    const controller = new AbortController();
    const record = { controller, promise: null };
    record.promise = (async () => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, TIMEOUT_MS);
      try {
        const call = await ctx.llm.prepareCall(
          { provider: route.provider, model: route.model, maxTokens: MAX_OUTPUT_TOKENS },
          controller.signal,
          (controls, modelInfo) => {
            const efforts = modelInfo?.reasoning?.efforts ?? [];
            const cheapest = CHEAP_EFFORTS.find((id) => efforts.some((effort) => effort.id === id));
            return cheapest === undefined ? controls : { ...controls, reasoningEffort: cheapest };
          },
        );
        const sections = [];
        if (anchors.length > 0) sections.push(anchors.join('\n'));
        if (tasks.list !== null) sections.push(`Task list:\n${tasks.list}`);
        if (tasks.next !== null) sections.push(`Next open task on that list: ${tasks.next}`);
        if (exchange.requests.length === 1) {
          sections.push(`The user's last request:\n${exchange.requests[0]}`);
        } else {
          sections.push(
            `The user's recent requests, oldest first:\n${exchange.requests
              .map((text, index) => `${index + 1}. ${text}`)
              .join('\n\n')}`,
          );
        }
        sections.push(`The reply that just finished:\n${exchange.assistant}`);
        if (finished.finished) sections.push(FINISH_GUIDANCE.replace('{reason}', finished.reason));
        const messages = [
          createUserMessage({
            content: [{ type: 'text', text: sections.join('\n\n') }],
            source: { kind: 'dsh-next-step-hint' },
          }),
        ];
        const assembler = new BlockAssembler();
        const stream = call.stream({
          ...call.config,
          messages,
          system: SYSTEM,
          sessionId: session.id,
          signal: controller.signal,
        });
        for await (const chunk of stream) assembler.push(chunk);
        if (controller.signal.aborted) {
          note(session, origin, timedOut ? 'timeout' : 'cancelled');
          return null;
        }
        const blocks = assembler.blocks();
        const prompt = suggestionFrom(blocks);
        if (prompt === null) {
          const raw = blocks
            .filter(
              (block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string',
            )
            .map((block) => block.text)
            .join(' ')
            .replace(/\s+/gu, ' ')
            .trim()
            .slice(0, 160);
          note(session, origin, 'declined', raw === '' ? 'empty answer' : raw);
          return null;
        }
        appendPluginRecord(session, RECORD_TYPE, { prompt, rev: PROMPT_REVISION });
        return prompt;
      } catch (error) {
        if (controller.signal.aborted === true) {
          note(session, origin, timedOut ? 'timeout' : 'cancelled');
        } else {
          note(session, origin, 'error', String(error?.message ?? error).slice(0, 160));
        }
        return null;
      } finally {
        clearTimeout(timer);
        if (inFlight.get(session.id)?.controller === controller) inFlight.delete(session.id);
      }
    })();
    inFlight.set(session.id, record);
    return record.promise;
  };

  /**
   * The suggestion to show for one session: what its log already recorded under
   * the current prompt revision, or a fresh prediction otherwise.
   *
   * A recorded suggestion written under an older revision is stale — the prompt
   * it answered no longer exists — so it is regenerated, and only kept as the
   * answer if the regeneration cannot produce anything better.
   * @param session - the live session being shown.
   * @returns the suggestion text, or null when none can be produced.
   */
  const ensureSuggestion = async (session) => {
    const state = ctx.sessionProjections.stateOf(session, PROJECTION_KEY);
    const recorded = state !== null && state !== undefined && typeof state.prompt === 'string' ? state.prompt : null;
    const finished = workState(session);
    // The wrap-up is offered once per completion, not once per session: a
    // completed goal that the user keeps talking past must not silence the
    // composer for the rest of the session.
    const wrapUp = finished.finished && !closed.has(session.id);
    if (!wrapUp && recorded !== null && state.rev === PROMPT_REVISION) return recorded;
    const pending = inFlight.get(session.id);
    if (pending !== undefined) return (await pending.promise) ?? recorded;
    const route = session.requestHeader()?.config ?? routes.get(session.id);
    if (route === undefined) {
      if (recorded === null) note(session, 'pull', 'no-route', 'the session has no provider and model recorded yet');
      return recorded;
    }
    if (wrapUp) closed.add(session.id);
    return (await predict(session, route, wrapUp ? finished : OPEN, 'pull')) ?? recorded;
  };

  ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema: nextStepSchema,
    init: () => null,
    apply: (state, event) => {
      if (event.type === 'turn/start') return null;
      if (event.type !== RECORD_TYPE) return state;
      const prompt = event.data?.prompt;
      if (typeof prompt !== 'string' || prompt.trim() === '') return state;
      const rev = event.data?.rev;
      return typeof rev === 'string' ? { prompt: prompt.trim(), rev } : { prompt: prompt.trim() };
    },
    wire: {
      viewSchema: nextStepSchema,
      view: (state) => state,
    },
    stateVersion: 1,
  });

  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        if (event.type === 'request/header') {
          const config = event.data?.header?.config;
          if (config !== undefined && typeof config.provider === 'string' && typeof config.model === 'string') {
            routes.set(session.id, { provider: config.provider, model: config.model });
          }
          return;
        }
        if (event.type === 'turn/start') {
          cancel(session.id);
          return;
        }
        if (event.type !== 'turn/end') return;
        // A delegated subagent session is never shown in the composer, so a
        // suggestion for it would be a call nobody can ever read.
        if (session.header?.origin === 'subagent') return;
        const finished = workState(session);
        // A completion earns one wrap-up suggestion. After that the user is
        // either still working in the same session or about to close it, and
        // either way a normal prediction beats going quiet: the goal and the
        // task list are historical records that stay complete once reached.
        const wrapUp = finished.finished && !closed.has(session.id);
        if (finished.finished) closed.add(session.id);
        else closed.delete(session.id);
        const route = session.requestHeader()?.config ?? routes.get(session.id);
        if (route === undefined) {
          note(session, 'turn', 'no-route', 'the session has no provider and model recorded yet');
          return;
        }
        void predict(session, route, wrapUp ? finished : OPEN, 'turn');
      }),
    'next-step-hint: turn observer',
  );

  // The Client pulls whenever it is about to show a Session and holds no
  // suggestion for it: the pull answers with the suggestion that Session
  // already recorded — so switching away and back cannot lose it — and writes a
  // fresh one when the Session never had any. A bare `webServer` route is the
  // route shape `dsh-client-connection` itself mounts, and `connection.admit`
  // supplies the same browser-session admission its own routes use; the Desktop
  // shell forwards unknown application paths to this Host with its cookie, so
  // the page reaches it on both carriers.
  const answer = async (req, res) => {
    const admission = ctx.get('connection')?.admit(req);
    if (admission === undefined) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if ('rejection' in admission) {
      res.writeHead(admission.rejection);
      res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden');
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(400);
      res.end('body is not JSON');
      return;
    }
    const sessionId = payload?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      res.writeHead(400);
      res.end('sessionId must be a non-empty string');
      return;
    }
    const session = ctx.sessions.get(sessionId);
    const prompt = session === undefined ? null : await ensureSuggestion(session);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ prompt }));
  };

  ctx.inject(['connection', 'webServer'], (webCtx) => {
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'exact',
          path: `${CHANNEL}/ensure`,
          handler: (req, res) => {
            if (req.method !== 'POST') {
              res.writeHead(405);
              res.end('method not allowed');
              return;
            }
            void answer(req, res).catch((error) => {
              if (res.headersSent) {
                res.end();
                return;
              }
              res.writeHead(500);
              res.end(`handler failure: ${String(error)}`);
            });
          },
        }),
      'next-step-hint: suggestion route',
    );
  });

  ctx.effect(
    () => () => {
      for (const record of inFlight.values()) record.controller.abort();
      inFlight.clear();
      routes.clear();
      closed.clear();
    },
    'next-step-hint: cancel predictions',
  );
}
