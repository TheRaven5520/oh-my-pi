import { type Component, Container, type HistoryBatch } from "../tui";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { chatTranscriptDisplayPreferences } from "../chat/display-preferences";
import { formatClockTime, isSameClockDay } from "../render/clock";
import { getThemeEpoch, theme } from "../theme/theme";
import { visibleWidth } from "../utils";
import { popLoopPhase, pushLoopPhase } from "@oh-my-pi/pi-utils";
import { col } from "../native/describe";
import type { NativeNode } from "../native/node";
import { isNativeSettled, settleNative } from "../native/settle";
import { isUsageRowBlock } from "../overlays/usage-row";
import { applyToolDisplayState, isToolActivityComponent, type ToolDisplayState } from "./tool-activity";
import { findLabelRow, hasLabelRoom, stampRow } from "./transcript-stamp";

/** When a block's step began and, once known, ended (epoch ms), for `/time` labels. */
interface BlockTime {
	at: number;
	end?: number;
	/** A live step still running: a mutable block's label counts up until the end stamp. */
	running: boolean;
	/** Clock text for `at`, fixed at first use so an emitted row never changes. */
	base?: string;
	/**
	 * Append-only blocks: stable rows the container had published when it first
	 * saw the block finalized with a known end. Those rows may already be in
	 * native scrollback, so the duration may only land on a row past them.
	 */
	endGuard?: number;
}

/** Rows searched (from the top) for room for a block's start label. */
const STAMP_ROW_CANDIDATES = 3;

/**
 * Step times for the `/time` labels, keyed by block. A time belongs to the
 * block, not to one container: a transcript rebuild stages blocks in a
 * detached container and then moves them into the visible one.
 */
const blockTimes = new WeakMap<Component, BlockTime>();

/** Shared animation time supplied by the constrained transcript root. */
export interface AnimationFrame {
	readonly tick: number;
	readonly now: number;
}

/** Lets an active block adapt its presentation to its allocated viewport rows. */
export interface TranscriptPresentationTarget {
	setTranscriptAllocation?(rows: number, frame: AnimationFrame): void;
	/** Explicit inspection and transient progress take priority over automatic compact layout. */
	prioritizeTranscriptAllocation?(): boolean;
}

/** Presentation declaration captured permanently when a block is added. */
export type TranscriptBlockMode = "mutable" | "appendOnly";

/** Immutable width-independent identity for one stable semantic row. */
export interface TranscriptStableRow {
	readonly key: string;
}

/**
 * Explicit semantic-row contract for a block whose stable head may enter native
 * history before finalization. Every later array must extend the prior keys
 * exactly; each row renderer is deterministic for its width.
 * A publication that breaks these invariants (e.g. a mid-stream theme change
 * re-coloring already-emitted bytes) freezes further stable-row emission for
 * that block instead of failing the render — see {@link TranscriptContainer}.
 */
export interface AppendOnlyTranscriptBlock {
	readonly transcriptBlockMode: "appendOnly";
	getTranscriptStableRows(): readonly TranscriptStableRow[];
	/**
	 * Render the first `count` semantic rows at the requested current width.
	 * Counts are monotonic identities, not physical row counts; this output must
	 * prefix the block's full render at the same width.
	 */
	renderTranscriptStableRows(count: number, width: number): readonly string[];
	/**
	 * Discard every published stable row so the block re-renders its head from
	 * scratch. Called only alongside a destructive display reset (e.g. a
	 * thinking-visibility toggle) that clears the native scrollback those rows
	 * occupied — the sole context in which the append-only "published bytes never
	 * change" contract may be retracted. Optional: blocks whose stable-row
	 * presentation never changes may omit it.
	 */
	resetTranscriptStableRows?(): void;
}

interface FinalizableBlock {
	isTranscriptBlockFinalized?(): boolean;
	/** Render the row that must remain represented under emergency viewport pressure. */
	renderTranscriptBlockEmergencyRow?(width: number): string | undefined;
}

/**
 * Block lifecycle:
 * - `active`: still mutating; renders live and counts against tool admission.
 * - `settled`: finalized but retained in the mutable viewport until pressure.
 * - `committed`: logically retired; replay never rewinds this state.
 */
type BlockState = "active" | "settled" | "committed";

interface TranscriptEntry {
	component: Component;
	state: BlockState;
	mode: TranscriptBlockMode;
	stableRows: readonly TranscriptStableRow[];
	renderedStableByWidth: Map<number, readonly string[]>;
	/**
	 * Rendered row counts per `(width, snapshot count)`: lets the projected
	 * length skip the re-render when the same prefix was already rendered.
	 * Keyed on both dimensions because one snapshot commonly renders to
	 * multiple physical rows (Markdown wrap).
	 */
	stableRowCountByWidth: Map<number, Map<number, number>>;
	emitted: number;
	/**
	 * Set when a published stable row drifted (retraction, byte change within a
	 * width epoch, or no longer a render prefix). Rows already in native
	 * scrollback cannot be retracted, so the entry keeps its last good stable
	 * state for emitted-row slicing but never emits another mid-stream row.
	 */
	stableFrozen: boolean;
	/**
	 * A private copy of the leading rows of the last render verified at
	 * {@link verifiedWidth}, equal row for row to that width's
	 * `renderedStableByWidth` snapshot. Rows a later render shares with it
	 * need no second comparison against the stable rows.
	 */
	verifiedRender: readonly string[] | undefined;
	verifiedWidth: number;
	/** The raw component render {@link trimmed} was cut from; live entries only. */
	trimSource: readonly string[] | undefined;
	trimmed: readonly string[];
	/** The full render {@link liveRows} was sliced from, and the emitted row count it dropped. */
	liveSource: readonly string[] | undefined;
	liveEmitted: number;
	liveRows: readonly string[];
}

type RetirementPolicy = "pressure" | "flush";
type Offered =
	| { batch: HistoryBatch; kind: "append"; entry: number; emittedEnd: number }
	| { batch: HistoryBatch; kind: "commit"; end: number }
	| { batch: HistoryBatch; kind: "replay" };

/** Rows a progressive-append retirement offers, and the stable count they bring the head to. */
interface AppendBatch {
	rows: readonly string[];
	emittedEnd: number;
}

/** Retirement rows plus each row's block, `undefined` for inter-block separators. */
interface OwnedRows {
	rows: string[];
	owners: (Component | undefined)[];
}

/**
 * One replay of the committed ledger, rendered end first: `tail` holds whole
 * trailing blocks, and `next` renders the rows above it top-down in budgeted
 * pieces. The pieces followed by `tail` equal the atomic replay batch row for row.
 */
export interface TranscriptReplayCursor {
	readonly tail: { readonly rows: readonly string[]; readonly owners: readonly (Component | undefined)[] };
	/** Rows above `tail` after those already returned; renders at least one block, `done` once none remain. */
	next(budgetMs: number): {
		rows: readonly string[];
		owners: readonly (Component | undefined)[];
		done: boolean;
	};
}

const MAX_LIVE_BLOCKS = 256;
/** Grace before a pressure-blocked frontier is reported; a streaming block may legitimately hold it briefly. */
const PINNED_FRONTIER_WARN_MS = 30_000;
/**
 * Wall-clock budget for composing one retirement batch. A resumed session
 * hands the container its whole ledger at once, and rendering all of it in the
 * frame that first paints it blocks the loop for as long as that render takes
 * (#12933). Retirement stops after the first block that crosses the budget;
 * the remainder follows on the next frames, which the TUI schedules through
 * timers, so terminal input runs between batches.
 */
const RETIREMENT_BUDGET_MS = 8;
const EMPTY_ROWS: readonly string[] = [];
const EMPTY_STABLE_ROWS: readonly TranscriptStableRow[] = [];

function isFinalized(component: Component): boolean {
	const block = component as Component & FinalizableBlock;
	return block.isTranscriptBlockFinalized?.() ?? true;
}

function blockMode(component: Component): TranscriptBlockMode {
	return (component as Component & Partial<AppendOnlyTranscriptBlock>).transcriptBlockMode === "appendOnly"
		? "appendOnly"
		: "mutable";
}

/** A fresh ledger entry for `component`: the add and resync paths must agree on every field. */
function createEntry(component: Component): TranscriptEntry {
	return {
		component,
		state: "active",
		mode: blockMode(component),
		stableRows: EMPTY_STABLE_ROWS,
		renderedStableByWidth: new Map(),
		stableRowCountByWidth: new Map(),
		emitted: 0,
		stableFrozen: false,
		verifiedRender: undefined,
		verifiedWidth: 0,
		trimSource: undefined,
		trimmed: EMPTY_ROWS,
		liveSource: undefined,
		liveEmitted: 0,
		liveRows: EMPTY_ROWS,
	};
}

function isPlainBlank(line: string): boolean {
	return !/\S/.test(line);
}

/** Visible tool activity is contiguous; every boundary involving text gets one row. */
function separatorRows(previous: Component | undefined, next: Component): number {
	return previous === undefined || (isToolActivityComponent(previous) && isToolActivityComponent(next)) ? 0 : 1;
}

/**
 * The last label written into each full block render, so an unchanged block
 * keeps one stamped array across frames instead of a fresh copy per frame.
 * Keyed weakly by the input rows: a block's next render is a new array, and
 * an unchanged reference is unchanged bytes (the component render contract).
 */
const labelledRows = new WeakMap<readonly string[], { key: string; rows: readonly string[] }>();

/**
 * `rows` with a dim `label` written into row `index`, or `rows` itself when
 * there is no such row or no room. `memoize` only for full component renders:
 * stable-prefix renders carry no immutability contract.
 */
function withLabel(
	rows: readonly string[],
	index: number | undefined,
	width: number,
	label: string,
	memoize: boolean,
): readonly string[] {
	if (index === undefined || index >= rows.length) return rows;
	const key = memoize ? `${index}\0${width}\0${getThemeEpoch()}\0${label}` : "";
	const memo = memoize ? labelledRows.get(rows) : undefined;
	if (memo?.key === key) return memo.rows;
	const stamped = stampRow(rows[index]!, width, theme.fg("dim", label), visibleWidth(label));
	let next: readonly string[] = rows;
	if (stamped !== undefined) {
		const copy = rows.slice();
		copy[index] = stamped;
		next = copy;
	}
	if (memoize) labelledRows.set(rows, { key, rows: next });
	return next;
}

/** A running step's elapsed time in whole seconds, so its label changes once a second. */
function formatRunning(ms: number): string {
	return ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : formatDuration(ms - (ms % 1000));
}

/** Whether `prefix` matches `rows` byte-for-byte from the top; rows before `from` are taken as already matched. */
export function isRowPrefix(prefix: readonly string[], rows: readonly string[], from = 0): boolean {
	if (prefix.length > rows.length) return false;
	for (let index = from; index < prefix.length; index++) {
		if (prefix[index] !== rows[index]) return false;
	}
	return true;
}

function isStablePrefix(prefix: readonly TranscriptStableRow[], rows: readonly TranscriptStableRow[]): boolean {
	if (prefix.length > rows.length) return false;
	for (let index = 0; index < prefix.length; index++) {
		if (prefix[index]!.key !== rows[index]!.key) return false;
	}
	return true;
}

/** Strip leading/trailing all-blank rows; the viewport allocator measures blocks by this trimmed height. */
export function trimBlankEdges(rows: readonly string[]): readonly string[] {
	let start = 0;
	let end = rows.length;
	while (start < end && isPlainBlank(rows[start]!)) start++;
	while (end > start && isPlainBlank(rows[end - 1]!)) end--;
	return start === 0 && end === rows.length ? rows : rows.slice(start, end);
}

/** One block's visible row span in a transcript viewport (half-open `[start, end)`). */
export interface TranscriptViewportSpan {
	component: Component;
	start: number;
	end: number;
}

/** A window's top row in a block's full trimmed render; -1 is its preceding separator. */
export interface TranscriptWindowAnchor {
	component: Component;
	row: number;
}

/** Owns transcript order, live capacity, and ordered immutable retirement. */
export class TranscriptContainer extends Container {
	#entries: TranscriptEntry[] = [];
	#frontier = 0;
	#nextBatchId = 1;
	#offered: Offered | undefined;
	#replayPending = false;
	#replayRequested = false;
	#toolDisplayState: ToolDisplayState = "verbose";
	#lastFrame: AnimationFrame = { tick: 0, now: 0 };
	// Start rows from the last full render(), keyed by child component (transcript deep-links).
	#childStartRows = new Map<Component, number>();
	// Watchdog for the wedge where an unfinalized frontier block pins pressure
	// retirement: everything behind it stays live and degrades to one-line
	// allocations. Logs once per pinned episode after a grace period.
	#pinnedFrontier: { index: number; since: number; logged: boolean } | undefined;
	/** Block spans of the last viewport or window output, for click hit-testing. */
	#lastViewportSpans: TranscriptViewportSpan[] = [];
	/**
	 * The composed frame {@link beginFrame} opened; `undefined` outside one.
	 * {@link renderViewport} closes it, so it never outlives the synchronous
	 * composition that opened it.
	 */
	#openFrame: AnimationFrame | undefined;
	/**
	 * Full-allocation blank-trimmed renders of the blocks measured during the
	 * open frame, keyed by entry at {@link #frameRowsWidth}. A retirement peek
	 * and the viewport measure the same live blocks back to back inside one
	 * composition, with no block mutation possible in between; replaying the
	 * first measurement spares every block its second render per frame.
	 */
	#frameRows = new Map<TranscriptEntry, readonly string[]>();
	#frameRowsWidth = 0;
	/**
	 * Whether the open frame already settled the live tail: no block may
	 * mutate inside a frame, so every later settle in it would recompute the
	 * same states.
	 */
	#frameSettled = false;
	/** The open frame's live-entry list, valid while its ledger, start and length hold. */
	#frameLive:
		| {
				entries: TranscriptEntry[];
				start: number;
				length: number;
				live: Array<{ entry: TranscriptEntry; index: number }>;
		  }
		| undefined;
	/** The `children` array `#entries` last mirrored; see {@link #syncEntries}. */
	#syncedChildren: Component[] | undefined;
	/** Forces the next {@link #syncEntries} to compare every entry, not just the live tail. */
	#entriesUnverified = false;
	/** Block list handed to the native frame provider, reused while the children are unchanged. */
	#nativeBlocks: readonly Component[] = [];
	#nativeNode: NativeNode | undefined;
	override addChild(component: Component): void {
		applyToolDisplayState(component, this.#toolDisplayState);
		// Rows this block published in another container are not this one's history.
		const time = blockTimes.get(component);
		if (time !== undefined) time.endGuard = undefined;
		super.addChild(component);
		this.#entries.push(createEntry(component));
		// Callers may splice a just-added block into place (insert after an
		// anchor); re-check the whole list once instead of trusting positions.
		this.#entriesUnverified = true;
		this.#frameSettled = false;
	}

	override removeChild(component: Component): void {
		this.#syncEntries();
		const index = this.#liveIndexOf(component);
		if (index < 0 || !this.#isRemovable(index)) return;
		super.removeChild(component);
		this.#entries.splice(index, 1);
		this.#frontier = Math.min(this.#frontier, this.#entries.length);
		this.#childStartRows.delete(component);
	}

	override clear(): void {
		super.clear();
		this.#entries = [];
		this.#frontier = 0;
		this.#offered = undefined;
		this.#childStartRows.clear();
		this.#pinnedFrontier = undefined;
		this.#replayPending = false;
		this.#replayRequested = false;
		this.#lastViewportSpans = [];
	}

	/**
	 * Each block applies the state itself and invalidates exactly what it
	 * changed (tool cards, notices, advisor cards), so there is no tree-wide
	 * invalidate here: that rebuilt every block of the session for one toggle.
	 */
	setToolDisplayState(state: ToolDisplayState): void {
		if (this.#toolDisplayState === state) return;
		this.#toolDisplayState = state;
		for (const child of this.children) applyToolDisplayState(child, state);
		this.resetStableEmission();
		// Hidden calls and parked background snapshots may already have retired.
		// Revealing a still-running call must bring it (and the following tail)
		// back into the mutable viewport rather than replay it as frozen history.
		for (let index = 0; index < this.#frontier; index++) {
			if (isFinalized(this.#entries[index]!.component)) continue;
			this.#frontier = index;
			this.#offered = undefined;
			this.#pinnedFrontier = undefined;
			this.#settleFinalized();
			break;
		}
	}

	/**
	 * Record when `component`'s step began for the `/time` labels, and when it
	 * ended if already known. A `running` step's label counts up until
	 * {@link stampBlockEnd}. Stamping again replaces the record; an invalid
	 * `at` is ignored.
	 */
	stampBlockTime(
		component: Component,
		at: number | undefined,
		options: { end?: number; running?: boolean } = {},
	): void {
		if (at === undefined || !Number.isFinite(at) || at <= 0) return;
		const { end, running = false } = options;
		blockTimes.set(component, {
			at,
			end: end !== undefined && Number.isFinite(end) && end >= at ? end : undefined,
			running,
		});
	}

	/** Record when a stamped block's step finished; its label then shows the duration. */
	stampBlockEnd(component: Component, end: number | undefined): void {
		const time = blockTimes.get(component);
		if (time === undefined || end === undefined || !Number.isFinite(end) || end < time.at) return;
		time.end = end;
		time.running = false;
	}

	/**
	 * Label a block's rows with its start time and, once known, its duration,
	 * when timestamps are on. `rows` is the block's full render (also passed as
	 * `full`) or a stable prefix of it; rows the two share stamp identically.
	 */
	#stampRows(
		entry: TranscriptEntry,
		rows: readonly string[],
		width: number,
		full?: readonly string[],
	): readonly string[] {
		const time = blockTimes.get(entry.component);
		if (time === undefined) return rows;
		if (
			entry.mode === "appendOnly" &&
			time.end !== undefined &&
			time.endGuard === undefined &&
			isFinalized(entry.component)
		) {
			// Captured before this render can publish more rows, and whether or
			// not labels are showing, so the guard never covers the duration row.
			time.endGuard = entry.stableRows.length;
		}
		if (!chatTranscriptDisplayPreferences.showTimestamps || rows.length === 0) return rows;
		time.base ??= formatClockTime(time.at, { withDate: !isSameClockDay(time.at, Date.now()) });
		// Only the block's full render is memoized; see `withLabel`.
		const memoize = rows === full;
		if (entry.mode === "mutable") {
			// Mutable blocks commit only once settled, so their label may change freely.
			let label = time.base;
			if (time.end !== undefined) label += ` · ${formatDuration(time.end - time.at)}`;
			else if (time.running && !isFinalized(entry.component)) label += ` · ${formatRunning(Date.now() - time.at)}`;
			const index = findLabelRow(rows, width, visibleWidth(label), STAMP_ROW_CANDIDATES);
			return withLabel(rows, index, width, label, memoize);
		}
		// Append-only rows never change once published. The start label's row
		// depends only on the rows above it, so a published prefix stamps exactly
		// as the full render; the duration waits for a never-published last row.
		const start = findLabelRow(rows, width, visibleWidth(time.base), STAMP_ROW_CANDIDATES);
		const durationRow = this.#durationRow(entry, time, width, full);
		if (durationRow === undefined) return withLabel(rows, start, width, time.base, memoize);
		const duration = formatDuration(time.end! - time.at);
		if (durationRow === start) {
			const combined = `${time.base} · ${duration}`;
			const fits = hasLabelRoom(rows[start]!, width, visibleWidth(combined));
			return withLabel(rows, start, width, fits ? combined : time.base, memoize);
		}
		const started = withLabel(rows, start, width, time.base, memoize);
		return withLabel(started, durationRow, width, duration, memoize);
	}

	/**
	 * Row of a finished append-only block that carries its duration: the last
	 * row of the full render, when it lies past every row published before the
	 * end was known. Found from the full render, so every path agrees.
	 */
	#durationRow(
		entry: TranscriptEntry,
		time: BlockTime,
		width: number,
		full: readonly string[] | undefined,
	): number | undefined {
		if (time.end === undefined || time.endGuard === undefined) return undefined;
		const last = (full ?? trimBlankEdges(entry.component.render(width))).length - 1;
		if (last < 0) return undefined;
		const guardRows =
			time.endGuard === 0
				? 0
				: (entry.component as Component & AppendOnlyTranscriptBlock).renderTranscriptStableRows(
						time.endGuard,
						width,
					).length;
		return last >= guardRows ? last : undefined;
	}

	/**
	 * A child's trimmed render with its time labels; every render path uses
	 * this. A live block that returns the same render array keeps the same
	 * trimmed (and stamped) array, so unchanged blocks cost no copy per frame
	 * (relying on the component render contract: an unchanged reference is
	 * unchanged rows). Committed blocks render only for replays and browsing
	 * and are not memoized, so the ledger never pins a second copy of history.
	 */
	#renderBlock(entry: TranscriptEntry, width: number): readonly string[] {
		const raw = entry.component.render(width);
		let rows: readonly string[];
		if (entry.state === "committed") {
			rows = trimBlankEdges(raw);
		} else {
			if (entry.trimSource !== raw) {
				entry.trimSource = raw;
				entry.trimmed = trimBlankEdges(raw);
			}
			rows = entry.trimmed;
		}
		return this.#stampRows(entry, rows, width, rows);
	}

	/**
	 * Forget the append-only emission ledger — emitted counts, published stable
	 * rows, per-width render cache, and freeze state — for every block, and ask
	 * each append-only block to drop its own published rows. The next replay then
	 * re-renders each block from its current {@link Component.render}, applying a
	 * changed presentation (e.g. a thinking-visibility toggle) to rows that were
	 * already emitted as stable heads while streaming (#10177).
	 *
	 * Callers MUST pair this with a history re-presentation ({@link TUI.refreshHistory}
	 * or {@link TUI.resetDisplay}): the emitted rows it forgets still sit on screen or
	 * in native history until that replay rewrites them, so unpaired use would
	 * duplicate them on the next retirement.
	 */
	resetStableEmission(): void {
		this.#syncEntries();
		if (this.#offered?.kind === "append") this.#offered = undefined;
		for (const entry of this.#entries) {
			entry.emitted = 0;
			entry.stableRows = EMPTY_STABLE_ROWS;
			entry.renderedStableByWidth = new Map();
			entry.stableRowCountByWidth = new Map();
			entry.stableFrozen = false;
			entry.verifiedRender = undefined;
			// The display reset clears every published row, so a finished block's
			// duration may take its last row again.
			const time = blockTimes.get(entry.component);
			if (time !== undefined) time.endGuard = undefined;
			if (entry.mode === "appendOnly") {
				(entry.component as Component & AppendOnlyTranscriptBlock).resetTranscriptStableRows?.();
			}
		}
	}

	/** Whether a transient block may be discarded without leaving tape history. */
	canRemoveBlock(component: Component): boolean {
		this.#syncEntries();
		const index = this.#liveIndexOf(component);
		return index >= 0 && this.#isRemovable(index);
	}

	/**
	 * `component`'s entry index, searched from the newest block down to the
	 * frontier: callers ask about recent blocks, and every entry before the
	 * frontier is committed history that is never removable anyway.
	 */
	#liveIndexOf(component: Component): number {
		for (let index = this.#entries.length - 1; index >= this.#frontier; index--) {
			if (this.#entries[index]!.component === component) return index;
		}
		return -1;
	}

	#isRemovable(index: number): boolean {
		const entry = this.#entries[index]!;
		if (entry.state === "committed" || entry.emitted > 0) return false;
		if (this.#offered?.kind === "commit" && index < this.#offered.end) return false;
		if (this.#offered?.kind === "append" && index === this.#offered.entry) return false;
		return true;
	}

	/**
	 * Whether a superseded snapshot block (a repeated `wait` poll) may be
	 * replaced by its successor. Beyond {@link canRemoveBlock}, a block directly
	 * above a usage row stays: that row describes the turn the block belongs to,
	 * and removing the block would leave a usage-only turn (#12248).
	 */
	canDisplaceBlock(component: Component): boolean {
		if (!this.canRemoveBlock(component)) return false;
		const next = this.children[this.children.indexOf(component) + 1];
		return next === undefined || !isUsageRowBlock(next);
	}

	/** Lifecycle state per block in transcript order (diagnostics and tests). */
	blockStates(): readonly BlockState[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.state);
	}

	/** Permanently captured presentation mode per block (diagnostics and tests). */
	blockModes(): readonly TranscriptBlockMode[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.mode);
	}

	/** Emitted stable semantic-row counts in transcript order. */
	emittedStableRows(): readonly number[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.emitted);
	}

	/** Whether visible active capacity and live-block memory permit another admission. */
	canAdmit(rows: number): boolean {
		const active = this.#entries.filter(entry => entry.state === "active").length;
		return Math.max(0, Math.trunc(rows)) > active && this.#liveCount() < MAX_LIVE_BLOCKS;
	}

	/** Prepares one atomic replay of the committed ledger and an emitted active-head prefix. */
	beginReplay(): void {
		this.#syncEntries();
		if (this.#offered !== undefined) {
			this.#replayRequested = true;
			return;
		}
		this.#startReplay();
	}
	/**
	 * Drop a not-yet-offered replay so a shutdown flush emits only un-retired
	 * rows. The terminal already holds the committed ledger; re-streaming it at
	 * quit is pure write volume. An already offered replay batch stays valid.
	 */
	cancelReplay(): void {
		this.#replayPending = false;
		this.#replayRequested = false;
	}

	/**
	 * Open one composed frame: every live-block measurement until this frame's
	 * {@link renderViewport} returns renders against `frame` and is taken once,
	 * so the retirement peek and the viewport share each block's render.
	 *
	 * Callers MUST call {@link renderViewport} with the same `frame` in the same
	 * synchronous composition, without mutating any transcript block in
	 * between: the shared rows are only as fresh as that first measurement.
	 */
	beginFrame(frame: AnimationFrame): void {
		this.#lastFrame = frame;
		this.#frameRows.clear();
		this.#frameSettled = false;
		this.#frameLive = undefined;
		this.#openFrame = frame;
	}

	/**
	 * Total rows the live, un-emitted tail occupies at `width`.
	 *
	 * `limit` stops the walk once the total passes it: measuring a resumed
	 * session's whole ledger costs one full render per block, and callers only
	 * compare the height against a viewport budget. Past `limit` the result is
	 * a lower bound, guaranteed only to be greater than `limit`.
	 */
	liveRowCount(width: number, limit = Number.POSITIVE_INFINITY): number {
		this.#syncEntries();
		this.#settleFinalized();
		let total = 0;
		let previous: Component | undefined;
		for (const { entry, index } of this.#liveEntries()) {
			const block = this.#liveBlockRows(entry, index, width);
			if (block.length > 0) {
				total += block.length + separatorRows(previous, entry.component);
				previous = entry.component;
			}
			if (total > limit) break;
		}
		return total;
	}

	/**
	 * One live block's un-emitted rows at `width`, rendered against its
	 * full-height allocation. The slice is kept per entry while its render and
	 * emitted count hold, so a streaming head is not copied on every call.
	 */
	#liveBlockRows(entry: TranscriptEntry, index: number, width: number): readonly string[] {
		const rows = this.#measuredRows(entry, width);
		const emitted = this.#projectedEmittedRowCount(entry, index, width);
		if (emitted === 0) return rows;
		if (entry.liveSource !== rows || entry.liveEmitted !== emitted) {
			entry.liveSource = rows;
			entry.liveEmitted = emitted;
			entry.liveRows = rows.slice(emitted);
		}
		return entry.liveRows;
	}

	/**
	 * One block's blank-trimmed render at its full-height allocation. Inside an
	 * open frame the first measurement of each block is replayed to later ones.
	 */
	#measuredRows(entry: TranscriptEntry, width: number): readonly string[] {
		this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
		if (this.#openFrame === undefined) return this.#renderEntry(entry, width);
		if (this.#frameRowsWidth !== width) {
			this.#frameRows.clear();
			this.#frameRowsWidth = width;
		}
		let rows = this.#frameRows.get(entry);
		if (rows === undefined) {
			rows = this.#renderEntry(entry, width);
			this.#frameRows.set(entry, rows);
		}
		return rows;
	}

	#closeFrame(): void {
		this.#openFrame = undefined;
		this.#frameRows.clear();
		this.#frameSettled = false;
		this.#frameLive = undefined;
	}

	/** Block spans of the last `renderViewport` or `renderWindow` output, in output coordinates. */
	getLastViewportSpans(): readonly TranscriptViewportSpan[] {
		return this.#lastViewportSpans;
	}

	/**
	 * Browse the full semantic transcript, including retired and published rows,
	 * without advancing retirement or offering history. An absent anchor follows
	 * the tail; an existing anchor preserves the top when the available height
	 * changes. Negative deltas move up and positive deltas move down, bounded by
	 * a full tail window. Separators have no hit-test owner.
	 * At zero height, no blocks render and a supplied, still-present anchor is
	 * retained; an absent anchor remains tail-following (`atEnd: true`).
	 */
	renderWindow(
		width: number,
		rows: number,
		anchor: TranscriptWindowAnchor | undefined,
		delta = 0,
		tailRows = rows,
	): {
		rows: readonly string[];
		spans: readonly TranscriptViewportSpan[];
		anchor: TranscriptWindowAnchor | undefined;
		atEnd: boolean;
	} {
		this.#syncEntries();
		const capacity = Math.max(0, Math.trunc(rows));
		const entries = this.#entries;
		const anchorIndex = anchor === undefined ? -1 : this.children.indexOf(anchor.component);
		if (capacity === 0 || entries.length === 0) {
			this.#lastViewportSpans = [];
			const retained = anchorIndex < 0 ? undefined : anchor;
			return { rows: EMPTY_ROWS, spans: this.#lastViewportSpans, anchor: retained, atEnd: retained === undefined };
		}

		// Only memoize within this call: components own cross-frame render caches
		// and may change without invalidating their transcript container.
		const rendered = new Map<number, readonly string[]>();
		const block = (index: number): readonly string[] => {
			let result = rendered.get(index);
			if (result === undefined) {
				const entry = entries[index]!;
				this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
				result = this.#renderBlock(entry, width);
				rendered.set(index, result);
			}
			return result;
		};
		const previous = (index: number): number => {
			while (--index >= 0) if (block(index).length > 0) return index;
			return -1;
		};
		const next = (index: number): number => {
			while (++index < entries.length) if (block(index).length > 0) return index;
			return -1;
		};
		const separated = (before: number, after: number): boolean =>
			separatorRows(entries[before]!.component, entries[after]!.component) > 0;
		type Position = { index: number; row: number };
		const up = (position: Position, count: number): Position => {
			let { index, row } = position;
			while (count > 0) {
				if (row > 0) {
					const step = Math.min(row, count);
					row -= step;
					count -= step;
					if (count === 0) break;
				}
				const before = previous(index);
				if (before < 0) return { index, row: 0 };
				if (row === 0 && separated(before, index)) {
					row = -1;
				} else {
					index = before;
					row = block(index).length - 1;
				}
				count--;
			}
			return { index, row };
		};
		const tail = (): Position | undefined => {
			const index = previous(entries.length);
			return index < 0
				? undefined
				: up({ index, row: block(index).length - 1 }, Math.max(0, Math.trunc(tailRows) - 1));
		};
		let start: Position | undefined;
		if (anchorIndex >= 0 && block(anchorIndex).length > 0) {
			let row = Math.max(-1, Math.min(Math.trunc(anchor!.row), block(anchorIndex).length - 1));
			if (row === -1) {
				const before = previous(anchorIndex);
				if (before < 0 || !separated(before, anchorIndex)) row = 0;
			}
			start = { index: anchorIndex, row };
		} else {
			start = tail();
		}
		if (start === undefined) {
			this.#lastViewportSpans = [];
			return { rows: EMPTY_ROWS, spans: this.#lastViewportSpans, anchor: undefined, atEnd: true };
		}
		if (delta < 0) start = up(start, -Math.trunc(delta));
		else if (delta > 0) {
			// Locate the prospective bottom, then walk back one viewport. This
			// clamps at the tail without rendering a distant tail on every wheel.
			let remaining = Math.trunc(delta) + capacity - 1;
			while (remaining > 0) {
				const step = Math.min(block(start.index).length - 1 - start.row, remaining);
				start.row += step;
				remaining -= step;
				if (remaining === 0) break;
				const after = next(start.index);
				if (after < 0) break;
				start = { index: after, row: separated(start.index, after) ? -1 : 0 };
				remaining--;
			}
			// Clamp only an explicit downward scroll, never a height change or
			// append: both must keep a supplied anchor's top row stable.
			start = up(start, capacity - 1);
		}

		const output: string[] = [];
		const spans: TranscriptViewportSpan[] = [];
		let { index, row } = start;
		let atEnd = false;
		while (output.length < capacity) {
			if (row === -1) {
				output.push("");
				row = 0;
				if (output.length === capacity) break;
			}
			const content = block(index);
			const count = Math.min(content.length - row, capacity - output.length);
			const spanStart = output.length;
			for (let offset = 0; offset < count; offset++) output.push(content[row + offset]!);
			spans.push({ component: entries[index]!.component, start: spanStart, end: output.length });
			row += count;
			if (row < content.length) break;
			const after = next(index);
			if (after < 0) {
				atEnd = true;
				break;
			}
			row = separated(index, after) ? -1 : 0;
			index = after;
		}
		this.#lastViewportSpans = spans;
		return {
			rows: output,
			spans,
			anchor: { component: entries[start.index]!.component, row: start.row },
			atEnd,
		};
	}

	/** Collapse a per-line owner list into run-length block spans, clamped to `length`. */
	#commitViewportSpans(owners: readonly (Component | undefined)[], length: number = owners.length): void {
		const spans: TranscriptViewportSpan[] = [];
		let index = 0;
		while (index < length) {
			const component = owners[index];
			if (component === undefined) {
				index++;
				continue;
			}
			let end = index + 1;
			while (end < length && owners[end] === component) end++;
			spans.push({ component, start: index, end });
			index = end;
		}
		this.#lastViewportSpans = spans;
	}

	/**
	 * Render the live tail, constrained to the supplied transcript height.
	 * Closes the frame {@link beginFrame} opened; a different `frame` discards
	 * its measurements first.
	 */
	renderViewport(width: number, rows: number, frame: AnimationFrame): readonly string[] {
		if (frame !== this.#openFrame) this.#closeFrame();
		this.#lastFrame = frame;
		try {
			return this.#composeViewport(width, rows, frame);
		} finally {
			this.#closeFrame();
		}
	}

	#composeViewport(width: number, rows: number, frame: AnimationFrame): readonly string[] {
		this.#syncEntries();
		this.#settleFinalized();
		const live = this.#liveEntries();
		const capacity = Math.max(0, Math.trunc(rows));
		if (live.length === 0 || capacity === 0) {
			this.#lastViewportSpans = [];
			return EMPTY_ROWS;
		}

		// Collect newest-first and stop one block past what the viewport can
		// hold: beyond that the emergency layout is already certain, and every
		// further block would cost a full render to produce rows no frame can
		// show — the whole ledger on a resumed session's first paint (#12933).
		const shown: Array<{ entry: TranscriptEntry; index: number }> = [];
		const blocks: (readonly string[])[] = [];
		let unrendered = 0;
		for (let cursor = live.length - 1; cursor >= 0; cursor--) {
			if (shown.length > capacity) {
				unrendered = cursor + 1;
				break;
			}
			const candidate = live[cursor]!;
			const block = this.#liveBlockRows(candidate.entry, candidate.index, width);
			if (block.length === 0) continue;
			shown.push(candidate);
			blocks.push(block);
		}
		shown.reverse();
		blocks.reverse();
		let total = 0;
		let separators = 0;
		for (let index = 0; index < blocks.length; index++) {
			separators += separatorRows(shown[index - 1]?.entry.component, shown[index]!.entry.component);
			total += blocks[index]!.length;
		}
		total += separators;
		if (shown.length === 0) {
			this.#lastViewportSpans = [];
			return EMPTY_ROWS;
		}
		if (shown.length > capacity) {
			// Blocks the walk never reached are still transcript state: the
			// emergency layout consults them only where it must.
			return this.#renderEmergency(shown, live.slice(0, unrendered), width, capacity, frame);
		}
		if (total <= capacity) {
			const output: string[] = [];
			const owners: (Component | undefined)[] = [];
			for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
				if (separatorRows(shown[blockIndex - 1]?.entry.component, shown[blockIndex]!.entry.component)) {
					output.push("");
					owners.push(undefined);
				}
				const component = shown[blockIndex]!.entry.component;
				for (const line of blocks[blockIndex]!) {
					output.push(line);
					owners.push(component);
				}
			}
			this.#commitViewportSpans(owners, output.length);
			return output;
		}

		// Preserve text boundaries while every visible block can still show a row.
		// Tool groups reserve no separators, leaving that room for output previews.
		const separated = capacity >= shown.length + separators;
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const allocation: number[] = new Array(shown.length).fill(1);
		let surplus = capacity - shown.length - (separated ? separators : 0);
		// Honor explicit inspection before automatic layout preferences. Otherwise
		// surrounding text can squeeze a clicked tool back to its collapsed rows.
		// Unselected blocks still favor ordinary text over dynamic tool activity.
		const order: number[] = [];
		for (let priority = 0; priority < 3; priority++) {
			for (let index = shown.length - 1; index >= 0; index--) {
				const component = shown[index]!.entry.component;
				const preferred = (component as TranscriptPresentationTarget).prioritizeTranscriptAllocation?.();
				const rank = preferred ? 0 : isToolActivityComponent(component) ? 2 : 1;
				if (rank === priority) order.push(index);
			}
		}
		for (const index of order) {
			if (surplus <= 0) break;
			const extra = Math.min(Math.max(0, blocks[index]!.length - 1), surplus);
			allocation[index] += extra;
			surplus -= extra;
		}
		const output: string[] = [];
		const owners: (Component | undefined)[] = [];
		let previous: Component | undefined;
		for (let index = 0; index < shown.length; index++) {
			const candidate = shown[index]!;
			const allocated = allocation[index]!;
			this.#setAllocation(candidate.entry.component, allocated, frame);
			// The measured rows already are this block's render whenever the
			// allocation holds all of them: a block adapts only rows it cannot fit.
			const rendered =
				allocated >= blocks[index]!.length
					? blocks[index]!
					: this.#renderEntry(candidate.entry, width).slice(
							this.#projectedEmittedRowCount(candidate.entry, candidate.index, width),
						);
			const visible = rendered.length <= allocated ? rendered : rendered.slice(rendered.length - allocated);
			if (separated && visible.length > 0 && separatorRows(previous, candidate.entry.component)) {
				output.push("");
				owners.push(undefined);
			}
			for (const line of visible) {
				output.push(line);
				owners.push(candidate.entry.component);
			}
			if (visible.length > 0) previous = candidate.entry.component;
		}
		const drop = Math.max(0, output.length - capacity);
		this.#commitViewportSpans(owners.slice(drop), output.length - drop);
		return drop > 0 ? output.slice(drop) : output;
	}

	/** Offers stable-head emission or the shortest finalized prefix needed under pressure. */
	peekFinalizedBatch(width: number, capacity: number): HistoryBatch | undefined {
		return this.#peekBatch(width, capacity, "pressure");
	}

	/** Returns only a prepared complete replay, never a normal retirement offer. */
	peekReplayBatch(width: number): HistoryBatch | undefined {
		this.#syncEntries();
		this.#settleFinalized();
		return this.#peekReplayBatch(width);
	}

	#peekReplayBatch(width: number): HistoryBatch | undefined {
		if (this.#offered !== undefined) {
			return this.#offered.kind === "replay" ? this.#offered.batch : undefined;
		}
		if (!this.#replayPending) return undefined;
		// The one path that must compose the whole ledger in a single frame; the
		// phase label attributes any watchdog block here instead of "unknown".
		pushLoopPhase("ui.transcript-replay");
		let replay: OwnedRows;
		try {
			replay = this.#renderReplay(width);
		} finally {
			popLoopPhase();
		}
		this.#replayPending = false;
		if (replay.rows.length === 0) return undefined;
		const batch: HistoryBatch = { id: this.#nextBatchId++, rows: replay.rows, owners: replay.owners, kind: "replay" };
		this.#offered = { batch, kind: "replay" };
		return batch;
	}

	/** Offers the complete currently eligible prefix for graceful shutdown. */
	peekFlushBatch(width: number): HistoryBatch | undefined {
		return this.#peekBatch(width, 0, "flush");
	}

	/** Recompose the unacknowledged batch so a discarded TUI frame can be rendered again. */
	rerenderOfferedBatch(width: number): HistoryBatch | undefined {
		const offered = this.#offered;
		if (offered === undefined) return undefined;
		let owned: { rows: readonly string[]; owners: readonly (Component | undefined)[] };
		if (offered.kind === "append") {
			const entry = this.#entries[offered.entry];
			if (entry === undefined) return undefined;
			const before = this.#renderStablePrefix(entry, entry.emitted, width);
			const after = this.#renderStablePrefix(entry, offered.emittedEnd, width);
			const rows = after.slice(before.length);
			owned = { rows, owners: rows.map(() => entry.component) };
		} else if (offered.kind === "commit") {
			owned = this.#renderRange(this.#frontier, offered.end, width, true);
		} else {
			owned = this.#renderReplay(width);
		}
		offered.batch = { id: offered.batch.id, rows: owned.rows, owners: owned.owners, kind: offered.batch.kind };
		return offered.batch;
	}

	#peekBatch(width: number, capacity: number, policy: RetirementPolicy): HistoryBatch | undefined {
		this.#syncEntries();
		this.#settleFinalized();
		if (this.#offered !== undefined) return this.#offered.batch;
		const replay = this.#peekReplayBatch(width);
		if (replay !== undefined) return replay;

		this.#completeFullyEmittedHeads(width);
		const room = Math.max(0, Math.trunc(capacity));
		const live = this.#liveEntries();
		if (live.length === 0) return undefined;

		// Only a render publishes a block's stable rows, so the head renders
		// before its progressive-append eligibility is read.
		const head = this.#entries[this.#frontier];
		if (head !== undefined) this.#measuredRows(head, width);
		const appendHead =
			policy === "pressure" &&
			head?.mode === "appendOnly" &&
			!head.stableFrozen &&
			head.state !== "committed" &&
			head.emitted < head.stableRows.length
				? head
				: undefined;

		// Measure the live tail newest-first and stop at the first block that
		// does not fit: `keep` counts the leading blocks bound for scrollback,
		// and everything behind them stays unmeasured. Measuring the whole live
		// region costs one full render per block, which on a resumed session's
		// first paint is every message it ever had (#12933). The progressive
		// append path below needs the exact live height to size its emission,
		// and only runs while a streaming head pins retirement.
		let tailRows = 0;
		let liveRows = 0;
		let keep = 0;
		let fits = true;
		let nextComponent: Component | undefined;
		for (let cursor = live.length - 1; cursor >= 0; cursor--) {
			const candidate = live[cursor]!;
			const height = this.#liveBlockRows(candidate.entry, candidate.index, width).length;
			const separator = nextComponent === undefined ? 0 : separatorRows(candidate.entry.component, nextComponent);
			if (height > 0) liveRows += height + separator;
			if (fits) {
				const next = height > 0 ? tailRows + height + separator : tailRows;
				if (next > room) {
					fits = false;
					keep = cursor + 1;
				} else {
					tailRows = next;
				}
			}
			if (height > 0) nextComponent = candidate.entry.component;
			if (!fits && appendHead === undefined) break;
		}
		const overflowing = keep > 0 || this.#liveCount() >= MAX_LIVE_BLOCKS;
		if (policy === "pressure" && !overflowing) {
			this.#pinnedFrontier = undefined;
			return undefined;
		}

		if (appendHead !== undefined && keep > 0) {
			// Emit as many finished rows as the overflow needs, in one batch. A
			// fast stream adds finished rows quicker than one per pressure cycle,
			// and the live region has to fall back under `room` to stay readable:
			// rows left behind here are rows dropped from the top of the viewport.
			// `liveRows` is exact here: the append path measured every live block.
			const overflow = liveRows - room;
			const { rows, emittedEnd } =
				this.#measuredAppendBatch(appendHead, width, overflow) ??
				this.#renderedAppendBatch(appendHead, width, overflow);
			if (emittedEnd > appendHead.emitted) {
				const owner = appendHead.component;
				const batch: HistoryBatch = {
					id: this.#nextBatchId++,
					rows,
					owners: rows.map(() => owner),
					kind: "append",
				};
				this.#offered = { batch, kind: "append", entry: this.#frontier, emittedEnd };
				this.#pinnedFrontier = undefined;
				return batch;
			}
		}

		// Shutdown retires everything eligible; pressure retires exactly the
		// blocks that no longer fit, plus whatever the live-block cap demands.
		let limit = this.#frontier + keep;
		if (this.#liveCount() >= MAX_LIVE_BLOCKS) {
			limit = Math.max(limit, this.#frontier + (this.#liveCount() - (MAX_LIVE_BLOCKS - 1)));
		}
		if (policy === "flush") limit = this.#entries.length;
		let end = this.#frontier;
		while (end < limit && end < this.#entries.length && this.#entries[end]!.state === "settled") end++;
		if (end === this.#frontier) {
			if (policy === "pressure") this.#notePinnedFrontier();
			return undefined;
		}
		this.#pinnedFrontier = undefined;
		pushLoopPhase("ui.transcript-retire");
		let retirement: OwnedRows & { end: number };
		try {
			// Shutdown must hand over the full prefix; a live frame stops at the
			// budget and offers the rest on the next frames.
			retirement = this.#renderRange(
				this.#frontier,
				end,
				width,
				true,
				policy === "flush" ? undefined : RETIREMENT_BUDGET_MS,
			);
		} finally {
			popLoopPhase();
		}
		const batch: HistoryBatch = {
			id: this.#nextBatchId++,
			rows: retirement.rows,
			owners: retirement.owners,
			kind: "append",
		};
		this.#offered = { batch, end: retirement.end, kind: "commit" };
		return batch;
	}

	/** Acknowledges exactly the most recently offered append, commit, or replay transaction. */
	acknowledgeFinalizedBatch(id: number): void {
		const offered = this.#offered;
		if (offered === undefined || offered.batch.id !== id) return;
		if (offered.kind === "append") {
			const entry = this.#entries[offered.entry];
			// The offered end must still extend this entry's emitted prefix: a
			// stale offer (already-advanced entry) or a retraction (entry reset to
			// zero with the offer still live) must not move it backwards.
			if (entry === undefined || offered.entry !== this.#frontier || offered.emittedEnd <= entry.emitted) return;
			entry.emitted = offered.emittedEnd;
		} else if (offered.kind === "commit") {
			for (let index = this.#frontier; index < offered.end; index++) {
				this.#retireEntry(this.#entries[index]!);
			}
			this.#frontier = offered.end;
		}
		this.#offered = undefined;
		if (this.#replayRequested) this.#startReplay();
	}

	/**
	 * Render only the trailing `maxRows` semantic rows, walking blocks bottom-up.
	 * Used by the transient resize-buffer repaint, which needs one viewport of
	 * tail rows per resize event — never the full committed ledger.
	 */
	renderTail(width: number, maxRows: number): readonly string[] {
		this.#syncEntries();
		const cap = Math.max(0, Math.trunc(maxRows));
		if (cap === 0) return EMPTY_ROWS;
		const rows: string[] = [];
		let next: Component | undefined;
		for (let index = this.#entries.length - 1; index >= 0; index--) {
			const entry = this.#entries[index]!;
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const block = this.#renderBlock(entry, width);
			if (block.length === 0) continue;
			if (next !== undefined && separatorRows(entry.component, next)) rows.unshift("");
			rows.unshift(...block);
			next = entry.component;
			if (rows.length >= cap) break;
		}
		return rows.length > cap ? rows.slice(rows.length - cap) : rows;
	}

	/**
	 * The transcript's blocks for a native (TSP) surface, one component per
	 * `main` child in transcript order; ids follow component identity, so
	 * inserts, removals (rewind, displacement) and reorders become targeted ops.
	 * Finalized blocks are settled as a hint; they stay editable, so a later
	 * expansion, late result or reaction still reaches them wherever they sit.
	 * No retirement happens on this path: the whole transcript is one document.
	 * Returns the same array while the block list is unchanged.
	 */
	nativeBlocks(): readonly Component[] {
		this.#syncEntries();
		const children = this.children;
		for (const child of children) {
			if (!isNativeSettled(child) && isFinalized(child)) settleNative(child);
		}
		const previous = this.#nativeBlocks;
		if (previous.length === children.length && previous.every((child, index) => child === children[index])) {
			return previous;
		}
		this.#nativeBlocks = children.slice();
		this.#nativeNode = undefined;
		return this.#nativeBlocks;
	}

	/** Embedded as a child (transcript viewers): a stack of the {@link nativeBlocks}. */
	override describe(): NativeNode {
		const blocks = this.nativeBlocks();
		this.#nativeNode ??= col(blocks, { role: "omp.transcript" });
		return this.#nativeNode;
	}

	/** Full semantic render used by exports and non-terminal commands. */
	override render(width: number): readonly string[] {
		this.#syncEntries();
		this.#childStartRows.clear();
		const rows: string[] = [];
		let previous: Component | undefined;
		for (const entry of this.#entries) {
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const block = this.#renderEntry(entry, width);
			if (block.length === 0) continue;
			if (separatorRows(previous, entry.component)) rows.push("");
			this.#childStartRows.set(entry.component, rows.length);
			rows.push(...block);
			previous = entry.component;
		}
		return rows;
	}

	/** Rendered row where a child's block begins in the last full render() (transcript deep-links). */
	getChildStartRow(child: Component): number | undefined {
		return this.#childStartRows.get(child);
	}

	#renderEntry(entry: TranscriptEntry, width: number): readonly string[] {
		const rendered = this.#renderBlock(entry, width);
		if (entry.state === "committed" || entry.mode === "mutable" || entry.stableFrozen) return rendered;
		const appendOnly = entry.component as Component & AppendOnlyTranscriptBlock;
		const stable = appendOnly.getTranscriptStableRows();
		if (!isStablePrefix(entry.stableRows, stable)) {
			return this.#freezeStableRows(entry, rendered, "publication retracted the published prefix");
		}
		if (entry.emitted > stable.length) {
			return this.#freezeStableRows(entry, rendered, "publication retracted emitted history");
		}
		const published =
			stable.length > entry.stableRows.length
				? [...entry.stableRows, ...stable.slice(entry.stableRows.length)]
				: entry.stableRows;
		const stableRendered = this.#stampRows(
			entry,
			appendOnly.renderTranscriptStableRows(published.length, width),
			width,
		);
		const priorRender = entry.renderedStableByWidth.get(width);
		// `verifiedRender` holds the leading rows of the last verified render,
		// equal to `priorRender` row for row. While `priorRender` still prefixes
		// the stable rows, every leading row the current render shares with it
		// is already proven equal to its stable row, so only the rows past them
		// are byte-compared against the stable rows. Unchanged rows are the same
		// strings frame to frame, so the shared run costs reference compares and
		// a long streaming head is not byte-compared in full on every frame.
		const previous = entry.verifiedWidth === width ? entry.verifiedRender : undefined;
		const priorExtends =
			priorRender !== undefined && previous !== undefined && isRowPrefix(priorRender, stableRendered);
		let proven = 0;
		if (priorExtends) {
			const limit = Math.min(priorRender.length, rendered.length);
			while (proven < limit && rendered[proven] === previous[proven]) proven++;
		}
		if (!isRowPrefix(stableRendered, rendered, proven)) {
			return this.#freezeStableRows(entry, rendered, "stable rows no longer render as a prefix of the block");
		}
		if (priorRender && !priorExtends && !isRowPrefix(priorRender, stableRendered)) {
			return this.#freezeStableRows(entry, rendered, "stable rows changed within a width epoch");
		}
		entry.stableRows = published;
		// A private copy, like `renderedStableByWidth`: a renderer reusing its
		// buffer cannot change the rows the next proof relies on. When every
		// stable row was proven the old copy already holds them.
		if (previous === undefined || proven < stableRendered.length) {
			entry.verifiedRender = rendered.slice(0, stableRendered.length);
			entry.verifiedWidth = width;
		}
		// The prefix check above proves equal-length rows are byte-identical.
		// Reuse our snapshot then; copy new rows so mutable renderer buffers
		// cannot change the bytes checked on the next frame.
		if (priorRender === undefined || priorRender.length !== stableRendered.length) {
			entry.renderedStableByWidth.set(width, stableRendered.slice());
		}
		let perCount = entry.stableRowCountByWidth.get(width);
		if (perCount === undefined) {
			perCount = new Map();
			entry.stableRowCountByWidth.set(width, perCount);
		}
		perCount.set(published.length, stableRendered.length);
		return rendered;
	}

	/**
	 * Demote a drifting append-only publication: rows already written to native
	 * scrollback cannot be retracted, so keep the last good stable state for
	 * emitted-row slicing and stop mid-stream emission for this block. The block
	 * still renders and retires whole on finalization; worst case is the old
	 * finalize-time behavior plus a possible stale-byte seam in scrollback.
	 */
	#freezeStableRows(entry: TranscriptEntry, rendered: readonly string[], reason: string): readonly string[] {
		entry.stableFrozen = true;
		logger.warn("Append-only transcript block frozen", { reason, emitted: entry.emitted });
		return rendered;
	}

	#renderStablePrefix(entry: TranscriptEntry, count: number, width: number): readonly string[] {
		if (count === 0) return EMPTY_ROWS;
		const appendOnly = entry.component as Component & AppendOnlyTranscriptBlock;
		return this.#stampRows(
			entry,
			appendOnly.renderTranscriptStableRows(Math.min(count, entry.stableRows.length), width),
			width,
		);
	}

	/**
	 * Length-only variant of `#renderStablePrefix`: answers the projected
	 * emitted row count without re-rendering the prefix. The container only
	 * needs the length for slicing; the render call it replaced existed
	 * purely to read `.length` off the result.
	 */
	#projectedEmittedRowCount(entry: TranscriptEntry, index: number, width: number): number {
		const offered = this.#offered;
		const count = offered?.kind === "append" && offered.entry === index ? offered.emittedEnd : entry.emitted;
		if (count === 0) return 0;
		const perCount = entry.stableRowCountByWidth.get(width);
		const memo = perCount?.get(Math.min(count, entry.stableRows.length));
		if (memo !== undefined) return memo;
		return this.#renderStablePrefix(entry, count, width).length;
	}

	/**
	 * Size a progressive-append batch from the stable renders `#renderEntry`
	 * recorded at this width, without rendering any prefix. Each recorded count
	 * was checked to render as a byte prefix of every later one, and
	 * `renderedStableByWidth` holds the newest, so each count's rows are a
	 * prefix of it and the batch is one slice. Undefined when a count the walk
	 * needs was never recorded here (published between renders, or before a
	 * resize); the rendered walk then decides.
	 */
	#measuredAppendBatch(entry: TranscriptEntry, width: number, overflow: number): AppendBatch | undefined {
		const counts = entry.stableRowCountByWidth.get(width);
		const newest = entry.renderedStableByWidth.get(width);
		const target = entry.stableRows.length;
		if (counts === undefined || newest === undefined || counts.get(target) !== newest.length) return undefined;
		const start = entry.emitted === 0 ? 0 : counts.get(entry.emitted);
		if (start === undefined) return undefined;
		let emittedEnd = entry.emitted;
		let end = start;
		while (emittedEnd < target && end - start < overflow) {
			const next = counts.get(emittedEnd + 1);
			if (next === undefined) return undefined;
			if (next <= start) {
				if (emittedEnd === entry.emitted) {
					this.#freezeStableRows(entry, EMPTY_ROWS, "semantic row render added no suffix");
				}
				break;
			}
			end = next;
			emittedEnd += 1;
		}
		return { rows: emittedEnd > entry.emitted ? newest.slice(start, end) : EMPTY_ROWS, emittedEnd };
	}

	/**
	 * Size a progressive-append batch by rendering each further stable prefix:
	 * extend the emitted prefix until its new rows cover `overflow`, stopping
	 * at the first prefix that adds no row or stops extending the emitted one
	 * (freezing the block when that is the very next prefix).
	 */
	#renderedAppendBatch(entry: TranscriptEntry, width: number, overflow: number): AppendBatch {
		const before = this.#renderStablePrefix(entry, entry.emitted, width);
		let emittedEnd = entry.emitted;
		let after = before;
		while (emittedEnd < entry.stableRows.length && after.length - before.length < overflow) {
			const next = this.#renderStablePrefix(entry, emittedEnd + 1, width);
			if (!isRowPrefix(before, next) || next.length === before.length) {
				if (emittedEnd === entry.emitted) {
					this.#freezeStableRows(entry, EMPTY_ROWS, "semantic row render added no suffix");
				}
				break;
			}
			after = next;
			emittedEnd += 1;
		}
		return { rows: emittedEnd > entry.emitted ? after.slice(before.length) : EMPTY_ROWS, emittedEnd };
	}

	/**
	 * Record that pressure retirement is blocked behind a not-yet-settled
	 * frontier block, and log its identity once the episode outlives the grace
	 * period. A block that never finalizes (a dropped terminal event) pins the
	 * whole live region here with no visible symptom other than degraded
	 * one-line layout, so the log line is the only forensic trail.
	 */
	#notePinnedFrontier(): void {
		const entry = this.#entries[this.#frontier];
		if (entry === undefined) return;
		const now = Date.now();
		if (this.#pinnedFrontier?.index !== this.#frontier) {
			this.#pinnedFrontier = { index: this.#frontier, since: now, logged: false };
			return;
		}
		if (this.#pinnedFrontier.logged || now - this.#pinnedFrontier.since < PINNED_FRONTIER_WARN_MS) return;
		this.#pinnedFrontier.logged = true;
		logger.warn("Transcript retirement pinned by unfinalized frontier block", {
			component: entry.component.constructor.name,
			state: entry.state,
			mode: entry.mode,
			liveBlocks: this.#liveCount(),
		});
	}

	/**
	 * Compose entries `[start, end)` as one ordered retirement payload.
	 *
	 * `budgetMs` stops the walk after the first block that crosses it — always
	 * at least one block — and reports the index actually reached, so a single
	 * frame never renders more of a resumed ledger than it can afford (#12933).
	 * Callers that must emit a whole prefix (replay, shutdown flush, recompose
	 * of an already offered batch) omit it. `previous` continues a walk an
	 * earlier call split: the last block it emitted decides this range's first
	 * separator.
	 */
	#renderRange(
		start: number,
		end: number,
		width: number,
		trailingBlank: boolean,
		budgetMs?: number,
		previous?: Component,
	): OwnedRows & { end: number } {
		const rows: string[] = [];
		const owners: (Component | undefined)[] = [];
		const startedAt = budgetMs === undefined ? 0 : performance.now();
		let reached = start;
		for (let index = start; index < end; index++) {
			const entry = this.#entries[index]!;
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			// Only the range head is sliced by its emitted stable prefix; every other
			// entry renders whole, so the append-only verification pass (a second
			// full render of the block's stable prefix) is skipped for them. This
			// keeps a complete-ledger replay at one render per block.
			const rendered = index === start ? this.#renderEntry(entry, width) : this.#renderBlock(entry, width);
			const emittedRows = index === start ? this.#renderStablePrefix(entry, entry.emitted, width).length : 0;
			const block = rendered.slice(emittedRows);
			reached = index + 1;
			if (block.length > 0) {
				if (separatorRows(previous, entry.component)) {
					rows.push("");
					owners.push(undefined);
				}
				rows.push(...block);
				for (let row = 0; row < block.length; row++) owners.push(entry.component);
				previous = entry.component;
			}
			if (budgetMs !== undefined && performance.now() - startedAt >= budgetMs) break;
		}
		if (trailingBlank && previous !== undefined && this.#trailingSeparator(previous, reached, width)) {
			rows.push("");
			owners.push(undefined);
		}
		return { rows, owners, end: reached };
	}

	/** Retirement owns its trailing boundary, including across empty blocks or a batch split. */
	#trailingSeparator(previous: Component, start: number, width: number): number {
		if (!isToolActivityComponent(previous)) return 1;
		for (let index = start; index < this.#entries.length; index++) {
			const entry = this.#entries[index]!;
			if (this.#measuredRows(entry, width).length > 0) return separatorRows(previous, entry.component);
		}
		// Keep the final retirement padding used by flush and complete-ledger replay.
		return 1;
	}

	#renderReplay(width: number): OwnedRows {
		const replay = this.#renderRange(0, this.#frontier, width, true);
		this.#appendEmittedHead(replay, width);
		return replay;
	}

	/** A replay ends with the active append-only head's emitted stable prefix. */
	#appendEmittedHead(replay: OwnedRows, width: number): void {
		const head = this.#entries[this.#frontier];
		if (head?.mode !== "appendOnly" || head.emitted === 0) return;
		this.#setAllocation(head.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
		this.#renderEntry(head, width);
		const emitted = this.#renderStablePrefix(head, head.emitted, width);
		replay.rows.push(...emitted);
		for (let row = 0; row < emitted.length; row++) replay.owners.push(head.component);
	}

	/**
	 * The end of the committed ledger exactly as a complete replay would present
	 * it now: whole blocks from the end covering at least `tailRows` rows (fewer
	 * only when the ledger is shorter), then the active append-only head's
	 * emitted prefix. An offered, unacknowledged batch is not part of it. Costs
	 * about `tailRows` rows of rendering and changes no retirement state.
	 */
	ledgerTail(width: number, tailRows: number): TranscriptReplayCursor["tail"] {
		this.#syncEntries();
		const { rows, owners } = this.#ledgerTail(width, tailRows);
		return { rows, owners };
	}

	#ledgerTail(width: number, tailRows: number): OwnedRows & { split: number } {
		const frontier = this.#frontier;
		const head: OwnedRows = { rows: [], owners: [] };
		this.#appendEmittedHead(head, width);
		// Separators only add rows, so whole block heights bound the tail from below.
		// The tail keeps at least one visible committed block: the ledger's
		// trailing separator depends on the last one.
		let split = frontier;
		let rows = head.rows.length;
		let visible = false;
		while (split > 0 && (rows < tailRows || !visible)) {
			split--;
			const entry = this.#entries[split]!;
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const block = this.#renderBlock(entry, width).length;
			rows += block;
			visible ||= block > 0;
		}
		const blocks = this.#renderRange(split, frontier, width, true);
		blocks.rows.push(...head.rows);
		blocks.owners.push(...head.owners);
		return { rows: blocks.rows, owners: blocks.owners, split };
	}

	/**
	 * Start a replay of the committed ledger that renders its end first, so a
	 * presentation change can repaint the screen before the rest of history is
	 * rendered. `tail` is {@link ledgerTail}; `next` then renders the rows
	 * above it top-down. Supersedes a pending atomic replay. Undefined while a
	 * batch is offered and unacknowledged. Callers must stop using the cursor
	 * once the transcript is rebuilt or a committed block is removed.
	 */
	beginProgressiveReplay(width: number, tailRows: number): TranscriptReplayCursor | undefined {
		this.#syncEntries();
		this.#settleFinalized();
		if (this.#offered !== undefined) return undefined;
		this.#replayPending = false;
		this.#replayRequested = false;
		const blocks = this.#ledgerTail(width, tailRows);
		const split = blocks.split;
		// The separator above the tail's first block closes the last piece.
		const tailFirst = blocks.owners.find(owner => owner !== undefined);
		let position = 0;
		let previous: Component | undefined;
		return {
			tail: { rows: blocks.rows, owners: blocks.owners },
			next: budgetMs => {
				const piece = this.#renderRange(position, split, width, false, budgetMs, previous);
				position = piece.end;
				previous = piece.owners.findLast(owner => owner !== undefined) ?? previous;
				const done = position >= split;
				if (done && previous !== undefined && tailFirst !== undefined && separatorRows(previous, tailFirst)) {
					piece.rows.push("");
					piece.owners.push(undefined);
				}
				return { rows: piece.rows, owners: piece.owners, done };
			},
		};
	}

	#completeFullyEmittedHeads(width: number): void {
		while (this.#frontier < this.#entries.length) {
			const entry = this.#entries[this.#frontier]!;
			if (entry.mode !== "appendOnly" || entry.state !== "settled") return;
			const rendered = this.#measuredRows(entry, width);
			if (entry.emitted !== entry.stableRows.length) return;
			if (this.#renderStablePrefix(entry, entry.emitted, width).length !== rendered.length) return;
			this.#retireEntry(entry);
			this.#frontier++;
		}
	}

	#retireEntry(entry: TranscriptEntry): void {
		entry.state = "committed";
		entry.emitted = 0;
		entry.stableRows = EMPTY_STABLE_ROWS;
		entry.renderedStableByWidth = new Map();
		entry.stableRowCountByWidth = new Map();
		entry.verifiedRender = undefined;
		entry.trimSource = undefined;
		entry.trimmed = EMPTY_ROWS;
		entry.liveSource = undefined;
		entry.liveRows = EMPTY_ROWS;
	}

	#startReplay(): void {
		const head = this.#entries[this.#frontier];
		this.#replayPending = this.#frontier > 0 || (head?.mode === "appendOnly" && head.emitted > 0);
		this.#replayRequested = false;
	}

	/**
	 * One-row-per-block fallback for a live region that cannot fit the viewport.
	 * `behind` holds the older live blocks `renderViewport` deliberately left
	 * unrendered. Only its active blocks (few) and the newest settled block
	 * offering an emergency row are rendered, so the summary count and the
	 * surviving emergency row match a full walk without rendering the ledger.
	 */
	#renderEmergency(
		shown: readonly { entry: TranscriptEntry; index: number }[],
		behind: readonly { entry: TranscriptEntry; index: number }[],
		width: number,
		rows: number,
		frame: AnimationFrame,
	): readonly string[] {
		let hiddenBelow = 0;
		for (const candidate of behind) {
			if (candidate.entry.state !== "active") continue;
			if (this.#liveBlockRows(candidate.entry, candidate.index, width).length > 0) hiddenBelow++;
		}
		let behindEmergency: { candidate: { entry: TranscriptEntry; index: number }; row: string } | null | undefined;
		const findBehindEmergency = () => {
			if (behindEmergency !== undefined) return behindEmergency;
			behindEmergency = null;
			for (let index = behind.length - 1; index >= 0; index--) {
				const candidate = behind[index]!;
				if (candidate.entry.state !== "settled") continue;
				const block = candidate.entry.component as Component & FinalizableBlock;
				if (block.renderTranscriptBlockEmergencyRow === undefined) continue;
				if (this.#liveBlockRows(candidate.entry, candidate.index, width).length === 0) continue;
				const row = block.renderTranscriptBlockEmergencyRow(width);
				if (row === undefined) continue;
				behindEmergency = { candidate, row };
				break;
			}
			return behindEmergency;
		};
		let visibleRows = rows;
		let visible: { entry: TranscriptEntry; index: number }[] = [];
		let emergencyCandidate: { entry: TranscriptEntry; index: number } | undefined;
		let emergencyRow: string | undefined;
		let hiddenActive = 0;
		for (let attempt = 0; attempt < 2; attempt++) {
			visible = visibleRows > 0 ? shown.slice(-visibleRows) : [];
			emergencyCandidate = undefined;
			emergencyRow = undefined;
			const visibleStart = shown.length - visibleRows;
			for (let index = visibleStart - 1; index >= 0; index--) {
				const candidate = shown[index]!;
				const block = candidate.entry.component as Component & FinalizableBlock;
				const row =
					candidate.entry.state === "settled" ? block.renderTranscriptBlockEmergencyRow?.(width) : undefined;
				if (row === undefined) continue;
				emergencyCandidate = candidate;
				emergencyRow = row;
				visible = [candidate, ...visible.slice(1)];
				break;
			}
			if (emergencyCandidate === undefined) {
				const found = findBehindEmergency();
				if (found !== null) {
					emergencyCandidate = found.candidate;
					emergencyRow = found.row;
					visible = [found.candidate, ...visible.slice(1)];
				}
			}

			let activeTotal = hiddenBelow;
			for (const candidate of shown) {
				if (candidate.entry.state === "active") activeTotal++;
			}
			hiddenActive = activeTotal;
			for (const candidate of visible) {
				if (candidate.entry.state === "active") hiddenActive--;
			}
			// The summary row itself represents the newest active block when no
			// active row fits beside it; report only the additional backlog.
			if (hiddenActive === activeTotal && hiddenActive > 0) hiddenActive--;
			if (attempt === 0 && hiddenActive > 0) {
				visibleRows = Math.max(0, rows - 1);
				continue;
			}
			break;
		}

		const output = hiddenActive > 0 ? [`${hiddenActive} more transcript blocks active`] : [];
		const owners: (Component | undefined)[] = hiddenActive > 0 ? [undefined] : [];
		for (const candidate of visible) {
			if (candidate === emergencyCandidate) {
				output.push(emergencyRow ?? "");
				owners.push(candidate.entry.component);
				continue;
			}
			this.#setAllocation(candidate.entry.component, 1, frame);
			const rendered = this.#renderEntry(candidate.entry, width).slice(
				this.#projectedEmittedRowCount(candidate.entry, candidate.index, width),
			);
			output.push(rendered[0] ?? "");
			owners.push(candidate.entry.component);
		}
		const visibleOutput = output.slice(0, rows);
		this.#commitViewportSpans(owners, visibleOutput.length);
		return visibleOutput;
	}

	#setAllocation(component: Component, rows: number, frame: AnimationFrame): void {
		(component as Component & TranscriptPresentationTarget).setTranscriptAllocation?.(rows, frame);
	}

	#settleFinalized(): void {
		if (this.#openFrame !== undefined) {
			if (this.#frameSettled) return;
			this.#frameSettled = true;
		}
		for (let index = this.#frontier; index < this.#entries.length; index++) {
			const entry = this.#entries[index]!;
			// A completed message may acquire a read-result image or an async
			// conversion while still live. Only committed entries are immutable.
			entry.state = isFinalized(entry.component) ? "settled" : "active";
		}
	}

	#liveEntries(): Array<{ entry: TranscriptEntry; index: number }> {
		const start = this.#offered?.kind === "commit" ? this.#offered.end : this.#frontier;
		const entries = this.#entries;
		const cached = this.#frameLive;
		if (cached?.entries === entries && cached.start === start && cached.length === entries.length) return cached.live;
		const live: Array<{ entry: TranscriptEntry; index: number }> = [];
		for (let index = start; index < entries.length; index++) live.push({ entry: entries[index]!, index });
		if (this.#openFrame !== undefined) this.#frameLive = { entries, start, length: entries.length, live };
		return live;
	}

	#liveCount(): number {
		return this.#entries.length - this.#frontier;
	}

	/**
	 * Mirror `children` into `#entries`. The container's own add/remove/clear
	 * keep the two aligned, so the per-frame check stays off the committed
	 * ledger: external edits to the public `children` array are caught by array
	 * identity (replacement), length (push, removing splices), and an identity
	 * scan of the live tail (in-place reorders and index writes). Committed
	 * blocks are immutable history nothing reorders, and the scan skipping
	 * them keeps this proportional to the live tail rather than the session.
	 */
	#syncEntries(): void {
		const children = this.children;
		if (
			!this.#entriesUnverified &&
			children === this.#syncedChildren &&
			this.#entriesMatch(children, this.#frontier)
		) {
			return;
		}
		this.#entriesUnverified = false;
		this.#frameSettled = false;
		this.#syncedChildren = children;
		if (this.#entriesMatch(children, 0)) return;
		const existing = new Map(this.#entries.map(entry => [entry.component, entry]));
		this.#entries = this.children.map(component => existing.get(component) ?? createEntry(component));
		this.#frontier = this.#entries.findIndex(entry => entry.state !== "committed");
		if (this.#frontier < 0) this.#frontier = this.#entries.length;
	}

	/** Whether `#entries` has `children`'s length and components from `start` on. */
	#entriesMatch(children: readonly Component[], start: number): boolean {
		const entries = this.#entries;
		if (entries.length !== children.length) return false;
		for (let index = start; index < entries.length; index++) {
			if (entries[index]!.component !== children[index]) return false;
		}
		return true;
	}
}

/** Groups sibling rows into one conservative mutable semantic transcript block. */
export class TranscriptBlock extends Container {}
