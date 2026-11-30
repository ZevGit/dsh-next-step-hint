/**
 * Client half of the next-step hint bundle.
 *
 * Shows the suggestion the Host wrote for the current session as ghost text
 * inside the composer — in the same place, and with the same typography, as the
 * composer's own placeholder — and fills the draft only when the user accepts
 * it with Tab or Enter. The draft stays editable, and nothing is ever submitted
 * automatically: Enter on an empty composer fills the draft, and a second
 * Enter sends what the user can now read and edit.
 *
 * The projection carries a suggestion the moment a turn ends. Whenever the
 * composer is about to show a session without one, this half pulls the Host
 * route instead: it receives the suggestion that session already recorded, so
 * switching sessions and coming back cannot lose it, and it makes the Host
 * write one for a session that never produced any.
 */
window.__ModuleLoader__.load({
  id: 'dsh-next-step-ghost',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'next-step-hint';
    const ACCEPT_KEY = 'Tab';
    const CHANNEL = '/dsh-next-step-hint';
    /** Prompt revision the Host stamps on every suggestion it writes. */
    const REVISION = 'codex-1';
    /** A pull that answers nothing is retried this many times, then left alone. */
    const MAX_PULL_ATTEMPTS = 3;
    const PULL_RETRY_MS = 2000;

    const zh = {
      acceptTitle: '按 Tab 或 Enter 填入输入框，Esc 忽略',
    };
    const en = {
      acceptTitle: 'Tab or Enter to fill the composer, Esc to ignore',
    };

    // Geometry copied from the host composer's own placeholder seat:
    // the card's 8px top padding plus the editor's 4px top padding and 14px
    // left padding, with the scroll container's 4px + editor's 8px right inset.
    // The ghost wraps like the editor's own text, clamped to two lines: an empty
    // composer is only one line tall, so a third line would paint over the
    // composer's own toolbar row below it.
    const CSS = [
      '.dsh-nsh-ghost{position:absolute;top:12px;left:14px;right:12px;display:flex;align-items:baseline;gap:8px;font-family:var(--dsw-font-family);color:var(--dsw-alias-label-caption,var(--dsw-alias-label-secondary));pointer-events:none;user-select:none}',
      '.dsh-nsh-text{flex:1 1 auto;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;white-space:normal;word-break:break-word;overflow-wrap:anywhere;max-height:calc(2 * (24px + var(--dsh-content-font-delta,0px)))}',
      '.dsh-nsh-key{flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:4px;padding:0 5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '[data-composer-card]:has([data-nsh-ghost]) [data-composer-placeholder]{visibility:hidden}',
    ].join('');

    /**
     * The one mounted composer owns the keyboard claim: while it is set, Tab
     * and Enter accept the suggestion and Escape ignores it. Claims are cleared
     * with the effect that installed them.
     */
    const claim = { current: null };

    /**
     * Whether a keystroke belongs to the composer's own editor.
     *
     * The ghost is mounted inside the composer card, so that card is the
     * boundary: a keystroke in a sidebar search field must not fill the draft
     * behind it. When the card cannot be found the editable check is all there
     * is to go on, which keeps the keys working on a layout we have not seen.
     */
    function inComposer(target) {
      if (target === null || target.isContentEditable !== true) return false;
      if (target.closest('[data-composer-card]') !== null) return true;
      return document.querySelector('[data-composer-card]') === null;
    }

    /** Claim Tab/Enter/Escape only from the composer, and only while the ghost is shown. */
    function installAcceptKeys() {
      const onKeyDown = (event) => {
        const active = claim.current;
        if (active === null || event.defaultPrevented || event.isComposing) return;
        if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        if (!inComposer(event.target)) return;
        if (event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          active.accept();
          return;
        }
        if (event.key === 'Enter') {
          // Filling on the next tick is the belt to prevention's braces: if some
          // other Enter binding still ran, the composer saw the draft as it was
          // (empty), never the suggestion.
          event.preventDefault();
          event.stopPropagation();
          setTimeout(() => active.accept(), 0);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          active.dismiss();
        }
      };
      document.addEventListener('keydown', onKeyDown, true);
      return () => document.removeEventListener('keydown', onKeyDown, true);
    }

    function NextStepGhost(props) {
      const { useInput, useSession, useProjection, inputActions, t, sessionId, callEnsure } = props;
      const nextStep = useProjection('nextStep');
      const running = useSession((session) => session.running) ?? false;
      const input = useInput((state) => state);
      const [dismissed, setDismissed] = React.useState(false);
      /** Session id → suggestion pulled from the Host while the projection held none. */
      const [pulled, setPulled] = React.useState(() => ({}));
      /** Sessions already asked about → how many attempts they took. */
      const asked = React.useRef(new Map());
      /** Bumped to re-run a pull that answered nothing. */
      const [attempt, setAttempt] = React.useState(0);

      // The text is written by the model at the end of the turn; there is no
      // templated fallback, so an absent or blank value shows no ghost at all.
      //
      // Every suggestion carries the revision of the prompt that wrote it. One
      // from an older revision answers a prompt that no longer exists — it is
      // stale, so it is pulled again instead of shown, and only falls back into
      // view when the Host cannot produce anything fresher.
      const written =
        nextStep === null || nextStep === undefined
          ? null
          : typeof nextStep === 'string'
            ? { prompt: nextStep }
            : nextStep;
      const text = typeof written?.prompt === 'string' ? written.prompt.trim() : '';
      const projected = text !== '' && written.rev === REVISION ? text : null;
      const stale = text !== '' ? text : null;
      const remembered = typeof sessionId === 'string' ? pulled[sessionId] : undefined;
      const fallback = typeof remembered === 'string' && remembered.trim() !== '' ? remembered.trim() : null;
      const exhausted =
        typeof sessionId === 'string' && (asked.current.get(sessionId) ?? 0) >= MAX_PULL_ATTEMPTS;
      const prompt = projected ?? fallback ?? (exhausted ? stale : null);
      const empty =
        input !== undefined &&
        input.phase === 'plain' &&
        input.draft === '' &&
        input.attachmentIds.length === 0;
      const visible = prompt !== null && !running && empty && !dismissed;

      // A Session that shows nothing is pulled from the Host: the Host answers
      // with the suggestion that Session already recorded — so leaving and
      // re-entering a Session cannot lose it — and writes a fresh one when the
      // Session never had any. The pull waits until the composer is idle and
      // empty, and an answer that carries nothing (a Session the Host has not
      // loaded yet, say) is retried a couple of times before it is left alone.
      React.useEffect(() => {
        if (callEnsure === undefined || typeof sessionId !== 'string' || sessionId === '') return undefined;
        if (projected !== null || fallback !== null || running || !empty) return undefined;
        const attempts = asked.current.get(sessionId) ?? 0;
        if (attempts >= MAX_PULL_ATTEMPTS) return undefined;
        asked.current.set(sessionId, attempts + 1);
        let cancelled = false;
        let timer;
        Promise.resolve()
          .then(() => callEnsure(sessionId))
          .then((answer) => {
            if (cancelled) return;
            if (typeof answer === 'string' && answer.trim() !== '') {
              const text = answer.trim();
              setPulled((current) => (current[sessionId] === text ? current : { ...current, [sessionId]: text }));
              return;
            }
            timer = setTimeout(() => {
              if (!cancelled) setAttempt((count) => count + 1);
            }, PULL_RETRY_MS);
          })
          .catch(() => {});
        return () => {
          cancelled = true;
          if (timer !== undefined) clearTimeout(timer);
        };
      }, [sessionId, projected, fallback, running, empty, callEnsure, attempt]);

      // An ignored suggestion comes back once the composer is used again or a
      // new turn starts; it never comes back merely from re-rendering.
      React.useEffect(() => {
        if (running || !empty) setDismissed(false);
      }, [running, empty]);

      React.useEffect(() => {
        if (!visible || inputActions === undefined || prompt === null) return undefined;
        const accept = () => inputActions.setDraft(prompt);
        const dismiss = () => setDismissed(true);
        claim.current = { accept, dismiss };
        return () => {
          if (claim.current !== null && claim.current.accept === accept) claim.current = null;
        };
      }, [visible, prompt, inputActions]);

      if (!visible) return null;

      return h(
        'div',
        {
          className: 'dsh-nsh-ghost',
          'data-nsh-ghost': '',
          'aria-hidden': true,
          title: t('acceptTitle'),
        },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('span', { className: 'dsh-nsh-text' }, prompt),
        h('span', { className: 'dsh-nsh-key' }, ACCEPT_KEY),
        h('span', { className: 'dsh-nsh-key' }, '↵'),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        /**
         * Ask the Host for one Session's suggestion.
         *
         * The Host mounts `/dsh-next-step-hint/ensure` on its web server, and
         * both carriers reach it: a browser page fetches its own origin, and the
         * Desktop shell forwards application paths to the Host with its cookie
         * attached.
         *
         * @param sessionId - the Session the composer is showing.
         * @returns the suggestion text, or null when the Host has none to give.
         */
        const callEnsure = async (sessionId) => {
          const response = await fetch(`${CHANNEL}/ensure`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          });
          if (!response.ok) return null;
          const answer = await response.json();
          const prompt = answer?.prompt;
          return typeof prompt === 'string' && prompt.trim() !== '' ? prompt.trim() : null;
        };

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'next-step-hint: dictionaries');
        ctx.effect(() => installAcceptKeys(), 'next-step-hint: accept keys');
        ctx.slots.inject('conversation.input.overlay', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.overlay',
              id: 'next-step-ghost',
              order: 0,
              locale: NS,
            },
            (props) => h(NextStepGhost, { ...props, callEnsure }),
          ),
        );
      },
    };
  },
});
