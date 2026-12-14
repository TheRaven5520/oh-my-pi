import {
	classifyUsageWindow,
	resolveUsedFraction,
	type UsageLimit,
	type UsageReport,
	type UsageWindowClass,
} from "@oh-my-pi/pi-ai";
import { hostMatchesUrl } from "@oh-my-pi/pi-catalog/hosts";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { formatDuration } from "@oh-my-pi/pi-utils";

/**
 * Pool headline over SpriliCred's pooled usage reports.
 *
 * Each account's used share for a named window is averaged across the enabled
 * pool accounts reporting that window. This matches SpriliCred's Overview pool
 * gauges; Fable is the provider's exact `7d:fable` window, not a synthetic
 * tighter-of-two bucket. OpenAI's pooled weekly headline is computed by
 * `computeProviderWindowStats`, shared with `omp usage --json`.
 */

export interface PooledUsageWindow {
	/** Average used share across pooled accounts, 0–100. */
	usedPercent: number;
}

export interface PooledProviderUsage {
	/** Pooled accounts that reported at least one recognized window. */
	accounts: number;
	fiveHour?: PooledUsageWindow;
	weekly?: PooledUsageWindow;
	/** Anthropic only: the provider's pooled `7d:fable` average. */
	fableWeekly?: PooledUsageWindow;
	/** OpenAI only: SpriliCred's pooled Ultrafast rows (`scope.tier` "ultrafast", Pro 500 accounts). */
	ultrafastWeekly?: PooledUsageWindow;
}

/** Keyed by report provider (`anthropic`, `openai-codex`, …). */
export type PooledUsageSummary = ReadonlyMap<string, PooledProviderUsage>;

type PooledWindowId = "5h" | "7d" | "7d:fable";

/** A usage report SpriliCred produced for one of its pooled accounts. */
export function isPooledUsageReport(report: unknown): report is UsageReport {
	if (!report || typeof report !== "object" || !("metadata" in report)) return false;
	if (
		!("provider" in report) ||
		typeof report.provider !== "string" ||
		!("limits" in report) ||
		!Array.isArray(report.limits)
	)
		return false;
	const { metadata } = report;
	return (
		!!metadata &&
		typeof metadata === "object" &&
		"sprilicredAccountId" in metadata &&
		metadata.sprilicredAccountId != null
	);
}

/** Subscription pools are explicit routes, not model families or wire APIs. */
export function pooledUsageProvider(
	model: (Pick<Model, "provider" | "providerType"> & Partial<Pick<Model, "identity" | "baseUrl">>) | undefined,
): "anthropic" | "openai-codex" | undefined {
	// Discovery source wins over a credential alias: Claude on OpenRouter is
	// metered OpenRouter traffic, even when the alias says "anthropic".
	if (!model) return undefined;
	if (
		hostMatchesUrl(model.baseUrl, "openrouter") ||
		(model.baseUrl !== undefined && /\/(?:openrouter|glm|deepseek|muse)(?:\/|$)/i.test(model.baseUrl))
	)
		return undefined;
	const provider = model.providerType ?? model.provider;
	// SpriliCred's generic /v1 route has also served GLM and DeepSeek. Its
	// credential alias alone cannot establish a model's subscription pool.
	if (provider === "sprilicred-openai" && model.identity?.class !== "openai") return undefined;
	if (provider === "sprilicred-anthropic" && model.identity?.class !== "anthropic") return undefined;
	return resolvePooledProvider(provider);
}

function resolvePooledProvider(provider: string | undefined): "anthropic" | "openai-codex" | undefined {
	switch (provider) {
		case "anthropic":
		case "sprilicred-anthropic":
			return "anthropic";
		case "openai-codex":
		case "sprilicred-openai":
			return "openai-codex";
		default:
			return undefined;
	}
}

/** Whether a known subscription route is backed by this exact pooled provider. */
export function pooledProviderMatches(activeProvider: string | undefined, reportProvider: string): boolean {
	return resolvePooledProvider(activeProvider) === reportProvider;
}

/**
 * Pool window of a limit: Claude's model-scoped `7d:fable` cap, else its
 * standard 5h or 7d window ({@link classifyUsageWindow}).
 */
export function pooledWindowId(limit: UsageLimit): PooledWindowId | undefined {
	const id = typeof limit.id === "string" ? limit.id.trim().toLowerCase() : undefined;
	const tier = limit.scope?.tier;
	const scopeWindowId = limit.scope?.windowId;
	if (
		id?.endsWith(":7d:fable") ||
		(typeof tier === "string" &&
			tier.trim().toLowerCase() === "fable" &&
			typeof scopeWindowId === "string" &&
			scopeWindowId.trim().toLowerCase() === "7d") ||
		[id, scopeWindowId, limit.window?.id, limit.window?.label].some(
			name => typeof name === "string" && name.trim().toLowerCase() === "7d:fable",
		)
	)
		return "7d:fable";
	const windowClass = classifyUsageWindow(limit);
	return windowClass === "5h" || windowClass === "7d" ? windowClass : undefined;
}

/** Standard window of an aggregated stat: by duration when its bucket has one, else by its label. */
export function statWindowClass(stat: ProviderWindowStat): UsageWindowClass | undefined {
	return classifyUsageWindow({
		window: stat.durationMs === undefined ? { label: stat.window } : { durationMs: stat.durationMs },
	});
}

/** Per-window capacity stat shared by `omp usage` and the TUI. */
export interface ProviderWindowStat {
	/** Compact window label, e.g. `5h`, `7d`, or `Weekly`. */
	window: string;
	durationMs?: number;
	/** Meter identity when a provider keeps independent meters in one window. */
	meter?: string;
	/** Accounts reporting a limit in this window. */
	accounts: number;
	/** Sum of each account's binding used fraction - accounts' worth of quota burned. */
	usedAccounts: number;
	/** Accounts' worth of quota still available across reporting accounts. */
	remainingAccounts: number;
}

/**
 * Meter identity for a limit that holds its own quota pool inside a window. A model-scoped
 * allowance is a separate pool from the umbrella window it caps - `claude.ts` marks the Fable
 * weekly cap `tier` without `shared` precisely so it cannot gate Opus or Sonnet requests - and
 * reporting it separately keeps a spent scoped cap visible next to the umbrella remainder.
 * Only Anthropic and Codex use `tier` for such a pool; other providers (Copilot, Devin, Muse Code)
 * put the subscription plan there, which must not split one window per plan. Codex meters that
 * carry no tier fall back to the limit-id slug.
 */
export function meterForLimit(report: UsageReport, limit: UsageLimit): string | undefined {
	if (report.provider !== "anthropic" && report.provider !== "openai-codex") return undefined;
	const tier = limit.scope.tier?.trim().toLowerCase();
	if (tier) return tier;
	if (report.provider !== "openai-codex") return undefined;
	const slug = limit.id.toLowerCase().split(":")[1];
	return slug && slug !== "primary" && slug !== "secondary" ? slug : "chat";
}

/**
 * Aggregate one provider's reports into per-window quota capacity stats.
 *
 * Limits are bucketed by window duration (5h, 7d, ...). Within a bucket each
 * account contributes its single highest used fraction. Limits that hold their
 * own pool inside a window keep their own bucket: a model-scoped tier cap, and
 * Codex chat versus Spark, which can share a window duration.
 */
export function computeProviderWindowStats(reports: UsageReport[]): ProviderWindowStat[] {
	const buckets = new Map<string, { window: string; durationMs?: number; meter?: string; fractions: number[] }>();
	for (const report of reports) {
		const accountMax = new Map<string, number>();
		for (const limit of report.limits) {
			const fraction = resolveUsedFraction(limit);
			if (fraction === undefined) continue;
			const durationMs = limit.window?.durationMs;
			const windowKey =
				durationMs !== undefined ? `d:${durationMs}` : (limit.scope.windowId ?? limit.window?.label ?? limit.label);
			const meter = meterForLimit(report, limit);
			const key = meter === undefined ? windowKey : `m:${meter}\0${windowKey}`;
			const previous = accountMax.get(key);
			if (previous === undefined || fraction > previous) accountMax.set(key, fraction);
			if (!buckets.has(key)) {
				const window =
					durationMs !== undefined
						? formatDuration(durationMs)
						: (limit.window?.label ?? limit.scope.windowId ?? limit.label);
				buckets.set(key, { window, durationMs, meter, fractions: [] });
			}
		}
		for (const [key, fraction] of accountMax) buckets.get(key)?.fractions.push(fraction);
	}
	return [...buckets.values()]
		.sort((a, b) => {
			const duration = (a.durationMs ?? Number.POSITIVE_INFINITY) - (b.durationMs ?? Number.POSITIVE_INFINITY);
			return duration !== 0 ? duration : (a.meter ?? "").localeCompare(b.meter ?? "");
		})
		.map(bucket => {
			const usedAccounts = bucket.fractions.reduce((sum, fraction) => sum + fraction, 0);
			return {
				window: bucket.window,
				durationMs: bucket.durationMs,
				...(bucket.meter === undefined ? {} : { meter: bucket.meter }),
				accounts: bucket.fractions.length,
				usedAccounts,
				remainingAccounts: Math.max(0, bucket.fractions.length - usedAccounts),
			};
		});
}

/** Average used share across accounts reporting one named window. */
function averageUsedPercent(
	accounts: ReadonlyArray<ReadonlyMap<PooledWindowId, number>>,
	id: PooledWindowId,
): number | undefined {
	let total = 0;
	let count = 0;
	for (const account of accounts) {
		const used = account.get(id);
		if (used === undefined) continue;
		total += used;
		count++;
	}
	return count === 0 ? undefined : total / count;
}

function toWindow(usedPercent: number | undefined): PooledUsageWindow | undefined {
	return usedPercent === undefined ? undefined : { usedPercent };
}

/** Summarize pooled reports per provider; null when `reports` holds no pooled account with a recognized window. */
export function summarizePooledUsage(reports: unknown): PooledUsageSummary | null {
	if (!Array.isArray(reports)) return null;
	// Provider → one window→used-percent map per pooled account (dynamic keys, built at runtime).
	const byProvider = new Map<string, Array<Map<PooledWindowId, number>>>();
	const codexReports: UsageReport[] = [];
	for (const report of reports) {
		if (!isPooledUsageReport(report)) continue;
		const provider = report.provider;
		if (provider === "openai-codex") {
			codexReports.push(report);
			continue;
		}
		const windows = new Map<PooledWindowId, number>();
		for (const limit of report.limits) {
			if (!limit || typeof limit !== "object" || !limit.amount || typeof limit.amount !== "object") continue;
			const id = pooledWindowId(limit);
			if (id === undefined) continue;
			const fraction = resolveUsedFraction(limit);
			if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
			const used = Math.min(100, Math.max(0, fraction * 100));
			// Duplicate ids within one account keep the tighter reading.
			const prior = windows.get(id);
			windows.set(id, prior === undefined ? used : Math.max(prior, used));
		}
		if (windows.size === 0) continue;
		const accounts = byProvider.get(provider);
		if (accounts) accounts.push(windows);
		else byProvider.set(provider, [windows]);
	}
	const summary = new Map<string, PooledProviderUsage>();
	for (const [provider, accounts] of byProvider) {
		const entry: PooledProviderUsage = { accounts: accounts.length };
		const weekly = toWindow(averageUsedPercent(accounts, "7d"));
		const fableWeekly = toWindow(averageUsedPercent(accounts, "7d:fable"));
		const fiveHour = toWindow(averageUsedPercent(accounts, "5h"));
		if (fiveHour) entry.fiveHour = fiveHour;
		if (weekly) entry.weekly = weekly;
		if (fableWeekly) entry.fableWeekly = fableWeekly;
		summary.set(provider, entry);
	}
	const codexStats = computeProviderWindowStats(codexReports);
	const weekly = codexStats.find(stat => stat.meter === "chat" && statWindowClass(stat) === "7d");
	// SpriliCred reports what each Pro 500 account has left for Ultrafast as
	// its own meter; averaged over those accounts, like Claude's 7d:fable.
	const ultrafast = codexStats
		.filter(stat => stat.meter === "ultrafast" && stat.accounts > 0)
		.map(stat => (stat.usedAccounts / stat.accounts) * 100)
		.reduce<number | undefined>((max, used) => (max === undefined || used > max ? used : max), undefined);
	if (weekly || ultrafast !== undefined) {
		const entry: PooledProviderUsage = { accounts: weekly?.accounts ?? 0 };
		if (weekly) entry.weekly = { usedPercent: (weekly.usedAccounts / weekly.accounts) * 100 };
		if (ultrafast !== undefined) entry.ultrafastWeekly = { usedPercent: ultrafast };
		summary.set("openai-codex", entry);
	}
	return summary.size === 0 ? null : summary;
}
