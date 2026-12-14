import type { ServerSentEvent } from "@oh-my-pi/pi-utils";
import type { Api, Model, RawSseEvent, StreamOptions } from "../types";

type RawSseObserver = (event: RawSseEvent) => void;

/** Wire-frame observer accepted by both the SSE readers and the synthesized WebSocket frames. */
export type SseDebugObserver = (event: ServerSentEvent | RawSseEvent) => void;

export function notifyRawSseEvent(observer: RawSseObserver | undefined, event: ServerSentEvent | RawSseEvent): void {
	if (!observer) return;
	try {
		// Pass the event through without cloning `raw`. The only wired observer
		// (`RawSseDebugBuffer.recordEvent`) treats `raw` as owned and never
		// mutates it; new observers must adhere to the same contract.
		// `ServerSentEvent` and `RawSseEvent` are structurally identical
		// (`event: string | null`, `data: string`, `raw: string[]`).
		observer(event as RawSseEvent);
	} catch {
		// Raw stream observers are diagnostic only and must not affect generation.
	}
}

/**
 * Bind a provider's `onSseEvent` option to `model`. Returns `undefined` when no
 * listener is attached, so readers keep per-line raw capture off.
 *
 * Frames are forwarded as they arrived on the wire, by reference: the SSE
 * readers allocate a fresh `raw` array per frame and never touch it again, so
 * no copy is needed (same ownership contract as {@link notifyRawSseEvent}).
 * Frames without an `event:` line stay unnamed; the debug viewer derives a
 * display name from the payload lazily.
 */
export function bindSseDebugObserver(
	onSseEvent: StreamOptions["onSseEvent"],
	model: Model<Api> | undefined,
): SseDebugObserver | undefined {
	if (!onSseEvent) return undefined;
	return event => onSseEvent(event as RawSseEvent, model);
}
