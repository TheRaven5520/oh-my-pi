import { randomUUID } from "node:crypto";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import {
	createTmuxRunner,
	isInsideTmux,
	isTmuxPaneId,
	TmuxCommandQueue,
	type TmuxRunner,
	tmuxOwnerGuard,
	tmuxPane,
} from "./tmux";

const REFRESH = "python3 ~/.config/tmux/status-padding.py refresh #{q:session_id}";
const TIMEOUT_MS = 500;

/** A single process's receipt for the last completed status-line paint. */
export class TmuxStatusPadding {
	readonly #owner = `${process.pid}-${randomUUID()}`;
	readonly #ownerGuard = tmuxOwnerGuard("@omp-status-padding-owner", this.#owner);
	// Publishes run off the paint path; each sees the claim its predecessor left.
	readonly #queue = new TmuxCommandQueue();
	#last: string | undefined;
	/** True from the moment a claim is sent until it is known to have failed. */
	#claimed = false;
	#stopped = false;

	constructor(
		readonly pane: string,
		readonly runner: TmuxRunner,
	) {}

	publish(atBottom: boolean, background: string | undefined): void {
		if (this.#stopped || !isTmuxPaneId(this.pane)) return;
		const color = background && /^#[0-9a-f]{6}$/i.test(background) ? background.toLowerCase() : "";
		const active = atBottom && color !== "" ? "1" : "0";
		const state = `${active}:${color}`;
		if (state === this.#last) return;
		// A failed command is retried only on a state transition, never once per frame.
		this.#last = state;
		const update =
			`set-option -p -t ${this.pane} @omp-status-padding-owner ${this.#owner} ; ` +
			`set-option -p -t ${this.pane} @omp-status-padding-bg '${color}' ; ` +
			`set-option -p -t ${this.pane} @omp-status-at-bottom ${active} ; ` +
			`run-shell -b -t ${this.pane} '${REFRESH}'`;
		this.#queue.push(async signal => {
			const claiming = !this.#claimed;
			// Optimistic so a stop() racing this claim still clears what it may set.
			this.#claimed = true;
			const ok = await this.runner
				.run(["if-shell", "-F", "-t", this.pane, claiming ? "1" : this.#ownerGuard, update], {
					timeoutMs: TIMEOUT_MS,
					signal,
				})
				.then(
					() => true,
					() => false,
				);
			if (claiming && !this.#stopped) this.#claimed = ok;
		});
	}

	/** Synchronous: it also runs while the process exits. */
	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#queue.clear(true);
		if (!this.#claimed) return;
		this.runner.runSync(
			[
				"if-shell",
				"-F",
				"-t",
				this.pane,
				this.#ownerGuard,
				`set-option -pu -t ${this.pane} @omp-status-at-bottom ; ` +
					`set-option -pu -t ${this.pane} @omp-status-padding-bg ; ` +
					`set-option -pu -t ${this.pane} @omp-status-padding-owner ; ` +
					`run-shell -b -t ${this.pane} '${REFRESH}'`,
			],
			{ timeoutMs: TIMEOUT_MS },
		);
	}
}

export function resolveTmuxStatusPadding(env: NodeJS.ProcessEnv = Bun.env): TmuxStatusPadding | undefined {
	const pane = tmuxPane(env);
	if (isBunTestRuntime() || !isInsideTmux(env) || !pane) return undefined;
	const runner = createTmuxRunner(env);
	return runner ? new TmuxStatusPadding(pane, runner) : undefined;
}
