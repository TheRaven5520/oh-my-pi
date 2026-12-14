import type { Component, OverlayAnchor, OverlayHandle, OverlayOptions, TUI } from "../tui";

/** Sizing for a modal that takes over the alternate screen edge to edge. */
export const FULLSCREEN_OVERLAY_OPTIONS = {
	width: "100%",
	maxHeight: "100%",
	margin: 0,
	fullscreen: true,
} as const satisfies OverlayOptions;

/** Mount `component` as a fullscreen modal on the alternate screen, focus it and repaint. */
export function showFullscreenOverlay(
	ui: TUI,
	component: Component,
	anchor: OverlayAnchor = "bottom-center",
): OverlayHandle {
	const handle = ui.showOverlay(component, { anchor, ...FULLSCREEN_OVERLAY_OPTIONS });
	ui.setFocus(component);
	ui.requestRender();
	return handle;
}
