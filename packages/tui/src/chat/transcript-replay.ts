/**
 * Replay of a session branch for the fullscreen transcript pickers (copy,
 * rewind): the startup tail first, the whole branch once older history is
 * asked for, with one tool display state across every builder it creates.
 */
import type { ToolDisplayState } from "../chrome/tool-activity";
import { ChatTranscriptBuilder, type ChatTranscriptBuilderDeps } from "./chat-transcript-builder";
import { chatTranscriptDisplayPreferences } from "./display-preferences";
import { recentTranscriptEntries, type TranscriptEntryLike as TranscriptEntry } from "./transcript-entry";
import { appendOutlineEntries, type OutlineTarget } from "./transcript-outline";

export class TranscriptReplay {
	builder: ChatTranscriptBuilder;
	targets: OutlineTarget[];
	/** True while older history is still unreplayed. */
	truncated: boolean;
	toolDisplayState: ToolDisplayState = chatTranscriptDisplayPreferences.toolState;
	/** Whole branch; the replay may currently hold only its tail. */
	readonly #entries: TranscriptEntry[];
	readonly #deps: ChatTranscriptBuilderDeps;

	constructor(entries: TranscriptEntry[], deps: ChatTranscriptBuilderDeps) {
		this.#entries = entries;
		this.#deps = deps;
		const tail = recentTranscriptEntries(entries);
		this.truncated = tail.length < entries.length;
		this.builder = this.newBuilder();
		this.targets = appendOutlineEntries(this.builder, tail);
	}

	/** An empty builder with the replay's deps and current tool display state. */
	newBuilder(): ChatTranscriptBuilder {
		const builder = new ChatTranscriptBuilder(this.#deps);
		builder.setToolDisplayState(this.toolDisplayState);
		return builder;
	}

	cycleToolDisplayState(): void {
		this.builder.cycleToolDisplayState();
		this.toolDisplayState = this.builder.toolDisplayState;
	}

	/**
	 * Replay the whole branch when older history is unreplayed. Returns the
	 * index of the turn that was at `selected` (the newest turn when it is
	 * gone), or undefined when the whole branch was already replayed.
	 */
	loadFull(selected: number): number | undefined {
		if (!this.truncated) return undefined;
		const selectedId = this.targets[selected]?.turnId;
		const previous = this.builder;
		this.builder = this.newBuilder();
		this.targets = appendOutlineEntries(this.builder, this.#entries);
		previous.dispose();
		this.truncated = false;
		const restored = selectedId ? this.targets.findIndex(target => target.turnId === selectedId) : -1;
		return restored >= 0 ? restored : Math.max(0, this.targets.length - 1);
	}

	/**
	 * The nearest target past `selected` in direction `delta` that `selectable`
	 * accepts; `"load"` when stepping up ran off the replayed tail with older
	 * history left, undefined at either end otherwise.
	 */
	step(selected: number, delta: -1 | 1, selectable: (index: number) => boolean): number | "load" | undefined {
		for (let index = selected + delta; index >= 0 && index < this.targets.length; index += delta) {
			if (selectable(index)) return index;
		}
		return delta < 0 && this.truncated ? "load" : undefined;
	}

	dispose(): void {
		this.builder.dispose();
	}
}
