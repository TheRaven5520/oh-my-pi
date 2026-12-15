import type { AskAssumption, AskContinuation, AskToolDetails, QuestionResult } from "@oh-my-pi/pi-tui/tools/ask";
/**
 * Ask Tool - Interactive user prompting during execution
 *
 * Use this tool when you need to ask the user questions during execution.
 * This allows you to:
 *   1. Gather user preferences or requirements
 *   2. Clarify ambiguous instructions
 *   3. Get decisions on implementation choices as you work
 *   4. Offer choices to the user about what direction to take
 *
 * Usage notes:
 *   - Users will always be able to select "Other" to provide custom text input
 *   - Use multi: true to allow multiple answers to be selected for a question
 *   - Use recommended: <index> to mark the default option; "(Recommended)" suffix is added automatically
 *   - Questions may time out and auto-select the recommended option (configurable, disabled in plan mode)
 *   - With ask.continueAfter, an unanswered question stays open while the agent continues; the answer arrives later
 */

import { type as arkType } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { type ImageContent, type TextContent, type ToolExample, validateToolArguments } from "@oh-my-pi/pi-ai";
import { replaceTabs, TERMINAL, truncateToWidth } from "@oh-my-pi/pi-tui";
import { formatDuration, isRecord, logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";

import type { AsyncJobManager } from "../async";
import type { ExtensionUIContext, ExtensionUISelectItem } from "../extensibility/extensions";
import { formatKeyHint, formatKeyHints } from "@oh-my-pi/pi-tui/app-keybindings";
import { editorKey, editorKeys } from "@oh-my-pi/pi-tui/chrome/keybinding-hints";
import { theme } from "@oh-my-pi/pi-tui/theme";
import type {
	AskDialogDraft,
	AskDialogDraftState,
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
} from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import askDescription from "../prompts/tools/ask.md" with { type: "text" };
import { vocalizer } from "../tts/vocalizer";

import type { ToolSession } from ".";
import {
	disambiguateDisplayLabels,
	sanitizeCarriageReturns,
	TRUNCATE_LENGTHS,
} from "@oh-my-pi/pi-tui/render/render-utils";
import { shiftImageMarkers } from "@oh-my-pi/pi-tui/prompt/composer-attachments";
import { ToolAbortError } from "./tool-errors";

import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { cfgAskContinueAfter, cfgAskNotify, cfgAskTimeout } from "../modes/settings";
import { renderAttachmentSourceNotice } from "../session/attachment-source-notice";
import { cfgSpeechEnabled } from "../tts/settings";
import { describeAttachedImagesForTextModel, shouldDescribeImagesForTextModel } from "../utils/image-vision-fallback";

// =============================================================================
// Types
// =============================================================================

export const OTHER_OPTION = "Other (type your own)";
const CHAT_ABOUT_THIS_OPTION = "Chat about this";
const NEXT_OPTION = "Next →";
const RESERVED_OPTION_LABELS: Record<string, true> = {
	[OTHER_OPTION]: true,
	[CHAT_ABOUT_THIS_OPTION]: true,
	[NEXT_OPTION]: true,
};

const OptionItem = arkType({
	label: arkType("string"),
	"description?": arkType("string"),
	"preview?": arkType("string").describe("rich preview"),
});

const QuestionItem = arkType({
	id: arkType("string"),
	question: arkType("string"),
	"header?": arkType("string").describe("display chip"),
	options: OptionItem.array(),
	"multi?": arkType("boolean"),
	"recommended?": arkType("number").describe("0-based default index"),
}).narrow((question, ctx) => {
	const reserved = question.options.find(option => RESERVED_OPTION_LABELS[option.label] === true);
	return (
		reserved === undefined ||
		ctx.mustBe(`defined with option labels that do not collide with reserved runtime labels: ${reserved.label}`)
	);
});

const askSchema = arkType({
	questions: QuestionItem.array().atLeastLength(1),
});

const askRecoveryTool = { name: "ask", description: "", parameters: askSchema };

export type AskToolInput = typeof askSchema.infer;

/**
 * Recover valid questions from a persisted `ask` tool call for `/tree` re-answer.
 * Apply live tool-call normalization first so optional null placeholders in saved
 * arguments do not prevent reopening; malformed questions still fail closed.
 */
export function recoverAskQuestions(toolCallArguments: unknown): AskToolInput["questions"] | undefined {
	if (!isRecord(toolCallArguments)) return undefined;
	let normalized: Record<string, unknown>;
	try {
		normalized = validateToolArguments(askRecoveryTool, {
			type: "toolCall",
			id: "",
			name: "ask",
			arguments: toolCallArguments,
		});
	} catch {
		return undefined;
	}
	const parsed = askSchema(normalized);
	if (parsed instanceof arkType.errors) return undefined;
	return parsed.questions;
}

interface AskOption {
	label: string;
	description?: string;
}

function getAskOptionLabel(option: AskOption): string {
	return option.label;
}

function getSelectOptionLabel(option: ExtensionUISelectItem): string {
	return typeof option === "string" ? option : option.label;
}

function toSelectOption(option: AskOption, label = option.label): ExtensionUISelectItem {
	return option.description ? { label, description: option.description } : label;
}

// =============================================================================
// Constants
// =============================================================================

const RECOMMENDED_SUFFIX = " (Recommended)";
// Window after the timeout deadline within which an `undefined` selection is
// attributed to a UI-enforced timeout (for surfaces that close the dialog at
// the deadline but never invoke `onTimeout`). Cancels beyond it are user Esc.
const TIMEOUT_DETECTION_TOLERANCE_MS = 1_000;

function getDoneOptionLabel(): string {
	return `${theme.status.success} Done selecting`;
}

/** Add "(Recommended)" suffix to the option at the given index if not already present */
function addRecommendedSuffix(options: AskOption[], recommendedIndex?: number): ExtensionUISelectItem[] {
	if (recommendedIndex === undefined || recommendedIndex < 0 || recommendedIndex >= options.length) {
		return options.map(option => toSelectOption(option));
	}
	return options.map((option, i) => {
		const label =
			i === recommendedIndex && !option.label.endsWith(RECOMMENDED_SUFFIX)
				? option.label + RECOMMENDED_SUFFIX
				: option.label;
		return toSelectOption(option, label);
	});
}

function getAutoSelectionOnTimeout(options: AskOption[], recommended?: number): string[] {
	if (options.length === 0) return [];
	if (typeof recommended === "number" && recommended >= 0 && recommended < options.length) {
		return [options[recommended]!.label];
	}
	return [options[0]!.label];
}

/** Strip "(Recommended)" suffix from a label */
function stripRecommendedSuffix(label: string): string {
	return label.endsWith(RECOMMENDED_SUFFIX) ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label;
}

// =============================================================================
// Question Selection Logic
// =============================================================================

interface SelectionResult {
	selectedOptions: string[];
	customInput?: string;
	note?: string;
	timedOut: boolean;
	navigation?: "back" | "forward";
	cancelled?: boolean;
}

interface NavigationControls {
	allowBack: boolean;
	allowForward: boolean;
	progressText?: string;
}
interface AskSingleQuestionOptions {
	recommended?: number;
	timeout?: number;
	signal?: AbortSignal;
	initialSelection?: Pick<SelectionResult, "selectedOptions" | "customInput" | "note">;
	navigation?: NavigationControls;
}

interface UIContext {
	timeoutStartsOnPresentation?: boolean;
	select(
		prompt: string,
		options: ExtensionUISelectItem[],
		options_?: {
			initialIndex?: number;
			timeout?: number;
			signal?: AbortSignal;
			outline?: boolean;
			onTimeout?: () => void;
			onTimeoutStart?: () => void;
			onTimeoutReset?: () => void;
			onLeft?: () => void;
			onRight?: () => void;
			helpText?: string;
			selectionMarker?: "radio" | "checkbox";
			checkedIndices?: readonly number[];
			markableCount?: number;
		},
	): Promise<string | undefined>;
	editor(
		title: string,
		prefill?: string,
		dialogOptions?: { signal?: AbortSignal },
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;
}

async function askSingleQuestion(
	ui: UIContext,
	question: string,
	questionOptions: AskOption[],
	multi: boolean,
	options: AskSingleQuestionOptions = {},
): Promise<SelectionResult> {
	const { recommended, timeout, signal, initialSelection, navigation } = options;
	const doneLabel = getDoneOptionLabel();
	let selectedOptions = [...(initialSelection?.selectedOptions ?? [])];
	let customInput = initialSelection?.customInput;
	const note = initialSelection?.note;
	let timedOut = false;

	const selectOption = async (
		prompt: string,
		optionsToShow: ExtensionUISelectItem[],
		initialIndex?: number,
		marker?: { selectionMarker: "radio" | "checkbox"; checkedIndices?: readonly number[]; markableCount: number },
	): Promise<{ choice: string | undefined; timedOut: boolean; navigation?: "back" | "forward" }> => {
		let timeoutTriggered = false;
		const onTimeout = () => {
			timeoutTriggered = true;
		};
		let navigationAction: "back" | "forward" | undefined;
		const questionHint = navigation ? `${formatKeyHints(["left", "right"])} question  ` : "";
		const helpText = `${editorKeys("tui.select.up", "tui.select.down")} navigate  ${formatKeyHint("enter")} select  ${questionHint}${editorKey("tui.select.cancel")} cancel`;
		const timeoutMs = typeof timeout === "number" && timeout > 0 ? timeout : undefined;
		const timeoutController = timeoutMs === undefined ? undefined : new AbortController();
		const dialogSignal =
			signal && timeoutController
				? AbortSignal.any([signal, timeoutController.signal])
				: (timeoutController?.signal ?? signal);
		let timeoutId: NodeJS.Timeout | undefined;
		let timeoutStartedMs = Date.now();
		const armFallbackTimeout = (durationMs: number) => {
			clearTimeout(timeoutId);
			timeoutStartedMs = Date.now();
			timeoutId = setTimeout(() => {
				timeoutTriggered = true;
				timeoutController?.abort();
			}, durationMs);
		};
		const dialogOptions = {
			initialIndex,
			timeout,
			signal: dialogSignal,
			outline: true,
			onTimeout,
			onTimeoutStart: timeoutMs === undefined ? undefined : () => armFallbackTimeout(timeoutMs),
			onTimeoutReset: timeoutMs === undefined ? undefined : () => armFallbackTimeout(timeoutMs),
			helpText,
			selectionMarker: marker?.selectionMarker,
			checkedIndices: marker?.checkedIndices,
			markableCount: marker?.markableCount,
			onLeft: navigation?.allowBack
				? () => {
						navigationAction = "back";
					}
				: undefined,
			onRight: navigation?.allowForward
				? () => {
						navigationAction = "forward";
					}
				: undefined,
		};
		try {
			const runSelect = () => {
				const selection = ui.select(prompt, optionsToShow, dialogOptions);
				if (timeoutMs !== undefined && !ui.timeoutStartsOnPresentation) {
					armFallbackTimeout(timeoutMs);
				}
				return selection;
			};
			const choice = dialogSignal ? await untilAborted(dialogSignal, runSelect) : await runSelect();
			if (!timeoutTriggered && choice === undefined && typeof timeout === "number") {
				// Fallback for UI surfaces that enforce `timeout` without invoking
				// `onTimeout`: their auto-cancel resolves right at the deadline. A
				// cancel arriving well past the deadline is a deliberate user Esc on
				// a surface that kept the dialog open — keep treating it as a cancel.
				const elapsed = Date.now() - timeoutStartedMs;
				timeoutTriggered = elapsed >= timeout && elapsed <= timeout + TIMEOUT_DETECTION_TOLERANCE_MS;
			}
			return { choice, timedOut: timeoutTriggered, navigation: navigationAction };
		} catch (error) {
			if (timeoutTriggered && error instanceof Error && error.name === "AbortError") {
				return { choice: undefined, timedOut: true, navigation: navigationAction };
			}
			throw error;
		} finally {
			clearTimeout(timeoutId);
		}
	};

	const promptForCustomInput = async (title: string): Promise<{ input: string | undefined }> => {
		const dialogOptions = signal ? { signal } : undefined;
		const showCustomInput = () => ui.editor(title, undefined, dialogOptions, { promptStyle: true });
		const input = signal ? await untilAborted(signal, showCustomInput) : await showCustomInput();
		return { input };
	};

	const promptWithProgress = navigation?.progressText ? `${question} (${navigation.progressText})` : question;
	if (multi) {
		const selected = new Set<string>(selectedOptions);
		let cursorIndex = Math.min(Math.max(recommended ?? 0, 0), Math.max(questionOptions.length - 1, 0));
		const firstSelected = selectedOptions[0];
		if (firstSelected) {
			const selectedIndex = questionOptions.findIndex(option => option.label === firstSelected);
			if (selectedIndex >= 0) cursorIndex = selectedIndex;
		}
		while (true) {
			const opts: ExtensionUISelectItem[] = questionOptions.map(opt => toSelectOption(opt));

			if (!navigation?.allowForward && selected.size > 0) {
				opts.push(doneLabel);
			}
			opts.push(OTHER_OPTION);

			const checkedIndices: number[] = [];
			for (let i = 0; i < questionOptions.length; i++) {
				if (selected.has(questionOptions[i]!.label)) checkedIndices.push(i);
			}
			const prefix = selected.size > 0 ? `(${selected.size} selected) ` : "";
			const {
				choice,
				timedOut: selectTimedOut,
				navigation: arrowNavigation,
			} = await selectOption(`${prefix}${promptWithProgress}`, opts, cursorIndex, {
				selectionMarker: "checkbox",
				checkedIndices,
				markableCount: questionOptions.length,
			});

			if (arrowNavigation) {
				return { selectedOptions: Array.from(selected), customInput, note, timedOut, navigation: arrowNavigation };
			}
			if (choice === undefined) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				return { selectedOptions: Array.from(selected), customInput, note, timedOut, cancelled: true };
			}
			if (choice === doneLabel) break;

			if (choice === OTHER_OPTION) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				const customResult = await promptForCustomInput(`${prefix}${promptWithProgress}`);
				if (customResult.input === undefined) {
					continue;
				}
				customInput = customResult.input;
				break;
			}

			const selectedIdx = opts.findIndex(opt => getSelectOptionLabel(opt) === choice);
			if (selectedIdx >= 0) {
				cursorIndex = selectedIdx;
			}

			if (selected.has(choice)) {
				selected.delete(choice);
			} else {
				selected.add(choice);
			}

			if (selectTimedOut) {
				timedOut = true;
				break;
			}
		}
		selectedOptions = Array.from(selected);
	} else {
		while (true) {
			const baseDisplay = addRecommendedSuffix(questionOptions, recommended);
			// Badging can collide rows (recommended `Retry now` vs a literal
			// `Retry now (Recommended)`); disambiguate display copies like
			// the rich dialog and map the choice back by identity below.
			const displayLabels = disambiguateDisplayLabels(baseDisplay.map(getSelectOptionLabel), [OTHER_OPTION]);
			const displayOptions: ExtensionUISelectItem[] = baseDisplay.map((option, index) =>
				typeof option === "string" ? displayLabels[index]! : { ...option, label: displayLabels[index]! },
			);
			const optionsWithNavigation: ExtensionUISelectItem[] = [...displayOptions, OTHER_OPTION];

			let initialIndex = recommended;
			const previouslySelected = selectedOptions[0];
			if (previouslySelected) {
				const selectedIndex = questionOptions.findIndex(option => option.label === previouslySelected);
				if (selectedIndex >= 0) initialIndex = selectedIndex;
			} else if (customInput !== undefined) {
				initialIndex = displayOptions.length;
			}
			if (initialIndex !== undefined) {
				const maxIndex = Math.max(optionsWithNavigation.length - 1, 0);
				initialIndex = Math.max(0, Math.min(initialIndex, maxIndex));
			}

			const {
				choice,
				timedOut: selectTimedOut,
				navigation: arrowNavigation,
			} = await selectOption(promptWithProgress, optionsWithNavigation, initialIndex, {
				selectionMarker: "radio",
				markableCount: displayOptions.length,
			});
			timedOut = selectTimedOut;

			if (arrowNavigation) {
				return { selectedOptions, customInput, note, timedOut, navigation: arrowNavigation };
			}
			if (choice === undefined) {
				if (!timedOut) {
					return { selectedOptions, customInput, note, timedOut, cancelled: true };
				}
				break;
			}
			if (choice === OTHER_OPTION) {
				if (selectTimedOut) {
					break;
				}
				const customResult = await promptForCustomInput(promptWithProgress);
				if (customResult.input === undefined) {
					continue;
				}
				customInput = customResult.input;
				selectedOptions = [];
				break;
			}
			// Map the displayed choice back to the offered option by identity:
			// the label itself may end with the recommendation suffix
			// (intrinsic or via `\r` normalization), so stripping would
			// corrupt it. First display match wins on identical rows.
			const pickedIndex = displayOptions.findIndex(option => getSelectOptionLabel(option) === choice);
			selectedOptions = [pickedIndex >= 0 ? questionOptions[pickedIndex]!.label : stripRecommendedSuffix(choice)];
			customInput = undefined;
			break;
		}
		if (timedOut && selectedOptions.length === 0 && customInput === undefined) {
			selectedOptions = getAutoSelectionOnTimeout(questionOptions, recommended);
		}
		if (navigation?.allowForward) {
			return { selectedOptions, customInput, note, timedOut, navigation: "forward" };
		}
	}

	if (timedOut && selectedOptions.length === 0 && customInput === undefined) {
		selectedOptions = getAutoSelectionOnTimeout(questionOptions, recommended);
	}

	return { selectedOptions, customInput, note, timedOut };
}

function formatQuestionResult(result: QuestionResult): string {
	const noteSuffix = result.note ? ` (note: ${result.note})` : "";
	if (result.customInput !== undefined) {
		return `${result.id}: "${result.customInput}"${noteSuffix}`;
	}
	if (result.selectedOptions.length > 0) {
		const suffix = `${result.timedOut ? " (auto-selected after timeout)" : ""}${noteSuffix}`;
		return result.multi
			? `${result.id}: [${result.selectedOptions.join(", ")}]${suffix}`
			: `${result.id}: ${result.selectedOptions[0]}${suffix}`;
	}
	return result.multi ? `${result.id}: []${noteSuffix}` : `${result.id}: (cancelled)${noteSuffix}`;
}

function formatSingleQuestionResponse(result: {
	selectedOptions: string[];
	customInput?: string;
	note?: string;
	timedOut?: boolean;
	multi: boolean;
}): string {
	const responseParts: string[] = [];
	if (result.selectedOptions.length > 0) {
		const selectedText = result.multi
			? `User selected: ${result.selectedOptions.join(", ")}`
			: `User selected: ${result.selectedOptions[0]}`;
		responseParts.push(result.timedOut ? `${selectedText} (auto-selected after timeout)` : selectedText);
	}
	if (result.customInput !== undefined) {
		responseParts.push(
			result.customInput.includes("\n")
				? `User provided custom input:\n${result.customInput
						.split("\n")
						.map(line => `  ${line}`)
						.join("\n")}`
				: `User provided custom input: ${result.customInput}`,
		);
	}
	if (result.note) {
		responseParts.push(
			result.note.includes("\n")
				? `User added note:\n${result.note
						.split("\n")
						.map(line => `  ${line}`)
						.join("\n")}`
				: `User added note: ${result.note}`,
		);
	}
	if (responseParts.length > 0) return responseParts.join("\n");
	return result.multi ? "User did not select any options" : "User cancelled the selection";
}

/** Resolves the continue-after deadline in the answer race. */
const CONTINUE_WITHOUT_ANSWER = Symbol("continue without answer");

type RichAnswer =
	| { kind: "answered"; toolResult: AgentToolResult<AskToolDetails> }
	| { kind: "chat"; toolResult: AgentToolResult<AskToolDetails> }
	| { kind: "cancelled" };

/** A question still waiting for the user, as a forced age refresh checkpoints it. */
export interface OpenAsk {
	/** The asking agent (`ToolSession.getAgentId`); the main chat's own questions are restored. */
	ownerId: string | undefined;
	toolCallId: string;
	questions: AskParams["questions"];
	/** Set once the agent continued past the question; its answer is due as this background job. */
	continuation?: AskContinuation;
	/** Live dialog state, readable while the dialog exists. */
	draft: AskDialogDraft;
}

const openAsks = new Set<OpenAsk>();

/** Questions `ownerId` asked that nobody has answered yet, oldest first. */
export function listOpenAsks(ownerId: string | undefined): OpenAsk[] {
	return [...openAsks].filter(ask => ask.ownerId === ownerId);
}

/** The rich dialog's view of the tool's questions. */
function toDialogQuestions(params: AskParams): ExtensionAskDialogQuestion[] {
	return params.questions.map(q => ({
		id: q.id,
		question: q.question,
		...(q.header?.trim() ? { header: q.header } : {}),
		options: q.options.map(option => ({
			label: option.label,
			...(option.description?.trim() ? { description: option.description.trim() } : {}),
			...(option.preview?.trim() ? { preview: option.preview } : {}),
		})),
		...(q.multi !== undefined ? { multi: q.multi } : {}),
		...(q.recommended !== undefined ? { recommended: q.recommended } : {}),
	}));
}

/** The background job's label for a question the agent continued past. */
function lateAnswerJobLabel(params: AskParams): string {
	return truncateToWidth(`answer to: ${replaceTabs(params.questions[0]!.question).replaceAll("\n", " ")}`, 80);
}

/** The option the agent should assume while a question is unanswered, if the question named one. */
function assumedOption(question: AskParams["questions"][number]): string | undefined {
	const { recommended, options } = question;
	if (typeof recommended !== "number" || recommended < 0 || recommended >= options.length) return undefined;
	return options[recommended]!.label;
}

function describeAssumptions(assumptions: readonly AskAssumption[]): string {
	return assumptions
		.map(assumption => {
			const prefix = assumptions.length > 1 ? `${assumption.id}: ` : "";
			return assumption.assumed === undefined
				? `${prefix}no recommended option; use your best judgment and say what you chose`
				: `${prefix}assume "${assumption.assumed}"`;
		})
		.join("\n");
}

/** What the agent was told to assume, stated as what it has been working on. */
function describeHeldAssumptions(assumptions: readonly AskAssumption[]): string {
	return assumptions
		.map(assumption => {
			const prefix = assumptions.length > 1 ? `${assumption.id}: ` : "";
			return assumption.assumed === undefined
				? `${prefix}your own judgment (the choice you stated when you continued)`
				: `${prefix}"${assumption.assumed}"`;
		})
		.join("\n");
}

/** Tool result text when the agent continues without an answer. */
function formatContinuationNotice(continuation: AskContinuation): string {
	return [
		`No answer after ${formatDuration(continuation.afterMs)}. The question stays open, also across automatic age refreshes and /restart: the user may answer later and the answer will arrive as background job ${continuation.jobId}. A manual /refresh or a crash closes it unanswered without reporting it; ask again if you still need the answer after one.`,
		"Until then:",
		describeAssumptions(continuation.assumptions),
		"Keep working on anything that does not depend on this answer and state the assumption you made. If nothing useful can proceed without it, finish what you can and end your turn. Do not wait or poll for this job and do not ask the same question again: the answer is delivered to you on its own.",
	].join("\n");
}

/** Job result text once the user answers (or dismisses) a question the agent continued past. */
function formatLateAnswer(
	params: AskParams,
	assumptions: readonly AskAssumption[],
	answer: RichAnswer,
	elapsedMs: number,
): string {
	const assumed = describeHeldAssumptions(assumptions);
	const asked = params.questions.map(q => q.question).join("\n");
	if (answer.kind === "cancelled") {
		return `The user dismissed the question you continued past, ${formatDuration(elapsedMs)} after it was asked. Keep your assumption:\n${assumed}\n\nQuestion:\n${asked}`;
	}
	if (answer.kind === "chat") {
		return `The user wants to discuss the question you continued past (${formatDuration(elapsedMs)} after it was asked) rather than pick an option. Stop at a safe point and ask about it in chat.\n\nQuestion:\n${asked}`;
	}
	const text = answer.toolResult.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	return [
		`The user answered the question you continued past, ${formatDuration(elapsedMs)} after it was asked.`,
		`While waiting you worked on:\n${assumed}`,
		`Answer:\n${text}`,
		"If the answer differs from what you assumed, go back and correct the work built on the assumption before continuing; if it matches, carry on.",
	].join("\n");
}

// =============================================================================
// Tool Class
// =============================================================================

type AskParams = AskToolInput;

/**
 * Ask tool for interactive user prompting during execution.
 *
 * Allows gathering user preferences, clarifying instructions, and getting decisions
 * on implementation choices as the agent works.
 */
export class AskTool implements AgentTool<typeof askSchema, AskToolDetails> {
	readonly name = "ask";
	readonly approval = "read" as const;
	readonly label = "Ask";
	readonly summary = "Ask the user a clarifying question";
	readonly description: string;
	readonly parameters = askSchema;
	readonly strict = true;

	readonly examples: readonly ToolExample<typeof askSchema.infer>[] = [
		{
			caption: "Choice",
			call: {
				questions: [
					{
						id: "storage",
						question: "Database?",
						options: [{ label: "SQLite" }, { label: "Postgres" }],
						recommended: 0,
					},
				],
			},
		},
	];
	// Run alone in its tool batch: one question at a time reads better, and the
	// shared dialog surface shows one dialog at a time anyway (the rest queue in
	// `ExtensionUiController#presentDialog`; a question the agent continued past
	// steps aside for them).
	readonly concurrency = "exclusive";
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(askDescription);
	}

	static createIf(session: ToolSession): AskTool | null {
		return (session.canPromptUser ?? session.hasUI) ? new AskTool(session) : null;
	}

	/** Send terminal notification when ask tool is waiting for input */
	#sendAskNotification(): void {
		if (!this.session.hasUI) return;
		const method = cfgAskNotify.get(this.session.settings);
		if (method === "off") return;
		TERMINAL.sendNotification({
			title: "omp",
			body: "Waiting for input",
			type: "ask",
			urgency: "normal",
			actions: "focus",
		});
	}
	/**
	 * Turn a rich ask dialog's result into the tool result it stands for. The
	 * caller decides what a cancel means (abort the turn inline; keep the
	 * assumption for a question the agent already continued past).
	 */
	async #interpretRichAnswer(
		params: AskParams,
		richResult: ExtensionAskDialogResult | undefined,
		signal?: AbortSignal,
	): Promise<RichAnswer> {
		if (!richResult) return { kind: "cancelled" };
		if (richResult.kind === "chat") {
			const questionText = params.questions.map(q => q.question).join("\n");
			return {
				kind: "chat",
				toolResult: {
					content: [
						{
							type: "text" as const,
							text: `User chose to chat about this instead of answering.\n\nQuestions asked:\n${questionText}`,
						},
					],
					details: { chatRedirect: true, questions: params.questions.map(q => q.question) },
				},
			};
		}
		if (richResult.results.length !== params.questions.length) {
			throw new Error("Ask dialog returned a result count that does not match the requested questions");
		}
		const results: QuestionResult[] = [];
		// Each prompt numbers markers from 1; shift them across all result images.
		const answerImages: ImageContent[] = [];
		for (let index = 0; index < params.questions.length; index++) {
			const question = params.questions[index];
			const result = richResult.results[index];
			if (!question || !result || result.id !== question.id) {
				throw new Error("Ask dialog returned results that do not match the requested question order");
			}
			const customOffset = answerImages.length;
			if (result.customInputImages) answerImages.push(...result.customInputImages);
			const noteOffset = answerImages.length;
			if (result.noteImages) answerImages.push(...result.noteImages);
			results.push({
				id: question.id,
				question: question.question,
				options: question.options.map(option => option.label),
				multi: question.multi ?? false,
				selectedOptions: result.selectedOptions,
				customInput:
					result.customInput === undefined
						? undefined
						: shiftImageMarkers(result.customInput, customOffset, result.customInputImages?.length ?? 0),
				note:
					result.note === undefined
						? undefined
						: shiftImageMarkers(result.note, noteOffset, result.noteImages?.length ?? 0),
				timedOut: result.timedOut,
			});
		}
		if (params.questions.length === 1) {
			const result = results[0];
			// An empty multi-select submission is a valid "select none" answer
			// (#8265 review); only a truly empty single-select result is a cancel.
			if (
				!result ||
				(!result.timedOut &&
					!result.multi &&
					result.selectedOptions.length === 0 &&
					result.customInput === undefined)
			) {
				return { kind: "cancelled" };
			}
			const details: AskToolDetails = {
				question: result.question,
				options: result.options,
				multi: result.multi,
				selectedOptions: result.selectedOptions,
				customInput: result.customInput,
				note: result.note,
				timedOut: result.timedOut,
			};
			const imageBlocks = await this.#answerImageBlocks(answerImages, signal);
			return {
				kind: "answered",
				toolResult: {
					content: [{ type: "text" as const, text: formatSingleQuestionResponse(result) }, ...imageBlocks],
					details,
				},
			};
		}
		const imageBlocks = await this.#answerImageBlocks(answerImages, signal);
		return {
			kind: "answered",
			toolResult: {
				content: [
					{ type: "text" as const, text: `User answers:\n${results.map(formatQuestionResult).join("\n")}` },
					...imageBlocks,
				],
				details: { results },
			},
		};
	}

	/**
	 * Nobody answered within `ask.continueAfter`: return now with the assumed
	 * answers so the agent keeps working, and hand the still-open question to a
	 * background job that delivers the real answer whenever it comes. If no job
	 * can be started, keep waiting inline as before.
	 */
	async #continueWithoutAnswer(state: {
		params: AskParams;
		answered: Promise<ExtensionAskDialogResult | undefined>;
		dialogAbort: AbortController;
		yieldController: AbortController;
		askedAt: number;
		afterMs: number;
		jobManager: AsyncJobManager;
		openAsk: OpenAsk;
	}): Promise<AgentToolResult<AskToolDetails>> {
		const { params, answered, dialogAbort, yieldController, askedAt, afterMs, jobManager, openAsk } = state;
		const assumptions: AskAssumption[] = params.questions.map(q => ({
			id: q.id,
			question: q.question,
			...(assumedOption(q) !== undefined ? { assumed: assumedOption(q) } : {}),
		}));
		let jobId: string;
		try {
			jobId = jobManager.register(
				"ask",
				lateAnswerJobLabel(params),
				this.#lateAnswerJob({ params, assumptions, answered, dialogAbort, askedAt, openAsk }),
				// Its elapsed time counts from when the question was asked.
				{ ownerId: this.session.getAgentId?.() ?? undefined, startTime: askedAt },
			);
		} catch (error) {
			// No job slot (limit reached or shutting down): keep waiting inline.
			logger.warn("ask: could not continue in the background; waiting for the answer", {
				error: error instanceof Error ? error.message : String(error),
			});
			try {
				const answer = await this.#interpretRichAnswer(params, await answered, dialogAbort.signal);
				if (answer.kind === "cancelled") throw new ToolAbortError("Ask tool was cancelled by the user");
				return answer.toolResult;
			} finally {
				openAsks.delete(openAsk);
				dialogAbort.abort();
			}
		}
		// Other prompts (a later question, a permission check) may now go first.
		yieldController.abort();
		const continuation: AskContinuation = { jobId, askedAt, afterMs, assumptions };
		openAsk.continuation = continuation;
		return {
			content: [{ type: "text" as const, text: formatContinuationNotice(continuation) }],
			details: { continued: continuation },
		};
	}

	/** The background job that waits for the answer to a question the agent continued past and reports it. */
	#lateAnswerJob(state: {
		params: AskParams;
		assumptions: readonly AskAssumption[];
		answered: Promise<ExtensionAskDialogResult | undefined>;
		dialogAbort: AbortController;
		askedAt: number;
		openAsk: OpenAsk;
	}): Parameters<AsyncJobManager["register"]>[2] {
		const { params, assumptions, answered, dialogAbort, askedAt, openAsk } = state;
		return async ({ signal: jobSignal, reportProgress }) => {
			const closeDialog = () => dialogAbort.abort(jobSignal.reason);
			jobSignal.addEventListener("abort", closeDialog, { once: true });
			try {
				const result = await answered;
				const answer = await this.#interpretRichAnswer(params, result, jobSignal);
				const text = formatLateAnswer(params, assumptions, answer, Date.now() - askedAt);
				if (answer.kind === "answered") {
					const images = answer.toolResult.content.filter((part): part is ImageContent => part.type === "image");
					await reportProgress(text, { images });
				}
				return text;
			} finally {
				openAsks.delete(openAsk);
				jobSignal.removeEventListener("abort", closeDialog);
			}
		};
	}

	/**
	 * Re-open a question whose turn a forced age refresh aborted, starting from its
	 * checkpointed answers. No timeout and no continue-after: nothing is running that
	 * could proceed without it, and an unattended default would be an answer the user
	 * never gave. Resolves undefined when the user dismisses it; the caller commits a
	 * result as the original call's answer.
	 */
	async reopenInterrupted(
		toolCallId: string,
		params: AskParams,
		ui: ExtensionUIContext,
		initial: AskDialogDraftState | undefined,
	): Promise<AgentToolResult<AskToolDetails> | undefined> {
		if (!ui.askDialog) throw new Error("Restoring a question needs the interactive ask dialog");
		const openAsk: OpenAsk = {
			ownerId: this.session.getAgentId?.() ?? undefined,
			toolCallId,
			questions: params.questions,
			draft: { initial },
		};
		openAsks.add(openAsk);
		try {
			const result = await ui.askDialog(toDialogQuestions(params), { acceptImages: true, askDraft: openAsk.draft });
			const answer = await this.#interpretRichAnswer(params, result);
			return answer.kind === "cancelled" ? undefined : answer.toolResult;
		} finally {
			openAsks.delete(openAsk);
		}
	}

	/**
	 * Re-open a question the agent continued past, after a forced age refresh, under its
	 * original background job id so the answer arrives exactly as the continuation notice
	 * promised. Throws when no job can be registered.
	 */
	rearmContinued(
		toolCallId: string,
		params: AskParams,
		continuation: AskContinuation,
		ui: ExtensionUIContext,
		initial: AskDialogDraftState | undefined,
	): void {
		const jobManager = this.session.asyncJobManager;
		const askDialog = ui.askDialog;
		if (!jobManager || !askDialog)
			throw new Error("Restoring a continued question needs background jobs and the ask dialog");
		const openAsk: OpenAsk = {
			ownerId: this.session.getAgentId?.() ?? undefined,
			toolCallId,
			questions: params.questions,
			continuation,
			draft: { initial },
		};
		const dialogAbort = new AbortController();
		// It had already stepped aside for other prompts before the refresh.
		const yielded = new AbortController();
		yielded.abort();
		const answered = untilAborted(dialogAbort.signal, () =>
			askDialog(toDialogQuestions(params), {
				signal: dialogAbort.signal,
				yieldSignal: yielded.signal,
				acceptImages: true,
				askDraft: openAsk.draft,
			}),
		);
		// The rejection of an aborted wait is observed by the job; never leave it unhandled.
		answered.catch(() => {});
		openAsks.add(openAsk);
		try {
			jobManager.register(
				"ask",
				lateAnswerJobLabel(params),
				this.#lateAnswerJob({
					params,
					assumptions: continuation.assumptions,
					answered,
					dialogAbort,
					askedAt: continuation.askedAt,
					openAsk,
				}),
				{ id: continuation.jobId, ownerId: openAsk.ownerId, startTime: continuation.askedAt },
			);
		} catch (error) {
			openAsks.delete(openAsk);
			dialogAbort.abort();
			throw error;
		}
	}

	/**
	 * Blocks for answer images: each image with its source-path notice and, for a text-only model,
	 * the vision description a pasted prompt image gets (best effort).
	 */
	async #answerImageBlocks(
		images: ImageContent[],
		signal: AbortSignal | undefined,
	): Promise<Array<TextContent | ImageContent>> {
		if (images.length === 0) return [];
		let descriptions: TextContent[] | undefined;
		const model = this.session.getActiveModel?.();
		const modelRegistry = this.session.modelRegistry;
		if (modelRegistry && shouldDescribeImagesForTextModel(model, this.session.settings)) {
			try {
				descriptions = await describeAttachedImagesForTextModel(
					images,
					{
						activeModel: model,
						modelRegistry,
						settings: this.session.settings,
						localProtocolOptions: sessionLocalProtocolOptions(this.session),
						activeModelString: this.session.getActiveModelString?.(),
						telemetryConfig: this.session.getTelemetry?.(),
						sessionId: this.session.getSessionId?.() ?? undefined,
					},
					signal,
				);
			} catch (error) {
				logger.warn("ask answer image description failed; image left undescribed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const blocks: Array<TextContent | ImageContent> = [];
		for (const [index, image] of images.entries()) {
			const notice = renderAttachmentSourceNotice(image, index + 1, { askAnswer: true });
			if (notice) blocks.push({ type: "text", text: notice.content });
			// Keep the source tag: `attachment://N` resolves this result's images to their files.
			blocks.push(image);
			const description = descriptions?.[index];
			if (description) blocks.push(description);
		}
		return blocks;
	}

	async execute(
		toolCallId: string,
		params: AskParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AskToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AskToolDetails>> {
		// Headless fallback
		if (!context?.hasUI || !context.ui) {
			context?.abort();
			throw new ToolAbortError("Ask tool requires interactive mode");
		}
		// Models occasionally inject `\r` runs into string values (observed with
		// GLM via OpenRouter); sanitize before the dialog renders or the answer
		// echoes back into session history.
		params = sanitizeAskParams(params);
		// Sanitizing `\r` runs can collapse a crafted label into a reserved
		// runtime label (`Other\r(type your own)` → `Other (type your own)`),
		// which would hijack the custom-input branch and duplicate the rich
		// dialog row — fail closed like schema validation does.
		const reservedCollision = params.questions
			.flatMap(question => question.options)
			.find(option => RESERVED_OPTION_LABELS[option.label] === true);
		if (reservedCollision !== undefined) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Error: option labels must not collide with reserved runtime labels: ${formatErrorValue(reservedCollision.label)}`,
					},
				],
				details: {},
			};
		}
		// The degraded multi-select completion row is theme-labeled and only
		// appended after an answer exists, but the choice handler matches it
		// unconditionally — a sanitized model label would exit instead of
		// selecting. Fail closed like the other sentinels (multi-select only;
		// single-select has no Done row).
		const doneActionLabel = getDoneOptionLabel();
		const doneCollision = params.questions
			.filter(question => question.multi === true)
			.flatMap(question => question.options)
			.find(option => option.label === doneActionLabel);
		if (doneCollision !== undefined) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Error: option labels must not collide with reserved runtime labels: ${formatErrorValue(doneCollision.label)}`,
					},
				],
				details: {},
			};
		}
		// Sanitizing `\r` runs can also merge distinct labels (`Retry\rnow` and
		// `Retry now` become one); dialog selection is label-keyed, so one row
		// would check both — fail closed like schema validation does. The same
		// holds for question ids (`deploy\rmode`/`deploy mode`), which the
		// model uses to correlate multi-question answers.
		const seenIds = new Set<string>();
		for (const question of params.questions) {
			if (seenIds.has(question.id)) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Error: question ids must be unique: ${formatErrorValue(question.id)}`,
						},
					],
					details: {},
				};
			}
			seenIds.add(question.id);
			const seenLabels = new Set<string>();
			for (const option of question.options) {
				if (seenLabels.has(option.label)) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Error: option labels must be unique within a question: ${formatErrorValue(option.label)}`,
							},
						],
						details: {},
					};
				}
				seenLabels.add(option.label);
			}
		}

		const extensionUi = context.ui;
		const ui: UIContext = {
			timeoutStartsOnPresentation: extensionUi.timeoutStartsOnPresentation,
			select: (prompt, options, dialogOptions) => extensionUi.select(prompt, options, dialogOptions),
			editor: (title, prefill, dialogOptions, editorOptions) =>
				extensionUi.editor(title, prefill, dialogOptions, editorOptions),
		};

		// Determine timeout based on settings and plan mode
		const planModeEnabled = this.session.getPlanModeState?.()?.enabled ?? false;
		// `ask.timeout` is in seconds (0 = disabled); convert to ms
		const timeoutSeconds = cfgAskTimeout.get(this.session.settings);
		const settingsTimeout = timeoutSeconds === 0 ? null : timeoutSeconds * 1000;
		const timeout = planModeEnabled ? null : settingsTimeout;

		// Send notification if waiting and not suppressed
		this.#sendAskNotification();

		if (params.questions.length === 0) {
			return {
				content: [{ type: "text" as const, text: "Error: questions must not be empty" }],
				details: {},
			};
		}

		// Speak the question(s) aloud before surfacing them. Ask vocalizes in every
		// mode — it's the assistant addressing the user — gated only by speech.enabled
		// (the vocalizer re-checks the setting and no-ops when disabled).
		if (cfgSpeechEnabled.get(this.session.settings)) {
			vocalizer.speak(params.questions.map(q => q.question).join("\n"));
		}

		const richAskDialog = extensionUi.askDialog;
		if (richAskDialog) {
			// With `ask.continueAfter`, a question nobody answers in time stays open
			// while the agent continues; its answer is delivered later as a job.
			const continueAfterSeconds = planModeEnabled ? 0 : cfgAskContinueAfter.get(this.session.settings);
			const jobManager = this.session.asyncJobManager;
			const continueAfterMs = continueAfterSeconds > 0 && jobManager ? continueAfterSeconds * 1000 : 0;
			// The dialog outlives this call once it continues, so it gets its own
			// abort: the tool call's signal only until then, the job's afterwards.
			const dialogAbort = new AbortController();
			const yieldController = new AbortController();
			const forwardCallAbort = () => dialogAbort.abort(signal?.reason);
			signal?.addEventListener("abort", forwardCallAbort, { once: true });
			if (signal?.aborted) forwardCallAbort();
			// The wait starts when the question is on screen, not while it queues
			// behind another dialog. Surfaces that never report it start at once.
			const deadline = Promise.withResolvers<typeof CONTINUE_WITHOUT_ANSWER>();
			let deadlineTimer: NodeJS.Timeout | undefined;
			let askedAt = Date.now();
			const startDeadline = (): void => {
				if (continueAfterMs <= 0 || deadlineTimer !== undefined) return;
				askedAt = Date.now();
				deadlineTimer = setTimeout(() => deadline.resolve(CONTINUE_WITHOUT_ANSWER), continueAfterMs);
			};
			// A forced age refresh reads this to checkpoint the question with its unsubmitted answers.
			const openAsk: OpenAsk = {
				ownerId: this.session.getAgentId?.() ?? undefined,
				toolCallId,
				questions: params.questions,
				draft: {},
			};
			openAsks.add(openAsk);
			const dialog = richAskDialog(toDialogQuestions(params), {
				// `ask.continueAfter` replaces the auto-select timeout: the question
				// must stay answerable instead of closing on the recommended option.
				timeout: continueAfterMs > 0 ? undefined : (timeout ?? undefined),
				signal: dialogAbort.signal,
				yieldSignal: yieldController.signal,
				onPresented: startDeadline,
				acceptImages: true,
				askDraft: openAsk.draft,
			});
			if (!extensionUi.timeoutStartsOnPresentation) startDeadline();
			// Even a surface that ignores `signal` must not hang an aborted call.
			const answered = untilAborted(dialogAbort.signal, () => dialog);
			let continued = false;
			try {
				const raced =
					continueAfterMs > 0
						? await Promise.race([answered.then(result => ({ result })), deadline.promise])
						: { result: await answered };
				if (raced === CONTINUE_WITHOUT_ANSWER) {
					continued = true;
					signal?.removeEventListener("abort", forwardCallAbort);
					return this.#continueWithoutAnswer({
						params,
						answered,
						dialogAbort,
						yieldController,
						askedAt,
						afterMs: continueAfterMs,
						jobManager: jobManager!,
						openAsk,
					});
				}
				const answer = await this.#interpretRichAnswer(params, raced.result, dialogAbort.signal);
				if (answer.kind === "cancelled") {
					context.abort();
					throw new ToolAbortError("Ask tool was cancelled by the user");
				}
				return answer.toolResult;
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw new ToolAbortError("Ask input was cancelled");
				}
				throw error;
			} finally {
				clearTimeout(deadlineTimer);
				if (!continued) {
					openAsks.delete(openAsk);
					signal?.removeEventListener("abort", forwardCallAbort);
					dialogAbort.abort();
				}
			}
		}

		const askQuestion = async (
			q: AskParams["questions"][number],
			options?: { previous?: QuestionResult; navigation?: NavigationControls },
		) => {
			const questionOptions = q.options.map(option => ({
				label: option.label,
				...(option.description?.trim() ? { description: option.description.trim() } : {}),
			}));
			const optionLabels = questionOptions.map(getAskOptionLabel);
			try {
				const { selectedOptions, customInput, note, navigation, cancelled, timedOut } = await askSingleQuestion(
					ui,
					q.question,
					questionOptions,
					q.multi ?? false,
					{
						recommended: q.recommended,
						timeout: timeout ?? undefined,
						signal,
						initialSelection: options?.previous,
						navigation: options?.navigation,
					},
				);
				return { optionLabels, selectedOptions, customInput, note, navigation, cancelled, timedOut };
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw new ToolAbortError("Ask input was cancelled");
				}
				throw error;
			}
		};

		if (params.questions.length === 1) {
			const [q] = params.questions;
			const { optionLabels, selectedOptions, customInput, note, cancelled, timedOut } = await askQuestion(q);

			if (!timedOut && (cancelled || (selectedOptions.length === 0 && customInput === undefined))) {
				context.abort();
				throw new ToolAbortError("Ask tool was cancelled by the user");
			}
			const details: AskToolDetails = {
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions,
				customInput,
				note,
				timedOut: timedOut || undefined,
			};

			const responseText = formatSingleQuestionResponse({
				selectedOptions,
				customInput,
				note,
				timedOut: timedOut || undefined,
				multi: q.multi ?? false,
			});

			return { content: [{ type: "text" as const, text: responseText }], details };
		}

		const resultsByIndex: Array<QuestionResult | undefined> = Array.from({ length: params.questions.length });
		let questionIndex = 0;
		while (questionIndex < params.questions.length) {
			const q = params.questions[questionIndex];
			if (!q) throw new Error("Ask question index exceeded the requested question list");
			const previous = resultsByIndex[questionIndex];
			const navigation: NavigationControls = {
				allowBack: questionIndex > 0,
				allowForward: true,
				progressText: `${questionIndex + 1}/${params.questions.length}`,
			};
			const {
				optionLabels,
				selectedOptions,
				customInput,
				note,
				navigation: navAction,
				cancelled,
				timedOut,
			} = await askQuestion(q, { previous, navigation });

			if (cancelled && !timedOut) {
				context.abort();
				throw new ToolAbortError("Ask tool was cancelled by the user");
			}

			resultsByIndex[questionIndex] = {
				id: q.id,
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions,
				customInput,
				note,
				timedOut: timedOut || undefined,
			};

			if (navAction === "back") {
				questionIndex = Math.max(0, questionIndex - 1);
				continue;
			}

			questionIndex += 1;
		}

		const results = params.questions.map((q, index) => {
			const result = resultsByIndex[index];
			if (result) return result;
			return {
				id: q.id,
				question: q.question,
				options: q.options.map(o => o.label),
				multi: q.multi ?? false,
				selectedOptions: [],
			};
		});

		const details: AskToolDetails = { results };
		const responseLines = results.map(formatQuestionResult);
		const responseText = `User answers:\n${responseLines.join("\n")}`;

		return { content: [{ type: "text" as const, text: responseText }], details };
	}
}

/**
 * Format a model-provided id/label for a validation error. Degenerate input
 * can carry tabs or kilobytes of text, and the error echoes through the
 * plain `Text` fallback renderer — expand tabs FIRST so the width bound
 * applies to displayed cells, then clamp like every other error display
 * path (`formatErrorMessage`).
 */
function formatErrorValue(value: string): string {
	return truncateToWidth(replaceTabs(value), TRUNCATE_LENGTHS.LINE);
}
/** Strip the `\r` runs degenerate models inject, so persisted call args render as prose. */
function sanitizeAskParams(params: AskParams): AskParams {
	return {
		...params,
		questions: params.questions.map(question => ({
			...question,
			id: sanitizeCarriageReturns(question.id),
			question: sanitizeCarriageReturns(question.question),
			...(question.header !== undefined ? { header: sanitizeCarriageReturns(question.header) } : {}),
			options: question.options.map(option => ({
				...option,
				label: sanitizeCarriageReturns(option.label),
				...(option.description !== undefined ? { description: sanitizeCarriageReturns(option.description) } : {}),
				...(option.preview !== undefined ? { preview: sanitizeCarriageReturns(option.preview) } : {}),
			})),
		})),
	};
}
