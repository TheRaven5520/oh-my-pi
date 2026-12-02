import type { Model } from "@oh-my-pi/pi-ai";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import type { ToolSession } from "..";

/**
 * Delegation bias of the session's active model, for tool descriptions that
 * nudge toward subagents; `eager` before a model is bound.
 */
export function sessionDelegationBias(session: ToolSession): DelegationBias {
	const model = session.getActiveModel?.();
	return model ? resolveDelegationBias(model) : "eager";
}

/**
 * Name the harness-authored system prompt gives the harness itself.
 * `antigravity` swaps omp's self-identity for Google Antigravity's public
 * prompt identity; it changes prompt text only, never request headers,
 * credentials, or endpoints.
 */
export type HarnessIdentity = "omp" | "antigravity";

/**
 * Harness identity for a model: Gemini lineages (any provider route) get
 * `antigravity`, every other model keeps `omp`.
 */
export function resolveHarnessIdentity(model: Model | undefined): HarnessIdentity {
	return model?.identity.class === "gemini" ? "antigravity" : "omp";
}
