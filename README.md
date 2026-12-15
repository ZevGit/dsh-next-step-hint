# Next Step Hint

A ghost-text next-step suggestion inside the DSH composer. After every turn ends, one background call on the session's own model writes the message the user is most likely to send next; it appears as placeholder text in the empty composer. `Tab` or `Enter` fills it into the draft, `Esc` ignores it, and nothing is ever sent for you.

## What it does

- **One line, in your voice.** The suggestion is a single message addressed to the assistant, in the language of the conversation, at most 240 characters. It is a prediction of your next message, not a plan from the agent.
- **Grounded in the turn that just finished.** The call sees the session topic, the standing goal, the task list the turn worked from and the task still open, the last few requests you wrote yourself, and the reply that just ended.
- **Closes work out instead of inventing more.** When the goal reports `complete`, or every task on the list is `completed`, the prompt switches from "what is next" to "what is still missing before this is done" — review the diff, run the checks, commit, report. That wrap-up is offered once; if you keep talking in the same session afterwards, ordinary suggestions resume instead of the plugin falling silent (a completed goal stays complete in the session log, so treating it as a permanent stop would kill the hints for the rest of the session).
- **Survives switching sessions.** The suggestion is appended to the session log as an ignorable plugin record and projected as `nextStep`, so leaving a conversation and coming back shows the same line instead of paying for another call. A session that never had one gets a fresh suggestion when it is first shown.
- **Never blocks the turn.** The prediction runs after `turn/end`, in the background, with a 90 s timeout; a failed or declined call simply leaves the composer empty. Subagent sessions are skipped, since their composer is never shown.
- **Cheap by construction.** The call reuses the provider and model the session itself just ran on, asks for the lowest reasoning effort the model advertises (`off`, `minimal`, `low`), and caps the output at 700 tokens so a thinking trace cannot eat the sentence.

## Install

```sh
dsh plugin add dsh-next-step-ghost
```

Or straight from the repository, or from the prebuilt tarball, which skips the git clone:

```sh
dsh plugin add github:ZevGit/dsh-next-step-hint
dsh plugin add https://github.com/ZevGit/dsh-next-step-hint/releases/latest/download/dsh-next-step-hint.tgz
```

All three carry the same `dsh.bundle` manifest. The package installs under the name `dsh-next-step-ghost` — the repository keeps its original name, but that is the row that appears in your profile. Restart after installing; a browser UI change is part of the plugin.

Upgrading from 4.x? Those releases installed as `@local/dsh-next-step-hint`. The 5.x manifest is named `dsh-next-step-ghost`, so remove the old row first — otherwise two copies of the same plugin sit in the profile and only the new one is mounted:

```sh
dsh plugin remove @local/dsh-next-step-hint
dsh plugin add github:ZevGit/dsh-next-step-hint
```

## Requirements

- DeepSeek Harness `>=0.2.3-alpha.4 <0.3.0 || >=0.3.0-rc.2 <0.4.0` (on Node 22 or newer).
- A session model that accepts a completion request — the plugin uses the provider and model already configured for the session. No API key of its own is needed.
- The Web client for the composer overlay. The Host half (prediction and session projection) works without it, but there is nothing to show the line in.

## Behaviour worth knowing

- Each finished turn with a model route costs one extra model call. It is not free, and it is not instantaneous: measured calls land between five and twenty-five seconds, which is why the line usually appears a moment after the reply.
- The suggestion is text, never an action. `Tab` copies it into the composer so it stays editable, and `Enter` does the same on an empty composer — it fills the draft instead of doing nothing, so the message is never sent unread; you still press send.
- A suggestion is tied to the prompt revision that produced it. When the prompt changes in a new version, older suggestions are regenerated rather than shown under the new contract.
- Declining is normal: the model may answer `null` when every concrete next move is arbitrary, and then no ghost text is shown.

## When it stays silent

A turn that produces no ghost text leaves one line per attempt in `~/.dsh/logs/next-step-hint.log` (honouring `DSH_HOME`), so an empty composer can be explained after the fact instead of guessed at:

```sh
tail -f ~/.dsh/logs/next-step-hint.log
```
```
2026-12-01T01:20:06.245Z session=be668c90-… origin=turn reason=declined detail={"suggestion":null}
```

The reasons are `no-exchange` (no request and reply to ground the line), `no-route` (the session has no provider and model recorded yet), `timeout` (the call outlived its 90 s budget), `cancelled` (a newer turn started first), `declined` (the model answered `null`, or answered in a shape that is not a sentence — the raw answer is quoted so a malformed reply can be recognised) and `error` (the provider failed, with its message). The line also goes to the app logger when the app was started from a terminal; the file exists because that destination depends on how the app was launched. It rotates to `…log.1` at 512 KB, and the plugin writes a single `started version=…` line at load, which answers "is the Host half even running".

## Licence

MIT — see [LICENSE](LICENSE).
