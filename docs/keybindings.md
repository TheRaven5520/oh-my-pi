# Keybindings

Run `/hotkeys` inside an `omp` session for the built-in shortcut reference. Application-action rows reflect remaps loaded from disk; navigation/editing examples use fixed chords. This is not an inventory of extension-registered shortcuts.

Base editor, input, and selector actions use `tui.editor.*`, `tui.input.*`, and `tui.select.*`; application actions use `app.*`. Definitions live in `packages/tui/src/keybindings.ts` and `packages/tui/src/app-keybindings.ts`.

## Customize keybindings

User remaps live in `~/.omp/agent/keybindings.yml`. The file is a YAML mapping whose keys are keybinding action IDs and whose values are either one chord string or an array of chord strings. It is not read from `~/.omp/agent/config.yml`, and there is no nested `keybindings` object.

With a named profile, bindings from the default profile's agent directory are loaded first and the active profile's `keybindings.yml` overrides them action by action. The inherited file is read-only during that profile's startup.

```yaml
app.model.cycleForward: Ctrl+P
app.model.selectTemporary: Alt+P
app.plan.toggle: Alt+Shift+P
```

Chord names are case-insensitive and use the same notation shown in the UI, such as `Ctrl+P`, `Alt+Shift+P`, `Shift+Enter`, and `Ctrl+Backspace`.

Set an action to an empty array to disable it:

```yaml
app.history.search: []
```

## Common action IDs

| Action ID                    | Default                                                               | Meaning                                                                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `app.model.cycleForward`     | `Ctrl+P`                                                              | Cycle role models forward                                                                                                                                                            |
| `app.model.cycleBackward`    | `Shift+Ctrl+P`                                                        | Cycle role models backward                                                                                                                                                           |
| `app.model.selectTemporary`  | `Alt+P`                                                               | Pick a model temporarily for this session                                                                                                                                            |
| `app.model.select`           | `Alt+M`                                                               | Open the model selector and set roles                                                                                                                                                |
| `app.plan.toggle`            | `Alt+Shift+P`                                                         | Toggle plan mode                                                                                                                                                                     |
| `app.history.search`         | `Ctrl+R`                                                              | Search prompt history                                                                                                                                                                |
| `app.tools.expand`           | `Ctrl+O`                                                              | Cycle tool display: hidden → claude → verbose |
| `app.tools.toggleVisibility` | `Ctrl+Shift+O`                                                        | Switch between hidden and claude tool display |
| `app.thinking.toggle`        | `Ctrl+T`                                                              | Toggle thinking-block visibility                                                                                                                                                     |
| `app.thinking.cycle`         | `Shift+Tab`                                                           | Cycle thinking level                                                                                                                                                                 |
| `app.editor.external`        | `Ctrl+G`                                                              | Edit the draft in `$VISUAL` / `$EDITOR`                                                                                                                                              |
| `app.draft.backlog`          | `Ctrl+N`                                                              | Save the current draft; when empty, restore the oldest saved draft |
| `app.message.followUp`       | `Ctrl+Q`, `Ctrl+Enter`                                                | Queue a follow-up message                                                                                                                                                            |
| `app.message.dequeue`        | `Alt+Up`, `Shift+Up`                                                  | Dequeue a queued message back into the editor                                                                                                                                        |
| `app.retry`                  | `F5`, `Alt+R`                                                         | Retry the last failed assistant turn                                                                                                                                                 |
| `app.display.reset`          | `Alt+L`                                                               | Rebuild the terminal display from current conversation state without restarting the process or reloading the chat; preserves the draft. |
| `app.clipboard.copyLine`     | `Alt+Shift+L`                                                         | Copy the current line                                                                                                                                                                |
| `app.clipboard.copyPrompt`   | `Alt+Shift+C`                                                         | Copy the whole prompt                                                                                                                                                                |
| `app.clipboard.pasteTextRaw` | `Ctrl+Shift+V`, `Alt+Shift+V`                                         | Paste clipboard text without collapsing it                                                                                                                                           |
| `app.clipboard.pasteImage`   | Linux: `Ctrl+V`; macOS: `Ctrl+V`, `Cmd+V`; Windows: `Ctrl+V`, `Alt+V` | Paste from the clipboard (image preferred, text fallback)                                                                                                                            |
| `app.stt.toggle`             | Unbound (hold `Space`)                                                | Toggle speech-to-text. By default there is no key chord — hold the space bar to record (push-to-talk) and release to transcribe; bind a chord here for a press-to-toggle alternative |
| `app.live.toggle`            | `Ctrl+L`                                                              | Start or stop live voice mode (same as `/live`)                                                                                                                                      |
| `app.agents.hub`             | `Alt+A`                                                               | [Open the Agent Hub](./agent-hub.md)                                                                                                                                                 |

Inside a model picker, `Ctrl+P` moves to the next model and `Ctrl+Shift+P` moves to the previous model, wrapping at either end of the filtered results. These use the same `app.model.cycleForward` and `app.model.cycleBackward` remaps as the prompt. Arrow navigation remains available; navigation does not apply the highlighted model until you confirm it.

The terminal must send a distinct modified-key sequence for `Ctrl+Shift+P`. If it sends the same byte as `Ctrl+P`, remap `app.model.cycleBackward` to a distinguishable chord.

## Tool display state

`/state hidden`, `/state claude`, and `/state verbose` select how tools appear. `/state` without an argument and `Ctrl+O` cycle **hidden → claude → verbose → hidden**.

- **hidden:** no tool calls or tool-result images, except questions and your answers; model output remains visible. While a turn runs, the newest tool call shows under the chat as `claude` shows it: the running one (the latest when several run), and between calls the one that just finished, until the next call starts or the model's thinking or reply streams. It goes away when the turn ends. Where no tool card can show (before the first call, after a skipped wait, while a question is open) the `Thinking` pulse shows.
- **claude:** every tool call shown, collapsed.
- **verbose:** every tool call expanded.

`hidden` and `claude` also hide non-blocker advisor notes; blocker notes show in every state. `verbose` shows all advisor notes. Questions the agent asked you, and your answers, show in full in every state, including questions you cancelled; clicking one folds it. An ask whose arguments were malformed never reached you, so it follows the state like any other tool call.

The default is `claude`. Switching states redraws retained history and preserves the editor draft. The persisted setting is `display.toolState`; older `display.hideToolActivity` settings migrate to `hidden` or `claude`. Thinking visibility and timestamps are independent of tool state.

Full-screen agent transcript, copy, and rewind viewers use the same `Ctrl+O` cycle locally without changing the main chat's saved state. `Ctrl+Shift+O` in the main chat switches directly between `hidden` and `claude`.

## Thinking visibility

`Ctrl+T` shows or hides thinking already received in the current transcript, including reasoning before and between tool calls and rows in terminal scrollback. Showing it in a native terminal also opens retained thinking sections; individual sections can still be folded afterward. Hiding thinking does not discard it, and toggling preserves the editor draft. While thinking is hidden, the `Thinking` pulse shows the last three lines of the thought being streamed under it, updating line by line; they disappear as soon as the model moves on to a tool call or its reply, and never reach scrollback.

`/thinking on` and `/thinking off` explicitly select visibility; `/thinking` without an argument toggles it, like `Ctrl+T`. `/time on`, `/time off`, and bare `/time` independently control transcript timestamps.

This is a display toggle, separate from the model's thinking effort (`Shift+Tab` or `/effort`). It does not request new reasoning or recover content the provider never sent.

## Persistent draft backlog

In the main composer, `Ctrl+N` saves a nonempty draft to this session's FIFO backlog and clears it only after persistence succeeds. With an empty composer it restores the oldest saved draft for editing; it never sends anything. An empty backlog is a no-op. Whitespace and attachment-only drafts count as nonempty. A count above the prompt shows saved drafts.

`Ctrl+N` also saves/restores the main composer while an ask question is open (including continued or Central-relayed questions and its custom-answer editor). The question stays open and unanswered; its selection, cursor and custom answer are unchanged. It does not navigate the question.

Saved drafts retain text, cursor, attachments, and collapsed-paste expansions across `/refresh` and resume. The backlog belongs to its session, stays out of provider messages, and is distinct from queued follow-up messages. Focused subagents, overlays, and other input dialogs keep ownership of their input. Repeated presses while a save is pending are coalesced. If persistence fails, the draft is kept; a failed restore commit can leave both the restored editor and the original saved copy rather than risk losing either.

Backlog snapshots preserve full pasted text and image bytes, including payloads larger than the transcript persistence limit.
Image and video attachments also retain their backing-file source notices when a saved draft is restored.
Ctrl+N is ordered with pending clipboard work: pasted attachments finish before capture, and later typing or Enter applies to the next draft after persistence finishes.

Tmux application-owned wheel scrolling uses the helper configured by `@omp-natural-scroll-helper`, falling back to `~/.config/tmux/natural-scroll.py`.

## Recover a cleared prompt

Press `Ctrl+C` to clear an unsent composer draft, then `Up` to recall it. Older drafts and submitted prompts share the existing Up/Down navigation. Recalled drafts remain editable and are never sent until you submit them.

Cleared drafts preserve whitespace, collapsed pastes, and image attachments in the current editor's bounded history (100 entries). They are not written to persistent prompt history and do not appear in `Ctrl+R` search. Closing the process discards these canceled drafts; the separate save-on-exit behavior still applies to text currently in the composer. This is not a per-agent stash: history follows the editor, including when Agent Hub changes focus.

The existing double-`Ctrl+C` exit behavior is unchanged. Empty clears do not add history entries.

Recovery is on by default. Turn off **Recall Cleared Drafts** in `/settings` under Interaction > Input, or set `composer.recallClearedDrafts: false`. This takes effect on the next clear without restarting; previously retained drafts remain in history until evicted or the editor closes.

On Windows Terminal, `Ctrl+V` may be handled by the terminal paste command before `omp` sees it; use the `Alt+V` fallback when clipboard image paste appears to do nothing. When the clipboard holds no image, `app.clipboard.pasteImage` pastes the clipboard text instead, so hosts that deliver only this chord (VS Code's integrated terminal when configured to forward `Ctrl+V`, Windows clipboard history via `Win+V`) work for both payload kinds. Windows Terminal also swallows `Ctrl+Enter`, so the `app.message.followUp` chord also binds `Ctrl+Q` — the same chord GitHub Copilot CLI uses — and the same chord submits the agent dashboard's new-agent description and hook-editor prompts. If your existing `keybindings.yml` already assigns `Ctrl+Q` to another action, that user remap wins and follow-up keeps `Ctrl+Enter` unless you explicitly bind `app.message.followUp`.

Terminals that implement OSC 5522 enhanced paste can send clipboard MIME data directly to `omp`; image pastes are attached as `[Image #N]`, while text/plain paste events keep normal paste behavior. When OSC 5522 is unavailable, bracketed paste still handles text, and a pasted single image-file path is loaded as an image when the file is readable from the `omp` host.

Older unqualified action names are migrated when `keybindings.yml` is loaded, but new docs and new configs should use the namespaced action IDs above. Existing `keybindings.json` files are still accepted and migrated to `keybindings.yml`; `keybindings.yaml` is also accepted.

## Vim editing mode

Off by default. Turn it on with **Vim Editing Mode** in `/settings` (Interaction → Input), or set it directly:

```yaml
tui.vimMode: true
```

The prompt starts in Insert mode. `Escape` switches to Normal mode; the prompt border changes color to show the mode (bash/python mode colors take precedence). The software cursor underlines the current character in Insert mode and uses a block in Normal mode; at line end Insert uses a bar, and Visual mode highlights the selection. The terminal cursor shape is set via DECSCUSR to a bar in Insert and a block in Normal/Visual, and restored on exit. This is a useful subset of Vim, not a full implementation.

The status line also shows the mode, pending command, and multi-line Visual selection size. **Vim Mode Indicator** (`tui.vimModeDisplay`) selects `text` (default), `icon`, or `none` (hides the whole Vim status segment).

| Mode        | Enter with              | Leave with                                              |
| ----------- | ----------------------- | ------------------------------------------------------- |
| Insert      | `i` `a` `I` `A` `o` `O` | `Escape`                                                |
| Normal      | `Escape` from Insert    | any Insert-mode key                                     |
| Visual      | `v`                     | `Escape`, or an operator (`y` `d` `c`)                  |
| Visual line | `V`                     | `Escape`, or an operator (`y` `d` `c`)                  |

### Normal mode

| Keys                          | Meaning                                                        |
| ----------------------------- | -------------------------------------------------------------- |
| `h` `j` `k` `l`               | Move by character and line (arrow keys work too)               |
| `0` `^` `$`                   | Line start / first non-blank / line end                        |
| `w` `b` `e`                   | Next word, previous word, end of word                          |
| `gg` `G`                      | First line, last line (`5gg` and `5G` jump to line 5)          |
| `1`–`9` prefix                | Repeat a motion or operator, e.g. `3w`, `5j`, `2dd`            |
| `i` `a` `I` `A`               | Insert before / after cursor, at line start / line end         |
| `o` `O`                       | Open a line below / above and insert                           |
| `x` `D` `C`                   | Delete character, delete to line end (`2D` takes `count` lines), change to line end (`2C` likewise) |
| `d` `y` `c` + motion          | Operate over a motion, e.g. `dw`, `d$`, `yb`, `cw`             |
| `dd` `yy` `cc`                | Linewise delete / yank / change                                |
| `d` `y` `c` + text object     | Operate over a text object, e.g. `diw`, `ca(`, `ci"`, `dap`    |
| `p` `P`                       | Put the last yank or delete after / before the cursor          |
| `u`                           | Undo                                                            |

### Text objects

A text object follows an operator (`diw`) or extends a Visual selection (`viw`). `i` takes the inside, `a` takes the surroundings; counts apply, e.g. `d2aw`.

| Object            | Covers                                                                     |
| ----------------- | -------------------------------------------------------------------------- |
| `iw` `aw`         | Word; `aw` also takes the adjoining whitespace                             |
| `iW` `aW`         | Whitespace-delimited WORD                                                  |
| `i"` `i'` `` i` `` | Inside the quotes on the current line (`a"` takes the quotes too)          |
| `i(` `i[` `i{` `i<` | Inside the innermost matching pair, nesting-aware and across lines         |
| `a(` `a[` `a{` `a<` | The same pair including its delimiters (`b` and `B` alias `(` and `{`)     |
| `ip` `ap`         | Paragraph — the run of non-blank (or blank) lines, linewise                |

### Visual mode

`v` starts a character-wise selection and `V` a line-wise one; motions move the free end. `y` copies the selection to the system clipboard (and to the internal register, so `p` puts it back), `d` deletes it, and `c` deletes it and drops into Insert mode. `x` deletes like `d`, and `s` changes like `c`. `o` jumps to the other end of the selection. `Escape` cancels.

A selection that would cut through an attachment placeholder such as `[Image #1, 800x600]` or `[Paste #2, +30 lines]` takes the whole placeholder with it, so a delete can never leave a corrupt fragment behind.

### Escape

`Escape` is shared with the app-level interrupt, so Vim mode takes it only when it has something to do:

- **Insert mode** → switch to Normal mode (an open autocomplete popup gets the first Escape to dismiss it).
- **Visual mode**, or a half-typed count or operator → cancel back to a quiet Normal mode.
- **Normal mode with nothing pending** → falls through to app behavior: dismiss autocomplete, abort active work, or run the configured double-Escape action with an empty editor. An idle main-session draft is preserved; bash/python and focused-agent views have their own Escape behavior.

Vim keys never shadow app chords: `Ctrl`-combinations, `Enter`, and `Tab` keep their normal behavior in every mode, so `Enter` still submits from Normal mode. Prompt history stays on `Up`/`Down` in Insert mode only — in Normal mode those keys are `k` and `j`, so navigating a multi-line draft never loads a previous prompt.
