# TUI core renderer — explicit history and viewport contract

This document describes the core renderer contract. The relevant implementation
lives in:

- [`packages/tui/src/tui.ts`](../packages/tui/src/tui.ts) — frame planning,
  history emission, viewport diffing, overlays, and cursor placement.
- [`packages/tui/src/terminal.ts`](../packages/tui/src/terminal.ts) — terminal I/O,
  capability probes, and private-CSI reassembly.
- [`packages/tui/src/utils.ts`](../packages/tui/src/utils.ts) — ANSI-aware width,
  slicing, truncation, and wrapping.
- [`packages/tui/src/kitty-graphics.ts`](../packages/tui/src/kitty-graphics.ts) and
  [`packages/tui/src/components/image.ts`](../packages/tui/src/components/image.ts)
  — inline images and their memory budget.

Application code owns transcript lifecycle. The renderer does not inspect the
component tree to guess which rows are final.

## 1. Frame ownership

A product installs a `TerminalFrameProvider` with `TUI.setFrameProvider()`. On
each render the provider receives the current `ViewportSize` and returns a
`TerminalFramePlan`:

```ts
interface HistoryBatch {
  readonly id: number;
  readonly rows: readonly string[];
  readonly kind?: "append" | "replay";
}

interface TerminalFramePlan {
  readonly history?: HistoryBatch;
  readonly viewport: readonly string[];
}
```

`viewport` is the complete mutable screen image for this frame. An `append`
history batch contains finalized rows or a stable append-only head row. A
`replay` batch contains the complete logical ledger, including any naturally
emitted prefix of the active append-only head. Finality
is therefore an application decision, never an inference from a row crossing
the top of the terminal.

A history batch has a monotonic id. The TUI writes each accepted batch exactly
once, then acknowledges that id to the provider. The provider retains a pending
batch until acknowledgement and does not reuse or reorder ids. This handshake
makes retries and coalesced renders safe without requiring the renderer to
compare a new transcript with terminal scrollback.

`packages/tui/src/chrome/transcript-container.ts` owns the active, settled, and
committed block lifecycle for the coding agent. Blocks are mutable by default. Assistant/thinking producers
explicitly opt into append-only presentation and publish only a monotonically
extending prefix of complete stable semantic rows. Each row re-renders at the
current width; open Markdown and the current partial suffix remain mutable. Under pressure,
only the current logical head can emit enough stable rows to relieve overflow without finalizing. Final
retirement writes only its un-emitted suffix.

When assistant text resumes after reasoning or tool activity in the same turn,
the terminal draws a dim `↳` in the gutter of the first resumed row, with no
background. Hidden activity still counts. The first answer after a prompt
(typed, `/skill:` or collab), wrapped rows, and uninterrupted paragraphs stay
plain. Live and retired rows use the same marker; it never becomes part of the
saved Markdown.

## 2. Rendering a frame

For every frame the TUI:

1. Requests a plan from the product's frame provider.
2. Appends an unacknowledged history batch, if any, exactly once and
   acknowledges its id.
3. Anchors the mutable viewport immediately below retained terminal history.
4. Normalizes and width-fits viewport rows, composites overlays, and emits only
   the changed viewport rows.
5. Parks the hardware cursor at the real content position inside the
   synchronized-output frame. During wheel browsing the caret stays hidden
   across frames. It returns after 150 ms without scrolling or on keyboard
   input, without changing the terminal's cursor trail setting.

History and viewport have deliberately different update rules. History is an
ordered append stream; viewport rows are replaceable and diffed against the
previous viewport. A replay is one atomic exception: the renderer moves the
ledger suffix that fits into leading blank viewport rows, retains the prefix as
history remainder, prepares `remainder || finalViewport`, and performs one
synchronous `terminal.write`. No block-at-a-time replay frames are observable.
The progressive replay below writes history in pieces, each piece its own
synchronized frame that ends with the screen exactly as it was, so none of
its intermediate states is observable either.
Ordinary renders never audit or rewrite terminal history.

### Companion watermark (personal fork)

`ComposerOptions.watermark` opts the personal interactive application into a
Kitty-owned background watermark. It reserves no terminal rows or modal insets,
allocates no graphics IDs, and never enters transcript history. The companion
draws the clipped silver Ravens emblem behind text; the TUI does not carry an
image asset or fall back to inline graphics on unsupported terminals.

Direct terminals receive `OSC 1337;SetUserVar=omp_watermark_instance=<base64> BEL`,
where the decoded identity is `PID-UUID`. An empty value clears the watermark.
The start listener runs even for deferred-input prepaint; transferring the
composer to InteractiveMode retains its ownership without another write.
Terminal stop (including suspend or launching an external editor) clears it;
resume republishes the same identity. Rendering, resize, replay, and modal
transitions emit no watermark traffic.

Inside tmux, OMP instead sets the pane option `@omp-watermark-owner` to that
identity and invokes `python3 ~/.config/tmux/omp-watermark.py refresh
#{q:session_id}` through `run-shell -b`. Cleanup atomically checks ownership
before unsetting the option and refreshing. The companion selects the active
OMP pane and draws one watermark per Kitty window, hiding it when the active
pane is not OMP. Other multiplexers omit the signal. Native scrolling, clicks,
pointer handling, and fullscreen mouse coordinates are independent of the mark.

Visible overlays are screen-coordinate content. They composite over the
viewport and never become history. Showing, updating, or closing an overlay
only repaints the viewport.

## 3. Reset and resize behavior

Destructive display resets are gesture-driven. `resetDisplay()` and explicit
session replacement may clear terminal history and repaint the current product
state because the user action establishes a new display boundary. Ordinary
renders never clear history.

Presentation changes to committed blocks (expanding or collapsing a tool card,
Ctrl+O, the thinking toggle, leaving wheel browsing after a toggle) use
`refreshHistory()` instead. The TUI keeps a content hash of every accepted
history row; when the replayed ledger leaves every row already in native
scrollback unchanged, it updates the physical screen, scrolling any growth
into scrollback in order. A live tool click first lets ordinary retirement
handle growth. Only a shorter frame needs a refill from the ledger; replaying
before retirement would briefly show the clipped card. For a full text screen
the renderer moves matching rows above the card and preserves the unchanged
suffix, limiting tmux's scroll region so the dock isn't redrawn.

A collapse refills the top of the screen from the ledger rather than leaving
a gap. Those refilled rows repeat
the end of scrollback, so a later push deletes them (DL) instead of scrolling
them into scrollback again; quitting and native-surface handoff delete them the
same way. A change that reaches scrollback, an unknown screen-to-scrollback
correspondence (after a resize re-anchor, a width change, a stop/start cycle or
an inline-image purge), a Kitty direct image placement near the screen, or a
ledger that fits on one screen falls back to the destructive replay in the
same frame.

Once history has scrolled off the top, the screen is the last rows of
(committed history ++ the frame's append ++ viewport), with the input on the
bottom row: a live region that gets shorter (turn chrome such as the agent
list or todo panel going away, an ask panel closing, a running block finishing
short) or a provider's pin padding (`TerminalFramePlan.fillTop`; the composer
pins the input after rows retired while an ask panel was open) never leaves a
band of blank rows. The rows above the viewport come from the provider's own
rendering of its ledger end (`TerminalFrameProvider.historyTail(width, rows)`;
the composer renders the transcript's last committed blocks bottom-up, about
one screen, exactly as a replay would present them), not from a record of what
was written, so the fill does not depend on knowing how the screen lines up
with scrollback: it holds after any resize and under every resize policy,
without a replay that would erase scrollback. Rows the screen's history and
this frame's append don't cover are inserted at the top (IL) and tracked as
mirror rows (copies of scrollback's last rows); rows already on screen are
rewritten only where their recorded text differs from the ledger's. A frame
that changes geometry, or runs while a progressive replay still owes
scrollback, renders again once settled and fills then. Pin padding never
paints over history: when the ledger can't cover it (the whole ledger is on
screen already, e.g. after a rebuild while an ask panel is open), the viewport
sits directly below history instead. Providers without `historyTail` fall back
to the rows the TUI recorded writing, which only an aligned ledger can use.
Under `preserve` and `append`, a terminal that pushes screen rows into
scrollback on a height shrink pushes mirror rows with them, as it does live
rows; `rebuild` replaces that scrollback.

A transcript-wide presentation change (Ctrl+O, the thinking toggle, leaving
wheel browsing after one of them) uses `refreshHistoryProgressive()`, because
re-rendering and rewriting a long ledger at once froze input for seconds. The
provider's `beginProgressiveHistoryReplay(width, rows)` renders the ledger's
end first: whole trailing blocks covering at least a screen. The same frame
repaints every screen row from them exactly as a complete replay would leave
the screen, without touching scrollback; rows the change retires from the live
region (an expanding card) land one frame earlier. The rest of the ledger is
then rendered top-down in budgeted steps (about 8 ms, one block at a time, up
to about 96 KiB). Each step renders the next piece while the terminal drains
the previous one, and writes it once fewer than 32 KiB are queued. Under tmux a
piece waits until the queue has also stayed empty for one whole step: tmux
shows the caret only when its redraw finds the pane outside a synchronized
update, and a piece that reaches tmux in the same read as the previous one
leaves every redraw inside an update, so the caret blinks off for a frame per
piece. The first piece erases the old scrollback (ED3 only), and every piece
scrolls its rows through the full screen into scrollback, then rewrites the
screen as the last frame left it, inside one synchronized frame. Keys, wheel
browsing and other frames run between steps. The tail rows the screen does not
show follow the last piece; the ledger is aligned again once all are written.

A second call cancels the owed steps and starts over in the newest
presentation. While browsing, the browse window already renders the current
presentation, so the replay waits until browsing ends. A frame that must push
rows into scrollback (a history append or a taller viewport) drops the owed
steps and, once its batch is accepted, starts a new progressive replay from
the ledger's end, whose first piece erases and rewrites scrollback in order:
writing every owed row first rendered the whole ledger in one blocking step,
so keys pressed in a burst of Ctrl+O waited over a second. `stop()` and a
native-history snapshot still write every owed row in one piece; a resize or
a destructive reset drops them for the full rebuild. Without synchronized
output each piece would flash, so the atomic replay stays the path there, as
it does for a ledger shorter than the screen, native tool links, and inline
images or scaled text.

A resize invalidates viewport geometry and repaints the viewport at the new
width and height. After a settled resize, `ResizeScrollbackMode` selects
how retained history is handled (including cleanup of live rows a height
shrink may have pushed before the resize callback ran):

- `rebuild` clears native history and replays one current-width transcript;
- `append` retains native history and appends a current-width transcript copy
  on width changes (height-only resizes do not append a duplicate);
- `preserve` repaints only the viewport and leaves old-width history unchanged.

The raw TUI defaults to `preserve` and accepts
`PI_TUI_RESIZE_SCROLLBACK`; the coding agent defaults to `rebuild`. Append and
rebuild resize policies each prepare one complete bottom-first replay
transaction; preserve prepares none. Replay consumes one fresh monotonic history
id without rewinding logical retirement state, and acknowledgement happens only
after the synchronous write returns.

Direct Kitty height growth also rebuilds in `rebuild` mode: Kitty does not pull
older scrollback back into newly exposed rows. Other terminals and multiplexers
retain their non-destructive height-growth path. Starting a transcript replay
releases any input-bottom pin left by an inline panel, so real restored history
fills the viewport instead of being covered by synthetic top padding.

In-place resize (Warp by default outside multiplexers/ConPTY, or forced with
`PI_TUI_RESIZE_IN_PLACE=1`) skips resize replay entirely and repaints once the
drag settles. `PI_TUI_RESIZE_IN_PLACE=0` forces the borrowed-buffer path.
See [runtime resize details](./tui-runtime-internals.md#resize).

The renderer never probes the user's scroll position. This keeps updates safe
while the user is reading older terminal history and avoids terminal- or
platform-specific finality policy.

## 4. ANSI and width invariants

`visibleWidth`, `truncateToWidth`, `sliceByColumn`, and `wrapTextWithAnsi` share
one ANSI-aware UAX#11 width model. Measuring, slicing, truncation, and wrapping
must route through these helpers so escape sequences remain zero-width and
column boundaries agree.

- Printable ASCII uses the fast one-cell-per-code-unit path.
- Non-ASCII text uses the shared narrow-ambiguous width model, with a shared
  terminal/platform-aware Hangul Compatibility Jamo correction.
- Tabs use `DEFAULT_TAB_WIDTH`.
- OSC 66 sized spans contribute their declared cell width.
- Over-wide rows are truncated to the viewport width; the render hot path must
  not throw for a cosmetic width mismatch.

ANSI state is normalized at row boundaries so independently updated rows remain
valid. Cursor writes stay inside synchronized output, before ESU, to avoid a
second visible frame.

## 5. Terminal capabilities and input probes

Terminal detection selects optimizations such as synchronized output, DECCARA,
and image protocols; it does not change history semantics.

Inside tmux, the pane environment identifies tmux rather than the attached
emulator. At startup, terminal detection asks the local tmux server for
`#{client_termtype}` and maps recognized client names through the normal
capability table; an unavailable `tmux` command or missing terminal-type reply
keeps the environment fallback. Modified keys still require tmux
`extended-keys`, while OSC notifications require `allow-passthrough`.

`ProcessTerminal` pairs capability queries with typed DA1 sentinel owners.
Private CSI replies may be split across stdin flushes, so reassembly must retain
partial replies until their terminator and must not leak probe bytes as user
input. New probes need a typed sentinel owner and byte-by-byte split-reply
coverage.

### Native rendering (Tern Surface Protocol)

`ProcessTerminal` also sends the TSP `hello` query (APC `tsp`) behind a `tsp`
DA1 sentinel owner. `PI_TUI_NATIVE=0` disables it; multiplexers and Bun tests
skip it by default, while `PI_TUI_NATIVE=1` forces the probe. A supported-version
reply switches `TUI` to `native/backend.ts`: components
are described (`describe()`, or `rows` fallback from `render()`), reconciled
into document ops (`native/reconcile.ts`) and sent as frames, paced by the
terminal's acknowledgements instead of the render cadence. None of this
document's history, viewport, resize-replay or CPR machinery runs on that path;
SIGWINCH only refreshes the width used by `rows` fallback nodes. While a surface
is live the nerd symbol preset is forced process-locally, and icon glyphs are
sent as `icon` spans. Each surface receives omp's resolved theme (`t`: every
theme token as hex, dark and light variants) after `o` and before its first
frame, and again when the resolved palette changes. The first row paint waits
up to 300 ms for the probe. Direct Tern sessions optimistically open a surface
immediately and fall back to rows if the terminal does not confirm it. The
debug socket's `doc` op returns the reference document
(every sent frame applied by `native/apply.ts`), and `tsp` returns recent frames.

#### Explicit composer submission

omp's `q: "hello"` advertises `features: ["edit", "undo", "send"]`.
The `editor`/`input` prop `sendable` is separate from text editability:
`sendable: true` means the owner is ready to accept an atomic prompt submission.
An absent or false value is not ready, even if the field is writable or focused.
Base `Editor` and `Input` fields publish false because they do not handle `send`.
The prompt `CustomEditor` publishes true only when its `onSubmit` handler exists
and `disableSubmit` is false.

During interactive bootstrap the composer stays writable with `sendable: false`.
Once all handlers and subscriptions are ready, init lifts the submit gate and
requests a render to publish `sendable: true`, without requiring user input.
A terminal must retain a pending prompt until that readiness update arrives; it
must not dispatch early, sleep, poll, or defer a simulated Enter.

A terminal that sees `"send"` and a ready composer may submit a supplied prompt
with an `e` message:

```json
{"ev":"send","sf":"s:1","id":"k.line/input","text":"First line\nSecond line"}
```

`sf` must name a live surface and `id` its editable composer node (the
`editor` descendant of the `omp.editor` role, normally `<component>.line/input`),
not the composer wrapper or its Send button. All three payload fields are
required strings; surface and node ids must be nonempty. Malformed payloads,
unknown or closed surfaces, and stale/noneditable node targets are ignored.
The terminal must also require `sendable === true` on the addressed node before
dispatching the advertised `send` event. The backend resolves the node's owner and delivers
`{ type: "send", key: "line/input", text }`, independent of keyboard focus.

`CustomEditor` submits this text once through its ordinary `submit()` /
`onSubmit` path. Multiline text remains one prompt; the usual loaded-text
normalization, outer-whitespace trimming, command processing, main-versus-viewed
agent routing and submitted history rules still apply. This is not a paste:
large prompts do not open the large-paste selection menu, and the terminal
must not follow the event with a simulated Enter. Empty or whitespace-only
text is a no-op, never a submission of the existing draft or a stream interrupt.
Disabled or not-yet-wired composers also leave the draft untouched.

Before a nonblank send replaces a draft, the old text, paste expansions and
attachments are retained in local recall history (not persisted as a submitted
prompt). The explicit payload is submitted by itself, without those old
attachments or paste expansions. Sends wait in the input FIFO until any
in-flight clipboard/attachment work settles, including failures, so the
displaced draft is saved only after its pending attachments finish arriving.
Native Send-button actions keep their existing behavior: they submit the
current draft rather than an explicit payload.

## 6. Inline images and memory

Kitty images are transmit-once, place-many. `ImageBudget` retains only the most
recent images; demotion deletes image pixels by id and repaints the affected
viewport rows with the height-preserving text fallback. It does not replay
history. An image already retained in terminal history may lose its pixels when
demoted because historical rows are immutable.

Never retransmit full base64 image data on every frame. Kitty Unicode
placeholders remain capability-gated and can be overridden with the existing
image environment settings.

## 7. Core invariants

1. Products decide finality and submit finalized or declared append-only stable
   rows only through ordered `HistoryBatch` values.
2. The TUI writes a history batch exactly once and acknowledges its monotonic
   id; it never derives history from viewport row position.
3. Ordinary frames diff and repaint the viewport only. They never rewrite,
   audit, clear, or replay retained history.
4. Settled resizes follow the configured replay mode without deriving
   history from cross-width physical row arithmetic.
5. Only explicit display resets and `rebuild` resize mode destructively clear
   native history.
6. Overlays and image-budget changes remain viewport-local.
7. Width handling uses the shared ANSI-aware helpers and clamps rather than
   throwing in the render hot path.
8. The renderer never probes terminal scroll position. Terminal/multiplexer
   geometry controls resize mechanics (including the in-place no-replay path),
   not block finality.
