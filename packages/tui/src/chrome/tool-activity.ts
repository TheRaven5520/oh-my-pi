import { type Component, Container } from "../tui";
import { col } from "../native/describe";
import type { DescribeContext, NativeNode } from "../native/node";
export type ToolDisplayState = "hidden" | "claude" | "verbose";

export interface ToolActivityComponent {
	setToolActivityVisible(visible: boolean): void;
}

/** A transcript block whose content depends on the display state itself (e.g. advisor notes). */
export interface ToolDisplayStateComponent {
	setToolDisplayState(state: ToolDisplayState): void;
}

export function isToolActivityComponent(component: Component): component is Component & ToolActivityComponent {
	return typeof (component as Partial<ToolActivityComponent>).setToolActivityVisible === "function";
}

/**
 * A tool card that can draw itself as the `claude` state shows it even while
 * its transcript block is hidden: the `hidden` state's running-tool line.
 */
export interface ShownToolCard {
	/** Whether the transcript shows the card right now (an answered `ask` shows in every state). */
	isToolActivityShown(): boolean;
	/** The card's rows with tool activity shown. */
	renderShown(width: number): readonly string[];
	/** The card's native node with tool activity shown. */
	describeShown(cx?: DescribeContext): NativeNode;
}

export function isShownToolCard(component: unknown): component is ShownToolCard {
	return typeof (component as Partial<ShownToolCard> | undefined)?.renderShown === "function";
}

/**
 * `hidden` hides tool activity; `claude` shows every tool call collapsed;
 * `verbose` shows them expanded (expansion is applied by the caller).
 */
export function applyToolDisplayState(component: Component, state: ToolDisplayState): void {
	const stateful = component as Partial<ToolDisplayStateComponent>;
	if (typeof stateful.setToolDisplayState === "function") stateful.setToolDisplayState(state);
	if (isToolActivityComponent(component)) component.setToolActivityVisible(state !== "hidden");
}

export class ToolActivityContainer extends Container implements ToolActivityComponent {
	#visible = true;
	#native: { children: readonly Component[]; visible: boolean; node: NativeNode } | undefined;

	constructor(component: Component | Component[]) {
		super();
		if (Array.isArray(component)) {
			for (const child of component) this.addChild(child);
		} else {
			this.addChild(component);
		}
	}

	setToolActivityVisible(visible: boolean): void {
		if (this.#visible === visible) return;
		this.#visible = visible;
		this.invalidate();
	}

	/**
	 * Forward Ctrl+O expansion to wrapped children. The transcript's expansion
	 * traversal only visits top-level children, so the wrapper must proxy or
	 * wrapped renderers would freeze at their insertion-time expansion state.
	 */
	setExpanded(expanded: boolean): void {
		for (const child of this.children) {
			const expandable = child as Partial<{ setExpanded(expanded: boolean): void }>;
			if (typeof expandable.setExpanded === "function") expandable.setExpanded(expanded);
		}
	}

	override render(width: number): readonly string[] {
		if (!this.#visible) return [];
		return super.render(width);
	}

	/** The wrapped children; hidden tool activity stays mounted so toggling it is one prop change. */
	override describe(): NativeNode {
		const cached = this.#native;
		const children = this.children;
		if (
			cached?.visible === this.#visible &&
			cached.children.length === children.length &&
			cached.children.every((child, index) => child === children[index])
		) {
			return cached.node;
		}
		const snapshot = children.slice();
		const node = col(snapshot, this.#visible ? { role: "omp.activity" } : { role: "omp.activity", hidden: true });
		this.#native = { children: snapshot, visible: this.#visible, node };
		return node;
	}
}
