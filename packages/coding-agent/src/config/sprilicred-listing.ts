/**
 * SpriliCred listing rows (`/models` items) as omp reads them: the price
 * discovery puts on a discovered model, and the models.yml entry that
 * `omp login sprilicred` and the /model search write for a row (the same
 * keys, order and values as SpriliCred's installer, deploy/connect.py
 * model_fields). Login-only extras (compat flags, offline built-ins) stay in
 * `cli/sprilicred-login.ts`.
 */
import { type Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { isRecord } from "@oh-my-pi/pi-utils";

export type ListingRow = Record<string, unknown>;
export type ListingCost = { input: number; output: number; cacheRead: number; cacheWrite: number };
/** Which provider a row is written for: Claude's adaptive ladder, plain GPT entries, or OpenRouter's effort list. */
export type ListingFamily = "anthropic" | "openai" | "openrouter";

const CLAUDE_EFFORT_LEVELS: readonly unknown[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Per-million-token prices from a row that prices in SpriliCred's unit:
 * `pricing.unit: "microcredits_per_token"` with `usd_per_microcredit`. Input
 * and output must both be known non-negative numbers (0 is free); a missing,
 * null or negative leg, or no positive `usd_per_microcredit`, makes the price
 * `"unknown"`. An absent cache class costs nothing, matching the installer.
 * Rows without such a block return undefined (pricing in a unit we do not know).
 */
export function microcreditCost(pricing: unknown): ListingCost | "unknown" | undefined {
	if (!isRecord(pricing) || pricing.unit !== "microcredits_per_token") return undefined;
	const rate = pricing.usd_per_microcredit;
	const usdPerMicrocredit =
		typeof rate === "number" ? rate : typeof rate === "string" && rate.trim() ? Number(rate) : Number.NaN;
	if (!(Number.isFinite(usdPerMicrocredit) && usdPerMicrocredit > 0)) return "unknown";
	const perMillion = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value) && value >= 0
			? Number((value * usdPerMicrocredit * 1_000_000).toPrecision(12))
			: undefined;
	const input = perMillion(pricing.input);
	const output = perMillion(pricing.output);
	if (input === undefined || output === undefined) return "unknown";
	return {
		input,
		output,
		cacheRead: perMillion(pricing.cache_read) ?? 0,
		cacheWrite: perMillion(pricing.cache_write) ?? 0,
	};
}

/** Recognised `reasoning_efforts` in canonical order; unknown entries (e.g. `none`) are dropped, undefined when none remain. */
export function advertisedEfforts(value: unknown): Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const efforts = THINKING_EFFORTS.filter(effort => value.includes(effort));
	return efforts.length > 0 ? efforts : undefined;
}

/**
 * A row's models.yml name: "<display_name> via SpriliCred", where a blank
 * display name, or one that only repeats the id, falls back to `fallback`
 * (the id unless the caller knows a better one).
 */
export function listingEntryName(row: ListingRow | undefined, id: string, fallback = id): string {
	const listed = typeof row?.display_name === "string" ? row.display_name.trim() : "";
	return `${listed && listed !== id ? listed : fallback} via SpriliCred`;
}

/**
 * The fields of a row's models.yml entry, in the installer's order:
 * contextWindow and maxTokens (both, only when both are positive integers),
 * reasoning (only when the row says), thinking, input, cost in $/MTok.
 * Thinking is Claude's adaptive ladder when listed in full (an empty list is a
 * budget model) unless the row says it does not reason; OpenRouter's known
 * efforts in omp's order when it reasons; never for plain GPT entries.
 * `builtIn` is an offline row whose fields apply where `row` is silent; a
 * listed `reasoning_efforts`, even null, wins over it.
 */
export function listingEntryFields(
	row: ListingRow | undefined,
	family: ListingFamily,
	builtIn?: ListingRow,
): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	const limits = entryLimits(row) ?? entryLimits(builtIn);
	if (limits) {
		fields.contextWindow = limits[0];
		fields.maxTokens = limits[1];
	}
	const reasoning =
		typeof row?.supports_reasoning === "boolean" ? row.supports_reasoning : builtIn?.supports_reasoning;
	if (typeof reasoning === "boolean") fields.reasoning = reasoning;
	const listedEfforts = row && "reasoning_efforts" in row ? row.reasoning_efforts : builtIn?.reasoning_efforts;
	if (family === "anthropic" && reasoning !== false) {
		if (
			Array.isArray(listedEfforts) &&
			listedEfforts.length > 0 &&
			listedEfforts.every(effort => CLAUDE_EFFORT_LEVELS.includes(effort))
		) {
			fields.thinking = { mode: "anthropic-adaptive", efforts: listedEfforts };
		}
	} else if (family === "openrouter" && reasoning === true) {
		const efforts = advertisedEfforts(listedEfforts);
		if (efforts) fields.thinking = { mode: "effort", efforts };
	}
	const input = entryInput(row) ?? entryInput(builtIn);
	if (input) fields.input = input;
	const cost = microcreditCost(row?.pricing);
	if (typeof cost === "object") fields.cost = cost;
	return fields;
}

function entryLimits(row: ListingRow | undefined): [number, number] | undefined {
	const window = row?.context_window ?? row?.context_length;
	const output = row?.max_output_tokens;
	return Number.isInteger(window) && Number.isInteger(output) && (window as number) > 0 && (output as number) > 0
		? [window as number, output as number]
		: undefined;
}

function entryInput(row: ListingRow | undefined): string[] | undefined {
	const modalities = row?.input_modalities;
	if (!Array.isArray(modalities) || !modalities.includes("text")) return undefined;
	return modalities.includes("image") ? ["text", "image"] : ["text"];
}
