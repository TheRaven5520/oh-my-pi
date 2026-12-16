import { getComposerStyle } from "../components/composer/registry";
import { Spacer } from "../components/spacer";
import type { StatusLineComponent } from "../status-line/component";
import type { StatusLineSession } from "../status-line/host";
import { createStartupStatusLine, type StatusLineStartupData } from "../status-line/startup";
import { isInsideTerminalMultiplexer } from "../terminal-multiplexer";
import { ProcessTerminal, type Terminal } from "../terminal";
import { resolveTmuxStatusPadding, type TmuxStatusPadding } from "../tmux-status-padding";
import {
	type Component,
	Container,
	type HistoryBatch,
	type OwnedHistoryRows,
	type ProgressiveHistoryReplay,
	type ResizeScrollbackMode,
	type TerminalFramePlan,
	type TerminalFrameProvider,
	TUI,
	type TUIOptions,
	type TuiPaint,
	type ViewportSize,
} from "../tui";
import { sliceWithWidth, visibleWidth } from "../utils";
import type { NativeChild, NativeSurface, NativeSurfaceProvider } from "../native/node";
import { sameItems } from "../native/memo";
import { postmortem } from "@oh-my-pi/pi-utils";
import { CustomEditor } from "./custom-editor";
import type { WordCompletionMethod } from "./word-completion";
import { type AnimationFrame, TranscriptContainer, type TranscriptWindowAnchor } from "../chrome/transcript-container";
import { resolveOmpWatermark, type OmpWatermark } from "../omp-watermark";
import { WelcomeComponent } from "./welcome";
import { ensureThemeSync, getEditorTheme } from "../theme/theme";

const DOUBLE_INTERRUPT_MS = 500;

/** Live settings that affect the composer before and after session adoption. */
export interface ComposerPreferences {
	readonly quiet: boolean;
	readonly composerShape: string;
	readonly showHardwareCursor: boolean;
	readonly maxInlineImages: number;
	readonly resizeScrollback: ResizeScrollbackMode;
	readonly imeSafeCursor: boolean;
	readonly autocompleteMaxVisible: number;
	readonly spellingTypoDetection: boolean;
	readonly spellingAutocomplete: WordCompletionMethod;
	readonly spellingAutocorrect: boolean;
}

/** Settings-schema-compatible defaults used when constructing a dependency-free composer. */
export const COMPOSER_DEFAULTS: ComposerPreferences = {
	quiet: false,
	composerShape: "band",
	showHardwareCursor: true,
	maxInlineImages: 8,
	resizeScrollback: "rebuild",
	imeSafeCursor: false,
	autocompleteMaxVisible: 10,
	spellingTypoDetection: true,
	spellingAutocomplete: "auto",
	spellingAutocorrect: false,
};

/** Welcome data that can be supplied initially or patched as startup resolves it. */
export interface ComposerWelcomeUpdate {
	readonly version?: string;
}

/**
 * Status-bar inputs persisted by the last session. The first frame renders
 * them through a startup {@link StatusLineComponent} at the live width until
 * the session-aware status line attaches.
 */
export interface ComposerStatusCache {
	/** ANSI wrapper of the editor border when persisted (session accent or thinking color). */
	readonly borderColor?: {
		readonly prefix: string;
		readonly suffix: string;
	};
	readonly statusLine: StatusLineStartupData;
}

/** Optional dependencies and initial state for a standalone composer. */
export interface ComposerOptions {
	readonly terminal?: Terminal;
	/** Extra TUI construction options (render scheduler injection for tests and `omp render`). */
	readonly tuiOptions?: TUIOptions;
	readonly preferences?: Partial<ComposerPreferences>;
	readonly welcome?: ComposerWelcomeUpdate;
	/** Signal the companion Kitty background watermark while this TUI owns the terminal. */
	readonly watermark?: boolean;
	readonly status?: ComposerStatusCache;
	readonly exit?: (code: number) => void;
	readonly now?: () => number;
}

/** How {@link Composer.setRuntimeChildren} bills below-transcript roots against transcript retirement. */
export interface RuntimeChildrenOptions {
	/**
	 * Below-transcript roots whose growth is momentary (inline dialogs, a tall
	 * multi-line editor). They are billed at their smallest height so expansion
	 * clips the live tail instead of retiring rows a later shrink could not
	 * reclaim (#11007). Every other root is billed at its current height, so
	 * settled rows it displaces retire to native scrollback. Decision panels
	 * declaring `retireDisplacedTranscript` opt out of this floor even when
	 * mounted as a child of a transient editor container.
	 */
	readonly transient?: readonly Component[];
	/**
	 * Dock order on a TSP terminal (no status strip; the composer carries its
	 * facts): the native dock stacks HUD pills, the working row and queued messages over
	 * the composer in its own order, and may add describe-only roots. Defaults
	 * to the roots below the transcript in render order.
	 */
	readonly nativeDock?: readonly Component[];
	/** Roots that stay attached to the bottom while browsing transcript history. */
	readonly browseDock?: readonly Component[];
}

/** Controls the first terminal paint for a composer that does not already own the terminal. */
export interface ComposerStartOptions {
	readonly clearScrollback?: boolean;
	readonly playWelcomeIntro?: boolean;
	/**
	 * Paint without owning stdin: the tty keeps cooked-mode echo/editing so
	 * typing stays visible while startup module loading blocks the event loop.
	 * {@link Composer.enableInput} later switches to raw input and replays the
	 * kernel-buffered keystrokes into the editor.
	 */
	readonly deferInput?: boolean;
}

/**
 * Mount slot below the editor: the startup status line, then the session-aware
 * one. ANSI only: a TSP terminal has no status strip, the composer carries the
 * status line's facts ({@link StatusLineComponent.describeComposerFacts}).
 */
class StatusHost implements Component {
	#component: (Component & { readonly lastRenderEndsWithStatusLine: boolean }) | undefined;

	setComponent(component: Component & { readonly lastRenderEndsWithStatusLine: boolean }): void {
		this.#component = component;
	}

	get lastRenderEndsWithStatusLine(): boolean {
		return this.#component?.lastRenderEndsWithStatusLine === true;
	}

	render(width: number): readonly string[] {
		return this.#component?.render(width) ?? [];
	}
}

/** One click target's row span within the mutable viewport (half-open `[start, end)`). */
export interface ViewportClickSpan {
	start: number;
	end: number;
	/** Candidate subagent ids for a span-local row. */
	candidates: (local: number) => string[];
	/** Separate tool-block target, used only when no agent candidate applies. */
	toolTarget?: string;
	/** Original component identity for native-history snapshot routing. */
	owner?: object;
}

/**
 * Row-level click target: maps rendered rows to subagent ids. Implemented by
 * the subagent HUD, whose rows are fixed 1:1 with visible sessions.
 */
export interface ViewportClickRowTarget {
	getClickAgentAtRow(row: number): string | undefined;
	getClickToolId?(): string | undefined;
	toggleClickExpansion?(): boolean;
}

/**
 * Candidates under a mutable-viewport line: the first span containing it.
 * Pure seam for tests; the caller intersects with the live registry, which
 * decides focusability and recency.
 */
export function routeViewportClick(spans: readonly ViewportClickSpan[], index: number): string[] {
	if (!Number.isInteger(index) || index < 0) return [];
	for (const span of spans) {
		if (index < span.start || index >= span.end) continue;
		return span.candidates(index - span.start);
	}
	return [];
}

/**
 * Reserved click-candidate id for the pinned HUD expander row. Checked before
 * any registry lookup: its `@…:…` charset cannot collide with generated agent
 * ids (word names, numeric and `-N` suffixes, dotted nesting).
 */
export const PINNED_HUD_TOGGLE_ID = "@omp:toggle-pinned-hud";

/**
 * Candidate resolver for a row-level click target, if the component is one.
 * Shared by root and nested-child hit-testing so both stay in lockstep.
 */
function rowTargetCandidates(target: Component): ((local: number) => string[]) | undefined {
	const rowTarget = target as Partial<ViewportClickRowTarget>;
	if (typeof rowTarget.getClickAgentAtRow !== "function") return undefined;
	return (local: number) => {
		const id = rowTarget.getClickAgentAtRow?.(local);
		return id === undefined ? [] : [id];
	};
}

function rowTargetToolId(target: Component): string | undefined {
	return (target as Partial<ViewportClickRowTarget>).getClickToolId?.();
}

/** Click surface of a transcript block (tool cards; task cards also name subagents). */
type ClickBlock = Partial<{
	getClickFocusAgentIds(): string[];
	getClickToolId(): string | undefined;
	toggleClickExpansion(): boolean;
}>;

/** Subagent ids a transcript block focuses on click; they win over its tool toggle. */
function blockAgentIds(block: object): string[] {
	return (block as ClickBlock).getClickFocusAgentIds?.() ?? [];
}

/** Tool id a transcript block toggles on click: only when it names no subagent and can toggle. */
function blockToolId(block: object, agents: readonly string[]): string | undefined {
	const target = block as ClickBlock;
	if (agents.length > 0 || typeof target.toggleClickExpansion !== "function") return undefined;
	return target.getClickToolId?.();
}

/** Header rows (no owner) followed by a transcript batch's row owners, parallel to the combined rows. */
function headerPrefixedOwners(headerRows: readonly string[], batch: HistoryBatch | undefined): (object | undefined)[] {
	const owners: (object | undefined)[] = Array.from(headerRows, () => undefined);
	if (batch !== undefined) {
		for (let index = 0; index < batch.rows.length; index++) owners.push(batch.owners?.[index]);
	}
	return owners;
}
/**
 * Canonical interactive composer, usable before session/settings exist and updatable in place.
 * It owns the terminal, welcome header, and editor; InteractiveMode later supplies authoritative
 * data and mounts the session-aware runtime children without replacing the visible header.
 */
export class Composer implements TerminalFrameProvider, NativeSurfaceProvider {
	readonly ui: TUI;
	#editor: CustomEditor;
	readonly #header = new Container();
	readonly #bootstrapInputGap = new Spacer(1);
	readonly #statusHost = new StatusHost();
	readonly #exit: (code: number) => void;
	readonly #now: () => number;
	#preferences: ComposerPreferences;
	#welcome: WelcomeComponent | undefined;
	#version = "";
	#headerBefore: readonly Component[] = [];
	#headerAfter: readonly Component[] = [];
	#runtimeChildren: readonly Component[] = [];
	#nativeDock: readonly Component[] | undefined;
	#browseDock: ReadonlySet<Component> = new Set([this.editor]);
	/** Cache-driven status line shown until {@link setStatusComponent} mounts the session's. */
	#startupStatus: StatusLineComponent | undefined;
	#runtimeMounted = false;
	// Composer-owned history id space. Transcript batch ids restart across
	// container clears/swaps; the composer translates them into one monotonic
	// sequence the terminal's accepted-id watermark can trust.
	#nextHistoryId = 1;
	#offeredHistory:
		| {
				id: number;
				rows: readonly string[];
				owners?: readonly (object | undefined)[];
				kind: "append" | "replay";
				source:
					| "header"
					| {
							transcript: TranscriptContainer;
							transcriptId?: number;
							header: "none" | "replay";
							/** Recomposed header rows to accept as the new retired-header bytes. */
							headerRows?: readonly string[];
					  };
		  }
		| undefined;
	#historyReplayRequested = false;
	#headerReplayPending = false;
	#historyFlush = false;
	// The welcome header retires to terminal history exactly once, after the
	// intro settles; until then it renders as mutable viewport chrome.
	#headerRetired = false;
	// Exact hard rows accepted into native history. Transient resize-alt
	// paints reflow these rows to match the terminal's own rewrap of history
	// it still holds; a settled replay owns every byte it emits, so it
	// recomposes the header at the replay width and refreshes these rows.
	#retiredHeaderRows: readonly string[] | undefined;
	/** Click spans of the last `renderFrame` viewport, in viewport coordinates. */
	#lastClickSpans: ViewportClickSpan[] = [];
	#clickOwnerIndex: { spans: readonly ViewportClickSpan[]; owners: (object | undefined)[] } | undefined;
	/** Tool-block ids and whether their top rows were retired from the mutable viewport. */
	#toolClickTargets = new Map<string, { target: { toggleClickExpansion(): boolean }; retired: boolean }>();
	// Hard-row prefix currently above the native viewport. The first resize
	// frame may pull part of it down before the normal buffer is borrowed.
	#retiredHeaderStart = 0;
	#resizeRetiredHeaderStart: number | undefined;
	#lastNormalRows = 0;
	// Roots from `RuntimeChildrenOptions.transient`, and the smallest height
	// they have rendered at since mount. Retirement bills transient roots at
	// this floor, never their peak, so a transient dialog or tall editor that later
	// shrinks never leaves committed transcript rows the live viewport cannot
	// reclaim (#11007). Persistent roots (loader, todo/subagent HUDs) bill at
	// their current height: they stay up for a whole turn, and billing them at
	// an idle floor hid the settled rows they displaced until the turn ended.
	// The floor is terminal-height independent — editor and dialog heights do
	// not scale with rows — so it is retained across resizes rather than
	// rediscovered from whatever chrome is expanded when the height changes.
	#transientChrome: ReadonlySet<Component> = new Set();
	#transientChromeFloor: number | undefined;
	#anchorAfterInlineRetirement = false;
	#browsing = false;
	/** A history change made while browsing, replayed when browsing ends: one block, or every block. */
	#browseHistoryChanged: false | "block" | "all" = false;
	#browseAnchor: TranscriptWindowAnchor | undefined;
	#browseTranscript: TranscriptContainer | undefined;
	#browseDelta = 0;
	/** Rows the chrome below each below-transcript root took in the last frame (see {@link rowsBelow}). */
	#rowsBelow = new Map<Component, number>();
	#lastInterruptAt = 0;
	/** Last described surface; its arrays are reused while their children are unchanged. */
	#nativeSurface: NativeSurface = { main: [], dock: [] };
	#started = false;
	#stopped = false;
	readonly #watermark: OmpWatermark | undefined;
	#transferred = false;
	#statusPadding: TmuxStatusPadding | undefined;
	#statusPaddingBackground: string | undefined;
	#statusPaddingAtBottom = false;
	#statusPaddingPainted = false;
	#unsubscribePaddingBackground: (() => void) | undefined;

	constructor(options: ComposerOptions = {}) {
		ensureThemeSync();
		// Host-owned hard exit: route through postmortem so a double-Ctrl-C during
		// an open extension-load guard window exits cleanly instead of throwing
		// ExtensionExitError through the guarded process.exit (#11789).
		this.#exit = options.exit ?? (code => postmortem.exitProcess(code));
		this.#now = options.now ?? Date.now;
		this.#preferences = { ...COMPOSER_DEFAULTS, ...options.preferences };
		this.#applyWelcomeUpdate(options.welcome ?? {});

		this.ui = new TUI(
			options.terminal ?? new ProcessTerminal(),
			this.#preferences.showHardwareCursor,
			options.tuiOptions,
		);
		this.#watermark = options.watermark ? resolveOmpWatermark(bytes => this.ui.terminal.write(bytes)) : undefined;
		this.ui.setFrameProvider(this);
		this.ui.addStartListener(() => {
			this.#watermark?.start();
			this.#statusPadding = resolveTmuxStatusPadding();
			if (!this.#statusPadding) return;
			this.#unsubscribePaddingBackground = this.ui.terminal.onBackgroundColorChange?.(color => {
				this.#statusPaddingBackground = color;
				if (this.#statusPaddingPainted) this.#statusPadding?.publish(this.#statusPaddingAtBottom, color);
			});
		});
		this.ui.setMaxInlineImages(this.#preferences.maxInlineImages);
		this.ui.setResizeScrollback(this.#preferences.resizeScrollback);

		this.#editor = new CustomEditor(getEditorTheme());
		this.editor.disableSubmit = true;
		this.editor.setUseTerminalCursor(this.ui.getShowHardwareCursor());
		this.editor.setImeSafeCursorLayout(this.#preferences.imeSafeCursor);
		this.editor.setAutocompleteMaxVisible(this.#preferences.autocompleteMaxVisible);
		this.editor.setSpellingFeatures({
			typoDetection: this.#preferences.spellingTypoDetection,
			autocomplete: this.#preferences.spellingAutocomplete,
			autocorrect: this.#preferences.spellingAutocorrect,
		});
		try {
			this.editor.setBorderStyle(this.#preferences.composerShape);
		} catch {
			// Extension-defined styles arrive with the session; InteractiveMode reapplies them.
		}
		if (options.status) {
			const { borderColor, statusLine } = options.status;
			if (borderColor) this.editor.borderColor = text => `${borderColor.prefix}${text}${borderColor.suffix}`;
			this.#startupStatus = createStartupStatusLine(statusLine);
			this.#statusHost.setComponent(this.#startupStatus);
			this.#startupStatus.attachToEditor(this.editor, getComposerStyle(this.#preferences.composerShape));
		}
		// Emergency controls stay active until InteractiveMode installs configured bindings.
		// They deliberately mirror the interactive editor's contract so a stalled startup
		// never behaves differently from a healthy one: Ctrl+C clears the draft and a second
		// press exits 130 — the unconditional abort, draft or not; Ctrl+D exits 0 on an
		// empty draft and otherwise forward-deletes (see CustomEditor's app.exit handling),
		// so typing while the session loads cannot be lost to a mistyped delete.
		this.editor.setActionKeys("app.clear", ["ctrl+c"]);
		this.editor.setActionKeys("app.exit", ["ctrl+d"]);
		this.editor.onClear = () => this.#handleInterrupt();
		this.editor.onExit = () => this.#requestExit(0);
		this.editor.setShimmerRepaintHandler(() => this.ui.requestComponentRender(this.editor));

		if (!this.#preferences.quiet) this.#ensureWelcome();
		this.#rebuildHeader();
		this.ui.addChild(this.#header);
		this.ui.addChild(this.#bootstrapInputGap);
		this.ui.addChild(this.editor);
		this.ui.addChild(this.#statusHost);
		this.ui.setFocus(this.editor);
	}
	/**
	 * Rows the below-transcript chrome under `root` (editor, status line, …)
	 * took in the last frame, so a root that grows upward can cap itself to
	 * the screen rows left above them; `undefined` before `root` was laid out.
	 */
	rowsBelow(root: Component): number | undefined {
		return this.#rowsBelow.get(root);
	}

	/**
	 * Keep the input on the bottom row while the live rows cannot fill the
	 * screen, as after an inline decision panel closes. A tall block that just
	 * left the chrome above the editor (a command report) may have scrolled
	 * rows into native history that cannot be pulled back; without the pin the
	 * editor would jump up to where the shorter frame now ends. The pin lifts
	 * once live rows fill the screen again.
	 */
	pinInputToBottom(): void {
		this.#anchorAfterInlineRetirement = true;
	}

	/** Wheel navigation moves the transcript, never the editor or its draft. */
	scrollViewport(delta: number): boolean {
		if (!Number.isFinite(delta) || delta === 0 || this.ui.hasOverlay()) return false;
		const transcript = this.#runtimeChildren.find(root => root instanceof TranscriptContainer);
		if (!(transcript instanceof TranscriptContainer) || transcript.children.length === 0) return false;
		if (!this.#browsing && delta > 0) return true;
		if (this.#browseTranscript !== transcript) {
			this.#browseAnchor = undefined;
			this.#browseDelta = 0;
		}
		this.#browseTranscript = transcript;
		this.#browsing = true;
		this.#browseDelta += Math.trunc(delta);
		this.ui.requestRender();
		return true;
	}

	isViewportBrowsing(): boolean {
		return this.#browsing;
	}

	onTerminalPaint(paint: TuiPaint): void {
		if (!this.#statusPadding) return;
		this.#statusPaddingPainted = true;
		this.#statusPaddingAtBottom =
			!paint.alt &&
			!this.ui.hasOverlay() &&
			paint.viewport.length > 0 &&
			paint.viewportTop !== undefined &&
			paint.viewportTop + paint.viewport.length === paint.rows &&
			this.#statusHost.lastRenderEndsWithStatusLine;
		this.#statusPadding.publish(this.#statusPaddingAtBottom, this.#statusPaddingBackground);
	}

	/** Also runs when InteractiveMode stops the transferred TUI directly. */
	onTerminalStop(): void {
		this.#watermark?.stop();
		this.#unsubscribePaddingBackground?.();
		this.#unsubscribePaddingBackground = undefined;
		this.#statusPadding?.stop();
		this.#statusPadding = undefined;
		this.#statusPaddingBackground = undefined;
		this.#statusPaddingAtBottom = false;
		this.#statusPaddingPainted = false;
	}

	/** Compose the bounded mutable viewport and the next ordered history append. */
	renderFrame(viewport: ViewportSize): TerminalFramePlan {
		if (!this.#started || this.#stopped) return { viewport: [] };
		const width = Math.max(1, viewport.columns);
		const rows = Math.max(0, viewport.rows);
		if (this.#resizeRetiredHeaderStart !== undefined) {
			this.#retiredHeaderStart = this.#resizeRetiredHeaderStart;
			this.#resizeRetiredHeaderStart = undefined;
		}
		this.#lastNormalRows = rows;
		const roots = this.#runtimeMounted
			? [...this.#runtimeChildren, this.#statusHost]
			: [this.#header, this.#bootstrapInputGap, this.editor, this.#statusHost];
		const transcriptIndex = roots.findIndex(root => root instanceof TranscriptContainer);
		if (transcriptIndex < 0) {
			this.#lastClickSpans = [];
			return { viewport: this.#renderRoots(roots, width).slice(-rows) };
		}
		const transcript = roots[transcriptIndex] as TranscriptContainer;
		if (this.#browsing && this.#browseTranscript !== transcript) this.#leaveBrowse(true);
		const preRoots = this.#renderRoots(roots.slice(0, transcriptIndex), width);
		const afterRoots = roots.slice(transcriptIndex + 1);
		const after: string[] = [];
		const afterSpans: ViewportClickSpan[] = [];
		this.#toolClickTargets.clear();
		let transientRows = 0;
		let displacingRows = 0;
		let decisionPanelOpen = false;
		const ranges: { root: Component; start: number; end: number }[] = [];
		for (const root of afterRoots) {
			const chrome: Component = root;
			const start = after.length;
			this.#renderBelowRoot(root, width, after, afterSpans);
			ranges.push({ root, start, end: after.length });
			if (this.#transientChrome.has(root)) transientRows += after.length - start;
			if (
				chrome.retireDisplacedTranscript ||
				(root instanceof Container && root.children.some(child => child.retireDisplacedTranscript))
			) {
				if (this.#transientChrome.has(root)) displacingRows += after.length - start;
				decisionPanelOpen = true;
			}
		}
		this.#rowsBelow = new Map(ranges.map(({ root, end }) => [root, after.length - end]));
		if (this.#browsing) {
			return this.#renderBrowseFrame(transcript, width, rows, after, afterSpans, ranges, decisionPanelOpen);
		}
		// Offer history under capacity pressure only: blocks stay live (and keep
		// reflowing to the current width) while the screen has room. A batch
		// leaves the mutable viewport in the same frame it is appended, so its
		// rows are never painted twice.
		//
		// Retirement bills ordinary transient roots at their floor, not their
		// peak: a confirmation dialog or a tall multi-line editor clips the live tail for
		// its lifetime, but must not permanently commit transcript rows to native
		// history — otherwise a later shrink cannot refill the freed rows and the
		// editor drifts up above a band of blank rows (#11007).
		this.#transientChromeFloor = Math.min(this.#transientChromeFloor ?? transientRows, transientRows);
		// An ask panel remains open while the user reads the preceding response.
		// Its displaced settled rows must be reachable in scrollback now, rather
		// than clipped until the panel closes. Ordinary drafts retain their floor.
		const belowFloor = after.length - transientRows + Math.max(this.#transientChromeFloor, displacingRows);
		const now = performance.now();
		const frame: AnimationFrame = { now, tick: Math.floor(now / 80) };
		// Retirement measures the same live blocks the viewport lays out below;
		// one open frame renders each of them once for both.
		transcript.beginFrame(frame);
		const history = this.#offerHistory(transcript, width, rows, preRoots.length + belowFloor);
		if (decisionPanelOpen && history !== undefined) this.#anchorAfterInlineRetirement = true;
		const headerVisible = !this.#headerRetired && this.#offeredHistory?.source !== "header";
		const headerRows = headerVisible ? this.#header.render(width) : [];
		const before = [...headerRows, ...preRoots];
		// The live tail is laid out against the same baseline retirement is
		// billed against, so its compaction allocator (one row per block, no
		// inter-block blanks) engages only when a block genuinely cannot retire.
		// Rows the transient chrome peak displaces are clipped from the top by
		// the `drop` slice below, which is what scrollback would have done.
		const active = transcript.renderViewport(width, Math.max(0, rows - before.length - belowFloor), frame);
		const activeSpans: ViewportClickSpan[] = [];
		for (const span of transcript.getLastViewportSpans()) {
			const ids = blockAgentIds(span.component);
			const toolId = blockToolId(span.component, ids);
			const toggle = (span.component as ClickBlock).toggleClickExpansion;
			if (toolId !== undefined && toggle !== undefined) {
				const component = span.component;
				this.#toolClickTargets.set(toolId, {
					target: { toggleClickExpansion: () => toggle.call(component) },
					retired: false,
				});
			}
			if (ids.length === 0 && toolId === undefined) continue;
			activeSpans.push({
				start: span.start,
				end: span.end,
				candidates: () => ids,
				toolTarget: toolId,
				owner: span.component,
			});
		}
		const drop = Math.max(0, before.length + active.length + after.length - rows);
		const mutable = [...before, ...active, ...after].slice(drop);
		// Once live rows fill the screen again, the retired gap is gone.
		if (!decisionPanelOpen && mutable.length >= rows) this.#anchorAfterInlineRetirement = false;
		// Rows retired during a decision panel cannot be pulled back from native
		// history when it closes. Keep the input pinned to the bottom without
		// replaying those rows (which would duplicate them) or clearing history.
		const topPadding = this.#anchorAfterInlineRetirement ? Math.max(0, rows - mutable.length) : 0;
		if (topPadding > 0) mutable.unshift(...Array<string>(topPadding).fill(""));
		const viewportLength = mutable.length;
		const spans: ViewportClickSpan[] = [];
		const shift = (span: ViewportClickSpan, base: number): void => {
			const start = span.start + base;
			const end = Math.min(span.end + base, viewportLength);
			const clamped = Math.max(0, start);
			if (span.toolTarget !== undefined && clamped > start) {
				const target = this.#toolClickTargets.get(span.toolTarget);
				if (target !== undefined) target.retired = true;
			}
			if (end > clamped) {
				// A clipped head must offset the callback: without the skew the
				// first visible row would hit-test as span-local row 0.
				const skew = clamped - start;
				spans.push({
					start: clamped,
					end,
					candidates: (local: number) => span.candidates(local + skew),
					toolTarget: span.toolTarget,
					owner: span.owner,
				});
			}
		};
		for (const span of activeSpans) shift(span, topPadding + before.length - drop);
		for (const span of afterSpans) shift(span, topPadding + before.length + active.length - drop);
		this.#lastClickSpans = spans;
		if (history !== undefined && this.#offeredHistory?.source === "header") {
			const visibleHeaderRows = Math.max(0, rows - (mutable.length + drop));
			this.#retiredHeaderStart = Math.max(0, history.rows.length - visibleHeaderRows);
		}
		return topPadding > 0 ? { history, viewport: mutable, fillTop: topPadding } : { history, viewport: mutable };
	}

	#leaveBrowse(replaced = false): void {
		this.#browsing = false;
		this.#browseAnchor = undefined;
		this.#browseDelta = 0;
		this.#browseTranscript = undefined;
		const changed = this.#browseHistoryChanged;
		this.#browseHistoryChanged = false;
		// A replaced transcript or lost borrowed rows need the full rebuild; a
		// toggled block needs only the screen rewritten, and a transcript-wide
		// toggle the progressive replay.
		if (replaced || !this.ui.canRestoreBorrowedViewport()) this.ui.resetDisplay();
		else if (changed === "all") this.ui.refreshHistoryProgressive();
		else if (changed === "block") this.ui.refreshHistory();
	}

	#renderBrowseFrame(
		transcript: TranscriptContainer,
		width: number,
		rows: number,
		after: readonly string[],
		afterSpans: readonly ViewportClickSpan[],
		afterRanges: readonly { root: Component; start: number; end: number }[],
		_decisionPanelOpen: boolean,
	): TerminalFramePlan {
		const dockRanges = afterRanges.filter(
			range => this.#browseDock.has(range.root) || range.root === this.#statusHost,
		);
		const rawDock: string[] = [];
		const rawSpans: ViewportClickSpan[] = [];
		for (const range of dockRanges) {
			const offset = rawDock.length;
			rawDock.push(...after.slice(range.start, range.end));
			for (const span of afterSpans) {
				if (span.start < range.start || span.end > range.end) continue;
				rawSpans.push({
					...span,
					start: offset + span.start - range.start,
					end: offset + span.end - range.start,
				});
			}
		}
		const dock = rawDock.slice(-Math.max(0, rows - 1));
		const dockTrim = rawDock.length - dock.length;
		const capacity = Math.max(0, rows - dock.length);
		const delta = this.#browseDelta;
		this.#browseDelta = 0;
		const window = transcript.renderWindow(
			width,
			capacity,
			this.#browseAnchor,
			delta,
			Math.max(1, rows - dock.length),
		);
		this.#browseAnchor = window.anchor;
		if (delta > 0 && window.atEnd) {
			this.#leaveBrowse();
			return this.renderFrame({ columns: width, rows });
		}
		const spans: ViewportClickSpan[] = [];
		for (const span of window.spans) {
			const ids = blockAgentIds(span.component);
			const toolId = blockToolId(span.component, ids);
			const toggle = (span.component as ClickBlock).toggleClickExpansion;
			if (toolId !== undefined && toggle !== undefined) {
				const component = span.component;
				this.#toolClickTargets.set(toolId, {
					target: { toggleClickExpansion: () => toggle.call(component) },
					retired: false,
				});
			}
			spans.push({ ...span, candidates: () => ids, toolTarget: toolId, owner: span.component });
		}
		for (const span of rawSpans) {
			const start = Math.max(0, span.start - dockTrim);
			const end = Math.min(dock.length, span.end - dockTrim);
			if (end <= start) continue;
			const skew = Math.max(0, dockTrim - span.start);
			spans.push({
				...span,
				start: capacity + start,
				end: capacity + end,
				candidates: local => span.candidates(local + skew),
			});
		}
		this.#lastClickSpans = spans;
		return {
			viewport: [...window.rows, ...Array<string>(Math.max(0, capacity - window.rows.length)).fill(""), ...dock],
		};
	}

	/**
	 * Describe the whole surface for a TSP terminal. `main` is the flowing
	 * document: the header (welcome, extras) and every transcript block as its
	 * own component child. `dock` is the live chrome below the transcript in
	 * render order: pending messages, HUDs, the working row, the editor and the
	 * status line. There is no history/viewport split: retirement and resize
	 * replay are ANSI concerns.
	 */
	describeSurface(): NativeSurface {
		if (!this.#started || this.#stopped) return this.#nativeSurface;
		const main: NativeChild[] = [...this.#header.children];
		const dock: NativeChild[] = [];
		if (!this.#runtimeMounted) {
			// The bootstrap gap is row spacing; the terminal owns the dock layout.
			dock.push(this.editor);
		} else {
			const roots = this.#runtimeChildren;
			const transcriptIndex = roots.findIndex(root => root instanceof TranscriptContainer);
			if (transcriptIndex < 0) {
				dock.push(...roots);
			} else {
				const transcript = roots[transcriptIndex] as TranscriptContainer;
				main.push(...roots.slice(0, transcriptIndex), ...transcript.nativeBlocks());
				dock.push(...(this.#nativeDock ?? roots.slice(transcriptIndex + 1)));
			}
		}
		const previous = this.#nativeSurface;
		const nextMain = sameItems(previous.main, main) ? previous.main : main;
		const nextDock = sameItems(previous.dock, dock) ? previous.dock : dock;
		if (nextMain !== previous.main || nextDock !== previous.dock) {
			this.#nativeSurface = { main: nextMain, dock: nextDock };
		}
		return this.#nativeSurface;
	}

	/**
	 * Append one below-transcript root's rows to `after`, recording click spans
	 * for its row targets in `after` coordinates.
	 *
	 * Row targets usually nest one level down: chrome roots are plain
	 * containers (the HUD lives inside `subagentContainer`), and
	 * `Container.render` is a pure concatenation, so child spans tile the root
	 * span exactly. Render those children once and share the rows for
	 * composition and measurement — a second render per frame would duplicate
	 * render-time side effects (image placement registration). Roots with a
	 * custom render keep the composed output as the source of truth and measure
	 * up to the last target.
	 */
	#registerBelowTool(target: Component): string | undefined {
		const toolId = rowTargetToolId(target);
		const toggle = (target as Partial<ViewportClickRowTarget>).toggleClickExpansion;
		if (toolId !== undefined && typeof toggle === "function") {
			this.#toolClickTargets.set(toolId, {
				target: target as unknown as { toggleClickExpansion(): boolean },
				retired: false,
			});
		}
		return toolId;
	}

	#renderBelowRoot(root: Component, width: number, after: string[], spans: ViewportClickSpan[]): void {
		const start = after.length;
		const plainContainer = root instanceof Container && root.render === Container.prototype.render;
		const targets = root instanceof Container ? root.children : [root];
		const resolves = targets.map(rowTargetCandidates);
		const toolIds = targets.map(target => this.#registerBelowTool(target));
		const lastTarget = resolves.findLastIndex(
			(resolve, index) => resolve !== undefined || toolIds[index] !== undefined,
		);
		if (plainContainer) {
			let offset = start;
			for (let index = 0; index < targets.length; index++) {
				const childLines = targets[index]!.render(width);
				after.push(...childLines);
				if (index > lastTarget) continue;
				const resolve = resolves[index];
				const toolTarget = toolIds[index];
				if ((resolve !== undefined || toolTarget !== undefined) && childLines.length > 0) {
					spans.push({
						start: offset,
						end: offset + childLines.length,
						candidates: resolve ?? (() => []),
						toolTarget,
					});
				}
				offset += childLines.length;
			}
			return;
		}
		after.push(...root.render(width));
		if (lastTarget === -1) return;
		let offset = start;
		for (let index = 0; index <= lastTarget; index++) {
			const childLines = targets[index] === root ? after.length - start : targets[index]!.render(width).length;
			const resolve = resolves[index];
			const toolTarget = toolIds[index];
			if ((resolve !== undefined || toolTarget !== undefined) && childLines > 0) {
				spans.push({ start: offset, end: offset + childLines, candidates: resolve ?? (() => []), toolTarget });
			}
			offset += childLines;
		}
	}

	/**
	 * Candidate subagent ids under a mutable-viewport line, for click-to-focus.
	 * Empty when the line has no click target (chrome, separators) or shows
	 * retired history (rows above the viewport, and composer rows a replay
	 * paint replaced). Callers intersect with the live registry.
	 */
	viewportClickCandidates(index: number): string[] {
		if (this.#screenHistoryOwnerAt(index) !== undefined) return [];
		return routeViewportClick(this.#lastClickSpans, index);
	}

	/**
	 * Tool target under a row, after agent-card candidates have precedence.
	 * Rows showing retired history resolve through the terminal's record of
	 * which block wrote each accepted row: negative indexes (`-1` is the row
	 * directly above the viewport) and, right after a replay paint, the
	 * leading composer rows the replay replaced with history.
	 */
	viewportClickToolId(index: number): string | undefined {
		if (!Number.isInteger(index)) return undefined;
		const owner = this.#screenHistoryOwnerAt(index);
		if (owner !== undefined) {
			const toolId = blockToolId(owner, blockAgentIds(owner));
			if (toolId === undefined) return undefined;
			// Its rows are in native history now: a toggle must replay it.
			this.#toolClickTargets.set(toolId, { target: owner as { toggleClickExpansion(): boolean }, retired: true });
			return toolId;
		}
		if (index < 0) return undefined;
		for (const span of this.#lastClickSpans) {
			if (index < span.start || index >= span.end || span.toolTarget === undefined) continue;
			if (span.candidates(index - span.start).length > 0) return undefined;
			return span.toolTarget;
		}
		return undefined;
	}

	/**
	 * Owner identity for the accepted mutable row, without a render-ephemeral id
	 * lookup. The terminal asks once per row per frame, so the spans are indexed
	 * by row once per published span list (first containing span wins).
	 */
	viewportHistoryOwner(index: number): object | undefined {
		const spans = this.#lastClickSpans;
		let rowOwners = this.#clickOwnerIndex;
		if (rowOwners?.spans !== spans) {
			const owners: (object | undefined)[] = [];
			for (const span of spans) {
				for (let row = Math.max(0, span.start); row < span.end; row++) {
					if (!(row in owners)) owners[row] = span.owner;
				}
			}
			rowOwners = this.#clickOwnerIndex = { spans, owners };
		}
		return rowOwners.owners[index];
	}

	isHistoryTool(owner: object): boolean {
		return blockToolId(owner, blockAgentIds(owner)) !== undefined;
	}

	/** A snapshot may outlive a session switch; only retained components can be toggled. */
	toggleHistoryOwner(owner: object): boolean {
		const retained = this.#runtimeChildren.some(
			root => root instanceof TranscriptContainer && root.children.some(child => child === owner),
		);
		if (!retained || blockToolId(owner, blockAgentIds(owner)) === undefined) return false;
		if (!(owner as ClickBlock).toggleClickExpansion?.()) return false;
		if (this.#browsing) {
			this.#browseHistoryChanged ||= "block";
			this.ui.requestRender();
		} else this.ui.refreshHistory();
		return true;
	}

	/** Block that wrote the accepted history row shown at mutable-viewport index `index`, if that row is history. */
	#screenHistoryOwnerAt(index: number): object | undefined {
		if (this.#browsing) return undefined;
		const viewport = this.ui.getMutableViewport();
		if (viewport.length === 0) return undefined;
		return this.ui.getScreenHistoryOwner(viewport.top + index);
	}

	/** Toggle a visible tool block, replaying retired rows or history displaced by a full live card. */
	toggleViewportTool(id: string): boolean {
		const entry = this.#toolClickTargets.get(id);
		if (entry === undefined || !entry.target.toggleClickExpansion()) return false;
		if (this.#browsing) {
			this.#browseHistoryChanged ||= "block";
			this.ui.requestRender();
			return true;
		}
		// A live card can displace earlier settled blocks into native history.
		// Refill from that ledger, not blank padding: padding hides the earlier
		// rows and retains the expanded height even when the whole chat now fits.
		const viewport = this.ui.getMutableViewport();
		const refillHistory =
			this.#lastNormalRows > 0 &&
			viewport.top + viewport.length >= this.#lastNormalRows &&
			((this.#retiredHeaderRows?.length ?? 0) > 0 ||
				this.#runtimeChildren.some(root => {
					if (!(root instanceof TranscriptContainer)) return false;
					const first = root.children[0];
					return first !== undefined && !root.canRemoveBlock(first);
				}));
		if (entry.retired) this.ui.refreshHistory();
		else if (refillHistory) this.ui.refreshHistory("if-shorter");
		else this.ui.requestRender();
		return true;
	}

	/** Acknowledges one accepted header, replay, or transcript batch. */
	acknowledgeHistory(id: number): void {
		const offered = this.#offeredHistory;
		if (offered === undefined || offered.id !== id) return;
		if (offered.source === "header") {
			this.#headerRetired = true;
			this.#retiredHeaderRows = offered.rows;
		} else {
			if (offered.source.transcriptId !== undefined) {
				offered.source.transcript.acknowledgeFinalizedBatch(offered.source.transcriptId);
			}
			if (offered.source.header === "replay") {
				this.#headerReplayPending = false;
				if (offered.source.headerRows !== undefined) this.#retiredHeaderRows = offered.source.headerRows;
			}
		}
		this.#offeredHistory = undefined;
		if (this.#historyReplayRequested) this.#startHistoryReplay();
		if (offered.kind === "replay") {
			this.ui.requestRender();
		}
	}

	/** Render the semantic transcript tail while the terminal borrows its resize buffer. */
	renderResizeFrame(viewport: ViewportSize): readonly string[] {
		if (!this.#started || this.#stopped) return [];
		if (this.#browsing) return this.renderFrame(viewport).viewport;
		const width = Math.max(1, viewport.columns);
		const rows = Math.max(0, viewport.rows);
		const tail = this.#runtimeMounted
			? this.#renderResizeTail(width, rows)
			: this.#renderRoots([this.#bootstrapInputGap, this.editor, this.#statusHost], width);
		let header: readonly string[];
		if (this.#headerRetired) {
			this.#resizeRetiredHeaderStart ??= Math.max(
				0,
				this.#retiredHeaderStart - Math.max(0, rows - this.#lastNormalRows),
			);
			header = this.#reflowRetiredHeader(width, this.#resizeRetiredHeaderStart);
		} else {
			header = this.#header.render(width);
		}
		const rendered = [...header, ...tail];
		return rendered.length <= rows ? rendered : rendered.slice(rendered.length - rows);
	}

	/** Replays committed presentation without changing logical retirement state. */
	beginHistoryReplay(): void {
		if (this.#offeredHistory !== undefined) {
			this.#historyReplayRequested = true;
			return;
		}
		this.#startHistoryReplay();
	}

	/**
	 * Committed history (a retired header, then the transcript ledger) rendered
	 * end first for {@link TUI.refreshHistoryProgressive}. The browse window
	 * already renders the current presentation, so while browsing the change is
	 * recorded and replayed when browsing ends.
	 */
	beginProgressiveHistoryReplay(width: number, tailRows: number): ProgressiveHistoryReplay | undefined {
		if (!this.#started || this.#stopped || this.#offeredHistory !== undefined || !this.#runtimeMounted)
			return undefined;
		if (this.#browsing) {
			this.#browseHistoryChanged = "all";
			return undefined;
		}
		const transcript = this.#runtimeChildren.find(root => root instanceof TranscriptContainer);
		if (!(transcript instanceof TranscriptContainer)) return undefined;
		const cursor = transcript.beginProgressiveReplay(width, tailRows);
		if (cursor === undefined) return undefined;
		this.#anchorAfterInlineRetirement = false;
		this.#historyReplayRequested = false;
		this.#headerReplayPending = false;
		let headerRows: readonly string[] = [];
		if (this.#headerRetired && (this.#retiredHeaderRows?.length ?? 0) > 0) {
			const recomposed = this.#header.render(width);
			headerRows = recomposed.length > 0 ? [...recomposed, ""] : this.#reflowRetiredHeader(width, 0);
		}
		let headerPending = headerRows.length > 0;
		return {
			tail: cursor.tail,
			next: budgetMs => {
				const piece = cursor.next(budgetMs);
				if (!headerPending) return piece;
				headerPending = false;
				return {
					rows: [...headerRows, ...piece.rows],
					owners: [...Array.from(headerRows, () => undefined), ...piece.owners],
					done: piece.done,
				};
			},
			complete: () => {
				if (headerRows.length > 0) this.#retiredHeaderRows = headerRows;
			},
		};
	}

	/**
	 * The last `rows` rows of committed history (a retired header, then the
	 * transcript ledger) as a replay would present them now, for the TUI's gap
	 * fill. About one screen of rendering; changes no retirement state.
	 */
	historyTail(width: number, rows: number): OwnedHistoryRows | undefined {
		if (!this.#started || this.#stopped || !this.#runtimeMounted || this.#browsing) return undefined;
		const transcript = this.#runtimeChildren.find(root => root instanceof TranscriptContainer);
		if (!(transcript instanceof TranscriptContainer)) return undefined;
		const tail = transcript.ledgerTail(width, rows);
		if (tail.rows.length >= rows || !this.#headerRetired || (this.#retiredHeaderRows?.length ?? 0) === 0) {
			return tail;
		}
		const recomposed = this.#header.render(width);
		const headerRows = recomposed.length > 0 ? [...recomposed, ""] : this.#reflowRetiredHeader(width, 0);
		return {
			rows: [...headerRows, ...tail.rows],
			owners: [...Array.from(headerRows, () => undefined), ...tail.owners],
		};
	}

	/** Forces every currently eligible finalized prefix to retire before stop. */
	beginHistoryFlush(): void {
		const wasBrowsing = this.#browsing;
		if (wasBrowsing) this.#leaveBrowse();
		this.#historyFlush = true;
		// Leaving an invalidated browse window may have requested a real replay.
		if (wasBrowsing) return;
		// A pending replay would re-render and re-stream the entire committed
		// ledger during shutdown; the terminal already holds that history, so
		// flush emits only genuinely un-retired rows. An already offered batch
		// stays valid and is accepted by the flush loop.
		this.#historyReplayRequested = false;
		this.#headerReplayPending = false;
		for (const child of this.#runtimeChildren) {
			if (child instanceof TranscriptContainer) child.cancelReplay();
		}
	}

	#startHistoryReplay(): void {
		// Replay makes retired rows available again. A pin that protected an
		// inline-panel retirement must not pad over the reconstructed history.
		this.#anchorAfterInlineRetirement = false;
		this.#headerReplayPending = this.#headerRetired && (this.#retiredHeaderRows?.length ?? 0) > 0;
		this.#historyReplayRequested = false;
		for (const child of this.#runtimeChildren) {
			if (child instanceof TranscriptContainer) child.beginReplay();
		}
	}

	/** Header retires first; replay coalesces it with the complete transcript ledger. */
	#offerHistory(
		transcript: TranscriptContainer,
		width: number,
		rows: number,
		chromeRows: number,
	): HistoryBatch | undefined {
		if (this.#offeredHistory !== undefined) {
			this.#rerenderOfferedHistory(width);
			return this.#offeredBatch();
		}
		if (this.#headerReplayPending) {
			const transcriptReplay = transcript.peekReplayBatch(width);
			// A replay follows a scrollback clear, so the header recomposes at
			// the new width exactly like transcript entries do. An empty
			// recompose (welcome unmounted after retirement) falls back to the
			// committed rows, hard-wrapped the way the terminal would.
			const recomposed = this.#header.render(width);
			const headerRows = recomposed.length > 0 ? [...recomposed, ""] : this.#reflowRetiredHeader(width, 0);
			this.#offeredHistory = {
				id: this.#nextHistoryId++,
				rows: [...headerRows, ...(transcriptReplay?.rows ?? [])],
				owners: headerPrefixedOwners(headerRows, transcriptReplay),
				kind: "replay",
				source: {
					transcript,
					transcriptId: transcriptReplay?.id,
					header: "replay",
					headerRows,
				},
			};
			return this.#offeredBatch();
		}
		if (!this.#headerRetired) {
			const welcome = this.#welcome;
			if (welcome !== undefined && !welcome.isTranscriptBlockFinalized()) return undefined;
			// The header stays live viewport chrome until the screen fills; then it
			// retires first so transcript prefixes can follow in order.
			const renderedHeader = this.#header.render(width);
			if (renderedHeader.length > 0) {
				// Only the comparison below reads the height, so the walk stops at
				// the budget instead of rendering every replayed block (#12933).
				const liveRows = transcript.liveRowCount(width, Math.max(0, rows - renderedHeader.length - chromeRows));
				if (!this.#historyFlush && renderedHeader.length + chromeRows + liveRows <= rows) return undefined;
				this.#offeredHistory = {
					id: this.#nextHistoryId++,
					rows: [...renderedHeader, ""],
					kind: "append",
					source: "header",
				};
				return this.#offeredBatch();
			}
			this.#headerRetired = true;
			this.#retiredHeaderRows = [];
		}
		const batch = this.#historyFlush
			? transcript.peekFlushBatch(width)
			: transcript.peekFinalizedBatch(width, Math.max(0, rows - chromeRows));
		if (batch === undefined) return undefined;
		this.#offeredHistory = {
			id: this.#nextHistoryId++,
			rows: batch.rows,
			owners: batch.owners,
			kind: batch.kind ?? "append",
			source: { transcript, transcriptId: batch.id, header: "none" },
		};
		return this.#offeredBatch();
	}

	/** The pending offer in terminal terms: composer id, rows, row owners, kind. */
	#offeredBatch(): HistoryBatch | undefined {
		const offered = this.#offeredHistory;
		if (offered === undefined) return undefined;
		return { id: offered.id, rows: offered.rows, owners: offered.owners, kind: offered.kind };
	}

	#rerenderOfferedHistory(width: number): void {
		const offered = this.#offeredHistory;
		if (offered === undefined) return;
		if (offered.source === "header") {
			const rows = this.#header.render(width);
			offered.rows = rows.length > 0 ? [...rows, ""] : [];
			return;
		}
		const transcript = offered.source.transcript.rerenderOfferedBatch(width);
		if (offered.source.header === "none") {
			if (transcript !== undefined) {
				offered.rows = transcript.rows;
				offered.owners = transcript.owners;
			}
			return;
		}
		const recomposed = this.#header.render(width);
		const headerRows = recomposed.length > 0 ? [...recomposed, ""] : this.#reflowRetiredHeader(width, 0);
		offered.source.headerRows = headerRows;
		offered.rows = [...headerRows, ...(transcript?.rows ?? [])];
		offered.owners = headerPrefixedOwners(headerRows, transcript);
	}

	#renderRoots(roots: readonly Component[], width: number): string[] {
		const rows: string[] = [];
		for (const root of roots) rows.push(...root.render(width));
		return rows;
	}
	/**
	 * Mounted-runtime rows for the transient resize buffer. Only the trailing
	 * viewport can survive the caller's bottom slice, so the transcript renders
	 * a bounded tail instead of the full committed ledger, and the chrome above
	 * it renders only when that tail underfills the screen.
	 */
	#renderResizeTail(width: number, rows: number): string[] {
		const roots = [...this.#runtimeChildren, this.#statusHost];
		const transcriptIndex = roots.findIndex(root => root instanceof TranscriptContainer);
		if (transcriptIndex < 0) return this.#renderRoots(roots, width);
		const transcript = roots[transcriptIndex] as TranscriptContainer;
		const after = this.#renderRoots(roots.slice(transcriptIndex + 1), width);
		const transcriptRows = transcript.renderTail(width, Math.max(0, rows - after.length));
		const pre =
			transcriptRows.length + after.length >= rows ? [] : this.#renderRoots(roots.slice(0, transcriptIndex), width);
		return [...pre, ...transcriptRows, ...after];
	}

	/** Reflow accepted hard rows exactly as the restored terminal buffer will. */
	#reflowRetiredHeader(width: number, start: number): string[] {
		const lines = this.#retiredHeaderRows;
		if (!lines) return [];
		if (isInsideTerminalMultiplexer()) return lines.slice(start);
		const reflowed: string[] = [];
		const columns = Math.max(1, width);
		for (let index = start; index < lines.length; index++) {
			const line = lines[index]!;
			const lineWidth = visibleWidth(line);
			if (lineWidth === 0) {
				reflowed.push("");
				continue;
			}
			for (let column = 0; column < lineWidth;) {
				let slice = sliceWithWidth(line, column, columns, true);
				if (slice.width === 0) slice = sliceWithWidth(line, column, columns);
				reflowed.push(slice.text);
				column += Math.max(1, slice.width);
			}
		}
		return reflowed;
	}

	/** Live editor whose draft survives startup and session adoption. */
	get editor(): CustomEditor {
		return this.#editor;
	}

	/** The welcome component currently mounted in the header, if quiet mode is off. */
	get welcome(): WelcomeComponent | undefined {
		return this.#welcome;
	}

	/** Whether this composer already owns the terminal render/input loop. */
	get started(): boolean {
		return this.#started && !this.#stopped;
	}

	/** Start terminal ownership and optionally begin the welcome intro. */
	start(options: ComposerStartOptions = {}): void {
		if (this.#started || this.#stopped) return;
		this.#started = true;
		this.ui.start({ clearScrollback: options.clearScrollback === true, deferInput: options.deferInput === true });
		if (options.playWelcomeIntro !== false) this.playWelcomeIntro();
		// Deferred input identifies the CLI prepaint handoff. Flush the queued
		// forced frame before returning so subsequent dynamic-import evaluation
		// cannot monopolize the event loop ahead of the speculative status chrome.
		if (options.deferInput === true) this.ui.renderNow({ clearScrollback: options.clearScrollback === true });
	}
	/** Take raw-input ownership after a deferred-input start. Idempotent. */
	enableInput(): void {
		if (this.#stopped) return;
		this.ui.enableInput();
	}

	/** Apply settings changes without replacing the editor or welcome component. */
	setPreferences(update: Partial<ComposerPreferences>): void {
		if (this.#stopped) return;
		const wasQuiet = this.#preferences.quiet;
		this.#preferences = { ...this.#preferences, ...update };
		this.editor.setTheme(getEditorTheme());
		try {
			this.editor.setBorderStyle(this.#preferences.composerShape);
		} catch {
			// Extension-defined styles arrive with the session; InteractiveMode reapplies them.
		}
		this.ui.setShowHardwareCursor(this.#preferences.showHardwareCursor);
		this.editor.setUseTerminalCursor(this.ui.getShowHardwareCursor());
		this.ui.setMaxInlineImages(this.#preferences.maxInlineImages);
		if (update.resizeScrollback !== undefined) this.ui.setResizeScrollback(update.resizeScrollback);
		this.editor.setImeSafeCursorLayout(this.#preferences.imeSafeCursor);
		this.editor.setAutocompleteMaxVisible(this.#preferences.autocompleteMaxVisible);
		this.editor.setSpellingFeatures({
			typoDetection: this.#preferences.spellingTypoDetection,
			autocomplete: this.#preferences.spellingAutocomplete,
			autocorrect: this.#preferences.spellingAutocorrect,
		});
		this.#startupStatus?.attachToEditor(this.editor, getComposerStyle(this.#preferences.composerShape));
		if (this.#preferences.quiet) {
			this.#welcome?.stopIntro();
			this.#welcome = undefined;
		} else {
			this.#ensureWelcome();
			this.#welcome?.invalidate();
			if (wasQuiet && this.#started) this.playWelcomeIntro();
		}
		if (wasQuiet !== this.#preferences.quiet) this.#rebuildHeader();
		this.ui.requestRender();
	}

	/** Patch welcome data in place as version, session, and project discovery complete. */
	updateWelcome(update: ComposerWelcomeUpdate): void {
		if (this.#stopped) return;
		this.#applyWelcomeUpdate(update);
		if (this.#preferences.quiet) return;
		this.#ensureWelcome();
		const welcome = this.#welcome;
		if (!welcome) return;
		if (update.version !== undefined) welcome.setVersion(this.#version);
		this.ui.requestRender();
	}

	/** Replace optional header content around the stable welcome scene. */
	setHeaderExtras(before: readonly Component[], after: readonly Component[]): void {
		if (this.#stopped) return;
		this.#headerBefore = before;
		this.#headerAfter = after;
		this.#rebuildHeader();
		this.ui.requestRender();
	}

	/** Update the canonical editor reference after InteractiveMode remounts a custom editor. */
	setEditor(editor: CustomEditor): void {
		this.#editor = editor;
	}

	/**
	 * Mount the session-aware status component into the slot below the editor,
	 * retiring the startup status line; the caller installs the real top-border
	 * provider through its composer-shape sync.
	 */
	setStatusComponent<TSession extends StatusLineSession>(component: StatusLineComponent<TSession>): void {
		if (this.#startupStatus) component.adoptGitStatus(this.#startupStatus);
		this.#disposeStartupStatus();
		this.#statusHost.setComponent(component);
		this.editor.setTopBorderProvider(undefined);
		this.editor.composerFacts = component;
	}

	#disposeStartupStatus(): void {
		this.#startupStatus?.dispose();
		this.#startupStatus = undefined;
	}

	/** Mount or replace session-aware root children while preserving the header and status hosts. */
	setRuntimeChildren(children: readonly Component[], options: RuntimeChildrenOptions = {}): void {
		if (this.#stopped) return;
		this.#transientChrome = new Set(options.transient);
		this.#transientChromeFloor = undefined;
		this.#anchorAfterInlineRetirement = false;
		this.#nativeDock = options.nativeDock;
		this.#browseDock = new Set(options.browseDock ?? [this.editor]);
		this.ui.removeChild(this.#statusHost);
		if (this.#runtimeMounted) {
			for (const child of this.#runtimeChildren) this.ui.removeChild(child);
		} else {
			this.ui.removeChild(this.#bootstrapInputGap);
			this.ui.removeChild(this.editor);
			this.#runtimeMounted = true;
		}
		this.#runtimeChildren = children;
		for (const child of children) this.ui.addChild(child);
		this.ui.addChild(this.#statusHost);
		this.ui.requestRender();
	}

	/** Play or replay the welcome intro against the stable header render target. */
	playWelcomeIntro(): void {
		this.#welcome?.playIntro(() => this.ui.requestComponentRender(this.#header));
	}

	/** Transfer terminal ownership to InteractiveMode without stopping the composer. */
	transfer(): void {
		if (!this.#started || this.#stopped || this.#transferred) {
			throw new Error("Composer is not available for transfer");
		}
		this.#transferred = true;
	}

	/** Stop a composer that has not transferred terminal ownership. */
	stop(): void {
		if (!this.#started || this.#stopped || this.#transferred) return;
		this.#welcome?.stopIntro();
		this.#disposeStartupStatus();
		this.ui.stop();
		this.#stopped = true;
	}

	#applyWelcomeUpdate(update: ComposerWelcomeUpdate): void {
		if (update.version !== undefined) this.#version = update.version;
	}

	#ensureWelcome(): void {
		this.#welcome ??= new WelcomeComponent(this.#version);
	}

	#rebuildHeader(): void {
		this.#header.clear();
		for (const component of this.#headerBefore) this.#header.addChild(component);
		if (this.#welcome) {
			this.#header.addChild(new Spacer(1));
			this.#header.addChild(this.#welcome);
			this.#header.addChild(new Spacer(1));
		}
		for (const component of this.#headerAfter) this.#header.addChild(component);
	}

	#handleInterrupt(): void {
		const now = this.#now();
		if (now - this.#lastInterruptAt < DOUBLE_INTERRUPT_MS) {
			this.#requestExit(130);
			return;
		}
		this.editor.setText("");
		this.#lastInterruptAt = now;
	}

	#requestExit(code: number): void {
		// Remains live after transfer until InteractiveMode installs its configured handlers.
		if (this.#stopped) return;
		this.#welcome?.stopIntro();
		if (this.#started) {
			this.ui.stop();
		}
		this.#stopped = true;
		this.#exit(code);
	}
}
