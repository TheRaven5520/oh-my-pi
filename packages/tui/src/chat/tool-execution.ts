import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Box } from "../components/box";
import { SPINNER_ADVANCE_MS } from "../components/loader";
import { Image } from "../components/image";
import { Spacer } from "../components/spacer";
import { Text } from "../components/text";
import { getImageDimensions, ImageProtocol, imageFallback, TERMINAL } from "../terminal-capabilities";
import { type Component, Container, type TUI } from "../tui";
import { truncateToWidth } from "../utils";
import { compactOutputIndent, expandedToolRows } from "../render/utils";
import { getProjectDir, isRecord, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { Theme } from "../theme/theme";
import { ensureThemeSync, getThemeEpoch, theme } from "../theme/theme";
import {
	type FirstResultViewportRepaint,
	type NativeToolView,
	type RenderResultContextOptions,
	type ToolActivitySummary,
	type ToolRenderer,
	toolRenderers,
} from "../tools/index";
import {
	defaultToolActivityDetail,
	describeDefaultToolExecution,
	formatDefaultToolExecution,
} from "../tools/default-renderer";
import { INTENT_FIELD, type TspCardStatus, type TspPreview, type TspText, type TspTone } from "@oh-my-pi/pi-wire";
import { card, col, EMPTY_NODE, node, span, text, withHidden } from "../native/describe";
import {
	type DescribeContext,
	type NativeChild,
	type NativeNode,
	type NativeUiEvent,
	rootToggleExpanded,
} from "../native/node";
import { plainText } from "../native/spans";
import { diagnosticsSection, displayPath, toolHead } from "../tools/native-view";
import type { FileDiagnosticsResult } from "../tools/lsp";
import { NativeImageCache } from "../native/blobs";
import { Memo } from "../native/memo";
import { askReachedUser } from "../tools/ask";
import { type EditMode, type PerFileDiffPreview, renderStreamingFallback } from "../tools/edit";
import { taskCardAgentIds } from "../tools/task";
import { TODO_STRIKE_TOTAL_FRAMES, type TodoToolDetails } from "../tools/todo";
import { isNativeRendering } from "../native/state";
import { isWaitingPollDetails } from "../tools/wait";
import {
	DEFAULT_TERMINAL_PREVIEW_LINES,
	formatExpandHint,
	formatMoreItems,
	formatStatusIcon,
	replaceTabs,
	resolveImageOptions,
} from "../render/render-utils";
import type { XdevMountedState } from "../tools/xdev";
import { parseXdUrl } from "../tools/xd-url";
import { isFramedBlockComponent, markFramedBlockComponent, renderStatusLine, WidthAwareText } from "../render/index";
import { chatTranscriptDisplayPreferences } from "./display-preferences";
import { cachedPngConversion, convertImageToPngShared, imagePayloadKey } from "./image-loading";
import { sanitizeWithOptionalSixelPassthrough } from "../render/sixel";
import { renderDiff } from "../chrome/diff";
import { type AnimationFrame, trimBlankEdges } from "../chrome/transcript-container";
import { visibleWidth, wrapTextWithAnsi } from "../utils";

/** Resolves the canonical renderer key while retaining the provider's wire name in message history. */
export function toolRenderName(wireName: string, tool: AgentTool | undefined): string {
	return tool?.name ?? wireName;
}
type DisplaceableToolName = "wait" | "todo";

function isTodoToolDetails(details: unknown): details is TodoToolDetails {
	return (
		typeof details === "object" &&
		details !== null &&
		"phases" in details &&
		Array.isArray((details as { phases?: unknown }).phases)
	);
}

interface ToolImageBlock {
	data?: string;
	mimeType?: string;
}

function imageBlocksFromDetails(details: unknown): ToolImageBlock[] {
	if (!isRecord(details) || !Array.isArray(details.images)) return [];
	return details.images.filter(
		(image): image is ToolImageBlock =>
			isRecord(image) &&
			(image.data === undefined || typeof image.data === "string") &&
			(image.mimeType === undefined || typeof image.mimeType === "string"),
	);
}

function displaceableToolName(
	toolName: string,
	result: { details?: unknown; isError?: boolean },
	isPartial: boolean,
): DisplaceableToolName | undefined {
	if (result.isError === true) return undefined;
	if (toolName === "wait" && isWaitingPollDetails(result.details)) return "wait";
	if (toolName === "todo" && !isPartial && isTodoToolDetails(result.details)) return "todo";
	return undefined;
}

function isEditLikeToolName(toolName: string): boolean {
	return toolName === "edit" || toolName === "apply_patch";
}

/** Tools whose arguments stream a growing file body or diff into the card (edit, apply_patch, write). */
function streamsBody(toolName: string): boolean {
	return isEditLikeToolName(toolName) || toolName === "write";
}

function resolveEditModeForTool(toolName: string, tool: AgentTool | undefined): EditMode | undefined {
	if (toolName === "apply_patch") return "apply_patch";
	if (toolName !== "edit") return undefined;
	return (tool as { mode?: EditMode } | undefined)?.mode;
}

type ToolRendererStage = "call" | "result";

/** A renderer's preview as the fallback card's clamp (`tail` becomes a head clamp of the same size). */
function cardPreview(preview: NativeToolView["preview"]): TspPreview | undefined {
	if (preview === undefined) return { lines: DEFAULT_TERMINAL_PREVIEW_LINES };
	if (preview === "none") return undefined;
	if (preview !== "auto" && "tail" in preview) return { lines: preview.tail };
	return preview;
}

/** The describe hooks of a registry renderer or of a custom tool object. */
type ToolDescriber = Pick<ToolRenderer, "describeCall" | "describeResult" | "mergeCallAndResult">;

class SafeToolRendererComponent implements Component {
	#toolName: string;
	#stage: ToolRendererStage;
	#component: Component;
	#fallback: () => Component | undefined;
	#warned = false;
	readonly wantsKeyRelease: boolean | undefined;

	constructor(
		toolName: string,
		stage: ToolRendererStage,
		component: Component,
		fallback: () => Component | undefined,
	) {
		this.#toolName = toolName;
		this.#stage = stage;
		this.#component = component;
		this.#fallback = fallback;
		this.wantsKeyRelease = component.wantsKeyRelease;
		if (isFramedBlockComponent(component)) {
			markFramedBlockComponent(this);
		}
	}

	render(width: number): readonly string[] {
		try {
			return this.#component.render(width);
		} catch (err) {
			if (!this.#warned) {
				this.#warned = true;
				logger.warn("Tool renderer failed", { tool: this.#toolName, stage: this.#stage, error: String(err) });
			}
			return this.#fallback()?.render(width) ?? [];
		}
	}

	handleInput(data: string): void {
		const handleInput = this.#component.handleInput;
		if (handleInput === undefined) return;
		handleInput.call(this.#component, data);
	}

	invalidate(): void {
		const invalidate = this.#component.invalidate;
		if (invalidate === undefined) return;
		invalidate.call(this.#component);
	}

	setIgnoreTight(ignore: boolean): void {
		const setIgnoreTight = this.#component.setIgnoreTight;
		if (setIgnoreTight === undefined) return;
		setIgnoreTight.call(this.#component, ignore);
	}

	dispose(): void {
		const dispose = this.#component.dispose;
		if (dispose === undefined) return;
		dispose.call(this.#component);
	}
}

/** Minimal TUI surface ToolExecutionComponent uses to schedule repaints and share image budget. */
export interface ToolExecutionUi {
	requestRender(): void;
	requestComponentRender(component: Component): void;
	resetDisplay(): void;
	imageBudget?: TUI["imageBudget"];
}

export interface ToolExecutionOptions {
	showImages?: boolean; // default: true (only used if terminal supports images)
	/** Allow the name-keyed renderer registry only when the active tool is the built-in implementation. */
	useBuiltInRenderer?: boolean;
}

export interface ToolExecutionHandle extends Component {
	updateArgs(args: unknown, toolCallId?: string): void;
	updateStreamPreview?(update: unknown): void;
	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: unknown;
			isError?: boolean;
		},
		isPartial?: boolean,
		toolCallId?: string,
	): void;
	setArgsComplete(toolCallId?: string): void;
	setExecutionStarted(toolCallId?: string): void;
	setExpanded(expanded: boolean): void;
	setToolActivityVisible(visible: boolean): void;
	/** Mark the call parked: it returned, but stays tracked for async job frames. */
	parkAsBackground(): void;
	/** Seal the block as final history and stop its animations. */
	seal(): void;
}

/** Card tone per status when the renderer doesn't choose one; settled cards stay neutral. */
const NATIVE_STATUS_TONE: Record<TspCardStatus, TspTone | undefined> = {
	pending: "pending",
	running: "pending",
	done: undefined,
	error: "error",
	cancelled: "info",
};

/** Phase-locked spinner glyph index shared by every live tool block so parallel
 * spinners advance in lockstep instead of each tracking its own start time. */
export function sharedSpinnerFrame(frameCount: number, now: number = performance.now()): number {
	return frameCount > 0 ? Math.floor(now / SPINNER_ADVANCE_MS) % frameCount : 0;
}

/** Live tool blocks currently driving a spinner. A single shared ticker (below)
 * advances and repaints every registered block per glyph step, so N concurrent
 * live/streaming blocks — e.g. parallel `task` subagents — cost one 80ms timer
 * and one coalesced render frame per tick instead of N unsynchronized timers
 * each independently waking the render scheduler (issue #8731). */
const liveSpinnerBlocks = new Set<ToolExecutionComponent>();
let sharedSpinnerTimer: NodeJS.Timeout | undefined;

/** Arm the shared spinner ticker if it is not already running. */
function ensureSharedSpinnerTicker(): void {
	if (sharedSpinnerTimer || isNativeRendering()) return;
	sharedSpinnerTimer = setInterval(() => {
		// A native surface opened while blocks were live: the terminal clocks
		// their spinners, so the repaint ticker has nothing left to do.
		if (isNativeRendering()) {
			stopSharedSpinnerTicker();
			return;
		}
		const frame = sharedSpinnerFrame(theme.spinnerFrames.length);
		// Removing the current block mid-iteration is safe on a Set.
		for (const block of liveSpinnerBlocks) block.tickSpinner(frame);
	}, SPINNER_ADVANCE_MS);
}

/** Register a live block with the shared ticker, starting it on first use. */
function registerSpinnerBlock(block: ToolExecutionComponent): void {
	liveSpinnerBlocks.add(block);
	ensureSharedSpinnerTicker();
}

/** Drop a block; stop the ticker once no live block remains. */
function unregisterSpinnerBlock(block: ToolExecutionComponent): void {
	if (!liveSpinnerBlocks.delete(block)) return;
	if (liveSpinnerBlocks.size === 0 && sharedSpinnerTimer) {
		clearInterval(sharedSpinnerTimer);
		sharedSpinnerTimer = undefined;
	}
}

/** Stop the shared spinner ticker and drop every registered live block.
 *  Called on interactive-mode teardown so a stray live block cannot keep the
 *  process-wide 80ms interval alive past shutdown (lingering event-loop
 *  handles pin the process; cf. `postmortem.quit`). Test files that assert on
 *  ticker arming also use this to start from a clean slate. */
export function stopSharedSpinnerTicker(): void {
	liveSpinnerBlocks.clear();
	if (sharedSpinnerTimer) {
		clearInterval(sharedSpinnerTimer);
		sharedSpinnerTimer = undefined;
	}
}

// Stable per-instance counter so each tool execution's inline images get a
// graphics id that survives child re-creation (the image budget keys off it).
let toolExecutionInstanceSeq = 0;

/** Non-blank result output lines behind a collapsed card's summary. */
interface OutputSummary {
	count: number;
	/** First {@link COMPACT_PREVIEW_ROWS} non-blank lines. */
	head: readonly string[];
	/** Last {@link COMPACT_PREVIEW_ROWS} non-blank lines. */
	tail: readonly string[];
}

/** Rows a collapsed card's head may wrap a long command or code target onto. */
const COMPACT_HEAD_ROWS = 3;
/** Output rows a collapsed card previews, the truncation marker included. */
const COMPACT_PREVIEW_ROWS = 3;
/** Head continuation column when the target's own column leaves too little room. */
const COMPACT_FALLBACK_INDENT = 4;
/** Below this many target columns a wrapped target reads worse than a cut one. */
const COMPACT_MIN_WRAP_WIDTH = 12;
/**
 * Columns kept free at the end of the first head row while `/time` labels
 * show: a same-day `12:04 PM · 1m 5s` label plus the stamp's gap and edge.
 */
const COMPACT_STAMP_RESERVE = 22;

/** First `limit` non-blank lines of `text`, each cut to `maxUnits` code units, without splitting all of it. */
function leadingLines(text: string, limit: number, maxUnits: number): string[] {
	const lines: string[] = [];
	let start = 0;
	while (start < text.length && lines.length < limit) {
		let end = text.indexOf("\n", start);
		if (end === -1) end = text.length;
		const line = replaceTabs(plainText(text.slice(start, Math.min(end, start + maxUnits)))).trimEnd();
		if (line.trim()) lines.push(line);
		start = end + 1;
	}
	return lines;
}

/**
 * Collapsed head rows: `prefix` + target on the first row, wrapping targets
 * continued on rows aligned under the target, `suffix` (meta, elapsed)
 * closing the last row. A target cut short ends in an ellipsis. `reserve`
 * columns stay free at the end of the first row for the transcript stamp.
 */
function compactHeadRows(
	prefix: string,
	lines: readonly string[],
	suffix: string,
	width: number,
	maxRows: number,
	reserve: number,
): string[] {
	const prefixWidth = visibleWidth(prefix);
	const indent = width - prefixWidth >= COMPACT_MIN_WRAP_WIDTH * 2 ? prefixWidth : COMPACT_FALLBACK_INDENT;
	const continuation = " ".repeat(indent);
	const contWidth = width - indent;
	const firstReserve = width - prefixWidth - reserve >= COMPACT_MIN_WRAP_WIDTH ? reserve : 0;
	const firstWidth = width - prefixWidth - firstReserve;
	const contents: string[] = [];
	let overflow = false;
	if (maxRows <= 1 || lines.length === 0 || contWidth < COMPACT_MIN_WRAP_WIDTH) {
		contents.push(lines[0] ?? "");
		overflow = lines.length > 1;
	} else {
		// Pad the first logical line so one uniform wrap width leaves the first
		// row exactly the room the prefix and the stamp reserve do not take.
		const pad = " ".repeat(Math.max(0, prefixWidth + firstReserve - indent));
		outer: for (let index = 0; index < lines.length; index++) {
			const wrapped = wrapTextWithAnsi(index === 0 ? `${pad}${lines[index]}` : lines[index]!, contWidth);
			for (let row = 0; row < wrapped.length; row++) {
				if (contents.length === maxRows) {
					overflow = true;
					break outer;
				}
				let piece = wrapped[row]!;
				if (index === 0 && row === 0) piece = piece.startsWith(pad) ? piece.slice(pad.length) : piece.trimStart();
				contents.push(piece.trimEnd());
			}
		}
	}
	const suffixWidth = visibleWidth(suffix);
	const last = contents.length - 1;
	return contents.map((content, index) => {
		const lead = index === 0 ? prefix : continuation;
		if (index !== last) return truncateToWidth(`${lead}${content}`, width);
		const room = Math.max(0, (index === 0 ? firstWidth : contWidth) - suffixWidth);
		return truncateToWidth(`${lead}${truncateToWidth(overflow ? `${content}…` : content, room)}${suffix}`, width);
	});
}

/**
 * Output preview rows, at most `maxRows`: whole when it fits, otherwise the
 * first (or, following a live tail, the last) lines with a count of the rest.
 */
function compactPreviewRows(
	lines: readonly string[],
	count: number,
	fromTail: boolean,
	maxRows: number,
	width: number,
	color: "error" | "toolOutput",
): string[] {
	if (maxRows <= 0 || count === 0) return [];
	const indent = compactOutputIndent(theme);
	const style = (line: string) => theme.fg(color, replaceTabs(line).trimEnd());
	const rows: string[] = [];
	if (count <= maxRows) {
		for (const line of lines.slice(0, count)) rows.push(style(line));
	} else if (maxRows === 1) {
		const marker = theme.fg("dim", ` ${formatMoreItems(count - 1, "line")}`);
		const room = Math.max(0, width - indent.width - visibleWidth(marker));
		rows.push(`${truncateToWidth(style(fromTail ? lines.at(-1)! : lines[0]!), room)}${marker}`);
	} else {
		const shown = maxRows - 1;
		const hidden = count - shown;
		const hint = formatExpandHint(theme);
		const marker = theme.fg(
			"dim",
			fromTail ? `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}` : formatMoreItems(hidden, "line"),
		);
		const markerRow = hint ? `${marker} ${hint}` : marker;
		if (fromTail) {
			rows.push(markerRow);
			for (const line of lines.slice(lines.length - shown)) rows.push(style(line));
		} else {
			for (const line of lines.slice(0, shown)) rows.push(style(line));
			rows.push(markerRow);
		}
	}
	return rows.map((row, index) => truncateToWidth(`${index === 0 ? indent.lead : indent.continuation}${row}`, width));
}

/**
 * Component that renders a tool call with its result (updateable)
 */
export class ToolExecutionComponent extends Container {
	#contentBox: Box; // Used for custom tools and bash visual truncation
	#contentText: WidthAwareText; // Generic fallback (no custom/built-in renderer)
	// Which container the constructor mounted: bespoke/built-in renderers use
	// #contentBox, everything else the generic #contentText fallback.
	#usesContentBox = false;
	#multiFileBoxes: (Box | Spacer)[] = []; // Extra boxes for multi-file edit results
	#imageComponents: Image[] = [];
	#imageSpacers: Spacer[] = [];
	readonly #instanceId = ++toolExecutionInstanceSeq;
	#toolName: string;
	#toolLabel: string;
	#args: unknown;
	#expanded = false;
	#individuallyExpanded = false;
	/** Transcript-wide expansion and visibility as requested, before the ask exception. */
	#transcriptExpanded = false;
	#activityRequested = true;
	#hadExpandableContent = false;
	#allocation = Number.POSITIVE_INFINITY;
	#presentationFrame: AnimationFrame = { tick: 0, now: 0 };
	#toolActivityVisible = true;
	#showImages: boolean;
	#isPartial = true;
	// A background task whose call already returned; later async job frames are
	// partial updates, but the block is ready to retire as history.
	#parkedBackground = false;
	#resultVersion = 0;
	// Post-finalize mutation counter (see FinalizableBlock.getTranscriptBlockVersion):
	// a tool block can keep changing after isTranscriptBlockFinalized() first
	// returns true — an async task's terminal result settlement, seal(), or an
	// expansion toggle — and the transcript's width-epoch resolution and
	// committed-render bypass must observe those mutations.
	#blockVersion = 0;
	#lastDisplayKey: string | undefined;
	// Bumped whenever a render input that #rebuildDisplay consumes but the memo
	// key cannot cheaply hash changes: streamed call args, native edit-diff
	// previews, and Kitty PNG conversions. Folded into the dirty key so those
	// updates are not swallowed by the memo (see #updateDisplay).
	#displayInputVersion = 0;
	// Set once #rebuildDisplay has populated the display. Replaces a
	// #contentBox.children.length probe so the memo fast-path also covers the
	// #contentText fallback path (which leaves #contentBox empty).
	#displayBuilt = false;
	// Number of Image children the last rebuild emitted. Only when this is > 0 does
	// the memo key fold in viewport-dependent image sizing (resolveImageOptions),
	// so a terminal resize re-shapes image-bearing results to rescale them without
	// forcing the common image-free result to re-shape on every resize tick.
	#renderedImageCount = 0;
	// `stateBgKey|themeEpoch` of the tint last handed to #contentText. Re-tinting
	// drops its wrap cache, so a rebuild whose tint is unchanged skips it and the
	// inner Text re-wraps only when the reformatted card text actually differs.
	#contentTextBgKey: string | undefined;
	// Memoized #getTextOutput(), keyed by every input it reads: the result
	// (versioned by #resultVersion), #showImages, and the image protocol.
	#textOutput = "";
	#textOutputKey: string | undefined;
	// Collapsed card rows, memoized under every input they read (#compactKey),
	// so a collapsed block never renders its child tree on an unchanged frame.
	#compactRows: readonly string[] = [];
	#compactKey: string | undefined;
	// First non-blank row of the custom call renderer's output, kept per child
	// render array: spinner ticks rebuild the card without changing it.
	#customHeaderSource: readonly string[] | undefined;
	#customHeaderRow: string | undefined;
	// Non-blank output lines behind the collapsed summary, recounted only when
	// the memoized #getTextOutput() string or the result details the renderer's
	// visibleOutput() reads change (a running block's spinner re-keys the card
	// every tick without new output).
	#outputSummarySource: string | undefined;
	#outputSummaryDetails: unknown;
	#outputSummaryPartial: boolean | undefined;
	#outputSummary: OutputSummary = { count: 0, head: [], tail: [] };
	#tool?: AgentTool;
	#renderer?: ToolRenderer;
	#ui: ToolExecutionUi;
	#result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError?: boolean;
		details?: unknown;
	};
	// Edit preview state
	#editMode?: EditMode;
	#editDiffPreview?: PerFileDiffPreview[];
	#previewReady?: PromiseWithResolvers<void>;
	// Payload keys whose Kitty PNG conversion is already awaited; the converted
	// images themselves live in the process-wide cache behind
	// `convertImageToPngShared`, so rebuilt components reuse them.
	#kittyConversionsAwaited = new Set<string>();
	// Conversions this component displays, held so a later re-render still finds
	// them after the bounded shared cache evicts them.
	#kittyConverted = new Map<string, ImageContent>();
	// Spinner animation for partial task results
	#spinnerFrame?: number;
	#spinnerActive = false;
	// Todo write completion strikethrough reveal animation
	#todoStrikeInterval?: NodeJS.Timeout;
	// Track if args are still being streamed (for edit/write spinner)
	#argsComplete = false;
	#executionStarted = false;
	// Sealed once the tool reaches a terminal state (result delivered, or the
	// turn abandoned it without one). Until then the block remains active so a
	// late result can update its streaming preview.
	#sealed = false;
	// Tool result snapshots that may be superseded by a later same-tool call
	// while still in the mutable viewport. `wait` uses this for repeated all-running polls; `todo` uses
	// it for per-turn state snapshots so only the latest list remains visible.
	#displaceableByToolName: DisplaceableToolName | undefined;
	// Execution start on the presentation clock (performance.now domain, the
	// same domain as AnimationFrame.now supplied by the transcript allocator).
	#executionStartedAtNow: number | undefined;
	// When the call settled (final result or seal), same clock; freezes the native elapsed timer.
	#executionEndedAtNow: number | undefined;
	readonly #toolCallId: string | undefined;
	readonly #native = new Memo();
	// The card as `claude` shows it, for the hidden state's running-tool line.
	readonly #nativeShown = new Memo();
	// LSP diagnostics that arrived after the result (native only), shown in the frame.
	#lateDiagnostics: readonly FileDiagnosticsResult[] | undefined;
	readonly #nativeImages = new NativeImageCache();
	// Wall clock captured whenever a task card is rebuilt.
	#taskRenderNowMs = Date.now();
	// Set on each `render()` when the last painted pending shape must be
	// replayed wholesale when the first result arrives. Reset gates key off
	// these so a topology-changing update that lands before the shape reaches
	// the terminal never triggers an unnecessary full-viewport replay.
	#firstResultViewportRepaintShapePainted = false;
	#partialResultShapePainted = false;
	#renderState: {
		spinnerFrame?: number;
		expanded: boolean;
		isPartial: boolean;
		argsComplete?: boolean;
		executionStarted?: boolean;
		renderContext?: Record<string, unknown>;
	} = {
		expanded: false,
		isPartial: true,
		argsComplete: false,
		executionStarted: false,
	};

	constructor(
		toolName: string,
		args: unknown,
		options: ToolExecutionOptions = {},
		tool: AgentTool | undefined,
		ui: ToolExecutionUi,
		_cwd: string = getProjectDir(),
		toolCallId?: string,
	) {
		super();
		ensureThemeSync();
		this.#toolCallId = toolCallId;
		this.#toolName = toolName;
		this.#toolLabel = tool?.label ?? toolName;
		this.#renderer = options.useBuiltInRenderer === false ? undefined : toolRenderers[toolName];
		this.#showImages = options.showImages ?? true;
		this.#tool = tool;
		this.#ui = ui;
		this.#args = args;
		this.#expanded = this.#isConversation();
		this.#editMode = resolveEditModeForTool(toolName, tool);
		if (this.#editMode) this.#previewReady = Promise.withResolvers<void>();

		// Always create both - contentBox for custom tools/bash/tools with renderers, contentText for other built-ins.
		// paddingY is 1 so background-tinted blocks (custom/extension tools and the
		// generic fallback) get top/bottom breathing room. TranscriptContainer
		// strips PLAIN-blank edges, so framed/minimal blocks (no bg set) drop these
		// lines and keep their tight spacing — only tinted lines survive.
		this.#contentBox = new Box(0, 1);
		this.#contentText = new WidthAwareText(contentWidth => this.#renderDefaultCard(contentWidth), 0, 1);

		// Use Box for custom tools or built-in tools with rich renderers.
		const hasCustomRenderer = !!(tool?.renderCall || tool?.renderResult);
		this.#usesContentBox = hasCustomRenderer || this.#renderer !== undefined;
		if (this.#usesContentBox) {
			this.addChild(this.#contentBox);
		} else {
			this.addChild(this.#contentText);
		}
		// Tool blocks are visually distinct cards (background-tinted or framed),
		// so keep their horizontal padding even when the user enables tight layout.
		this.setIgnoreTight(true);

		this.#updateSpinnerAnimation();
		this.#updateDisplay();
	}

	updateArgs(args: unknown, _toolCallId?: string): void {
		// Reference-equality short-circuit before any further work. Callers
		// always allocate a new arg object on each streamed delta (see
		// event-controller.ts and ui-helpers.ts), so a same-reference assignment
		// signals "nothing meaningful changed" and the renderer can skip.
		if (args === this.#args) return;
		this.#args = args;
		this.#displayInputVersion++;
		this.#updateSpinnerAnimation();
		this.#updateDisplay();
	}

	/**
	 * Signal that args are complete (tool is about to execute).
	 * This triggers an immediate final diff computation for edit-like tools.
	 */
	setArgsComplete(_toolCallId?: string): void {
		const alreadyComplete = this.#argsComplete;
		this.#argsComplete = true;
		this.#updateSpinnerAnimation();
		if (alreadyComplete) return;
		this.#displayInputVersion++;
		this.#updateDisplay();
	}

	/**
	 * Signal that this specific call has begun executing (`tool_execution_start`).
	 * Distinct from {@link setArgsComplete}: exclusive writes are marked complete
	 * at `message_end` but stay queued until this fires for that call.
	 */
	setExecutionStarted(_toolCallId?: string): void {
		if (this.#executionStarted) return;
		this.#executionStarted = true;
		this.#executionStartedAtNow = performance.now();
		this.#argsComplete = true;
		this.#updateSpinnerAnimation();
		this.#displayInputVersion++;
		this.#updateDisplay();
	}

	/**
	 * Resolve once the final (`streaming: false`) preview batch lands or the
	 * result settles. Callers without a live batch source (gallery snapshots)
	 * pass a budget so a component that will never receive a batch cannot
	 * hang them; live approval gates omit it and wait indefinitely.
	 */
	async whenPreviewSettled(timeoutMs?: number): Promise<void> {
		if (this.#previewReady === undefined) return;
		if (timeoutMs === undefined) {
			await this.#previewReady.promise;
			return;
		}
		await Promise.race([this.#previewReady.promise, Bun.sleep(timeoutMs)]);
	}

	updateStreamPreview(update: unknown): void {
		if (
			this.#previewDiffSettled() ||
			update === null ||
			typeof update !== "object" ||
			!("files" in update) ||
			!Array.isArray(update.files)
		) {
			return;
		}
		if ("streaming" in update && update.streaming === false) this.#previewReady?.resolve();
		if (update.files.length === 0) return;
		const rawFiles: unknown[] = update.files;
		const files = rawFiles.filter(
			(
				file,
			): file is {
				path: string;
				diff?: string | null;
				firstChangedLine?: number | null;
				error?: string | null;
			} => file !== null && typeof file === "object" && "path" in file && typeof file.path === "string",
		);
		if (files.length === 0) return;
		this.#editDiffPreview = files.map(file => ({
			path: file.path,
			diff: file.diff ?? undefined,
			firstChangedLine: file.firstChangedLine ?? undefined,
			error: file.error ?? undefined,
		}));
		this.#displayInputVersion++;
		this.#updateDisplay();
		this.#ui.requestRender();
	}

	/**
	 * True once a terminal result makes the streaming preview moot: renderResult
	 * prefers `details.diff` and renders errors from the result text, consulting
	 * the computed preview only for a non-error result that carries no details.
	 */
	#previewDiffSettled(): boolean {
		const result = this.#result;
		return result !== undefined && !this.#isPartial && (result.isError === true || result.details != null);
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: unknown;
			isError?: boolean;
		},
		isPartial = false,
		_toolCallId?: string,
	): void {
		const hadNoResult = this.#result === undefined;
		const wasPartialResult = this.#result !== undefined && this.#isPartial;
		const firstResultRepaintShapePainted = this.#firstResultViewportRepaintShapePainted;
		const partialResultPainted = this.#partialResultShapePainted;
		this.#firstResultViewportRepaintShapePainted = false;
		this.#partialResultShapePainted = false;
		const wasConversation = this.#isConversation();
		this.#result = result;
		// A rejected ask (e.g. malformed arguments) never reached the user: it
		// falls back to the transcript's normal tool display.
		if (wasConversation && !this.#isConversation()) {
			this.#toolActivityVisible = this.#activityRequested;
			if (!this.#individuallyExpanded) this.#expanded = this.#transcriptExpanded;
		}
		this.#resultVersion++;
		this.#blockVersion++;
		this.#isPartial = isPartial;
		this.#displaceableByToolName = displaceableToolName(this.#toolName, result, isPartial);
		// When tool is complete, ensure args are marked complete so spinner stops
		if (!isPartial) {
			this.#argsComplete = true;
			this.#previewReady?.resolve();
			this.#executionEndedAtNow ??= performance.now();
		}
		this.#updateSpinnerAnimation();
		this.#updateTodoStrikeAnimation();
		this.#updateDisplay();
		this.#resetDisplayForResultTopologyChange(
			hadNoResult && firstResultRepaintShapePainted,
			wasPartialResult && partialResultPainted,
			isPartial,
		);
	}

	/**
	 * Get all image blocks from result content and details.
	 * Some tools (like generate_image) store images in details to avoid bloating
	 * model context. Xdev-dispatched tools preserve those details under
	 * details.xdev.inner.
	 */
	#getAllImageBlocks(): ToolImageBlock[] {
		if (!this.#result) return [];
		const contentImages = this.#result.content.filter(block => block.type === "image");
		const details = this.#result.details;
		const detailImages = imageBlocksFromDetails(details);
		const xdevImages = isRecord(details) && isRecord(details.xdev) ? imageBlocksFromDetails(details.xdev.inner) : [];
		return [...contentImages, ...detailImages, ...xdevImages];
	}

	/**
	 * Convert non-PNG images to PNG for Kitty graphics protocol.
	 * Kitty requires PNG format (f=100), so JPEG/GIF/WebP won't display.
	 */
	#maybeConvertImagesForKitty(): void {
		// Only needed for Kitty protocol
		if (TERMINAL.imageProtocol !== ImageProtocol.Kitty) return;
		if (!this.#result) return;

		for (const img of this.#getAllImageBlocks()) {
			if (!img.data || !img.mimeType) continue;
			// Skip if already PNG or already converted anywhere in this process
			if (img.mimeType === "image/png") continue;
			const image: ImageContent = { type: "image", data: img.data, mimeType: img.mimeType };
			const key = imagePayloadKey(image);
			if (this.#kittyConverted.has(key)) continue;
			const cached = cachedPngConversion(image);
			if (cached) {
				this.#kittyConverted.set(key, cached);
				continue;
			}
			if (this.#kittyConversionsAwaited.has(key)) continue;
			this.#kittyConversionsAwaited.add(key);

			// Convert async - catch errors from processing
			convertImageToPngShared(image)
				.then(converted => {
					this.#kittyConverted.set(key, converted);
					this.#kittyConversionsAwaited.delete(key);
					this.#displayInputVersion++;
					this.#updateDisplay();
					this.#ui.requestRender();
				})
				.catch(() => {
					// Failed images stay omitted, but no longer hold history open.
					this.#kittyConversionsAwaited.delete(key);
					this.#ui.requestRender();
				});
		}
	}

	/**
	 * Start or stop spinner animation for live states that visibly tick.
	 */
	#updateSpinnerAnimation(): void {
		// Live partial tool blocks stay repaintable until a terminal result seals
		// them. Todo snapshots and detached background tool progress are deliberate
		// static exceptions because their rows can be superseded or committed to
		// scrollback while later updates continue elsewhere.
		const isStreamingArgs = !this.#argsComplete && streamsBody(this.#toolName);
		const isBackgroundAsyncRunning =
			(this.#result?.details as { async?: { state?: string } } | undefined)?.async?.state === "running";
		const renderer = this.#renderer;
		const pendingAnimation = renderer?.animatedPendingPreview;
		const partialAnimation = renderer?.animatedPartialResult;
		const pendingCallConsumesSpinner =
			this.#result === undefined &&
			(renderer === undefined
				? // Only the generic #formatToolExecution fallback consumes the frame;
					// a custom renderCall/renderResult pair routes through the custom
					// branch whose pending label is a static tool-name Text.
					!this.#tool?.renderCall && !this.#tool?.renderResult
				: typeof pendingAnimation === "function"
					? pendingAnimation(this.#args)
					: pendingAnimation === true);
		const partialResultConsumesSpinner =
			this.#result !== undefined &&
			(renderer === undefined
				? !this.#tool?.renderCall && !this.#tool?.renderResult
				: typeof partialAnimation === "function"
					? partialAnimation(this.#args)
					: partialAnimation === true);
		const isLivePartialTool =
			this.#isPartial &&
			this.#toolName !== "todo" &&
			!isBackgroundAsyncRunning &&
			(pendingCallConsumesSpinner || partialResultConsumesSpinner);
		// TSP terminals clock spinners themselves; the frame counter is ANSI-only.
		const needsSpinner =
			!isNativeRendering() && (isStreamingArgs || isLivePartialTool || this.#displaceableByToolName === "wait");
		if (needsSpinner && !this.#spinnerActive) {
			const frameCount = theme.spinnerFrames.length;
			const frame = sharedSpinnerFrame(frameCount);
			this.#spinnerFrame = frame;
			this.#renderState.spinnerFrame = frame;
			this.#spinnerActive = true;
			registerSpinnerBlock(this);
		} else if (!needsSpinner && this.#spinnerActive) {
			this.#spinnerActive = false;
			unregisterSpinnerBlock(this);
			// Clear the last drawn frame so a non-live renderCall (e.g. a write whose
			// args just completed) stops showing a frozen spinner glyph. Skip when a
			// todo strike owns the frame — it sets its own value right after this.
			if (!this.#todoStrikeInterval) {
				this.#spinnerFrame = undefined;
				this.#renderState.spinnerFrame = undefined;
			}
		}
	}

	/**
	 * Advance to the shared spinner glyph and repaint just this block. Driven by
	 * the single shared spinner ticker (see `registerSpinnerBlock`); the tick is
	 * component-scoped so the TUI reuses every other root subtree (issue #4377).
	 */
	tickSpinner(frame: number): void {
		this.#spinnerFrame = frame;
		this.#renderState.spinnerFrame = frame;
		// A hidden block renders no rows: keep its glyph in phase, but a frame
		// for it would repaint nothing.
		if (this.#toolActivityVisible && this.#allocation > 0) this.#ui.requestComponentRender(this);
	}

	#updateTodoStrikeAnimation(): void {
		// TSP terminals draw the completion strike from the `del` token; no repaint ticks.
		if (this.#toolName !== "todo" || this.#isPartial || this.#result?.isError || isNativeRendering()) {
			this.#stopTodoStrikeAnimation();
			return;
		}
		const completedTasks = (this.#result?.details as { completedTasks?: unknown[] } | undefined)?.completedTasks;
		if (!completedTasks || completedTasks.length === 0) {
			this.#stopTodoStrikeAnimation();
			return;
		}
		if (this.#todoStrikeInterval) return;

		this.#spinnerFrame = 0;
		this.#renderState.spinnerFrame = 0;
		this.#todoStrikeInterval = setInterval(() => {
			const nextFrame = (this.#spinnerFrame ?? 0) + 1;
			if (nextFrame > TODO_STRIKE_TOTAL_FRAMES) {
				this.#stopTodoStrikeAnimation();
			} else {
				this.#spinnerFrame = nextFrame;
				this.#renderState.spinnerFrame = nextFrame;
			}
			// Component-scoped: strike animation only mutates this tool block's
			// glyph, so the TUI reuses every other root subtree (issue #4377).
			this.#ui.requestComponentRender(this);
		}, 65);
	}

	#stopTodoStrikeAnimation(): void {
		if (this.#todoStrikeInterval) {
			clearInterval(this.#todoStrikeInterval);
			this.#todoStrikeInterval = undefined;
		}
		if (!this.#spinnerActive) {
			this.#spinnerFrame = undefined;
			this.#renderState.spinnerFrame = undefined;
		}
	}

	/**
	 * Whether this block is ready to retire as immutable history. Partial
	 * results, including detached background tasks, remain active and mutable
	 * until they settle. Hidden blocks render no rows and cannot gate history.
	 */
	isTranscriptBlockFinalized(): boolean {
		if (!this.#toolActivityVisible) return true;
		// Retiring before PNG conversion settles freezes the image-free rows in
		// native scrollback; an ordinary repaint cannot replace those rows.
		if (this.#showImages && this.#kittyConversionsAwaited.size > 0) return false;
		if (this.#sealed) return true;
		if (this.#result === undefined) return false;
		// A parked background task's call already returned; job frames that land
		// while it is still live keep updating it, but it must not gate history.
		if (this.#parkedBackground) return true;
		return !this.#isPartial;
	}

	/**
	 * Subagent ids visible on this card for click-to-focus hit-testing. Empty
	 * unless this is a task card whose details already name spawned agents.
	 * Callers intersect with the live registry, which decides focusability.
	 */
	getClickFocusAgentIds(): string[] {
		if (this.#toolName !== "task") return [];
		return taskCardAgentIds(this.#result?.details);
	}

	/** Stable target id for ANSI click-to-expand; task cards expose agent ids separately. */
	getClickToolId(): string | undefined {
		return this.#hadExpandableContent ? `tool:${this.#instanceId}` : undefined;
	}

	toggleClickExpansion(): boolean {
		if (!this.#hadExpandableContent) return false;
		this.setExpanded(!this.#expanded, true);
		return true;
	}

	prioritizeTranscriptAllocation(): boolean {
		return this.#individuallyExpanded || (this.#toolName === "wait" && this.#isRunning());
	}

	getTranscriptBlockVersion(): number {
		return this.#blockVersion;
	}
	/** Mark the call parked: it returned, but stays tracked for async job frames. */
	parkAsBackground(): void {
		this.#parkedBackground = true;
	}

	/**
	 * Mark the tool terminal even though no result arrived (the turn aborted or
	 * abandoned it) and stop animating so the container can retire it.
	 */
	seal(): void {
		if (this.#sealed) return;
		this.#sealed = true;
		this.#blockVersion++;
		this.#displaceableByToolName = undefined;
		this.#executionEndedAtNow ??= performance.now();
		this.stopAnimation();
		this.#updateDisplay();
		this.#ui.requestRender();
	}

	/**
	 * Whether this block is a supersedable result snapshot that has not been
	 * sealed. Displacement is best-effort: the snapshot finalizes like any other
	 * block, so under capacity pressure it may retire to native scrollback
	 * first — then the follow-up call appends a fresh snapshot instead of
	 * removing this one (see {@link TranscriptContainer.canRemoveBlock}).
	 */
	isDisplaceableBlock(): boolean {
		return this.#displaceableByToolName !== undefined && !this.#sealed;
	}

	canBeDisplacedBy(nextToolName: string | undefined): boolean {
		return (
			this.#displaceableByToolName !== undefined && this.#displaceableByToolName === nextToolName && !this.#sealed
		);
	}

	/**
	 * A live block torn down through the generic Container path (transcript
	 * clear, session switch mid-run) must not leak its shared-ticker
	 * registration: the dead component would keep the process-wide 80ms
	 * interval alive and keep being repainted.
	 */
	override dispose(): void {
		this.stopAnimation();
		super.dispose();
	}

	/**
	 * Stop spinner animation and cleanup resources.
	 */
	stopAnimation(): void {
		if (this.#spinnerActive) {
			this.#spinnerActive = false;
			unregisterSpinnerBlock(this);
			this.#spinnerFrame = undefined;
			this.#renderState.spinnerFrame = undefined;
		}
		this.#stopTodoStrikeAnimation();
		this.#previewReady?.resolve();
	}

	setExpanded(expanded: boolean, individual = false): void {
		if (!individual) this.#transcriptExpanded = expanded;
		// Questions and answers are conversation: transcript-wide collapse leaves
		// them open; only the user's own click folds one.
		if (this.#isConversation() && !individual) expanded = true;
		const individuallyExpanded = expanded && individual;
		if (this.#expanded !== expanded || this.#individuallyExpanded !== individuallyExpanded) this.#blockVersion++;
		this.#expanded = expanded;
		this.#individuallyExpanded = individuallyExpanded;
		this.#updateDisplay();
	}

	/** Mirrors the card collapsed or expanded in the terminal, so `Ctrl+O` and native toggles share one state. */
	handleNativeEvent(event: NativeUiEvent): void {
		const expanded = rootToggleExpanded(event);
		if (expanded !== undefined) this.setExpanded(expanded);
	}

	/** The file paths this call targets (edit/write/apply_patch args), display-relative. */
	#targetPaths(): string[] {
		const args = this.#args;
		if (!isRecord(args)) return [];
		const out: string[] = [];
		const add = (value: unknown) => {
			if (typeof value === "string" && value) out.push(displayPath(value));
		};
		add(args.path);
		add(args.file_path);
		for (const key of ["edits", "files"] as const) {
			const list = args[key];
			if (Array.isArray(list)) for (const entry of list) if (isRecord(entry)) add(entry.path);
		}
		return out;
	}

	/** Whether this call targets `filePath` (the late-diagnostics router matches with it). */
	matchesPath(filePath: string): boolean {
		const wanted = displayPath(filePath);
		return this.#targetPaths().includes(wanted);
	}

	/**
	 * Attaches LSP diagnostics that arrived after the result into this call's
	 * frame (§7.3: a diagnostics section plus a count chip in the head). Native
	 * rendering only; returns false when nothing matched, so the caller shows
	 * its standalone notice instead.
	 */
	attachLateDiagnostics(files: readonly (FileDiagnosticsResult & { readonly path: string })[]): boolean {
		if (!isNativeRendering()) return false;
		const mine = files.filter(file => this.matchesPath(file.path));
		if (mine.length === 0) return false;
		this.#lateDiagnostics = mine;
		this.#blockVersion++;
		this.#displayInputVersion++;
		this.invalidate();
		return true;
	}

	/**
	 * The tool card: `card` role `omp.tool.<name>` with the renderer's
	 * {@link NativeToolView} (head spans, body nodes), a status chip, an
	 * `elapsed` timer in the head and terminal-local collapse clamped to the
	 * view's preview. Renderers without describe hooks (and extension tools
	 * with only render hooks) get the generic card. Hidden tool activity stays
	 * mounted so toggling it is one prop change.
	 */
	override describe(cx?: DescribeContext): NativeNode {
		if (this.#toolName === "wait" && this.#isBenignSkip()) return EMPTY_NODE;
		const dataFirst = cx?.supports("tool") === true;
		return this.#native.get([...this.#nativeKey(dataFirst), this.#toolActivityVisible], () =>
			withHidden(dataFirst ? this.#describeTool() : this.#describeCard(), !this.#toolActivityVisible),
		);
	}

	isToolActivityShown(): boolean {
		return this.#toolActivityVisible;
	}

	/** The card's native node as the `claude` state shows it, whether or not the transcript hides it. */
	describeShown(cx?: DescribeContext): NativeNode {
		if (this.#toolName === "wait" && this.#isBenignSkip()) return EMPTY_NODE;
		const dataFirst = cx?.supports("tool") === true;
		return this.#nativeShown.get(this.#nativeKey(dataFirst), () =>
			dataFirst ? this.#describeTool() : this.#describeCard(),
		);
	}

	/** Every input the native card reads, visibility aside. */
	#nativeKey(dataFirst: boolean): unknown[] {
		return [
			dataFirst,
			this.#resultVersion,
			this.#expanded,
			this.#isPartial,
			this.#argsComplete,
			this.#executionStarted,
			this.#sealed,
			this.#parkedBackground,
			this.#showImages,
			this.#displayInputVersion,
			getThemeEpoch(),
		];
	}

	/** Milliseconds since execution started (running) or its total (settled); undefined before it starts. */
	#elapsedMs(status: TspCardStatus): number | undefined {
		const started = this.#executionStartedAtNow;
		if (started === undefined) return undefined;
		const ended = status === "running" ? undefined : this.#executionEndedAtNow;
		return Math.max(0, Math.round((ended ?? performance.now()) - started));
	}

	/**
	 * The native `collapsed` prop: the transcript's expand state, except that a
	 * call streaming its body (edit, write) or waiting for a job stays open until
	 * it settles, then folds. The user's own toggle still wins meanwhile:
	 * the terminal keeps local collapse state until this prop changes.
	 */
	#nativeCollapsed(status: TspCardStatus): boolean {
		const live = status === "pending" || status === "running";
		return !this.#expanded && !(live && (streamsBody(this.#toolName) || this.#toolName === "wait"));
	}

	/** The late diagnostics section and head chip, when LSP reported after the result. */
	#lateDiagnosticsParts(): { section?: NativeNode; chip?: { text: string; tone: TspTone } } {
		const files = this.#lateDiagnostics;
		if (!files || files.length === 0) return {};
		const sections = files.map(file => diagnosticsSection(file)).filter((n): n is NativeNode => n !== undefined);
		const count = files.reduce((sum, file) => sum + file.messages.length, 0);
		const errored = files.some(file => file.errored);
		const section =
			sections.length === 1
				? sections[0]
				: node("col", { gap: "sm", role: "omp.tool.diagnostics" }, sections, "late");
		return {
			section,
			chip: { text: count === 1 ? "1 diagnostic" : `${count} diagnostics`, tone: errored ? "error" : "warning" },
		};
	}

	/**
	 * The data-first `tool` node (§7.2): the renderer's head data, status,
	 * timer, exit and intent as props; its body as borderless children.
	 */
	#describeTool(): NativeNode {
		const view = this.#nativeView();
		const status = this.#nativeStatus();
		const head = view.tool;
		const late = this.#lateDiagnosticsParts();
		const body: NativeChild[] = [...(view.body ?? []), ...this.#nativeResultImages()];
		if (late.section) body.push(late.section);
		const inline = view.inline === true;
		const hasBody = body.length > 0;
		const ms = this.#elapsedMs(status);
		const live = status === "running" || status === "pending";
		const intent = isRecord(this.#args) ? this.#args[INTENT_FIELD] : undefined;
		const badges = [...(head?.badges ?? []), ...(late.chip ? [late.chip] : [])];
		const title: TspText = head?.title ?? (head ? this.#toolLabel : (view.head ?? this.#toolLabel));
		const preview = view.preview ?? (inline ? "none" : { lines: DEFAULT_TERMINAL_PREVIEW_LINES });
		return node(
			"tool",
			{
				role: `omp.tool.${this.#toolName}`,
				key: this.#toolCallId,
				name: this.#toolName,
				// `title` here is the head verb (TspToolProps), not the common tooltip.
				title: title as string,
				target: head?.target,
				targetKind: head?.targetKind,
				lang: head?.lang,
				href: head?.href,
				meta: head?.meta,
				badges: badges.length > 0 ? badges : undefined,
				note: head?.note ?? (status === "cancelled" && !this.#isBenignSkip() ? "cancelled" : undefined),
				exit: head?.exit ?? undefined,
				status,
				age: live ? ms : undefined,
				took: live ? undefined : ms,
				intent: typeof intent === "string" && intent ? plainText(intent) : undefined,
				frame: inline ? "inline" : "card",
				collapsible: hasBody,
				collapsed: hasBody ? this.#nativeCollapsed(status) : undefined,
				preview: hasBody ? (preview === "auto" ? { lines: DEFAULT_TERMINAL_PREVIEW_LINES } : preview) : undefined,
				tools: view.tools,
				tone: view.tone,
			},
			body,
		);
	}

	/** The fallback card head: the renderer's spans, else spans from its data head. */
	#fallbackHead(view: NativeToolView): NativeToolView["head"] {
		if (view.head !== undefined) return view.head;
		const head = view.tool;
		if (!head) return undefined;
		const title =
			typeof head.title === "string"
				? head.title
				: head.title
					? plainText(head.title.map(s => s.t).join(""))
					: this.#toolLabel;
		const target = typeof head.target === "string" ? span(head.target, "muted") : head.target?.map(s => ({ ...s }));
		const meta = (head.meta ?? []).map(m => (typeof m === "string" ? m : m.map(s => s.t).join("")));
		const spans = toolHead(title, ...(Array.isArray(target) ? target : [target]), ...meta);
		if (head.exit) spans.push(span(" "), span(`exit ${head.exit}`, "error"));
		if (head.note)
			spans.push(
				span(" "),
				span(typeof head.note === "string" ? head.note : head.note.map(s => s.t).join(""), "muted"),
			);
		return spans;
	}

	#describeCard(): NativeNode {
		const view = this.#nativeView();
		const status = this.#nativeStatus();
		const late = this.#lateDiagnosticsParts();
		const fallbackHead = this.#fallbackHead(view);
		const headChildren: NativeChild[] = [
			// One line; paths drop whole directories first (path-aware middle cut), the full head in the tooltip.
			text(fallbackHead ?? [span(this.#toolLabel, "toolTitle")], {
				lines: 1,
				truncate: "middle",
				grow: 1,
				title: typeof fallbackHead === "string" ? fallbackHead : fallbackHead?.map(s => s.t).join(""),
			}),
		];
		const started = this.#executionStartedAtNow;
		if (started !== undefined) {
			const ended = status === "running" ? undefined : this.#executionEndedAtNow;
			const took = Math.max(0, Math.round((ended ?? performance.now()) - started));
			headChildren.push(node("elapsed", ended === undefined ? { age: took } : { age: took, stopped: took }));
		}
		const children: NativeChild[] = [
			node("row", { gap: "sm", align: "baseline" }, headChildren, "head"),
			...(view.body ?? []),
			...this.#nativeResultImages(),
			...(late.section ? [late.section] : []),
		];
		const role = `omp.tool.${this.#toolName}`;
		if (view.inline) return col(children, { role });
		const hasBody = children.length > 1;
		return card(
			{
				role,
				key: this.#toolCallId,
				tone: view.tone ?? NATIVE_STATUS_TONE[status],
				status,
				collapsible: hasBody,
				collapsed: hasBody ? this.#nativeCollapsed(status) : undefined,
				preview: hasBody ? cardPreview(view.preview) : undefined,
			},
			children,
		);
	}

	#nativeStatus(): TspCardStatus {
		if (this.#isBenignSkip()) return "cancelled";
		if (this.#result !== undefined && !this.#isPartial) return this.#result.isError ? "error" : "done";
		if (this.#sealed) return "cancelled";
		return this.#result !== undefined || this.#executionStarted ? "running" : "pending";
	}

	/**
	 * The renderer's semantic view: the call view until a result exists, then
	 * the result view (merged renderers) or the call head over both bodies.
	 * A renderer that throws falls back to the generic card.
	 */
	#nativeView(): NativeToolView {
		const options: RenderResultContextOptions = {
			expanded: this.#expanded,
			isPartial: this.#isPartial,
			argsComplete: this.#argsComplete,
			executionStarted: this.#executionStarted,
			renderContext: this.#buildRenderContext(),
		};
		// Custom tools (MCP, extensions) carry their own describe hooks, mirroring
		// the ANSI path's preference for the tool's renderCall/renderResult.
		const toolDescriber = this.#tool as ToolDescriber | undefined;
		const renderer: ToolDescriber | undefined =
			toolDescriber?.describeCall || toolDescriber?.describeResult ? toolDescriber : this.#renderer;
		if (this.#isBenignSkip() || !renderer || (!renderer.describeCall && !renderer.describeResult)) {
			return this.#defaultNativeView(options);
		}
		try {
			const args = this.#getCallArgsForRender();
			const result = this.#result;
			const merged = renderer.mergeCallAndResult === true;
			const resultView = result
				? renderer.describeResult?.(
						{ content: result.content, details: result.details, isError: result.isError },
						options,
						args,
					)
				: undefined;
			const callView = !result || !merged || !resultView ? renderer.describeCall?.(args, options) : undefined;
			if (merged || !callView || !resultView) {
				return resultView ?? callView ?? { head: [span(this.#toolLabel, "toolTitle")] };
			}
			return {
				tool: callView.tool || resultView.tool ? { ...callView.tool, ...resultView.tool } : undefined,
				head: callView.head ?? resultView.head,
				body: [...(callView.body ?? []), ...(resultView.body ?? [])],
				tone: resultView.tone ?? callView.tone,
				preview: resultView.preview ?? callView.preview,
				inline: resultView.inline ?? callView.inline,
				tools: resultView.tools ?? callView.tools,
			};
		} catch (err) {
			logger.warn("Tool describe failed", { tool: this.#toolName, error: String(err) });
			return this.#defaultNativeView(options);
		}
	}

	#defaultNativeView(options: RenderResultContextOptions): NativeToolView {
		const result = this.#result;
		return describeDefaultToolExecution({
			label: this.#toolLabel,
			args: this.#args,
			result: result
				? { output: this.#nativeTextOutput(), isError: result.isError, skipped: this.#isBenignSkip() }
				: undefined,
			options,
		});
	}

	/** Result text for the generic card; images are native nodes unless images are hidden. */
	#nativeTextOutput(): string {
		const result = this.#result;
		if (!result) return "";
		const output = result.content
			.filter(block => block.type === "text")
			.map(block => sanitizeText(block.text || ""))
			.join("\n");
		if (this.#showImages) return output;
		const indicators = this.#getAllImageBlocks()
			.map(image => {
				const mimeType = String(image.mimeType);
				const dims = image.data ? (getImageDimensions(image.data, mimeType) ?? undefined) : undefined;
				return imageFallback(mimeType, dims);
			})
			.join("\n");
		return indicators ? (output ? `${output}\n${indicators}` : indicators) : output;
	}

	#nativeResultImages(): NativeNode[] {
		if (!this.#result || !this.#showImages) return [];
		const images: NativeNode[] = [];
		this.#getAllImageBlocks().forEach((image, index) => {
			if (image.data && image.mimeType)
				images.push(this.#nativeImages.get(`img${index}`, image.data, image.mimeType));
		});
		return images;
	}

	/** Apply the transcript allocator's current viewport reservation. */
	setTranscriptAllocation(rows: number, frame: AnimationFrame): void {
		this.#allocation = Math.max(0, Math.trunc(rows));
		this.#presentationFrame = frame;
	}

	setToolActivityVisible(visible: boolean): void {
		this.#activityRequested = visible;
		this.#toolActivityVisible = visible || this.#isConversation();
		super.invalidate();
	}

	/**
	 * An `ask` that reached the user: its questions and answers stay visible in every display
	 * state, including a user cancellation. Only an error for malformed questions that no
	 * dialog could show falls back to the transcript's normal tool display.
	 */
	#isConversation(): boolean {
		return this.#toolName === "ask" && (this.#result?.isError !== true || askReachedUser(this.#args));
	}

	setShowImages(show: boolean): void {
		this.#showImages = show;
		this.#updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.#updateDisplay();
	}

	#updateDisplay(): void {
		// `TERMINAL.imageProtocol` is resolved by an async capability probe during
		// TUI startup, so a result rendered before it lands must re-shape once it
		// does (it gates Image children vs text fallback in #rebuildDisplay); keyed
		// here for the same reason markdown.ts keys its render cache on it.
		const key = `${this.#resultVersion}|${this.#expanded}|${this.#isPartial}|${this.#argsComplete ? "1" : "0"}|${this.#executionStarted ? "1" : "0"}|${this.#spinnerFrame ?? "-"}|${this.#showImages}|${getThemeEpoch()}|${this.#displayInputVersion}|${TERMINAL.imageProtocol ?? "-"}|${this.#imageSizeKey()}`;
		if (key === this.#lastDisplayKey && this.#displayBuilt) return;
		this.#lastDisplayKey = key;
		// Capability detection may finish after updateResult. Start conversion
		// on that display transition too, not only when the result first arrives.
		this.#maybeConvertImagesForKitty();

		this.#rebuildDisplay();
		this.#displayBuilt = true;
	}

	#rendererFlag(name: "forceResultViewportRepaintOnSettle"): boolean {
		const toolValue = (this.#tool as Record<string, unknown> | undefined)?.[name];
		const rendererValue = this.#renderer?.[name];
		return toolValue === true || (toolValue === undefined && rendererValue === true);
	}

	/**
	 * True while the last painted pending-call shape opted into a full viewport
	 * repaint at the first result (`forceFirstResultViewportRepaint`) — e.g. a
	 * collapsed write tail window, which the first result render re-anchors
	 * instead of preserving. Kept as a per-paint fact so a topology-changing update that
	 * lands before the pending rows reach the terminal skips the reset.
	 */
	#needsFirstResultViewportRepaintAtRender(): boolean {
		if (this.#result !== undefined) return false;
		const toolValue = (this.#tool as { forceFirstResultViewportRepaint?: FirstResultViewportRepaint } | undefined)
			?.forceFirstResultViewportRepaint;
		const value = toolValue !== undefined ? toolValue : this.#renderer?.forceFirstResultViewportRepaint;
		if (typeof value === "function") return value(this.#args, this.#renderState);
		return value === true;
	}

	#resetDisplayForResultTopologyChange(
		firstResultAfterRepaintShapePaint: boolean,
		partialResultPaintedBeforeSettle: boolean,
		isPartial: boolean,
	): void {
		const provisionalResultSettled =
			partialResultPaintedBeforeSettle && !isPartial && this.#rendererFlag("forceResultViewportRepaintOnSettle");
		if (firstResultAfterRepaintShapePaint || provisionalResultSettled) {
			this.#ui.requestRender();
		}
	}

	override render(width: number): readonly string[] {
		if (!this.#toolActivityVisible || this.#allocation === 0 || (this.#toolName === "wait" && this.#isBenignSkip())) {
			return [];
		}
		this.#firstResultViewportRepaintShapePainted = this.#needsFirstResultViewportRepaintAtRender();
		this.#partialResultShapePainted = this.#result !== undefined && this.#isPartial;
		return this.#renderRows(width, this.#allocation, this.#presentationFrame.now);
	}

	/**
	 * The card's rows as the `claude` state shows it, whether or not the
	 * transcript hides it: the `hidden` state draws its running call with these.
	 * Outside the transcript nothing squeezes it, and its clock is the wall clock.
	 */
	renderShown(width: number): readonly string[] {
		if (this.#toolName === "wait" && this.#isBenignSkip()) return [];
		return this.#renderRows(width, Number.POSITIVE_INFINITY, performance.now());
	}

	#renderRows(width: number, allocation: number, now: number): readonly string[] {
		// An active wait is transient progress, not a completed output to fold.
		// Invocation completion wins even when its final snapshot has running jobs.
		const waiting = this.#toolName === "wait" && this.#isRunning();
		const collapsed = !this.#expanded && !waiting;
		// A collapsed card that hides content shows only its header and summary
		// row; the full child tree is rendered only to discover hidden content.
		if (collapsed && (this.#hadExpandableContent || this.#isExpandableState())) {
			this.#hadExpandableContent = true;
			return this.#renderCompact(width, allocation, now);
		}
		let lines = super.render(width);
		const trimmed = trimBlankEdges(lines);
		if (this.#isExpandableState() || trimmed.length > 2) this.#hadExpandableContent = true;
		if (collapsed && this.#hadExpandableContent) return this.#renderCompact(width, allocation, now);
		if (!waiting && allocation < 3) {
			// A squeezed allocation degrades only blocks that genuinely overflow it.
			// The allocator measures blocks by trimmed height and never squeezes one
			// below that, so inline tools whose real content is 1-2 rows (wait
			// results, one-line receipts) keep that content instead of an equally
			// tall but contentless frame.
			if (trimmed.length > allocation) return this.#renderCompact(width, allocation, now);
			lines = trimmed;
		}
		if (this.#individuallyExpanded) {
			return expandedToolRows(theme, lines, width);
		}
		return lines;
	}

	/** Head (wrapping long commands) plus a short output preview, memoized until an input it reads changes. */
	#renderCompact(width: number, allocation: number, now: number): readonly string[] {
		// Elapsed ticks only while the call is genuinely running; a settled card
		// must not read as live ("Bash · running 0s"). With `/time` on, the
		// block's right-aligned stamp already ticks the same duration.
		const elapsed =
			this.#isRunning() &&
			this.#executionStartedAtNow !== undefined &&
			!chatTranscriptDisplayPreferences.showTimestamps
				? Math.max(0, Math.floor((now - this.#executionStartedAtNow) / 1000))
				: undefined;
		// The display key covers args, result, expansion and partial state (the
		// summary's render context is rebuilt with the display); spinner ticks,
		// elapsed seconds and sealing change the card without a display rebuild.
		const rowBudget = Math.min(allocation, COMPACT_HEAD_ROWS + COMPACT_PREVIEW_ROWS);
		const stamped = chatTranscriptDisplayPreferences.showTimestamps;
		const key = `${width}|${rowBudget}|${stamped ? 1 : 0}|${this.#lastDisplayKey}|${this.#sealed ? 1 : 0}|${this.#spinnerFrame ?? "-"}|${elapsed ?? "-"}|${getThemeEpoch()}|${TERMINAL.imageProtocol ?? "-"}`;
		if (key === this.#compactKey) return this.#compactRows;
		const summary = this.#activitySummary();
		const status =
			this.#result !== undefined && !this.#isPartial
				? this.#result.isError || summary.error
					? "error"
					: "success"
				: this.#isRunning()
					? "running"
					: "pending";
		const icon = formatStatusIcon(status, theme, this.#spinnerFrame);
		// Custom renderers own their headline: while an extension/custom
		// `renderCall` is on the card, its first rendered row is the collapsed
		// header. Every input that call reads is in the compact key.
		let customHeader: string | undefined;
		if (this.#usesCustomCallRenderer()) {
			const rows = super.render(width);
			if (rows !== this.#customHeaderSource) {
				this.#customHeaderSource = rows;
				this.#customHeaderRow = rows.find(row => Bun.stripANSI(row).trim().length > 0);
			}
			customHeader = this.#customHeaderRow;
		}
		const elapsedText = elapsed === undefined ? "" : theme.fg("dim", ` ${elapsed}s`);
		const output = this.#summarizeOutput();
		// A renderer-recognized error reads from its start; failed output and a
		// running call read from their tail, where tracebacks and live progress
		// land; a receipt already states its result in the head.
		const errorLines = summary.error
			? plainText(summary.error)
					.split("\n")
					.filter(line => line.trim())
			: undefined;
		const failed = errorLines !== undefined || this.#result?.isError === true;
		const semanticPreview = failed ? undefined : summary.preview;
		const fromTail = semanticPreview === undefined && errorLines === undefined && (failed || this.#isRunning());
		const previewed = failed || fromTail || !summary.receipt || customHeader !== undefined;
		const previewLines = errorLines ?? semanticPreview ?? (fromTail ? output.tail : output.head);
		const previewCount = errorLines?.length ?? semanticPreview?.length ?? (previewed ? output.count : 0);
		const wantedPreview = Math.min(previewCount, COMPACT_PREVIEW_ROWS);
		// Priority under a squeeze: the head's first row, one output row, the
		// head's continuation rows, then the rest of the preview. The allocator
		// keeps a block's last rows, so the card itself must fit its budget.
		const headBudget = Math.min(COMPACT_HEAD_ROWS, Math.max(1, rowBudget - Math.min(wantedPreview, 1)));
		let head: string[];
		if (customHeader !== undefined) {
			head = [truncateToWidth(customHeader, width)];
		} else {
			const wraps = summary.command === true || summary.wrap === true;
			// Only the rows the head can show are scanned: a long heredoc costs
			// no more per spinner tick than a one-liner. Code units bound the
			// cut generously (a column is at most two units) so a cut line still
			// overflows the head and earns its ellipsis.
			const lines = !summary.detail
				? []
				: wraps
					? leadingLines(summary.detail, COMPACT_HEAD_ROWS + 1, 2 * COMPACT_HEAD_ROWS * width + 2)
					: [plainText(summary.detail).replace(/\s+/g, " ")];
			const label = theme.fg("toolTitle", theme.bold(summary.label));
			const meta = summary.meta ? theme.fg("dim", ` · ${plainText(summary.meta)}`) : "";
			const prompt = (summary.command || summary.shellPrompt) && lines.length > 0 ? "$ " : "";
			head = compactHeadRows(
				`${icon} ${label}${lines.length > 0 ? "  " : ""}${prompt}`,
				lines,
				`${meta}${elapsedText}`,
				width,
				wraps ? headBudget : 1,
				stamped ? COMPACT_STAMP_RESERVE : 0,
			);
		}
		this.#compactKey = key;
		this.#compactRows = [
			...head,
			...compactPreviewRows(
				previewLines,
				previewCount,
				fromTail,
				Math.min(wantedPreview, rowBudget - head.length),
				width,
				failed ? "error" : "toolOutput",
			),
		];
		return this.#compactRows;
	}

	/** Whether the card's call row comes from an extension/custom `renderCall` (built-in renderers keep the standard header). */
	#usesCustomCallRenderer(): boolean {
		const tool = this.#tool;
		if (tool?.renderCall) {
			const merge = "mergeCallAndResult" in tool && tool.mergeCallAndResult === true;
			return !this.#result || !merge;
		}
		// A `write xd://<tool>` card delegates its call row to the mounted tool's
		// own renderer once execution starts and until the result lands.
		if (this.#toolName !== "write" || this.#result || !this.#executionStarted || !this.#renderer) return false;
		if (!isRecord(this.#args) || this.#args.content === undefined) return false;
		const rawPath = this.#args.path ?? this.#args.file_path;
		const name = typeof rawPath === "string" ? parseXdUrl(rawPath)?.name : undefined;
		if (!name || !tool || !("session" in tool) || !isRecord(tool.session)) return false;
		const xdev = tool.session.xdev;
		if (!isRecord(xdev) || typeof xdev.resolve !== "function") return false;
		// Narrowed to a function above; the host wires resolveXdevTool here.
		const resolve = xdev.resolve as NonNullable<XdevMountedState["resolve"]>;
		return Boolean(resolve(name)?.renderCall);
	}

	/** Count of non-blank output lines with the leading and trailing preview lines, for the collapsed summary. */
	#summarizeOutput(): OutputSummary {
		const output = this.#getTextOutput();
		const details = this.#result?.details;
		if (
			output === this.#outputSummarySource &&
			details === this.#outputSummaryDetails &&
			this.#isPartial === this.#outputSummaryPartial
		)
			return this.#outputSummary;
		let count = 0;
		const head: string[] = [];
		const tail: string[] = [];
		// Renderers can hide model-facing notices or summarize structured progress.
		const visible = this.#renderer?.visibleOutput?.(output, details, this.#renderState) ?? output;
		for (const line of visible.split("\n")) {
			if (!line.trim()) continue;
			count++;
			if (head.length < COMPACT_PREVIEW_ROWS) head.push(line);
			tail.push(line);
			if (tail.length > COMPACT_PREVIEW_ROWS) tail.shift();
		}
		this.#outputSummarySource = output;
		this.#outputSummaryDetails = details;
		this.#outputSummaryPartial = this.#isPartial;
		this.#outputSummary = { count, head, tail };
		return this.#outputSummary;
	}

	#isExpandableState(): boolean {
		if (this.#result !== undefined) return true;
		if (this.#tool?.renderCall || this.#renderer?.renderCall) return true;
		return isRecord(this.#args) && Object.keys(this.#args).length > 0;
	}

	#activitySummary(): ToolActivitySummary {
		this.#renderState.renderContext ??= this.#buildRenderContext();
		const summary = this.#renderer?.activitySummary?.(this.#args, {
			expanded: this.#expanded,
			isPartial: this.#isPartial,
			spinnerFrame: this.#spinnerFrame,
			renderContext: this.#renderState.renderContext,
			result: this.#result,
		});
		if (summary !== undefined) {
			if (summary.detail) return summary;
			// A detail-less custom summary (e.g. wait before its result
			// parse) must not fold to a bare `╭─ Label` frame under viewport
			// pressure — keep the generic liveness hint for in-flight calls.
			return this.#isRunning() ? { ...summary, detail: "running", command: false, receipt: false } : summary;
		}
		return {
			label: this.#toolLabel,
			detail: defaultToolActivityDetail(this.#args) ?? (this.#isRunning() ? "running" : undefined),
		};
	}
	/** Still executing: no settled result yet and the turn has not sealed it. */
	#isRunning(): boolean {
		return !this.#sealed && (this.#result === undefined || this.#isPartial);
	}

	// Viewport-/settings-dependent image sizing folded into the memo key only when
	// the last rebuild actually emitted images, so a terminal resize re-shapes an
	// image-bearing result (to rescale it) without re-shaping every image-free
	// result on each resize tick.
	#imageSizeKey(): string {
		if (this.#renderedImageCount === 0) return "-";
		const o = resolveImageOptions();
		return `${o.maxWidthCells}:${o.maxHeightCells ?? "-"}`;
	}

	#rebuildDisplay(): void {
		// Sync shared mutable render state for component closures
		this.#renderState.expanded = this.#expanded;
		this.#renderState.isPartial = this.#isPartial;
		this.#renderState.argsComplete = this.#argsComplete;
		this.#renderState.executionStarted = this.#executionStarted;
		this.#renderState.spinnerFrame = this.#spinnerFrame;

		// Interrupted waits carry only model-facing retry guidance, not user-facing output.
		if (this.#toolName === "wait" && this.#isBenignSkip()) {
			this.#contentBox.clear();
			return;
		}

		// Card backgrounds belong to the final, full-width individual expansion.
		const benignSkip = this.#isBenignSkip();
		const stateBgKey = "none";
		const stateBgFn = undefined;

		// A benign skip is a synthetic placeholder for a call that never executed,
		// so bypass any bespoke error frame and draw the neutral generic card —
		// the per-tool ✘/red-border would misread normal mid-turn steering as a
		// failure (#7199).
		if (benignSkip) {
			this.#renderBenignSkipCard(stateBgFn);
		} else if (this.#tool && (this.#tool.renderCall || this.#tool.renderResult)) {
			const tool = this.#tool;
			const mergeCallAndResult = Boolean((tool as { mergeCallAndResult?: boolean }).mergeCallAndResult);
			// Custom tools use Box for flexible component rendering
			this.#contentBox.setBgFn(undefined);
			this.#contentBox.clear();
			// Mirror the built-in renderer branch so custom renderers (notably the
			// task tool, whose live instance routes through here) receive the same
			// render context — e.g. the `hasResult` flag that suppresses the task
			// call preview once result lines exist.
			this.#renderState.renderContext = this.#buildRenderContext();

			// Render call component. The fallback label only stands in for a
			// missing `renderCall`; when the call is intentionally suppressed
			// (mergeCallAndResult once a result exists) we render nothing here so
			// the result component isn't preceded by a redundant tool-name line.
			const shouldRenderCall = !this.#result || !mergeCallAndResult;
			if (shouldRenderCall) {
				if (tool.renderCall) {
					try {
						const callArgs = this.#getCallArgsForRender();
						const callComponent = tool.renderCall(callArgs, this.#renderState, theme) as Component | undefined;
						if (callComponent) {
							this.#contentBox.addChild(
								new SafeToolRendererComponent(
									this.#toolName,
									"call",
									callComponent,
									() => new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0),
								),
							);
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
						// Fall back to default on error
						this.#contentBox.addChild(new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0));
					}
				} else {
					// No custom renderCall, show tool name
					this.#contentBox.addChild(new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0));
				}
			}

			// Render result component if we have a result
			if (this.#result && tool.renderResult) {
				try {
					const renderResult = tool.renderResult as (
						result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
						options: { expanded: boolean; isPartial: boolean; spinnerFrame?: number },
						theme: Theme,
						args?: unknown,
					) => Component;
					const resultComponent = renderResult(
						{
							content: this.#result.content,
							details: this.#result.details,
							isError: this.#result.isError,
						},
						this.#renderState,
						theme,
						this.#args,
					);
					if (resultComponent) {
						this.#contentBox.addChild(
							new SafeToolRendererComponent(this.#toolName, "result", resultComponent, () => {
								const output = this.#getTextOutput();
								if (!output) return undefined;
								return new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0);
							}),
						);
					}
				} catch (err) {
					logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
					// Fall back to showing raw output on error
					const output = this.#getTextOutput();
					if (output) {
						this.#contentBox.addChild(new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0));
					}
				}
			} else if (this.#result) {
				// Has result but no custom renderResult
				const output = this.#getTextOutput();
				if (output) {
					this.#contentBox.addChild(new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0));
				}
			}
			// Custom tools that draw their own frame (task) render flush; plain
			// extension renderers get the padded, state-tinted block back.
			const customFramed = this.#contentBox.children.some(isFramedBlockComponent);
			this.#contentBox.setPaddingX(customFramed ? 0 : 1);
			this.#contentBox.setBgFn(customFramed ? undefined : stateBgFn);
		} else if (this.#renderer) {
			// The active registry entry is a built-in tool with a rich renderer.
			const renderer = this.#renderer;

			// Clean up previous multi-file boxes
			for (const box of this.#multiFileBoxes) {
				this.removeChild(box);
			}
			this.#multiFileBoxes = [];

			// Check for multi-file edit results
			const details = this.#result?.details;
			const perFileResults = (isRecord(details) ? details.perFileResults : undefined) as
				| Array<{ path: string; isError?: boolean }>
				| undefined;
			if (perFileResults && perFileResults.length > 1) {
				// Multi-file: render each file as its own Box (identical to separate tool calls)
				this.#contentBox.setBgFn(undefined);
				this.#contentBox.clear();

				const renderContext = this.#buildRenderContext();
				this.#renderState.renderContext = renderContext;

				for (let i = 0; i < perFileResults.length; i++) {
					const fileResult = perFileResults[i];
					if (i > 0) {
						const spacer = new Spacer(1);
						this.#multiFileBoxes.push(spacer);
						this.addChild(spacer);
					}
					const fileBox = new Box(0, 0);
					try {
						const resultComponent = renderer.renderResult(
							{ content: [], details: fileResult, isError: fileResult.isError },
							this.#renderState,
							theme,
						);
						if (resultComponent) {
							fileBox.addChild(
								new SafeToolRendererComponent(this.#toolName, "result", resultComponent, () => undefined),
							);
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
					}
					this.#multiFileBoxes.push(fileBox);
					this.addChild(fileBox);
				}

				// Show pending indicator for remaining files
				const edits = isRecord(this.#args) ? this.#args.edits : undefined;
				const totalFiles = Array.isArray(edits)
					? new Set(edits.map((entry: unknown) => (isRecord(entry) ? entry.path : undefined)).filter(Boolean)).size
					: 0;
				const remaining = Math.max(0, totalFiles - perFileResults.length);
				if (remaining > 0 && this.#isPartial) {
					const pendingSpacer = new Spacer(1);
					this.#multiFileBoxes.push(pendingSpacer);
					this.addChild(pendingSpacer);
					const pendingBox = new Box(0, 0);
					const spinner =
						this.#spinnerFrame !== undefined ? formatStatusIcon("running", theme, this.#spinnerFrame) : "";
					const pendingText = renderStatusLine(
						{
							iconOverride: spinner,
							title: "Edit",
							description: theme.fg("dim", `${remaining} more file${remaining > 1 ? "s" : ""} pending…`),
						},
						theme,
					);
					pendingBox.addChild(new Text(pendingText, 0, 0));
					this.#multiFileBoxes.push(pendingBox);
					this.addChild(pendingBox);
				}
			} else {
				// Single-file or no result: standard rendering
				// Inline renderers skip background styling
				this.#contentBox.setBgFn(undefined);
				this.#contentBox.clear();

				const renderContext = this.#buildRenderContext();
				this.#renderState.renderContext = renderContext;

				const shouldRenderCall = !this.#result || !renderer.mergeCallAndResult;
				if (shouldRenderCall) {
					// Render call component
					try {
						const callArgs = this.#getCallArgsForRender();
						const callComponent = renderer.renderCall(callArgs, this.#renderState, theme);
						if (callComponent) {
							this.#contentBox.addChild(
								new SafeToolRendererComponent(
									this.#toolName,
									"call",
									callComponent,
									() => new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0),
								),
							);
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
						// Fall back to default on error
						this.#contentBox.addChild(new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0));
					}
				}

				// Render result component if we have a result
				if (this.#result) {
					try {
						const resultComponent = renderer.renderResult(
							{
								content: this.#result.content,
								details: this.#result.details,
								isError: this.#result.isError,
							},
							this.#renderState,
							theme,
							this.#getCallArgsForRender(),
						);
						if (resultComponent) {
							this.#contentBox.addChild(
								new SafeToolRendererComponent(this.#toolName, "result", resultComponent, () => {
									const output = this.#getTextOutput();
									if (!output) return undefined;
									return new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0);
								}),
							);
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
						// Fall back to showing raw output on error
						const output = this.#getTextOutput();
						if (output) {
							this.#contentBox.addChild(new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0));
						}
					}
				}
			}
		} else {
			// Generic fallback (no custom/built-in renderer). WidthAwareText
			// reformats at render time so output fills the actual terminal width
			// instead of a fixed column cap.
			this.#refreshContentText(stateBgKey, stateBgFn);
		}

		// Handle images (same for both custom and built-in)
		for (const img of this.#imageComponents) {
			this.removeChild(img);
		}
		this.#imageComponents = [];
		for (const spacer of this.#imageSpacers) {
			this.removeChild(spacer);
		}
		this.#imageSpacers = [];

		if (this.#result) {
			const imageBlocks = this.#getAllImageBlocks();

			for (let i = 0; i < imageBlocks.length; i++) {
				const img = imageBlocks[i];
				if (TERMINAL.imageProtocol && this.#showImages && img.data && img.mimeType) {
					// Use converted PNG for Kitty protocol if available
					const source: ImageContent = { type: "image", data: img.data, mimeType: img.mimeType };
					const converted =
						TERMINAL.imageProtocol === ImageProtocol.Kitty && img.mimeType !== "image/png"
							? (this.#kittyConverted.get(imagePayloadKey(source)) ?? cachedPngConversion(source))
							: undefined;
					const imageData = converted?.data ?? img.data;
					const imageMimeType = converted?.mimeType ?? img.mimeType;

					// For Kitty, skip non-PNG images that haven't been converted yet
					if (TERMINAL.imageProtocol === ImageProtocol.Kitty && imageMimeType !== "image/png") {
						continue;
					}

					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.#imageSpacers.push(spacer);
					const imageComponent = new Image(
						imageData,
						imageMimeType,
						{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
						{ ...resolveImageOptions(), budget: this.#ui.imageBudget, imageKey: `te${this.#instanceId}:${i}` },
					);
					this.#imageComponents.push(imageComponent);
					this.addChild(imageComponent);
				}
			}
		}
		this.#renderedImageCount = this.#imageComponents.length;
	}

	#getCallArgsForRender(): unknown {
		const renderArgs = this.#args;
		if (!isEditLikeToolName(this.#toolName)) {
			return renderArgs;
		}
		const previews = this.#editDiffPreview;
		if (!previews || previews.length === 0) {
			return renderArgs;
		}
		// Single-file previews feed the existing `previewDiff` channel consumed
		// by `formatStreamingDiff` in the renderer.
		const first = previews[0];
		if (!first?.diff) {
			return renderArgs;
		}
		return { ...(renderArgs as Record<string, unknown>), previewDiff: first.diff };
	}

	/**
	 * Build render context for tools that need extra state (bash, python, edit)
	 */
	#buildRenderContext(): Record<string, unknown> {
		const context: Record<string, unknown> = {};
		const normalizeTimeoutSeconds = (value: unknown, maxSeconds: number): number | undefined => {
			if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
			return Math.max(1, Math.min(maxSeconds, value));
		};

		if (this.#toolName === "bash") {
			// Bash needs render context even before a result exists. The renderer uses the pending-call args
			// plus this context to keep the inline command preview visible while tool-call JSON is still streaming.
			if (this.#result) {
				// Pass raw output and expanded state - renderer handles width-aware truncation
				const output = this.#getTextOutput().trimEnd();
				context.output = output;
			}
			context.expanded = this.#expanded;
			context.previewLines = DEFAULT_TERMINAL_PREVIEW_LINES;
			context.timeout = normalizeTimeoutSeconds(isRecord(this.#args) ? this.#args.timeout : undefined, 3600);
		} else if (this.#toolName === "eval" && this.#result) {
			const output = this.#getTextOutput().trimEnd();
			context.output = output;
			context.expanded = this.#expanded;
			context.previewLines = DEFAULT_TERMINAL_PREVIEW_LINES;
		} else if (this.#toolName === "task") {
			// Once a result snapshot exists the task renderer's `renderResult`
			// draws every dispatched agent as a progress/result line, so tell
			// `renderCall` to drop its duplicate streaming preview list.
			context.hasResult = Boolean(this.#result);
			this.#taskRenderNowMs = Date.now();
			context.nowMs = this.#taskRenderNowMs;
		} else if (isEditLikeToolName(this.#toolName)) {
			context.editMode = this.#editMode;
			const previews = this.#editDiffPreview;
			if (previews && previews.length > 0) {
				const first = previews[0];
				if (first?.diff || first?.error) {
					context.editDiffPreview = first.error
						? { error: first.error }
						: { diff: first.diff ?? "", firstChangedLine: first.firstChangedLine };
				}
				if (previews.length > 1) {
					context.perFileDiffPreview = previews;
				}
			}
			if (!previews?.some(preview => preview.diff)) {
				const editMode = this.#editMode;
				const fallback = editMode ? renderStreamingFallback(editMode, this.#args, theme) : "";
				if (fallback) context.editStreamingFallback = fallback;
			}
			context.renderDiff = renderDiff;
		} else if (this.#toolName === "write") {
			// Device-dispatch previews render through the host's canonical resolver,
			// which covers mounted devices and active top-level tools (the `write`
			// transport accepts both). Deciding the predicate here instead would
			// leave a `write xd://<top-level tool>` card on the generic fallback.
			const writeTool = this.#tool as { session?: { xdev?: XdevMountedState } } | undefined;
			const resolveXdevMounted = writeTool?.session?.xdev?.resolve;
			if (resolveXdevMounted) {
				context.resolveXdevMounted = resolveXdevMounted;
			}
		}

		return context;
	}

	#getTextOutput(): string {
		if (!this.#result) return "";
		const key = `${this.#resultVersion}|${this.#showImages}|${TERMINAL.imageProtocol ?? "-"}`;
		if (key === this.#textOutputKey) return this.#textOutput;

		const textBlocks = this.#result.content.filter(c => c.type === "text");
		const imageBlocks = this.#getAllImageBlocks();

		let output = textBlocks
			.map(c => {
				return sanitizeWithOptionalSixelPassthrough(c.text || "", sanitizeText);
			})
			.join("\n");

		if (imageBlocks.length > 0 && (!TERMINAL.imageProtocol || !this.#showImages)) {
			const imageIndicators = imageBlocks
				.map(img => {
					const mimeType = String(img.mimeType);
					const dims = img.data ? (getImageDimensions(img.data, mimeType) ?? undefined) : undefined;
					return imageFallback(mimeType, dims);
				})
				.join("\n");
			output = output ? `${output}\n${imageIndicators}` : imageIndicators;
		}

		this.#textOutputKey = key;
		this.#textOutput = output;
		return output;
	}

	/** Re-tint (only when the tint changed) and reformat the generic #contentText card. */
	#refreshContentText(stateBgKey: string, stateBgFn: ((text: string) => string) | undefined): void {
		const bgKey = `${stateBgKey}|${getThemeEpoch()}`;
		if (bgKey !== this.#contentTextBgKey) {
			this.#contentTextBgKey = bgKey;
			this.#contentText.setCustomBgFn(stateBgFn);
		}
		this.#contentText.reformat();
	}

	/**
	 * Format the generic call/result card at `contentWidth`. Shared by the
	 * #contentText fallback and the benign-skip path so both render identically.
	 */
	#renderDefaultCard(contentWidth: number): string {
		return formatDefaultToolExecution(
			{
				label: this.#toolLabel,
				args: this.#args,
				result: this.#result
					? { output: this.#getTextOutput(), isError: this.#result.isError, skipped: this.#isBenignSkip() }
					: undefined,
				options: this.#renderState,
			},
			contentWidth,
			theme,
		);
	}

	/**
	 * True for a steering/peer-interrupt placeholder. A synthetic placeholder
	 * identifies a call that never entered `tool.execute`; an interrupted
	 * placeholder identifies one that started but threw before returning usable
	 * output. Both are normal steering control flow and render neutrally (#7199).
	 */
	#isBenignSkip(): boolean {
		if (this.#isPartial || !this.#result) return false;
		const details = this.#result.details as
			| { __synthetic?: boolean; __interrupted?: boolean; source?: string; execution?: string }
			| undefined;
		if (details?.source !== "interrupt_skipped") return false;
		return details.__synthetic === true || (details.__interrupted === true && details.execution === "started");
	}

	/**
	 * Render a benign skip as the neutral generic card, replacing any bespoke
	 * renderer's error frame. Generic-fallback tools already route through
	 * {@link #renderDefaultCard} (which emits the info card for a skip); they
	 * only need the neutral tint. Bespoke-renderer tools get their content box
	 * swapped for the same neutral card.
	 */
	#renderBenignSkipCard(stateBgFn: ((text: string) => string) | undefined): void {
		if (!this.#usesContentBox) {
			this.#refreshContentText("toolPendingBg", stateBgFn);
			return;
		}
		for (const box of this.#multiFileBoxes) {
			this.removeChild(box);
		}
		this.#multiFileBoxes = [];
		this.#contentBox.setBgFn(undefined);
		this.#contentBox.clear();
		this.#contentBox.setPaddingX(0);
		this.#contentBox.setBgFn(stateBgFn);
		this.#contentBox.addChild(new WidthAwareText(contentWidth => this.#renderDefaultCard(contentWidth), 0, 0));
	}
}
