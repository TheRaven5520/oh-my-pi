import { beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import {
	TranscriptContainer,
	type TranscriptStableRow,
	trimBlankEdges,
} from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { Component } from "@oh-my-pi/pi-tui";

class Block implements Component {
	#rows: string[];
	#finalized: boolean;
	allocations: number[] = [];

	constructor(rows: string[], finalized: boolean) {
		this.#rows = rows;
		this.#finalized = finalized;
	}

	finalize(rows: string[]): void {
		this.#rows = rows;
		this.#finalized = true;
	}

	isTranscriptBlockFinalized(): boolean {
		return this.#finalized;
	}

	setTranscriptAllocation(rows: number): void {
		this.allocations.push(rows);
	}

	render(): readonly string[] {
		return this.#rows;
	}
}

/** A live block the container recognizes as dynamic tool-activity. */
class ToolBlock extends Block {
	setToolActivityVisible(): void {}
}

/** A settled block whose render costs real wall-clock time, like a markdown-heavy message. */
class SlowBlock extends Block {
	#costMs: number;

	constructor(rows: string[], costMs: number) {
		super(rows, true);
		this.#costMs = costMs;
	}

	override render(): readonly string[] {
		const until = performance.now() + this.#costMs;
		while (performance.now() < until) {}
		return super.render();
	}
}

/** A settled block that records how often the container rendered it. */
class CountingBlock extends Block {
	renders = 0;

	constructor(rows: string[]) {
		super(rows, true);
	}

	override render(): readonly string[] {
		this.renders++;
		return super.render();
	}
}

function literalStableRow(row: string): TranscriptStableRow {
	return { key: row };
}

class AppendBlock extends Block {
	readonly transcriptBlockMode = "appendOnly" as const;
	#stable: readonly TranscriptStableRow[];
	#stableRender: readonly string[];

	constructor(rows: string[], stable: readonly string[], finalized = false) {
		super(rows, finalized);
		this.#stable = stable.map(literalStableRow);
		this.#stableRender = stable;
	}

	publish(rows: readonly string[]): void {
		this.#stable = rows.map(literalStableRow);
		this.#stableRender = rows;
	}

	publishStable(rows: readonly TranscriptStableRow[], rendered: readonly string[]): void {
		this.#stable = rows;
		this.#stableRender = rendered;
	}

	/** Change the block's full render without finalizing (e.g. hiding thinking). */
	revise(rows: string[]): void {
		this.finalize(rows);
	}

	resetTranscriptStableRows(): void {
		this.#stable = [];
		this.#stableRender = [];
	}

	getTranscriptStableRows(): readonly TranscriptStableRow[] {
		return this.#stable;
	}

	renderTranscriptStableRows(count: number, _width: number): readonly string[] {
		return this.#stableRender.slice(0, count);
	}
}

class ReflowingAppendBlock implements Component {
	readonly transcriptBlockMode = "appendOnly" as const;
	#finalized = false;
	readonly #stable: TranscriptStableRow = { key: "abcdefgh" };

	isTranscriptBlockFinalized(): boolean {
		return this.#finalized;
	}

	finalize(): void {
		this.#finalized = true;
	}

	getTranscriptStableRows(): readonly TranscriptStableRow[] {
		return [this.#stable];
	}

	renderTranscriptStableRows(count: number, width: number): readonly string[] {
		if (count <= 0) return [];
		const rows: string[] = [];
		for (let offset = 0; offset < 8; offset += width) rows.push("abcdefgh".slice(offset, offset + width));
		return rows;
	}

	render(width: number): readonly string[] {
		return [...this.renderTranscriptStableRows(1, width), this.#finalized ? "final" : "partial"];
	}
}
const finalAnswer: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Reasoning first" },
		{ type: "text", text: "## Implemented" },
	],
	api: "openai-codex-responses",
	provider: "openai-codex",
	model: "gpt-5.6-sol",
	stopReason: "stop",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: 1,
};

const frame = { tick: 0, now: 0 };

describe("TranscriptContainer", () => {
	it("groups adjacent tools and separates text in measurements, retirement, replay and span mapping", () => {
		const transcript = new TranscriptContainer();
		const first = new ToolBlock(["read source"], true);
		const second = new ToolBlock(["grep pattern"], true);
		const answer = new Block(["final answer"], false);
		transcript.addChild(first);
		transcript.addChild(second);
		transcript.addChild(answer);
		const rows = ["read source", "grep pattern", "", "final answer"];
		expect(transcript.render(80)).toEqual(rows);
		expect(transcript.liveRowCount(80)).toBe(4);
		expect(transcript.liveRowCount(80, 4)).toBe(4);
		expect(transcript.liveRowCount(80, 1)).toBe(2);
		expect(transcript.peekFinalizedBatch(80, 4)).toBeUndefined();
		expect(transcript.renderViewport(80, 4, frame)).toEqual(rows);
		expect(transcript.getChildStartRow(second)).toBe(1);
		expect(transcript.getChildStartRow(answer)).toBe(3);
		expect(transcript.getLastViewportSpans()).toEqual([
			{ component: first, start: 0, end: 1 },
			{ component: second, start: 1, end: 2 },
			{ component: answer, start: 3, end: 4 },
		]);
		const retired = transcript.peekFinalizedBatch(80, 3)!;
		expect(retired.rows).toEqual(["read source"]);
		expect(retired.owners).toEqual([first]);
		expect(transcript.rerenderOfferedBatch(60)?.rows).toEqual(["read source"]);
		transcript.acknowledgeFinalizedBatch(retired.id);
		expect(transcript.renderViewport(80, 3, frame)).toEqual(["grep pattern", "", "final answer"]);
		expect(transcript.liveRowCount(80)).toBe(3);
		transcript.beginReplay();
		const replay = transcript.peekReplayBatch(60)!;
		expect(replay.rows).toEqual(["read source"]);
		expect(replay.owners).toEqual([first]);
		transcript.acknowledgeFinalizedBatch(replay.id);
		expect(transcript.renderTail(60, 3)).toEqual(["grep pattern", "", "final answer"]);
		expect(transcript.renderViewport(60, 3, frame)).toEqual(["grep pattern", "", "final answer"]);
		expect(transcript.getLastViewportSpans()).toEqual([
			{ component: second, start: 0, end: 1 },
			{ component: answer, start: 2, end: 3 },
		]);
		const next = transcript.peekFinalizedBatch(60, 1)!;
		expect(next.rows).toEqual(["grep pattern", ""]);
		expect(next.owners).toEqual([second, undefined]);
		transcript.acknowledgeFinalizedBatch(next.id);
		transcript.beginReplay();
		expect(transcript.peekReplayBatch(60)?.rows).toEqual(["read source", "grep pattern", ""]);
	});

	it("skips empty blocks while grouping tools and preserving both text boundaries", () => {
		const transcript = new TranscriptContainer();
		const prompt = new Block(["prompt"], true);
		const first = new ToolBlock(["", "read", "preview", ""], true);
		const hidden = new Block(["", " "], true);
		const second = new ToolBlock(["grep", "match"], true);
		const answer = new Block(["answer"], false);
		for (const block of [prompt, first, hidden, second, answer]) transcript.addChild(block);
		const rows = ["prompt", "", "read", "preview", "grep", "match", "", "answer"];
		expect(transcript.render(80)).toEqual(rows);
		expect(transcript.liveRowCount(80)).toBe(rows.length);
		expect(transcript.renderViewport(80, rows.length, frame)).toEqual(rows);
		expect(transcript.getChildStartRow(hidden)).toBeUndefined();
		for (let cap = 0; cap <= rows.length + 1; cap++) {
			expect(transcript.renderTail(60, cap)).toEqual(cap === 0 ? [] : rows.slice(-cap));
		}
		const retired = transcript.peekFinalizedBatch(80, 4)!;
		expect(retired.rows).toEqual(["prompt", "", "read", "preview"]);
		expect(retired.owners).toEqual([prompt, undefined, first, first]);
		transcript.acknowledgeFinalizedBatch(retired.id);
		expect(transcript.liveRowCount(80)).toBe(4);
		expect(transcript.renderViewport(80, 4, frame)).toEqual(["grep", "match", "", "answer"]);
		transcript.beginReplay();
		expect(transcript.peekReplayBatch(60)?.rows).toEqual(retired.rows);
	});

	it("measures progressive tool emission without reserving a tool-to-tool separator", () => {
		const transcript = new TranscriptContainer();
		const first = new (class extends AppendBlock {
			setToolActivityVisible(): void {}
		})(["stable one", "stable two", "partial"], ["stable one", "stable two"]);
		const second = new ToolBlock(["next tool"], true);
		const answer = new Block(["answer"], false);
		for (const block of [first, second, answer]) transcript.addChild(block);
		expect(transcript.liveRowCount(80)).toBe(6);
		const emitted = transcript.peekFinalizedBatch(80, 5)!;
		expect(emitted.rows).toEqual(["stable one"]);
		expect(transcript.liveRowCount(80)).toBe(5);
		expect(transcript.renderViewport(80, 5, frame)).toEqual(["stable two", "partial", "next tool", "", "answer"]);
		transcript.acknowledgeFinalizedBatch(emitted.id);
		transcript.beginReplay();
		const replay = transcript.peekReplayBatch(60)!;
		expect(replay.rows).toEqual(["stable one"]);
		transcript.acknowledgeFinalizedBatch(replay.id);
		first.finalize(["stable one", "stable two", "final"]);
		const remainingStable = transcript.peekFinalizedBatch(60, 3)!;
		expect(remainingStable.rows).toEqual(["stable two"]);
		transcript.acknowledgeFinalizedBatch(remainingStable.id);
		const retired = transcript.peekFinalizedBatch(60, 3)!;
		expect(retired.rows).toEqual(["final"]);
		expect(retired.owners).toEqual([first]);
		transcript.acknowledgeFinalizedBatch(retired.id);
		transcript.beginReplay();
		expect(transcript.peekReplayBatch(60)?.rows).toEqual(["stable one", "stable two", "final"]);
	});

	it("preserves the grouped boundary before an emitted active head during replay", () => {
		const transcript = new TranscriptContainer();
		const first = new ToolBlock(["completed tool"], true);
		const streaming = new (class extends AppendBlock {
			setToolActivityVisible(): void {}
		})(["stable", "partial"], ["stable"]);
		transcript.addChild(first);
		transcript.addChild(streaming);
		const retired = transcript.peekFinalizedBatch(80, 2)!;
		expect(retired.rows).toEqual(["completed tool"]);
		transcript.acknowledgeFinalizedBatch(retired.id);
		const emitted = transcript.peekFinalizedBatch(80, 1)!;
		expect(emitted.rows).toEqual(["stable"]);
		transcript.acknowledgeFinalizedBatch(emitted.id);
		transcript.beginReplay();
		const replay = transcript.peekReplayBatch(60)!;
		expect(replay.rows).toEqual(["completed tool", "stable"]);
		expect(replay.owners).toEqual([first, streaming]);
		expect(transcript.rerenderOfferedBatch(40)?.rows).toEqual(replay.rows);
		transcript.acknowledgeFinalizedBatch(replay.id);
		expect(transcript.liveRowCount(40)).toBe(1);
		expect(transcript.renderViewport(40, 1, frame)).toEqual(["partial"]);
		expect(transcript.getLastViewportSpans()).toEqual([{ component: streaming, start: 0, end: 1 }]);
	});

	it("spends grouped squeeze space on explicit inspection before text and keeps emergency bounds", () => {
		const transcript = new TranscriptContainer();
		const inspected = new (class extends ToolBlock {
			prioritizeTranscriptAllocation(): boolean {
				return true;
			}
		})(["read", "preview one", "preview two"], false);
		const second = new ToolBlock(["grep", "match one", "match two"], false);
		const answer = new Block(["answer one", "answer two"], false);
		for (const block of [inspected, second, answer]) transcript.addChild(block);
		expect(transcript.renderViewport(80, 7, frame)).toEqual([
			"read",
			"preview one",
			"preview two",
			"match two",
			"",
			"answer one",
			"answer two",
		]);
		expect(inspected.allocations.at(-1)).toBe(3);
		expect(second.allocations.at(-1)).toBe(1);
		expect(answer.allocations.at(-1)).toBe(2);
		expect(transcript.getLastViewportSpans()).toEqual([
			{ component: inspected, start: 0, end: 3 },
			{ component: second, start: 3, end: 4 },
			{ component: answer, start: 5, end: 7 },
		]);
		expect(transcript.renderViewport(80, 4, frame)).toEqual(["preview two", "match two", "", "answer two"]);
		expect(transcript.renderViewport(80, 3, frame)).toEqual(["preview two", "match two", "answer two"]);
		for (const capacity of [0, 1, 2]) {
			expect(transcript.renderViewport(80, capacity, frame).length).toBeLessThanOrEqual(capacity);
			for (const span of transcript.getLastViewportSpans()) {
				expect(span.start).toBeGreaterThanOrEqual(0);
				expect(span.end).toBeLessThanOrEqual(capacity);
			}
		}
		for (const block of [inspected, second, answer]) {
			expect(block.allocations.every(Number.isInteger)).toBe(true);
		}
	});

	it("preserves retirement while externally reordered and replaced live children settle", () => {
		const transcript = new TranscriptContainer();
		const archived = new Block(["archived"], true);
		transcript.addChild(archived);
		const history = transcript.peekFlushBatch(80);
		if (!history) throw new Error("Expected history batch");
		transcript.acknowledgeFinalizedBatch(history.id);
		const first = new Block(["first"], false);
		const second = new Block(["second"], false);
		transcript.addChild(first);
		transcript.addChild(second);
		transcript.children.splice(1, 2, second, first);
		expect(transcript.renderViewport(80, 10, frame)).toEqual(["second", "", "first"]);
		const replacement = new Block(["replacement"], false);
		const external = [archived, second, replacement];
		transcript.children = external;
		expect(transcript.renderViewport(80, 10, frame)).toEqual(["second", "", "replacement"]);
		external[1] = first;
		first.finalize(["first done"]);
		replacement.finalize(["replacement done"]);
		const final = transcript.peekFlushBatch(80);
		expect(final?.rows).toEqual(["first done", "", "replacement done", ""]);
		if (!final) throw new Error("Expected live retirement batch");
		transcript.acknowledgeFinalizedBatch(final.id);
		expect(transcript.peekFlushBatch(80)).toBeUndefined();
		transcript.beginReplay();
		expect(transcript.peekReplayBatch(80)?.rows).toEqual(["archived", "", "first done", "", "replacement done", ""]);
	});

	it("captures mutable by default and append-only declarations permanently", () => {
		const transcript = new TranscriptContainer();
		const mutable = new Block(["mutable"], false) as Block & {
			transcriptBlockMode?: "appendOnly";
			getTranscriptStableRows?: () => readonly TranscriptStableRow[];
		};
		transcript.addChild(mutable);
		mutable.transcriptBlockMode = "appendOnly";
		mutable.getTranscriptStableRows = () => [literalStableRow("mutable")];
		transcript.addChild(new AppendBlock(["stable", "partial"], ["stable"]));

		expect(transcript.blockModes()).toEqual(["mutable", "appendOnly"]);
	});

	it("freezes a retracting publication and keeps rendering the block", () => {
		const transcript = new TranscriptContainer();
		const block = new AppendBlock(["one", "two"], ["one"]);
		transcript.addChild(block);
		expect(transcript.renderViewport(80, 2, frame)).toEqual(["one", "two"]);

		// Retraction cannot be honored (rows may already sit in scrollback):
		// the block demotes to finalize-time retirement but never fails a render.
		block.publish(["changed"]);
		expect(transcript.renderViewport(80, 2, frame)).toEqual(["one", "two"]);
		expect(transcript.blockModes()).toEqual(["appendOnly"]);
	});

	it("freezes drifted stable bytes, keeps the emitted slice, and retires the remainder once", () => {
		const transcript = new TranscriptContainer();
		const block = new AppendBlock(["one", "two"], ["one"]);
		transcript.addChild(block);
		expect(transcript.renderViewport(80, 2, frame)).toEqual(["one", "two"]);

		const emitted = transcript.peekFinalizedBatch(80, 0)!;
		expect(emitted.rows).toEqual(["one"]);
		transcript.acknowledgeFinalizedBatch(emitted.id);

		// Published bytes drift (e.g. a mid-stream theme change): the emitted
		// slice stays retired, the live tail keeps rendering, and no further
		// mid-stream row is offered.
		block.publishStable([literalStableRow("one"), literalStableRow("two")], ["one", "changed physical row"]);
		expect(transcript.renderViewport(80, 2, frame)).toEqual(["two"]);
		expect(transcript.peekFinalizedBatch(80, 0)).toBeUndefined();

		// Finalization retires exactly the un-emitted suffix.
		block.finalize(["one", "two"]);
		expect(transcript.peekFinalizedBatch(80, 0)?.rows).toEqual(["two", ""]);
	});

	it("freezes same-length drift in a reused render buffer without changing emitted history", () => {
		const transcript = new TranscriptContainer();
		const stableRender = ["one"];
		const fullRender = ["one", "tail"];
		const block = new (class extends AppendBlock {
			override renderTranscriptStableRows(count: number): readonly string[] {
				return count === stableRender.length ? stableRender : stableRender.slice(0, count);
			}
		})(fullRender, stableRender);
		transcript.addChild(block);

		const emitted = transcript.peekFinalizedBatch(80, 1);
		if (!emitted) throw new Error("Expected stable history batch");
		transcript.acknowledgeFinalizedBatch(emitted.id);

		stableRender[0] = "changed";
		fullRender[0] = "changed";
		expect(transcript.renderViewport(80, 2, frame)).toEqual(["tail"]);
		expect(emitted.rows).toEqual(["one"]);

		// Restoring the old prefix does not unfreeze publication.
		stableRender.splice(0, 1, "one", "two");
		fullRender.splice(0, 2, "one", "two", "tail");
		block.publish(stableRender);
		expect(transcript.peekFinalizedBatch(80, 0)).toBeUndefined();
	});

	it("freezes when the block render drifts inside a stable prefix verified on earlier frames", () => {
		const transcript = new TranscriptContainer();
		const block = new AppendBlock(["one", "two", "tail"], ["one"]);
		transcript.addChild(block);
		expect(transcript.renderViewport(80, 5, frame)).toEqual(["one", "two", "tail"]);
		expect(transcript.renderViewport(80, 5, frame)).toEqual(["one", "two", "tail"]);

		// The render rewrites the published row while the stable rows stay put:
		// those bytes may already be history, so mid-stream emission stops and
		// the block retires whole instead of appending the newer stable row.
		block.revise(["ONE", "two", "tail"]);
		block.publish(["one", "two"]);
		expect(transcript.peekFinalizedBatch(80, 0)?.rows).toEqual(["ONE", "two", "tail", ""]);
	});

	it("emits only the stable current head under row pressure", () => {
		const transcript = new TranscriptContainer();
		const head = new Block(["mutable head"], false);
		const later = new AppendBlock(["later stable", "later partial"], ["later stable"]);
		transcript.addChild(head);
		transcript.addChild(later);

		expect(transcript.peekFinalizedBatch(80, 1)).toBeUndefined();

		head.finalize(["mutable head"]);
		const retired = transcript.peekFinalizedBatch(80, 1);
		expect(retired?.rows).toEqual(["mutable head", ""]);
		transcript.acknowledgeFinalizedBatch(retired!.id);

		const emitted = transcript.peekFinalizedBatch(80, 1);
		expect(emitted?.rows).toEqual(["later stable"]);
		expect(transcript.renderViewport(80, 1, frame)).toEqual(["later partial"]);
	});

	it("counts multi-row snapshot prefixes by rendered rows, not snapshot count", () => {
		// One snapshot rendering to 4 physical rows: the old min(rows, count)
		// memo returned 1 row for count=1 and the container redrew retired
		// content into the live region. The per-(width,count) memo returns
		// the real rendered length.
		const transcript = new TranscriptContainer();
		const block = new ReflowingAppendBlock();
		transcript.addChild(block);
		// Prime the container through a live-count pass at width 2: one
		// snapshot -> 4 physical rows.
		transcript.liveRowCount(2);
		transcript.liveRowCount(2);
		const viewport = transcript.renderViewport(2, 10, frame);
		expect(viewport.length).toBeGreaterThan(1);
	});

	it("retires only the un-emitted final suffix", () => {
		const transcript = new TranscriptContainer();
		const block = new AppendBlock(["one", "two", "partial"], ["one", "two"]);
		transcript.addChild(block);

		const first = transcript.peekFinalizedBatch(80, 2)!;
		expect(first.rows).toEqual(["one"]);
		transcript.acknowledgeFinalizedBatch(first.id);
		const second = transcript.peekFinalizedBatch(80, 1)!;
		expect(second.rows).toEqual(["two"]);
		transcript.acknowledgeFinalizedBatch(second.id);

		block.finalize(["one", "two", "final"]);
		const suffix = transcript.peekFinalizedBatch(80, 0)!;
		expect(suffix.rows).toEqual(["final", ""]);
	});

	it("advances a fully emitted finalized head without a physical write", () => {
		const transcript = new TranscriptContainer();
		const block = new AppendBlock(["complete"], ["complete"]);
		transcript.addChild(block);
		const emitted = transcript.peekFinalizedBatch(80, 0)!;
		transcript.acknowledgeFinalizedBatch(emitted.id);

		block.finalize(["complete"]);
		expect(transcript.peekFinalizedBatch(80, 0)).toBeUndefined();
		expect(transcript.blockStates()).toEqual(["committed"]);
		expect(transcript.render(80)).toEqual(["complete"]);
		transcript.beginReplay();
		expect(transcript.peekReplayBatch(80)?.rows).toEqual(["complete", ""]);
	});

	it("replays and retires semantic stable rows after they reflow at a new width", () => {
		const transcript = new TranscriptContainer();
		const block = new ReflowingAppendBlock();
		transcript.addChild(block);

		const emitted = transcript.peekFinalizedBatch(4, 2)!;
		expect(emitted.rows).toEqual(["abcd", "efgh"]);
		transcript.acknowledgeFinalizedBatch(emitted.id);
		expect(transcript.renderViewport(8, 1, frame)).toEqual(["partial"]);

		transcript.beginReplay();
		const replay = transcript.peekReplayBatch(8)!;
		expect(replay.rows).toEqual(["abcdefgh"]);
		transcript.acknowledgeFinalizedBatch(replay.id);

		block.finalize();
		const suffix = transcript.peekFinalizedBatch(8, 0)!;
		expect(suffix.rows).toEqual(["final", ""]);
	});

	it("drops emitted stable rows on reset so a replay honors a hidden presentation (#10177)", () => {
		const transcript = new TranscriptContainer();
		// A thinking block whose reasoning prefix streams into scrollback ahead of
		// its answer while the whole block is still the live frontier head.
		const block = new AppendBlock(["reasoning one", "reasoning two", "answer"], ["reasoning one", "reasoning two"]);
		transcript.addChild(block);

		// Under pressure the finished rows the overflow needs retire in one batch.
		const first = transcript.peekFinalizedBatch(80, 1)!;
		expect(first.rows).toEqual(["reasoning one", "reasoning two"]);
		transcript.acknowledgeFinalizedBatch(first.id);
		expect(transcript.emittedStableRows()).toEqual([2]);

		// Ctrl+T hides thinking: the block now renders only its answer and drops
		// its published reasoning snapshots. resetStableEmission forgets the
		// emitted prefix so the paired destructive replay does not resurrect the
		// captured reasoning that visibly streamed into scrollback.
		block.revise(["answer"]);
		transcript.resetStableEmission();
		expect(transcript.emittedStableRows()).toEqual([0]);

		transcript.beginReplay();
		expect(transcript.peekReplayBatch(80)).toBeUndefined();
		expect(transcript.renderViewport(80, 5, frame)).toEqual(["answer"]);
	});

	beforeAll(async () => {
		await initTheme(false);
	});

	it("keeps settled blocks live while the viewport has room", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["settled"], true));
		transcript.addChild(new Block(["streaming"], false));

		// Both fit: nothing retires, the settled block still renders live.
		expect(transcript.peekFinalizedBatch(80, 10)).toBeUndefined();
		expect(transcript.renderViewport(80, 10, frame)).toEqual(["settled", "", "streaming"]);
	});

	it("retires the settled prefix only under capacity pressure, in order", () => {
		const transcript = new TranscriptContainer();
		const first = new Block(["first final"], true);
		const second = new Block(["second live", "row", "row"], false);
		transcript.addChild(first);
		transcript.addChild(second);

		// 5 rows fit everything (1 + separator + 3).
		expect(transcript.peekFinalizedBatch(80, 5)).toBeUndefined();
		// 3 rows force the settled prefix out.
		expect(transcript.peekFinalizedBatch(80, 3)?.rows).toEqual(["first final", ""]);
	});

	it("never retires a finalized successor past an active predecessor", () => {
		const transcript = new TranscriptContainer();
		const active = new Block(["active live"], false);
		const settled = new Block(["settled final"], true);
		transcript.addChild(active);
		transcript.addChild(settled);

		// Pressure exists but the prefix starts with an active block: no batch,
		// and both blocks still render (clipped by the viewport).
		expect(transcript.peekFinalizedBatch(80, 1)).toBeUndefined();
		expect(transcript.renderViewport(80, 10, frame)).toEqual(["active live", "", "settled final"]);

		active.finalize(["active final"]);
		// Capacity 1 fits the remaining settled block, so only the first retires.
		expect(transcript.peekFinalizedBatch(80, 1)?.rows).toEqual(["active final", ""]);
	});

	it("reoffers an unacknowledged batch and retires it exactly once", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["final one"], true));
		transcript.addChild(new Block(["final two"], true));
		const first = transcript.peekFinalizedBatch(80, 0);
		const second = transcript.peekFinalizedBatch(80, 50);

		expect(second).toEqual(first);
		if (first === undefined) throw new Error("expected a batch under zero capacity");
		transcript.acknowledgeFinalizedBatch(first.id);
		// Committed blocks leave the live tail and never render again.
		expect(transcript.renderViewport(80, 10, frame)).toEqual([]);
		expect(transcript.peekFinalizedBatch(80, 10)).toBeUndefined();
	});

	it("excludes an offered batch from the live viewport in the same frame", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["old settled"], true));
		transcript.addChild(new Block(["fresh live"], false));

		const batch = transcript.peekFinalizedBatch(80, 1);
		expect(batch?.rows).toEqual(["old settled", ""]);
		expect(transcript.renderViewport(80, 1, frame)).toEqual(["fresh live"]);
	});

	it("never replays a frame's measurements after the block changes outside that frame", () => {
		const transcript = new TranscriptContainer();
		const block = new Block(["draft"], false);
		transcript.addChild(block);
		const first = { tick: 0, now: 0 };
		transcript.beginFrame(first);
		expect(transcript.liveRowCount(80)).toBe(1);
		expect(transcript.renderViewport(80, 5, first)).toEqual(["draft"]);

		// The viewport closed the frame: a later peek measures the change.
		block.finalize(["revised", "twice"]);
		expect(transcript.liveRowCount(80)).toBe(2);

		// A viewport for a different frame discards the open frame's measurements.
		transcript.beginFrame({ tick: 1, now: 16 });
		expect(transcript.peekFinalizedBatch(80, 5)).toBeUndefined();
		block.finalize(["late"]);
		expect(transcript.renderViewport(80, 5, { tick: 2, now: 32 })).toEqual(["late"]);
	});

	it("assigns one row per live block until pressure requires aggregation", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["first"], false));
		transcript.addChild(new Block(["second"], false));

		expect(transcript.renderViewport(80, 2, frame)).toEqual(["first", "second"]);
		expect(transcript.canAdmit(2)).toBe(false);
		expect(transcript.renderViewport(80, 1, frame)).toEqual(["1 more transcript blocks active"]);
	});
	it("does not report settled resume backlog as active", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["settled one"], true));
		transcript.addChild(new Block(["settled two"], true));
		transcript.addChild(new Block(["current tool"], false));

		// The welcome header can consume the first history offer, leaving the
		// settled transcript prefix live for one frame while it drains next.
		expect(transcript.renderViewport(80, 1, frame)).toEqual(["current tool"]);
	});
	it("retires a resumed ledger across frames instead of one blocking batch (#12933)", () => {
		const transcript = new TranscriptContainer();
		const blocks = Array.from({ length: 6 }, (_, index) => new SlowBlock([`block ${index}`], 4));
		for (const block of blocks) transcript.addChild(block);

		const drained: string[] = [];
		let batches = 0;
		for (let batch = transcript.peekFinalizedBatch(80, 0); batch !== undefined;) {
			drained.push(...batch.rows);
			transcript.acknowledgeFinalizedBatch(batch.id);
			if (++batches > blocks.length) throw new Error("retirement did not converge");
			batch = transcript.peekFinalizedBatch(80, 0);
		}

		// The whole backlog would block the frame that first paints it, so a
		// batch stops at the render budget and the rest follows on later frames.
		expect(batches).toBeGreaterThan(1);
		// Chunking must not reorder, drop, or duplicate a single scrollback row.
		expect(drained.filter(row => row !== "")).toEqual(blocks.map((_, index) => `block ${index}`));
		expect(transcript.blockStates()).toEqual(blocks.map(() => "committed"));
	});

	it("leaves the backlog behind the screen unrendered while painting (#12933)", () => {
		const transcript = new TranscriptContainer();
		const blocks = Array.from({ length: 40 }, (_, index) => new CountingBlock([`row ${index}`]));
		for (const block of blocks) transcript.addChild(block);

		expect(transcript.renderViewport(80, 4, frame)).toEqual(["row 36", "row 37", "row 38", "row 39"]);
		// Only the viewport tail, plus the one block that proves the overflow,
		// costs a render; a resumed session's backlog never does.
		expect(blocks.slice(0, 34).map(block => block.renders)).toEqual(blocks.slice(0, 34).map(() => 0));
		expect(blocks[39]!.renders).toBeGreaterThan(0);
	});

	it("keeps an emergency row from a block behind the bounded viewport walk", () => {
		class HintBlock extends Block {
			renderTranscriptBlockEmergencyRow(): string {
				return "hint";
			}
		}
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["running"], false));
		transcript.addChild(new HintBlock(["hint body"], true));
		for (let index = 0; index < 5; index++) transcript.addChild(new Block([`settled ${index}`], true));

		expect(transcript.renderViewport(80, 2, frame)).toEqual(["hint", "settled 4"]);
	});

	it("does not count empty active blocks behind the viewport as hidden work", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["running"], false));
		transcript.addChild(new Block([], false));
		for (let index = 0; index < 4; index++) transcript.addChild(new Block([`settled ${index}`], true));

		expect(transcript.renderViewport(80, 2, frame)).toEqual(["settled 2", "settled 3"]);
	});

	it("excludes empty blocks so pressure never emits blank rows (issue 9483)", () => {
		const transcript = new TranscriptContainer();
		// Text blocks interleaved with empty (hidden tool-activity) blocks that
		// render nothing but stay live until retired.
		for (let i = 0; i < 6; i++) {
			transcript.addChild(new Block([`t${i}a`, `t${i}b`, `t${i}c`], true));
			for (let j = 0; j < 8; j++) transcript.addChild(new Block([], true));
		}
		// Under pressure every row carries real text, apart from single
		// separators between real blocks — no block's tail is dropped as blank padding.
		const out = transcript.renderViewport(80, 12, frame);
		expect(out).toHaveLength(12);
		expect(
			out.every(
				(row, index) => /\S/.test(row) || (/\S/.test(out[index - 1] ?? "") && /\S/.test(out[index + 1] ?? "")),
			),
		).toBe(true);
	});

	it("empty blocks do not reserve capacity from real text under pressure (issue 9483)", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["A1", "A2", "A3", "A4"], true));
		transcript.addChild(new Block([], true));
		transcript.addChild(new Block(["B1", "B2", "B3", "B4"], true));
		transcript.addChild(new Block([], true));
		transcript.addChild(new Block(["C1", "C2", "C3", "C4"], true));
		// Capacity 10 fits every real block plus its separator once the two
		// empty blocks stop stealing a base row each; older blocks keep their tails.
		const out = transcript.renderViewport(80, 10, frame);
		expect(out).toEqual(["A4", "", "B2", "B3", "B4", "", "C1", "C2", "C3", "C4"]);
	});

	it("keeps tool groups contiguous with full previews and when squeezed", () => {
		const transcript = new TranscriptContainer();
		for (let index = 0; index < 6; index++) {
			transcript.addChild(
				new ToolBlock(
					Array.from({ length: 6 }, (_, row) => `tool ${index} row ${row}`),
					false,
				),
			);
		}
		// No tool separators: all six previews fit without squeezing.
		const out = transcript.renderViewport(80, 36, frame);
		expect(out).toHaveLength(36);
		expect(out.every(row => row !== "")).toBe(true);
		expect(transcript.liveRowCount(80)).toBe(36);
		const tight = transcript.renderViewport(80, 8, frame);
		expect(tight).toEqual([
			"tool 0 row 5",
			"tool 1 row 5",
			"tool 2 row 5",
			"tool 3 row 5",
			"tool 4 row 5",
			"tool 5 row 3",
			"tool 5 row 4",
			"tool 5 row 5",
		]);
		expect(tight.every(row => row !== "")).toBe(true);
	});

	it("keeps a completed assistant answer visible behind an active prefix", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["stale active"], false));
		transcript.addChild(new AssistantMessageComponent(finalAnswer));
		transcript.addChild(new Block(["continued turn"], false));
		transcript.addChild(new Block(["task running"], false));

		expect(transcript.peekFinalizedBatch(80, 3)).toBeUndefined();
		const rows = transcript.renderViewport(80, 3, frame);
		expect(rows[0]).toBe("2 more transcript blocks active");
		expect(Bun.stripANSI(rows[1] ?? "").trim()).toBe("Implemented");
		expect(rows[2]).toBe("task running");
	});

	it("gives surplus rows to assistant text before a growing tool card (issue 9718)", () => {
		const transcript = new TranscriptContainer();
		const assistant = new Block(["A1", "A2", "A3", "A4"], false);
		const tool = new ToolBlock(["T1", "T2", "T3", "T4"], false);
		transcript.addChild(assistant);
		transcript.addChild(tool);
		// Capacity 5 keeps one separator and one row per block. The remaining
		// two rows go to assistant text before the growing tool card.
		const out = transcript.renderViewport(80, 5, frame);
		expect(out).toEqual(["A2", "A3", "A4", "", "T4"]);
		expect(assistant.allocations.at(-1)).toBe(3);
		expect(tool.allocations.at(-1)).toBe(1);
	});

	it("permits removing settled blocks until they are offered or committed", () => {
		const transcript = new TranscriptContainer();
		const settled = new Block(["settled snapshot"], true);
		const live = new Block(["live", "live", "live"], false);
		transcript.addChild(settled);
		transcript.addChild(live);

		// Settled but still in the mutable viewport: removable without a trace,
		// so a follow-up displaceable snapshot can retract it.
		expect(transcript.canRemoveBlock(settled)).toBe(true);

		// Offered to the terminal: mid-write, no longer removable.
		const batch = transcript.peekFinalizedBatch(80, 2);
		expect(batch?.rows).toEqual(["settled snapshot", ""]);
		expect(transcript.canRemoveBlock(settled)).toBe(false);

		// Committed: immutable history; removal must be refused outright.
		transcript.acknowledgeFinalizedBatch(batch!.id);
		expect(transcript.canRemoveBlock(settled)).toBe(false);
		transcript.removeChild(settled);
		expect(transcript.blockStates()).toEqual(["committed", "active"]);
	});

	it("replays committed history without rewinding lifecycle state", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["final"], true));
		const first = transcript.peekFinalizedBatch(80, 0);
		if (first === undefined) throw new Error("expected initial batch");
		transcript.acknowledgeFinalizedBatch(first.id);
		expect(transcript.blockStates()).toEqual(["committed"]);

		transcript.beginReplay();
		expect(transcript.renderViewport(80, 10, frame)).toEqual([]);
		const replay = transcript.peekFinalizedBatch(80, 10);
		expect(replay?.id).toBeGreaterThan(first.id);
		expect(replay?.rows).toEqual(["final", ""]);
		transcript.acknowledgeFinalizedBatch(replay!.id);
		expect(transcript.blockStates()).toEqual(["committed"]);
		expect(transcript.peekFinalizedBatch(80, 0)).toBeUndefined();
	});

	it("flushes a finalized prefix without viewport pressure", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["fits"], true));

		expect(transcript.peekFinalizedBatch(80, 10)).toBeUndefined();
		expect(transcript.peekFlushBatch(80)?.rows).toEqual(["fits", ""]);
	});

	it("keeps the live viewport while an independent replay is offered", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["committed"], true));
		const committed = transcript.peekFinalizedBatch(80, 0)!;
		transcript.acknowledgeFinalizedBatch(committed.id);
		transcript.addChild(new Block(["active"], false));

		transcript.beginReplay();
		expect(transcript.peekFinalizedBatch(80, 10)?.rows).toEqual(["committed", ""]);
		expect(transcript.renderViewport(80, 10, frame)).toEqual(["active"]);
	});
	it("renders exactly the trailing semantic rows without walking the full ledger", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["a1", "a2"], true));
		transcript.addChild(new Block([], true));
		transcript.addChild(new AppendBlock(["b1", "b2"], ["b1"], true));
		transcript.addChild(new Block(["c1"], false));

		const full = transcript.render(80);
		for (const cap of [1, 3, 4, full.length, full.length + 5]) {
			expect(transcript.renderTail(80, cap)).toEqual(full.slice(-Math.min(cap, full.length)));
		}
		expect(transcript.renderTail(80, 0)).toEqual([]);
	});

	it("cancels a pending replay so shutdown flush emits only un-retired rows", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["committed"], true));
		const committed = transcript.peekFinalizedBatch(80, 0)!;
		transcript.acknowledgeFinalizedBatch(committed.id);
		transcript.addChild(new Block(["tail"], true));

		transcript.beginReplay();
		transcript.cancelReplay();
		expect(transcript.peekFlushBatch(80)?.rows).toEqual(["tail", ""]);
	});
});

describe("TranscriptContainer progressive assistant retirement", () => {
	const WIDTH = 60;
	const ROOM = 4;
	const paragraph = (label: string, index: number): string =>
		`${label} ${index} weighs **retirement** against native scrollback, with enough words to wrap.\n\n`;
	// An answer streams as two text blocks: every update freezes one more
	// paragraph, and the second block turns the first into a closed part.
	// Visible thinking remains mutable until its block finalizes.
	const steps: AssistantMessage[] = [];
	let opening = "";
	for (let index = 0; index < 8; index++) {
		opening += paragraph("Opening", index);
		steps.push({ ...finalAnswer, content: [{ type: "text", text: `${opening}Pending` }] });
	}
	let answer = "";
	for (let index = 0; index < 8; index++) {
		answer += paragraph("Answer", index);
		steps.push({
			...finalAnswer,
			content: [
				{ type: "text", text: opening.trim() },
				{ type: "text", text: `${answer}Pending` },
			],
		});
	}

	beforeAll(async () => {
		await initTheme(false);
	});

	/** With `observe`, the transcript composes every update; otherwise only the block renders. */
	function apply(
		transcript: TranscriptContainer,
		component: AssistantMessageComponent,
		updates: readonly AssistantMessage[],
		observe: boolean,
	): void {
		for (const update of updates) {
			component.updateContent(update, { transient: true });
			if (observe) transcript.renderViewport(WIDTH, 1000, frame);
			else component.render(WIDTH);
		}
	}

	function retire(transcript: TranscriptContainer, width: number): readonly string[] {
		const batch = transcript.peekFinalizedBatch(width, ROOM);
		if (!batch) throw new Error("Expected a stable-row batch");
		transcript.acknowledgeFinalizedBatch(batch.id);
		return batch.rows;
	}

	it("retires several published prefixes per batch as exactly the block's leading rows", () => {
		const runs = [true, false].map(observe => {
			const transcript = new TranscriptContainer();
			const component = new AssistantMessageComponent();
			transcript.addChild(component);
			apply(transcript, component, steps.slice(0, 8), observe);
			const first = retire(transcript, WIDTH);
			const [firstCount = 0] = transcript.emittedStableRows();
			apply(transcript, component, steps.slice(8), observe);
			const second = retire(transcript, WIDTH);
			const [secondCount = 0] = transcript.emittedStableRows();

			expect(firstCount).toBeGreaterThan(1);
			expect(secondCount - firstCount).toBeGreaterThan(1);
			const live = transcript.renderViewport(WIDTH, 1000, frame);
			expect([...first, ...second, ...live]).toEqual([...trimBlankEdges(component.render(WIDTH))]);
			return { first, second, firstCount, secondCount };
		});
		// Whether or not the transcript saw each prefix as it published, the
		// batches are the same rows.
		expect(runs[1]).toEqual(runs[0]!);
	});

	it("retires further published prefixes after a resize as the new width's leading rows", () => {
		const transcript = new TranscriptContainer();
		const component = new AssistantMessageComponent();
		transcript.addChild(component);
		apply(transcript, component, steps.slice(0, 8), true);
		retire(transcript, WIDTH);
		apply(transcript, component, steps.slice(8), true);
		const [emitted = 0] = transcript.emittedStableRows();

		const narrow = 44;
		const emittedRows = component.renderTranscriptStableRows(emitted, narrow);
		const next = retire(transcript, narrow);
		expect(transcript.emittedStableRows()[0]! - emitted).toBeGreaterThan(1);
		const live = transcript.renderViewport(narrow, 1000, frame);
		expect([...emittedRows, ...next, ...live]).toEqual([...trimBlankEdges(component.render(narrow))]);
	});
});

describe("TranscriptContainer viewport click spans", () => {
	it("maps uncapped viewport rows to their blocks, skipping separators", () => {
		const transcript = new TranscriptContainer();
		const first = new Block(["a1", "a2"], false);
		const second = new Block(["b1"], false);
		transcript.addChild(first);
		transcript.addChild(second);

		expect(transcript.renderViewport(80, 10, frame)).toEqual(["a1", "a2", "", "b1"]);
		expect(transcript.getLastViewportSpans()).toEqual([
			{ component: first, start: 0, end: 2 },
			{ component: second, start: 3, end: 4 },
		]);
	});

	it("maps allocation-clipped rows to their surviving tails", () => {
		const transcript = new TranscriptContainer();
		const first = new Block(["a1", "a2", "a3", "a4"], false);
		const second = new Block(["b1", "b2", "b3", "b4"], false);
		transcript.addChild(first);
		transcript.addChild(second);

		expect(transcript.renderViewport(80, 5, frame)).toEqual(["a4", "", "b2", "b3", "b4"]);
		expect(transcript.getLastViewportSpans()).toEqual([
			{ component: first, start: 0, end: 1 },
			{ component: second, start: 2, end: 5 },
		]);
	});

	it("leaves the emergency summary row unmapped", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["a1"], false));
		transcript.addChild(new Block(["b1"], false));
		transcript.addChild(new Block(["c1"], false));

		expect(transcript.renderViewport(80, 1, frame)).toEqual(["2 more transcript blocks active"]);
		expect(transcript.getLastViewportSpans()).toEqual([]);
	});

	it("clears spans when the tail is empty or cleared", () => {
		const transcript = new TranscriptContainer();
		const block = new Block(["a1"], false);
		transcript.addChild(block);
		transcript.renderViewport(80, 10, frame);
		expect(transcript.getLastViewportSpans()).toHaveLength(1);

		expect(transcript.renderViewport(80, 0, frame)).toEqual([]);
		expect(transcript.getLastViewportSpans()).toEqual([]);

		transcript.renderViewport(80, 10, frame);
		transcript.clear();
		expect(transcript.getLastViewportSpans()).toEqual([]);
	});
});

describe("TranscriptContainer progressive replay", () => {
	/** Retired text, grouped tools, an empty block, and a streaming head with emitted stable rows. */
	function retiredTranscript() {
		const transcript = new TranscriptContainer();
		const head = new AppendBlock(["s1", "s2", "partial"], ["s1", "s2"]);
		const blocks = [
			new Block(["prompt"], true),
			new ToolBlock(["read", "preview"], true),
			new ToolBlock(["grep", "match one", "match two"], true),
			new Block(["", " "], true),
			new Block(["answer one", "answer two", "answer three"], true),
			new ToolBlock(["bash"], true),
			new Block(["prompt two"], true),
			new ToolBlock(["edit", "diff"], true),
			head,
		];
		for (const block of blocks) transcript.addChild(block);
		const flushed = transcript.peekFlushBatch(60)!;
		transcript.acknowledgeFinalizedBatch(flushed.id);
		const emitted = transcript.peekFinalizedBatch(60, 1)!;
		transcript.acknowledgeFinalizedBatch(emitted.id);
		return { transcript, head };
	}

	it("splits the ledger into a tail and top-down pieces equal to the atomic replay", () => {
		const { transcript: reference } = retiredTranscript();
		reference.beginReplay();
		const replay = reference.peekReplayBatch(60)!;
		expect(replay.rows).toContain("s1");
		expect(replay.rows.length).toBeGreaterThan(10);
		for (let tailRows = 0; tailRows <= replay.rows.length + 2; tailRows++) {
			const { transcript } = retiredTranscript();
			const cursor = transcript.beginProgressiveReplay(60, tailRows)!;
			expect(cursor.tail.rows.length).toBeGreaterThanOrEqual(Math.min(tailRows, replay.rows.length));
			const rows: string[] = [];
			const owners: unknown[] = [];
			for (;;) {
				const piece = cursor.next(0);
				rows.push(...piece.rows);
				owners.push(...piece.owners);
				if (piece.done) break;
			}
			rows.push(...cursor.tail.rows);
			owners.push(...cursor.tail.owners);
			expect(rows).toEqual([...replay.rows]);
			expect(owners.map(owner => (owner as Block | undefined)?.render().join("|"))).toEqual(
				(replay.owners ?? []).map(owner => (owner as Block | undefined)?.render().join("|")),
			);
		}
	});

	it("renders only enough trailing blocks before the first piece", () => {
		const transcript = new TranscriptContainer();
		const blocks = Array.from({ length: 50 }, (_, index) => new CountingBlock([`block ${index}`, `body ${index}`]));
		for (const block of blocks) transcript.addChild(block);
		const flushed = transcript.peekFlushBatch(60)!;
		transcript.acknowledgeFinalizedBatch(flushed.id);
		for (const block of blocks) block.renders = 0;
		const cursor = transcript.beginProgressiveReplay(60, 6)!;
		expect(cursor.tail.rows.slice(-3)).toEqual(["block 49", "body 49", ""]);
		expect(blocks.slice(0, 45).every(block => block.renders === 0)).toBe(true);
		expect(cursor.next(0).done).toBe(false);
	});

	it("waits while a batch is offered and supersedes a pending atomic replay", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild(new Block(["one"], true));
		transcript.addChild(new Block(["two"], true));
		const offered = transcript.peekFlushBatch(60)!;
		expect(transcript.beginProgressiveReplay(60, 1)).toBeUndefined();
		transcript.acknowledgeFinalizedBatch(offered.id);
		transcript.beginReplay();
		expect(transcript.beginProgressiveReplay(60, 1)).toBeDefined();
		expect(transcript.peekReplayBatch(60)).toBeUndefined();
	});
});
