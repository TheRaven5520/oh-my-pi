import type { Component, OverlayHandle, TUI } from "@oh-my-pi/pi-tui";
import { Container, Spacer, Text } from "@oh-my-pi/pi-tui";
import type { CollabUiRequestDraft, CollabUiSelectItem } from "@oh-my-pi/pi-wire";
import type { CollabHost } from "../../collab/host";
import type { CentralAnswer, CentralRequestDraft } from "@oh-my-pi/pi-tui/apps/central/types";
import { centralChatAge } from "../../central/age-refresh";
import { CENTRAL_MAX_TRANSCRIPT_BYTES, type CentralHost, startCentralHost } from "../../central/bridge";
import { type ReplyAlert, resolveReplyAlert } from "@oh-my-pi/pi-tui/tmux-reply-alert";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { TranscriptEntryLike } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { formatKeyHint, formatKeyHints, KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import type {
	CompactOptions,
	ExtensionActions,
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
	ExtensionAskDialogResultItem,
	ExtensionCommandContextActions,
	ExtensionContextActions,
	ExtensionCustomOptions,
	ExtensionError,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
	ExtensionUiComponent,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	SendMessageHandler,
	SendUserMessageHandler,
	TerminalInputHandler,
} from "../../extensibility/extensions";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import {
	type AskDialogDraftState,
	type AskDialogPrompt,
	type AskDialogPromptValue,
	AskDialogComponent,
	normalizeDialogQuestions,
} from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { installExtensionComposerShape } from "@oh-my-pi/pi-tui/overlays/composer-shape-registry";
import { EditorTopGap } from "@oh-my-pi/pi-tui/prompt/editor-top-gap";
import { boundPromptTitle, HookEditorComponent, type HookEditorOptions } from "@oh-my-pi/pi-tui/overlays/hook-editor";
import { HookInputComponent } from "@oh-my-pi/pi-tui/overlays/hook-input";
import { HookSelectorComponent, type HookSelectorSlider } from "@oh-my-pi/pi-tui/overlays/hook-selector";
import { getAvailableThemesWithPaths, getThemeByName, setTheme, type Theme, theme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext, InteractiveSelectorDialogOptions } from "../../modes/types";
import {
	type NormalizedCustomMessagePayload,
	normalizeCustomMessagePayload,
	USER_INTERRUPT_LABEL,
} from "../../session/messages";
import { showAppendedCustomMessage } from "../utils/ui-helpers";
import { disambiguateDisplayLabels, sanitizeCarriageReturns } from "@oh-my-pi/pi-tui/render/render-utils";
import { setExtensionTerminalTitle, setSessionTerminalTitle } from "../../utils/title-generator";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";

const MAX_WIDGET_LINES = 10;
const CENTRAL_TRANSCRIPT_LIMIT = 600;
const CENTRAL_BLOCK_TEXT_LIMIT = 12_000;

/** Custom messages whose transcript card reads its sender, recipient and body from `details`. */
const CENTRAL_IRC_CUSTOM_TYPES = ["irc:incoming", "irc:autoreply", "irc:relay", "irc:workpool"];

/**
 * The few `details` fields Central's transcript renderers read, each string
 * capped: `buildIrcMessageCard` for IRC records and the wait tool's result
 * (`details.waited`, `details.interrupted`). All other details are dropped:
 * they can be large, and the transcript is capped. IRC details hold only agent
 * ids and message text, never credentials.
 */
function centralDetails(message: Record<string, unknown>): Record<string, unknown> | undefined {
	const details = message.details;
	if (!details || typeof details !== "object") return undefined;
	const pick = (source: object, keys: readonly string[]): Record<string, unknown> => {
		const kept: Record<string, unknown> = {};
		for (const key of keys) {
			const field = Reflect.get(source, key);
			if (typeof field === "string") kept[key] = field.slice(0, CENTRAL_BLOCK_TEXT_LIMIT);
			else if (typeof field === "number") kept[key] = field;
		}
		const report = Reflect.get(source, "forkReport");
		if (report && typeof report === "object") kept.forkReport = { done: Reflect.get(report, "done") === true };
		return kept;
	};
	if (message.role === "custom" && CENTRAL_IRC_CUSTOM_TYPES.includes(message.customType as string))
		return pick(details, ["from", "to", "message", "body", "replyTo", "pool", "mode"]);
	if (message.role === "toolResult" && message.toolName === "wait") {
		const kept: Record<string, unknown> = {};
		const waited = Reflect.get(details, "waited");
		if (waited && typeof waited === "object") kept.waited = pick(waited, ["from", "body", "ts", "replyTo"]);
		if (Reflect.get(details, "interrupted") === true) kept.interrupted = true;
		return kept;
	}
	return undefined;
}

function centralTranscriptMessage(message: AgentMessage): AgentMessage {
	// Copy field by field: a deep clone would first copy the large payloads this drops.
	const source = message as unknown as Record<string, unknown>;
	const value: Record<string, unknown> = {};
	for (const key in source) {
		// Provider round-trip state and raw details are never rendered.
		if (key === "providerPayload" || key === "thinkingSignature" || key === "responseId" || key === "details")
			continue;
		value[key] = source[key];
	}
	const details = centralDetails(source);
	if (details) value.details = details;
	if (typeof value.content === "string") value.content = value.content.slice(0, CENTRAL_BLOCK_TEXT_LIMIT);
	else if (Array.isArray(value.content)) {
		value.content = value.content.map(block => {
			if (!block || typeof block !== "object") return { type: "text", text: "[unavailable content]" };
			const item = { ...(block as Record<string, unknown>) };
			if (item.type === "image") return { type: "text", text: "[image attachment]" };
			if (typeof item.text === "string") item.text = item.text.slice(0, CENTRAL_BLOCK_TEXT_LIMIT);
			if (
				item.type === "toolCall" &&
				item.arguments !== undefined &&
				JSON.stringify(item.arguments).length > CENTRAL_BLOCK_TEXT_LIMIT
			)
				item.arguments = { truncated: true };
			return item;
		});
	}
	return value as unknown as AgentMessage;
}

/**
 * Central's view of a chat: the newest messages, each stripped to what its
 * transcript card renders, as a tail whose JSON array fits
 * {@link CENTRAL_MAX_TRANSCRIPT_BYTES}. The bridge sends it as is.
 */
export function centralTranscript(messages: readonly AgentMessage[]): TranscriptEntryLike[] {
	const start = Math.max(0, messages.length - CENTRAL_TRANSCRIPT_LIMIT);
	const entries: TranscriptEntryLike[] = [];
	// `[` and `]`, then one comma between neighbours.
	let bytes = 2;
	for (let index = messages.length - 1; index >= start; index--) {
		const message = messages[index]!;
		const entry: TranscriptEntryLike = {
			type: "message",
			id: `central-${index}`,
			parentId: null,
			timestamp: new Date((message as AgentMessage & { timestamp?: number }).timestamp ?? Date.now()).toISOString(),
			message: centralTranscriptMessage(message),
		};
		const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + (entries.length > 0 ? 1 : 0);
		if (bytes + entryBytes > CENTRAL_MAX_TRANSCRIPT_BYTES) break;
		entries.push(entry);
		bytes += entryBytes;
	}
	return entries.reverse();
}

/**
 * Footer hint for a guest-rendered ask selector. The guest's selector handles
 * the keys, so the host can't know its bindings: advertise the defaults.
 */
function guestAskHelpText(enterAction: string, extra = ""): string {
	return `${formatKeyHints(["up", "down"])} navigate  ${formatKeyHint("enter")} ${enterAction}  ${extra}${formatKeyHint("escape")} cancel`;
}

const ASK_OTHER_OPTION = "Other (type your own)";
const ASK_CHAT_OPTION = "Chat about this";
const ASK_NEXT_OPTION = "Next →";

async function editDialogExternally(text: string): Promise<string | null> {
	const command = getEditorCommand();
	return command ? openInEditor(command, text) : null;
}

interface CollabDialogWinner {
	source: "local" | "remote";
	value: string | undefined;
}

interface CollabAskDialogWinner {
	source: "local" | "remote";
	value: ExtensionAskDialogResult | undefined;
}
/** Tagged result from a guest UI request, distinguishing a real answer (even
 *  one whose literal value is "unavailable"), an explicit guest cancel, and a
 *  transport-unavailable sentinel (collab teardown / abort). Replaces the old
 *  `string | "unavailable" | undefined` channel that let a guest answer of
 *  "unavailable" collide with the transport sentinel. */
type GuestUiResult = { kind: "answered"; value: string } | { kind: "cancelled" } | { kind: "unavailable" };

function toWireSelectOptions(options: ExtensionUISelectItem[]): CollabUiSelectItem[] {
	return options.map(option =>
		typeof option === "string"
			? option
			: option.description
				? { label: option.label, description: option.description }
				: { label: option.label },
	);
}

export class ExtensionUiController {
	#extensionTerminalInputUnsubscribers = new Set<() => void>();
	#composerShapeDisposers: Array<() => void> = [];
	#hookWidgetsAbove = new Map<string, ExtensionUiComponent>();
	#hookWidgetsBelow = new Map<string, ExtensionUiComponent>();
	// Single-file dialog surface (`editorContainer` + focus) is shared by the
	// selector / input / editor modals, so only one may be presented at a time;
	// the rest queue, and a yielded dialog steps aside. See `#presentDialog`.
	#activeDialog: ShownDialog | undefined;
	#suspendedDialogs: ShownDialog[] = [];
	#dialogQueue: Array<() => void> = [];
	/**
	 * Built once in `initHooksAndCustomTools()`. Reused directly by `/tree`
	 * `ask` re-answer (issue #5642) to drive a standalone `AskTool.execute()`
	 * call with the same picker/dialog primitives a live tool call would get.
	 */
	#toolUIContext: ExtensionUIContext | undefined;
	#centralHost: CentralHost | undefined;
	#centralStart: Promise<void> | undefined;
	#centralStopped = false;
	#centralSessionAbort = new AbortController();
	#centralSessionUnsubscribe: (() => void) | undefined;
	#replyAlert: ReplyAlert | undefined;
	#openQuestions = 0;
	/** Questions published to Central (answerable from the focus view) that have not settled. */
	#centralQuestions = 0;
	#clearReplyAlertOnExit = (): void => {
		if (this.#openQuestions === 0) return;
		this.#openQuestions = 0;
		this.#replyAlert?.ackSync();
		this.#replyAlert = undefined;
		process.removeListener("exit", this.#clearReplyAlertOnExit);
	};

	#openQuestion(): void {
		if (this.#openQuestions++ !== 0) return;
		this.#replyAlert = resolveReplyAlert(bytes => this.ctx.ui.terminal.write(bytes));
		process.once("exit", this.#clearReplyAlertOnExit);
		this.#replyAlert?.set();
	}

	#closeQuestion(): void {
		if (this.#openQuestions === 0 || --this.#openQuestions !== 0) return;
		this.#replyAlert?.ack();
		this.#replyAlert = undefined;
		process.removeListener("exit", this.#clearReplyAlertOnExit);
	}
	constructor(private ctx: InteractiveModeContext) {}

	#syncExtensionComposerShapes(): void {
		this.disposeComposerShapes();
		for (const definition of this.ctx.session.extensionRunner?.getComposerShapes() ?? []) {
			this.#composerShapeDisposers.push(installExtensionComposerShape(definition));
		}
		this.ctx.syncComposerShape();
	}

	/** Remove extension-owned composer styles from the process registries. */
	disposeComposerShapes(): void {
		for (const dispose of this.#composerShapeDisposers.splice(0)) dispose();
	}

	/** Withdraw structured questions, including local-only dialogs, without stopping tools. */
	disposeCentral(): void {
		this.#centralStopped = true;
		this.#centralSessionUnsubscribe?.();
		this.#centralSessionUnsubscribe = undefined;
		this.#centralSessionAbort.abort();
		void this.#centralHost?.close();
		this.#centralHost = undefined;
	}

	async #startCentral(): Promise<void> {
		if (this.ctx.collabGuest || this.#centralStopped) return;
		this.#centralStart ??= (async () => {
			let host: CentralHost | undefined;
			try {
				host = await startCentralHost(
					() => ({
						sessionId: this.ctx.session.sessionManager.getSessionId(),
						name: this.ctx.session.sessionManager.getSessionName() ?? "Untitled chat",
						cwd: this.ctx.session.sessionManager.getCwd(),
						busy:
							this.ctx.session.isStreaming ||
							this.ctx.session.isCompacting ||
							this.ctx.session.hasPostPromptWork,
						transcriptRevision: `${this.ctx.session.messages.length}:${String((this.ctx.session.messages.at(-1) as AgentMessage & { timestamp?: number })?.timestamp ?? "")}`,
						age: centralChatAge(this.ctx.settings),
					}),
					{
						getTranscript: () => centralTranscript(this.ctx.session.messages),
						getWorkspace: (statusWidth, usageWidth) => {
							const promptUnavailableReason =
								this.#centralStopped || this.ctx.isShuttingDown || this.ctx.ageDraining
									? "Chat is stopping; resume it before sending."
									: this.ctx.collabGuest
										? "This is a collaboration guest; select the owning chat."
										: this.ctx.session.isSessionTransitioning
											? "Chat is switching sessions; wait and retry."
											: undefined;
							const available = promptUnavailableReason === undefined;
							return {
								...this.ctx.statusLine.renderCentralWorkspace(
									statusWidth,
									usageWidth,
									this.ctx.session,
									this.ctx.editor.getBorderStyle(),
								),
								canPrompt: available,
								canCommand: available,
								commands: this.ctx.centralCommands(),
								promptUnavailableReason,
							};
						},
						command: async (sessionId, text) => {
							if (
								this.#centralStopped ||
								this.ctx.isShuttingDown ||
								this.ctx.ageDraining ||
								this.ctx.session.sessionManager.getSessionId() !== sessionId
							)
								throw new Error("Central command target is unavailable");
							// A refusal is the command's answer, shown in the focus view like any other result.
							try {
								return await this.ctx.runCentralCommand(text, () => this.#centralQuestions > 0);
							} catch (error) {
								return `Not run: ${error instanceof Error ? error.message : String(error)}`;
							}
						},
						prompt: (sessionId, text) => {
							if (
								this.#centralStopped ||
								this.ctx.isShuttingDown ||
								this.ctx.ageDraining ||
								this.ctx.collabGuest ||
								this.ctx.session.isSessionTransitioning ||
								this.ctx.session.sessionManager.getSessionId() !== sessionId
							) {
								return Promise.reject(new Error("Central prompt target is unavailable"));
							}
							const admission = Promise.withResolvers<void>();
							let admitted = false;
							// Same plain-text/steer path as sendUserMessage. Receipt means the
							// run/queue owns the input, never merely that preflight started.
							void this.ctx.session
								.prompt(text, {
									expandPromptTemplates: false,
									streamingBehavior: "steer",
									expectedSessionId: sessionId,
									restoreOnDrop: false,
									throwOnDrop: true,
									onPromptAccepted: () => {
										admitted = true;
										admission.resolve();
										this.ctx.updatePendingMessagesDisplay();
										this.ctx.ui.requestRender();
									},
								})
								.then(
									() => {
										if (!admitted) admission.reject(new Error("Central prompt was not admitted"));
									},
									(error: unknown) => {
										if (!admitted) admission.reject(error);
										else
											this.ctx.showError(
												`Central prompt failed after admission: ${error instanceof Error ? error.message : String(error)}`,
											);
									},
								);
							return admission.promise;
						},
						ageRefresh: request => this.ctx.handleAgeRefresh(request),
						onClosed: () => {
							if (this.#centralHost === host) this.#centralHost = undefined;
						},
					},
				);
				if (this.#centralStopped) {
					await host.close();
					return;
				}
				this.#centralHost = host;
				this.#centralSessionUnsubscribe = this.ctx.session.registerSessionChangeCallback(() => {
					this.#centralSessionAbort.abort();
					this.#centralSessionAbort = new AbortController();
				});
				this.ctx.session.addDisposer(() => this.disposeCentral());
			} catch {
				void this.#centralHost?.close();
				this.#centralHost = undefined;
				this.ctx.showWarning("OMP Central is unavailable for this chat; local dialogs are unaffected.");
			}
		})();
		await this.#centralStart;
	}

	#raceCentral<T extends CentralAnswer | undefined>(
		request: CentralRequestDraft,
		signal: AbortSignal | undefined,
		local: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const scopedSignal = signal
			? AbortSignal.any([signal, this.#centralSessionAbort.signal])
			: this.#centralSessionAbort.signal;
		if (!this.#centralHost || this.#centralHost.closed || this.ctx.collabGuest) return local(scopedSignal);
		this.#centralQuestions++;
		return this.#centralHost.race(request, scopedSignal, local).finally(() => this.#centralQuestions--);
	}

	/** Whether a question published to Central is still waiting; a restart would drop it unanswered. */
	hasOpenCentralQuestions(): boolean {
		return this.#centralQuestions > 0;
	}

	/**
	 * Initialize the hook system with TUI-based UI context.
	 */
	async initHooksAndCustomTools(): Promise<void> {
		await this.#startCentral();
		// Create and set hook & tool UI context
		const uiContext: ExtensionUIContext = {
			timeoutStartsOnPresentation: true,
			select: (title, options, dialogOptions) => this.showCollabAwareSelector(title, options, dialogOptions),
			confirm: (title, message, dialogOptions) => this.showHookConfirm(title, message, dialogOptions),
			input: (title, placeholder, dialogOptions) => this.showHookInput(title, placeholder, dialogOptions),
			askDialog: (questions, dialogOptions) => this.showAskDialog(questions, dialogOptions),
			notify: (message, type) => this.showHookNotify(message, type),
			onTerminalInput: handler => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setHookStatus(key, text),
			setWorkingMessage: message => this.ctx.setWorkingMessage(message),
			setWidget: (key, content, options) => this.setHookWidget(key, content, options),
			setTitle: title => setExtensionTerminalTitle(title),
			custom: (factory, options) => this.showHookCustom(factory, options),
			setEditorText: text => {
				this.ctx.editor.setText(text);
				this.ctx.ui.requestRender();
			},
			pasteToEditor: text => {
				this.ctx.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
				this.ctx.ui.requestRender();
			},
			getEditorText: () => this.ctx.editor.getText(),
			editor: (title, prefill, dialogOptions, editorOptions) =>
				this.showCollabAwareEditor(title, prefill, dialogOptions, editorOptions),
			addAutocompleteProvider: factory => this.ctx.addAutocompleteProvider(factory),
			get theme() {
				return theme;
			},
			getAllThemes: async () => (await getAvailableThemesWithPaths()).map(t => ({ name: t.name, path: t.path })),
			getTheme: name => getThemeByName(name),
			setTheme: async themeArg => {
				if (typeof themeArg === "string") {
					return await setTheme(themeArg, true);
				}
				// Theme object passed directly - not supported in current implementation
				return Promise.resolve({ success: false, error: "Direct theme object not supported" });
			},
			setFooter: () => {},
			setHeader: () => {},
			setEditorComponent: factory => this.ctx.setEditorComponent(factory),
			getToolsExpanded: () => this.ctx.toolOutputExpanded,
			setToolsExpanded: expanded => this.ctx.setToolsExpanded(expanded),
		};
		this.ctx.setToolUIContext(uiContext, true);
		this.#toolUIContext = uiContext;

		const extensionRunner = this.ctx.session.extensionRunner;
		this.#syncExtensionComposerShapes();
		if (!extensionRunner) {
			return; // No hooks loaded
		}

		const actions: ExtensionActions = {
			sendMessage: this.#sendExtensionMessage,
			sendUserMessage: this.#sendExtensionUserMessage,
			appendEntry: (customType, data) => {
				this.ctx.sessionManager.appendCustomEntry(customType, data);
			},
			setLabel: (targetId, label) => {
				this.ctx.sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => this.ctx.session.getEnabledToolNames(),
			getAllTools: () => this.ctx.session.getAllToolInfos(),
			setActiveTools: toolNames => this.ctx.session.setActiveToolsByName(toolNames),
			setModel: async model => {
				const key = await this.ctx.session.modelRegistry.getApiKey(model);
				if (!key) return false;
				await this.ctx.session.setModel(model);
				return true;
			},
			getThinkingLevel: () => this.ctx.session.thinkingLevel,
			setThinkingLevel: level => this.ctx.session.setThinkingLevel(level),
			getServiceTiers: () => this.ctx.session.serviceTierByFamily,
			setServiceTier: (family, tier) => this.ctx.session.setServiceTierFamily(family, tier),
			getCommands: () => getSessionSlashCommands(this.ctx.session),
			getSessionName: () => this.ctx.sessionManager.getSessionName(),
			setSessionName: name => this.#updateSessionName(name),
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => this.ctx.session.model,
			isIdle: () => !this.ctx.session.isStreaming,
			abort: () => this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL }),
			hasPendingMessages: () => this.ctx.session.queuedMessageCount > 0,
			shutdown: () => this.ctx.requestShutdown(),
			getContextUsage: () => this.ctx.session.getContextUsage(),
			compact: instructionsOrOptions => this.#compactSession(instructionsOrOptions),
			getSystemPrompt: () => this.ctx.session.systemPrompt,
			runEphemeralTurn: args => this.ctx.session.runEphemeralTurn(args),
		};
		const commandActions: ExtensionCommandContextActions = {
			getContextUsage: () => this.ctx.session.getContextUsage(),
			waitForIdle: () => this.ctx.session.agent.waitForIdle(),
			reload: async () => {
				await this.ctx.session.reload();
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				this.ctx.showStatus("Reloaded session");
			},
			newSession: async options => {
				await this.ctx.prepareSessionSwitch();
				this.ctx.clearTransientSessionUi();

				// Create new session
				this.clearExtensionTerminalInputListeners();
				this.clearHookWidgets();
				const success = await this.ctx.session.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}
				setSessionTerminalTitle(this.ctx.sessionManager.getSessionName(), this.ctx.sessionManager.getCwd());

				// Call setup callback if provided
				if (options?.setup) {
					await options.setup(this.ctx.sessionManager);
				}

				// Reset and update status line
				this.ctx.statusLine.invalidate();
				this.ctx.statusLine.resetActiveTime();
				this.ctx.clearTransientSessionUi();
				this.ctx.resetTranscript();

				this.ctx.present([
					new Spacer(1),
					new Text(`${theme.fg("accent", `${theme.status.success} New session started`)}`, 1, 1),
				]);
				await this.ctx.reloadTodos();
				this.ctx.ui.requestRender(true, { clearScrollback: true });

				return { cancelled: false };
			},
			branch: async entryId => {
				await this.ctx.prepareSessionSwitch();
				const result = await this.ctx.session.branch(entryId);
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				this.ctx.editor.setDraft(result.selectedText, result.selectedImages);
				this.ctx.showStatus("Branched to new session");

				return { cancelled: false };
			},
			navigateTree: async (targetId, options) => {
				const result = await this.ctx.session.navigateTree(targetId, { summarize: options?.summarize });
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				if (result.editorText && !this.ctx.editor.getText().trim()) {
					this.ctx.editor.setDraft(result.editorText, result.editorImages);
				}
				this.ctx.showStatus("Navigated to selected point");

				return { cancelled: false };
			},
			compact: async instructionsOrOptions => this.#handleInteractiveCompact(instructionsOrOptions),
			switchSession: async sessionPath => {
				await this.ctx.prepareSessionSwitch();
				this.clearHookWidgets();
				const result = await this.ctx.session.switchSession(sessionPath);
				if (!result) {
					return { cancelled: true };
				}
				setSessionTerminalTitle(this.ctx.sessionManager.getSessionName(), this.ctx.sessionManager.getCwd());
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				return { cancelled: false };
			},
		};

		extensionRunner.initialize(actions, contextActions, commandActions, uiContext, "tui");

		// Subscribe to extension errors
		extensionRunner.onError((error: ExtensionError) => {
			this.showExtensionError(error.extensionPath, error.error);
		});

		// Emit session_start event
		await extensionRunner.emit({
			type: "session_start",
		});
	}

	/**
	 * The `ExtensionUIContext` built in `initHooksAndCustomTools()` — the same
	 * picker/dialog primitives passed as `context.ui` for every live tool
	 * call. `/tree` `ask` re-answer (issue #5642) reuses this to drive a
	 * standalone `AskTool.execute()` call outside a normal agent turn.
	 * `undefined` before hooks have initialized.
	 */
	getToolUIContext(): ExtensionUIContext | undefined {
		return this.#toolUIContext;
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		const placement = options?.placement ?? "aboveEditor";
		this.#removeHookWidget(this.#hookWidgetsAbove, key);
		this.#removeHookWidget(this.#hookWidgetsBelow, key);

		if (content === undefined) {
			this.#rebuildHookWidgets();
			return;
		}

		const target = placement === "belowEditor" ? this.#hookWidgetsBelow : this.#hookWidgetsAbove;
		target.set(key, this.#createHookWidget(content));
		this.#rebuildHookWidgets();
	}

	#removeHookWidget(widgets: Map<string, ExtensionUiComponent>, key: string): void {
		const existing = widgets.get(key);
		existing?.dispose?.();
		widgets.delete(key);
	}

	#createHookWidget(content: ExtensionWidgetContent): ExtensionUiComponent {
		if (Array.isArray(content)) {
			const container = new Container();
			for (const line of content.slice(0, MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			return container;
		}
		if (content === undefined) {
			throw new Error("Widget content missing");
		}
		return content(this.ctx.ui, theme);
	}

	#rebuildHookWidgets(): void {
		this.#renderHookWidgetContainer(this.ctx.hookWidgetContainerAbove, this.#hookWidgetsAbove, true, true);
		this.#renderHookWidgetContainer(this.ctx.hookWidgetContainerBelow, this.#hookWidgetsBelow, false, false);
		this.ctx.ui.requestRender();
	}

	#renderHookWidgetContainer(
		container: Container,
		widgets: Map<string, ExtensionUiComponent>,
		spacerWhenEmpty: boolean,
		leadingSpacer: boolean,
	): void {
		container.clear();

		if (widgets.size === 0) {
			if (spacerWhenEmpty) {
				container.addChild(new EditorTopGap(() => this.ctx.statusRowOccupied));
			}
			return;
		}

		if (leadingSpacer) {
			container.addChild(new Spacer(1));
		}
		for (const widget of widgets.values()) {
			container.addChild(widget);
		}
	}

	initializeHookRunner(uiContext: ExtensionUIContext, _hasUI: boolean): void {
		const extensionRunner = this.ctx.session.extensionRunner;
		if (!extensionRunner) {
			return;
		}

		const actions: ExtensionActions = {
			sendMessage: this.#sendExtensionMessage,
			sendUserMessage: this.#sendExtensionUserMessage,
			appendEntry: (customType, data) => {
				this.ctx.sessionManager.appendCustomEntry(customType, data);
			},
			setLabel: (targetId, label) => {
				this.ctx.sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => this.ctx.session.getEnabledToolNames(),
			getAllTools: () => this.ctx.session.getAllToolInfos(),
			setActiveTools: toolNames => this.ctx.session.setActiveToolsByName(toolNames),
			setModel: async model => {
				const key = await this.ctx.session.modelRegistry.getApiKey(model);
				if (!key) return false;
				await this.ctx.session.setModel(model);
				return true;
			},
			getThinkingLevel: () => this.ctx.session.thinkingLevel,
			setThinkingLevel: (level, persist) => this.ctx.session.setThinkingLevel(level, persist),
			getServiceTiers: () => this.ctx.session.serviceTierByFamily,
			setServiceTier: (family, tier) => this.ctx.session.setServiceTierFamily(family, tier),
			getCommands: () => getSessionSlashCommands(this.ctx.session),
			getSessionName: () => this.ctx.sessionManager.getSessionName(),
			setSessionName: name => this.#updateSessionName(name),
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => this.ctx.session.model,
			isIdle: () => !this.ctx.session.isStreaming,
			abort: () => this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL }),
			hasPendingMessages: () => this.ctx.session.queuedMessageCount > 0,
			shutdown: () => this.ctx.requestShutdown(),
			getContextUsage: () => this.ctx.session.getContextUsage(),
			compact: instructionsOrOptions => this.#compactSession(instructionsOrOptions),
			getSystemPrompt: () => this.ctx.session.systemPrompt,
			runEphemeralTurn: args => this.ctx.session.runEphemeralTurn(args),
		};
		const commandActions: ExtensionCommandContextActions = {
			getContextUsage: () => this.ctx.session.getContextUsage(),
			waitForIdle: () => this.ctx.session.agent.waitForIdle(),
			reload: async () => {
				await this.ctx.session.reload();
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				this.ctx.showStatus("Reloaded session");
			},
			newSession: async options => {
				await this.ctx.prepareSessionSwitch();
				this.ctx.clearTransientSessionUi();

				// Create new session
				this.clearExtensionTerminalInputListeners();
				this.clearHookWidgets();
				const success = await this.ctx.session.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}

				// Call setup callback if provided
				if (options?.setup) {
					await options.setup(this.ctx.sessionManager);
				}

				// Clear UI state
				this.ctx.clearTransientSessionUi();
				this.ctx.resetTranscript();

				this.ctx.present([
					new Spacer(1),
					new Text(`${theme.fg("accent", `${theme.status.success} New session started`)}`, 1, 1),
				]);
				await this.ctx.reloadTodos();
				this.ctx.ui.requestRender(true, { clearScrollback: true });

				return { cancelled: false };
			},
			branch: async entryId => {
				await this.ctx.prepareSessionSwitch();
				const result = await this.ctx.session.branch(entryId);
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				this.ctx.editor.setDraft(result.selectedText, result.selectedImages);
				this.ctx.showStatus("Branched to new session");

				return { cancelled: false };
			},
			navigateTree: async (targetId, options) => {
				const result = await this.ctx.session.navigateTree(targetId, { summarize: options?.summarize });
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				if (result.editorText && !this.ctx.editor.getText().trim()) {
					this.ctx.editor.setDraft(result.editorText, result.editorImages);
				}
				this.ctx.showStatus("Navigated to selected point");

				return { cancelled: false };
			},
			compact: async instructionsOrOptions => this.#handleInteractiveCompact(instructionsOrOptions),
			switchSession: async sessionPath => {
				await this.ctx.prepareSessionSwitch();
				this.clearHookWidgets();
				const result = await this.ctx.session.switchSession(sessionPath);
				if (!result) {
					return { cancelled: true };
				}
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
				return { cancelled: false };
			},
		};

		extensionRunner.initialize(actions, contextActions, commandActions, uiContext, "tui");
		this.#syncExtensionComposerShapes();
	}

	/**
	 * Emit session event to all extension tools.
	 */
	async emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		if (reason === "switch" || reason === "branch" || reason === "tree") {
			this.#centralSessionAbort.abort();
			this.#centralSessionAbort = new AbortController();
		}
		const event = { reason, previousSessionFile };
		const uiContext = this.ctx.session.extensionRunner?.getUIContext();
		if (!uiContext) {
			return;
		}
		const runner = this.ctx.session.extensionRunner;
		for (const registeredTool of runner?.getAllRegisteredTools() ?? []) {
			if (registeredTool.definition.onSession) {
				try {
					await registeredTool.definition.onSession(event, {
						...runner!.createContext(),
						ui: uiContext,
						hasUI: true,
						compact: instructionsOrOptions => this.#compactSession(instructionsOrOptions),
					});
				} catch (err) {
					this.showToolError(registeredTool.definition.name, err instanceof Error ? err.message : String(err));
				}
			}
		}
	}

	/**
	 * Show a tool error in the chat.
	 */
	showToolError(toolName: string, error: string): void {
		const errorText = new Text(`Tool "${toolName}" error: ${error}`, 1, 0).setStyleFn(t => theme.fg("error", t));
		this.ctx.present(errorText);
	}

	/**
	 * Set hook status text in the footer.
	 */
	setHookStatus(key: string, text: string | undefined): void {
		this.ctx.statusLine.setHookStatus(key, text);
		this.ctx.ui.requestRender();
	}

	async showCollabAwareSelector(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider },
	): Promise<string | undefined> {
		const request: CollabUiRequestDraft = {
			kind: "select",
			title,
			options: toWireSelectOptions(options),
			initialIndex: dialogOptions?.initialIndex,
			selectionMarker: dialogOptions?.selectionMarker,
			checkedIndices: dialogOptions?.checkedIndices ? [...dialogOptions.checkedIndices] : undefined,
			markableCount: dialogOptions?.markableCount,
			helpText: dialogOptions?.helpText,
		};
		const local = (signal: AbortSignal | undefined) =>
			this.#raceCollabDialog(request, signal, localSignal =>
				this.showHookSelector(title, options, { ...dialogOptions, signal: localSignal }, extra),
			);
		// A slider's orthogonal state cannot be represented by a string answer.
		if (extra?.slider) return local(dialogOptions?.signal);
		return this.#raceCentral(
			{
				...request,
				disabledIndices: dialogOptions?.disabledIndices ? [...dialogOptions.disabledIndices] : undefined,
			},
			dialogOptions?.signal,
			local,
		);
	}

	async showCollabAwareEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined> {
		const request: CollabUiRequestDraft = { kind: "editor", title, prefill };
		return this.#raceCentral(request, dialogOptions?.signal, signal =>
			this.#raceCollabDialog(request, signal, localSignal =>
				this.showHookEditor(title, prefill, { ...dialogOptions, signal: localSignal }, editorOptions),
			),
		);
	}

	async showAskDialog(
		questions: ExtensionAskDialogQuestion[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionAskDialogResult | undefined> {
		// Normalize the public extension input once for both race participants:
		// malformed entries (missing/non-string fields) coerce to empty
		// strings/arrays here instead of throwing inside `sanitizeCarriageReturns`
		// on the guest path or taking down the local render.
		const normalized = normalizeDialogQuestions(questions);
		return this.#raceCentral({ kind: "ask", questions: normalized }, dialogOptions?.signal, signal =>
			this.#showCollabAskDialog(normalized, { ...dialogOptions, signal }),
		);
	}

	async #showCollabAskDialog(
		normalized: ExtensionAskDialogQuestion[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionAskDialogResult | undefined> {
		const host = this.ctx.collabHost;
		if (!host) return this.#showLocalAskDialog(normalized, dialogOptions);
		const localAbort = new AbortController();
		const remoteAbort = new AbortController();
		const parentSignal = dialogOptions?.signal;
		const localSignal = parentSignal ? AbortSignal.any([parentSignal, localAbort.signal]) : localAbort.signal;
		const remoteSignal = parentSignal ? AbortSignal.any([parentSignal, remoteAbort.signal]) : remoteAbort.signal;
		const localWinner = this.#showLocalAskDialog(normalized, { ...dialogOptions, signal: localSignal }).then(
			(value): CollabAskDialogWinner => ({ source: "local", value }),
		);
		const remoteWinner: Promise<CollabAskDialogWinner> = this.#runGuestAskDialog(host, normalized, remoteSignal).then(
			result => (result === "unavailable" ? localWinner : { source: "remote", value: result }),
		);
		const winner = await Promise.race([localWinner, remoteWinner]);
		if (winner.source === "remote") localAbort.abort();
		else remoteAbort.abort();
		return winner.value;
	}

	#showLocalAskDialog(
		questions: ExtensionAskDialogQuestion[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionAskDialogResult | undefined> {
		return this.#presentDialog<ExtensionAskDialogResult>(
			dialogOptions?.signal,
			settle => {
				let promptEditor: HookEditorComponent | undefined;
				let promptResolve: ((value: AskDialogPromptValue | undefined) => void) | undefined;
				let closed = false;
				// Stepped aside for another dialog: the components stay alive, untouched.
				let suspended = false;
				const draftEditor = this.ctx.editor;
				const inputGuard = {
					isBlocked: () => draftEditor.getText().length > 0,
					handleInput: (keyData: string) => draftEditor.handleDraftEdit(keyData),
					hint: "Finish or save the current prompt to answer",
					syncPresentation: () => {
						draftEditor.focused = draftEditor.getText().length > 0;
					},
				};

				const restoreAskDialog = (): void => {
					if (closed || suspended || !askDialog) return;
					this.ctx.editorContainer.clear();
					this.ctx.editorContainer.addChild(askDialog);
					if (draftEditor.hasDraftContent()) this.ctx.editorContainer.addChild(draftEditor);
					this.ctx.askDraftInput = askDialog;
					this.ctx.ui.setFocus(askDialog);
					this.ctx.ui.requestRender();
				};

				const finishPrompt = (value: AskDialogPromptValue | undefined): void => {
					const resolvePrompt = promptResolve;
					promptResolve = undefined;
					promptEditor?.dispose();
					promptEditor = undefined;
					resolvePrompt?.(value);
					// Let AskDialog apply the answer and clear its prompt guard before
					// making the dialog visible and interactive again. This single-hop
					// deferral relies on #promptForCustomInput/#promptForNote clearing
					// #promptActive in the synchronous resume after their lone
					// `await this.#openPrompt(...)` (no await before the `finally`); adding one
					// there reopens the drop-Enter race, so revisit this deferral then.
					queueMicrotask(restoreAskDialog);
				};

				const openPrompt = (
					prompt: AskDialogPrompt,
					prefill: string | undefined,
					options: HookEditorOptions,
				): void => {
					promptEditor = new HookEditorComponent(
						this.ctx.ui,
						prompt.title,
						prefill,
						(text, images) => finishPrompt({ text, images }),
						() => finishPrompt(undefined),
						{ promptStyle: true, externalEditor: editDialogExternally, question: prompt.question, ...options },
					);
					this.ctx.editorContainer.clear();
					this.ctx.editorContainer.addChild(promptEditor);
					if (draftEditor.hasDraftContent()) this.ctx.editorContainer.addChild(draftEditor);
					this.ctx.askDraftInput = promptEditor;
					this.ctx.ui.setFocus(promptEditor);
					this.ctx.ui.requestRender();
				};

				const promptForText = (prompt: AskDialogPrompt, prefill?: string): Promise<string | undefined> => {
					if (closed) return Promise.resolve(undefined);
					const { promise, resolve } = Promise.withResolvers<string | undefined>();
					promptResolve = value => resolve(value?.text);
					openPrompt(prompt, prefill, {});
					return promise;
				};

				const promptWithImages = (
					prompt: AskDialogPrompt,
					prefill: AskDialogPromptValue | undefined,
				): Promise<AskDialogPromptValue | undefined> => {
					if (closed) return Promise.resolve(undefined);
					const { promise, resolve } = Promise.withResolvers<AskDialogPromptValue | undefined>();
					promptResolve = resolve;
					openPrompt(prompt, prefill?.text, {
						acceptImages: true,
						images: prefill?.images,
						onPasteImage: () => this.ctx.handleImagePaste(),
						onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
					});
					return promise;
				};

				const askDialog = new AskDialogComponent(
					questions,
					{
						onSubmit: result => settle(result),
						onCancel: () => settle(undefined),
						onPrompt: promptForText,
						onImagePrompt: dialogOptions?.acceptImages ? promptWithImages : undefined,
					},
					{
						timeout: dialogOptions?.timeout,
						onTimeout: dialogOptions?.onTimeout,
						tui: this.ctx.ui,
						inputGuard,
						initialState: dialogOptions?.askDraft?.initial,
					},
				);
				const askDraft = dialogOptions?.askDraft;
				const capture = (): AskDialogDraftState | undefined =>
					closed ? undefined : askDialog.captureDraftState(promptEditor?.currentValue());
				if (askDraft) askDraft.capture = capture;
				this.ctx.editorContainer.clear();
				this.ctx.editorContainer.addChild(askDialog);
				if (draftEditor.hasDraftContent()) this.ctx.editorContainer.addChild(draftEditor);
				this.ctx.askDraftInput = askDialog;
				this.ctx.ui.setFocus(askDialog);
				this.ctx.ui.requestRender();
				dialogOptions?.onPresented?.();

				return {
					hide: () => {
						closed = true;
						if (askDraft?.capture === capture) askDraft.capture = undefined;
						askDialog?.dispose();
						promptEditor?.dispose();
						promptResolve?.(undefined);
						promptResolve = undefined;
						promptEditor = undefined;
						// A suspended dialog is off-screen; the surface belongs to another one.
						if (suspended) return;
						this.ctx.askDraftInput = undefined;
						this.ctx.editorContainer.clear();
						this.ctx.editorContainer.addChild(this.ctx.editor);
						this.ctx.ui.setFocus(this.ctx.editor);
						this.ctx.ui.requestRender();
					},
					suspend: () => {
						suspended = true;
						this.ctx.askDraftInput = undefined;
					},
					resume: () => {
						suspended = false;
						if (!promptEditor) {
							restoreAskDialog();
							return;
						}
						// A half-typed custom answer or note comes back as it was.
						this.ctx.editorContainer.clear();
						this.ctx.editorContainer.addChild(promptEditor);
						if (draftEditor.hasDraftContent()) this.ctx.editorContainer.addChild(draftEditor);
						this.ctx.askDraftInput = promptEditor;
						this.ctx.ui.setFocus(promptEditor);
						this.ctx.ui.requestRender();
					},
				};
			},
			{ yieldSignal: dialogOptions?.yieldSignal },
		);
	}

	/**
	 * Race the local hook dialog against a mirrored guest ask. First *answer*
	 * wins and cancels the other side. A remote `unavailable` settlement
	 * (collab teardown, relay drop, abort) is NOT an answer: the local dialog
	 * keeps running — the host user may be mid-keystroke in it — and its
	 * eventual result is returned.
	 */
	async #raceCollabDialog(
		request: CollabUiRequestDraft,
		signal: AbortSignal | undefined,
		local: (signal: AbortSignal | undefined) => Promise<string | undefined>,
	): Promise<string | undefined> {
		const host = this.ctx.collabHost;
		if (!host) return local(signal);
		const localAbort = new AbortController();
		const remoteAbort = new AbortController();
		const remote = host.requestGuestUi(
			request,
			signal ? AbortSignal.any([signal, remoteAbort.signal]) : remoteAbort.signal,
		);
		if (!remote) return local(signal);
		const localWinner = local(signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal).then(
			(value): CollabDialogWinner => ({ source: "local", value }),
		);
		const remoteWinner: Promise<CollabDialogWinner> = remote.then(result =>
			result.kind === "answered" ? { source: "remote", value: result.value } : localWinner,
		);
		const winner = await Promise.race([localWinner, remoteWinner]);
		if (winner.source === "remote") localAbort.abort();
		else remoteAbort.abort();
		return winner.value;
	}

	async #runGuestAskDialog(
		host: CollabHost,
		questions: ExtensionAskDialogQuestion[],
		signal: AbortSignal,
	): Promise<ExtensionAskDialogResult | "unavailable" | undefined> {
		const results: ExtensionAskDialogResultItem[] = [];
		for (const question of questions) {
			const result = await this.#runGuestAskQuestion(host, question, signal);
			if (result === "unavailable" || result === undefined) return result;
			if (result === "chat") return { kind: "chat" };
			results.push(result);
		}
		return { kind: "submit", results };
	}

	async #runGuestAskQuestion(
		host: CollabHost,
		question: ExtensionAskDialogQuestion,
		signal: AbortSignal,
	): Promise<ExtensionAskDialogResultItem | "chat" | "unavailable" | undefined> {
		const selected = new Set<string>();
		let customInput: string | undefined;
		// Sanitize display copies for the guest wire (same degeneration as
		// the local dialog). `selected` and results keep the ORIGINAL labels
		// so both race winners echo identical correlation values. Display
		// labels are unique and sentinel-safe; the suffix maps back below.
		const displayLabels = disambiguateDisplayLabels(
			question.options.map(option => option.label),
			[ASK_OTHER_OPTION, ASK_CHAT_OPTION, ASK_NEXT_OPTION],
		);
		const originalByDisplay = new Map<string, string>();
		question.options.forEach((option, index) => {
			originalByDisplay.set(displayLabels[index]!, option.label);
		});
		// Map a guest answer (a display label, suffix included) back to the
		// original correlation value; unknown values pass through and are
		// ignored at result build, as before.
		const resolveGuestLabel = (value: string): string => originalByDisplay.get(value) ?? value;
		const displayQuestion = sanitizeCarriageReturns(question.question);
		const baseOptions: CollabUiSelectItem[] = question.options.map((option, index) =>
			option.description?.trim()
				? { label: displayLabels[index]!, description: sanitizeCarriageReturns(option.description.trim()) }
				: displayLabels[index]!,
		);
		if (question.multi) {
			while (true) {
				const checkedIndices = question.options
					.map((option, index) => (selected.has(option.label) ? index : -1))
					.filter(index => index >= 0);
				// Mirror the local dialog's Next gating: omit the Next option until
				// at least one option is checked or a custom answer exists, so a
				// guest cannot submit an empty multi-select result
				// (PRRT_kwDOQxs0bc6OFbDW). The remote select has no "disabled" row
				// concept, so we omit rather than dim it.
				const hasAnswer = selected.size > 0 || customInput !== undefined;
				const options = [...baseOptions, ASK_OTHER_OPTION];
				if (hasAnswer) options.push(ASK_NEXT_OPTION);
				options.push(ASK_CHAT_OPTION);
				const choice = await this.#requestGuestUiString(
					host,
					{
						kind: "select",
						title: displayQuestion,
						options,
						selectionMarker: "checkbox",
						checkedIndices,
						markableCount: question.options.length,
						helpText: guestAskHelpText("toggle", hasAnswer ? "Next → continue  " : ""),
					},
					signal,
				);
				if (choice.kind === "unavailable") return "unavailable";
				if (choice.kind === "cancelled") return undefined;
				if (choice.value === ASK_CHAT_OPTION) return "chat";
				if (choice.value === ASK_NEXT_OPTION) break;
				if (choice.value === ASK_OTHER_OPTION) {
					const input = await this.#requestGuestUiString(
						host,
						{ kind: "editor", title: boundPromptTitle("Custom answer: ", displayQuestion) },
						signal,
					);
					if (input.kind === "unavailable") return "unavailable";
					// Guest cancelled the Other editor: keep the ask open and
					// return to the option list instead of cancelling the whole ask.
					if (input.kind === "cancelled") continue;
					customInput = input.value;
					break;
				}
				const picked = resolveGuestLabel(choice.value);
				if (selected.has(picked)) selected.delete(picked);
				else selected.add(picked);
			}
		} else {
			const recommended =
				typeof question.recommended === "number" && Number.isInteger(question.recommended)
					? question.recommended
					: 0;
			const initialIndex = Math.max(0, Math.min(recommended, Math.max(0, question.options.length - 1)));
			while (true) {
				const choice = await this.#requestGuestUiString(
					host,
					{
						kind: "select",
						title: displayQuestion,
						options: [...baseOptions, ASK_OTHER_OPTION, ASK_CHAT_OPTION],
						initialIndex,
						selectionMarker: "radio",
						markableCount: question.options.length,
						helpText: guestAskHelpText("select"),
					},
					signal,
				);
				if (choice.kind === "unavailable") return "unavailable";
				if (choice.kind === "cancelled") return undefined;
				if (choice.value === ASK_CHAT_OPTION) return "chat";
				if (choice.value === ASK_OTHER_OPTION) {
					const input = await this.#requestGuestUiString(
						host,
						{ kind: "editor", title: boundPromptTitle("Custom answer: ", displayQuestion) },
						signal,
					);
					if (input.kind === "unavailable") return "unavailable";
					// Guest cancelled the Other editor: re-show the select list
					// instead of cancelling the whole ask.
					if (input.kind === "cancelled") continue;
					customInput = input.value;
				} else {
					selected.add(resolveGuestLabel(choice.value));
				}
				break;
			}
		}
		return {
			id: question.id,
			question: question.question,
			options: question.options.map(option => option.label),
			multi: question.multi ?? false,
			selectedOptions: question.options.map(option => option.label).filter(label => selected.has(label)),
			customInput,
		};
	}

	async #requestGuestUiString(
		host: CollabHost,
		request: CollabUiRequestDraft,
		signal: AbortSignal,
	): Promise<GuestUiResult> {
		const remote = host.requestGuestUi(request, signal);
		if (!remote) return { kind: "unavailable" };
		const result = await remote;
		if (result.kind === "unavailable") return { kind: "unavailable" };
		return typeof result.value === "string" ? { kind: "answered", value: result.value } : { kind: "cancelled" };
	}

	/**
	 * Show a selector for hooks.
	 */
	showHookSelector(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider },
	): Promise<string | undefined> {
		return this.#presentDialog(dialogOptions?.signal, settle => {
			const maxVisible = Math.max(4, Math.min(15, this.ctx.ui.terminal.rows - 12));
			this.ctx.hookSelector = new HookSelectorComponent(
				title,
				options,
				option => settle(option),
				() => settle(undefined),
				{
					onLeft: dialogOptions?.onLeft
						? () => {
								dialogOptions.onLeft?.();
								settle(undefined);
							}
						: undefined,
					onRight: dialogOptions?.onRight
						? () => {
								dialogOptions.onRight?.();
								settle(undefined);
							}
						: undefined,
					onExternalEditor: dialogOptions?.onExternalEditor,
					helpText: dialogOptions?.helpText,
					initialIndex: dialogOptions?.initialIndex,
					timeout: dialogOptions?.timeout,
					onTimeout: dialogOptions?.onTimeout,
					onTimeoutStart: dialogOptions?.onTimeoutStart,
					onTimeoutReset: dialogOptions?.onTimeoutReset,
					tui: this.ctx.ui,
					outline: dialogOptions?.outline,
					disabledIndices: dialogOptions?.disabledIndices,
					selectionMarker: dialogOptions?.selectionMarker,
					checkedIndices: dialogOptions?.checkedIndices,
					markableCount: dialogOptions?.markableCount,
					maxVisible,
					slider: extra?.slider,
				},
			);
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.hookSelector);
			this.ctx.ui.setFocus(this.ctx.hookSelector);
			this.ctx.ui.requestRender();
			return () => this.hideHookSelector();
		});
	}
	/**
	 * Hide the hook selector.
	 */
	hideHookSelector(): void {
		this.ctx.hookSelector?.dispose();
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.hookSelector = undefined;
		this.ctx.ui.setFocus(this.ctx.editor);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a confirmation dialog for hooks.
	 */
	async showHookConfirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
		const result = await this.showHookSelector(`${title}\n${message}`, ["Yes", "No"], dialogOptions);
		return result === "Yes";
	}

	/**
	 * Show a text input for hooks.
	 */
	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.#presentDialog(dialogOptions?.signal, settle => {
			this.ctx.hookInput = new HookInputComponent(
				title,
				placeholder,
				value => settle(value),
				() => settle(undefined),
				{
					timeout: dialogOptions?.timeout,
					onTimeout: dialogOptions?.onTimeout,
					tui: this.ctx.ui,
				},
			);
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.hookInput);
			this.ctx.ui.setFocus(this.ctx.hookInput);
			this.ctx.ui.requestRender();
			return () => this.hideHookInput();
		});
	}

	/**
	 * Hide the hook input.
	 */
	hideHookInput(): void {
		this.ctx.hookInput?.dispose();
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.hookInput = undefined;
		this.ctx.ui.setFocus(this.ctx.editor);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a multi-line editor for hooks (with Ctrl+G support).
	 */
	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined> {
		return this.#presentDialog(dialogOptions?.signal, settle => {
			this.ctx.hookEditor = new HookEditorComponent(
				this.ctx.ui,
				title,
				prefill,
				value => settle(value),
				() => settle(undefined),
				{ ...editorOptions, externalEditor: editDialogExternally },
			);
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.hookEditor);
			this.ctx.ui.setFocus(this.ctx.hookEditor);
			this.ctx.ui.requestRender();
			return () => this.hideHookEditor();
		});
	}

	/**
	 * Hide the hook editor.
	 */
	hideHookEditor(): void {
		this.ctx.hookEditor?.dispose();
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.hookEditor = undefined;
		this.ctx.ui.setFocus(this.ctx.editor);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a notification for hooks.
	 */
	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.ctx.showError(message);
		} else if (type === "warning") {
			this.ctx.showWarning(message);
		} else {
			this.ctx.showStatus(message);
		}
	}

	/**
	 * Show a custom component with keyboard focus.
	 */
	async showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: ExtensionCustomOptions,
	): Promise<T> {
		const savedText = this.ctx.editor.getText();
		const keybindings = KeybindingsManager.inMemory();

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let component: (Component & { dispose?(): void }) | undefined;
		let overlayHandle: OverlayHandle | undefined;
		let closed = false;
		let editorReplaced = false;

		const cleanup = () => {
			component?.dispose?.();
			overlayHandle?.hide();
			overlayHandle = undefined;
			if (editorReplaced) {
				this.ctx.editorContainer.clear();
				this.ctx.editorContainer.addChild(this.ctx.editor);
				this.ctx.editor.setText(savedText);
			}
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};
		const finish = (settle: () => void) => {
			if (closed) return;
			closed = true;
			options?.signal?.removeEventListener("abort", onAbort);
			try {
				cleanup();
			} finally {
				settle();
			}
		};
		const fail = (error: unknown) => finish(() => reject(error));
		const onAbort = () => fail(options?.signal?.reason ?? new DOMException("Dialog aborted", "AbortError"));
		const close = (result: T) => finish(() => resolve(result));

		if (options?.signal?.aborted) {
			fail(options.signal.reason ?? new DOMException("Dialog aborted", "AbortError"));
			return promise;
		}
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		Promise.try(() => factory(this.ctx.ui, theme, keybindings, close))
			.then(c => {
				if (closed) {
					c.dispose?.();
					return;
				}
				component = c;
				if (options?.overlay) {
					const overlayOptions =
						typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions;
					overlayHandle = this.ctx.ui.showOverlay(
						component,
						overlayOptions ?? {
							anchor: "bottom-center",
							width: "100%",
							maxHeight: "100%",
							margin: 0,
						},
					);
					options.onHandle?.(overlayHandle);
					return;
				}
				editorReplaced = true;
				this.ctx.editorContainer.clear();
				this.ctx.editorContainer.addChild(component);
				this.ctx.ui.setFocus(component);
				this.ctx.ui.requestRender();
			})
			.catch(fail);
		return promise;
	}

	/**
	 * Show an extension error in the UI.
	 */
	addExtensionTerminalInputListener(handler: TerminalInputHandler): () => void {
		const unsubscribe = this.ctx.ui.addInputListener(handler);
		this.#extensionTerminalInputUnsubscribers.add(unsubscribe);
		return () => {
			unsubscribe();
			this.#extensionTerminalInputUnsubscribers.delete(unsubscribe);
		};
	}

	clearHookWidgets(): void {
		for (const widget of this.#hookWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.#hookWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.#hookWidgetsAbove.clear();
		this.#hookWidgetsBelow.clear();
		this.#rebuildHookWidgets();
	}

	clearExtensionTerminalInputListeners(): void {
		for (const unsubscribe of this.#extensionTerminalInputUnsubscribers) {
			unsubscribe();
		}
		this.#extensionTerminalInputUnsubscribers.clear();
	}

	showExtensionError(extensionPath: string, error: string): void {
		const errorText = new Text(`Extension "${extensionPath}" error: ${error}`, 1, 0).setStyleFn(t =>
			theme.fg("error", t),
		);
		this.ctx.present(errorText);
	}
	async #handleInteractiveCompact(instructionsOrOptions: string | CompactOptions | undefined): Promise<void> {
		await this.ctx.executeCompaction(instructionsOrOptions, false);
	}

	async #compactSession(instructionsOrOptions: string | CompactOptions | undefined): Promise<void> {
		const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
		const options =
			instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
		await this.ctx.session.compact(instructions, options);
	}

	async #updateSessionName(name: string): Promise<void> {
		await this.ctx.sessionManager.setSessionName(name, "user");
	}

	/**
	 * Collab guest: the replica session only mirrors the host, and mirrored host
	 * lifecycle events (`agent_end`, `turn_end`, …) reach guest extensions. An
	 * extension reacting to them must not start or queue a turn on the replica —
	 * it would run on the guest's local model and diverge from the host. Refuse
	 * like typed prompts are refused (input-controller); true when dropped.
	 */
	#rejectGuestExtensionTurn(): boolean {
		if (!this.ctx.collabGuest) return false;
		this.ctx.showStatus("Extension-initiated turns are host-only during a collab session");
		return true;
	}

	#sendExtensionMessage: SendMessageHandler = (message, options) => {
		const startsTurn =
			options?.triggerTurn === true ||
			options?.deliverAs === "steer" ||
			options?.deliverAs === "followUp" ||
			options?.deliverAs === "aside";
		if (startsTurn && this.#rejectGuestExtensionTurn()) return;
		const wasStreaming = this.ctx.session.isStreaming;
		const normalized = normalizeCustomMessagePayload(message);
		this.ctx.session
			.sendCustomMessage(normalized, options)
			.then(() => this.#applyCustomMessageDisplay(wasStreaming, normalized, options))
			.catch((err: unknown) => {
				this.ctx.showError(`Extension sendMessage failed: ${err instanceof Error ? err.message : String(err)}`);
			});
	};

	/** Every `sendUserMessage` form prompts or queues a user turn (see `AgentSession.sendUserMessage`). */
	#sendExtensionUserMessage: SendUserMessageHandler = (content, options) => {
		if (this.#rejectGuestExtensionTurn()) return;
		this.ctx.session.sendUserMessage(content, options).catch((err: unknown) => {
			this.ctx.showError(`Extension sendUserMessage failed: ${err instanceof Error ? err.message : String(err)}`);
		});
	};

	#applyCustomMessageDisplay(
		wasStreaming: boolean,
		sent: NormalizedCustomMessagePayload,
		options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" } | undefined,
	): void {
		// Every display=true send paints itself through message events (an idle
		// append, a started turn, an aside fold) or stays hidden until a later turn
		// (queued while streaming, deferred agent-initiated turns), except an idle
		// `nextTurn` without a trigger: that one appends silently, so paint it here.
		// Gate on initialChatRendered (#1955): an extension's session_start
		// sendMessage({display:true}) runs before renderInitialMessages, which would
		// re-render from session entries AND re-append via preserveExistingChat,
		// duplicating the message.
		if (
			wasStreaming ||
			!sent.display ||
			!this.ctx.initialChatRendered ||
			options?.deliverAs !== "nextTurn" ||
			options.triggerTurn
		) {
			return;
		}
		showAppendedCustomMessage(
			this.ctx,
			message =>
				message.customType === sent.customType &&
				message.content === sent.content &&
				message.details === sent.details,
		);
	}

	/**
	 * Present a modal dialog on the shared editor surface, serializing against any
	 * dialog already open. `present` builds the component, swaps it into
	 * `editorContainer`, steals focus, and returns a `hide` closure (or a
	 * {@link DialogPresentation} that can also step aside); it is invoked with a
	 * single `settle` callback that the component fires on submit/cancel.
	 *
	 * Because selector / input / editor all clear `editorContainer` and re-focus,
	 * showing a second one while the first is open would orphan the first — its
	 * promise would hang until the caller's signal aborts. So at most one dialog is
	 * presented at a time and the rest queue (FIFO). `settle` (or an abort) hides
	 * the current dialog and hands the surface to the next queued request. A request
	 * whose signal aborts before its turn resolves `undefined` and is never shown.
	 *
	 * Once a dialog's `yieldSignal` aborts (an `ask` the turn moved on from), it no
	 * longer holds the surface: waiting and later dialogs are shown first, and it
	 * comes back, unchanged and still pending, when none are left.
	 */
	#presentDialog<T = string>(
		signal: AbortSignal | undefined,
		present: (settle: (value: T | undefined) => void) => (() => void) | DialogPresentation,
		options: { yieldSignal?: AbortSignal } = {},
	): Promise<T | undefined> {
		// The same lifetime covers local-only prompts, Central answers and teardown.
		signal = signal ? AbortSignal.any([signal, this.#centralSessionAbort.signal]) : this.#centralSessionAbort.signal;
		const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
		const { yieldSignal } = options;
		const shown: ShownDialog = { yieldSignal };
		let settled = false;
		let started = false;
		let presenting = false;
		let settleAfterPresentation = false;
		let pendingValue: T | undefined;

		function onAbort(): void {
			settle(undefined);
		}

		const onYield = (): void => {
			if (this.#activeDialog === shown && this.#dialogQueue.length > 0 && this.#suspendActiveDialog()) {
				this.#advanceDialogQueue();
			}
		};

		const detach = (): void => {
			signal?.removeEventListener("abort", onAbort);
			yieldSignal?.removeEventListener("abort", onYield);
		};

		const settle = (value: T | undefined): void => {
			if (settled) return;
			// onPresented may synchronously abort; install hide before settling.
			if (presenting) {
				if (!settleAfterPresentation) pendingValue = value;
				settleAfterPresentation = true;
				return;
			}
			settled = true;
			detach();
			if (started) {
				try {
					const suspendedIndex = this.#suspendedDialogs.indexOf(shown);
					if (suspendedIndex >= 0) {
						// Settled while stepped aside: another dialog owns the surface.
						this.#suspendedDialogs.splice(suspendedIndex, 1);
						shown.presentation?.hide();
					} else if (this.#activeDialog === shown) {
						shown.presentation?.hide();
						this.#activeDialog = undefined;
						this.#advanceDialogQueue();
					}
				} finally {
					// Advance first so a queued or suspended question retains the alert.
					this.#closeQuestion();
				}
			}
			resolve(value);
		};

		const startPresentation = (): void => {
			if (settled || signal.aborted) {
				settle(undefined);
				// Aborted before its turn arrived — never present, hand off the surface.
				this.#advanceDialogQueue();
				return;
			}
			started = true;
			this.#activeDialog = shown;
			this.#openQuestion();
			try {
				presenting = true;
				const presentation = present(settle);
				shown.presentation = typeof presentation === "function" ? { hide: presentation } : presentation;
				presenting = false;
				if (settleAfterPresentation) settle(pendingValue);
			} catch (error) {
				presenting = false;
				if (!settled) {
					settled = true;
					detach();
					this.#activeDialog = undefined;
					reject(error);
					this.#advanceDialogQueue();
					this.#closeQuestion();
				}
			}
		};

		if (signal?.aborted) {
			resolve(undefined);
			return promise;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		yieldSignal?.addEventListener("abort", onYield, { once: true });

		if (!this.#activeDialog || this.#suspendActiveDialog()) {
			startPresentation();
		} else {
			this.#dialogQueue.push(startPresentation);
		}
		return promise;
	}

	/** Step a yielded active dialog aside so another can take the surface; false when it keeps it. */
	#suspendActiveDialog(): boolean {
		const active = this.#activeDialog;
		const presentation = active?.presentation;
		if (!active?.yieldSignal?.aborted || !presentation?.suspend || !presentation.resume) return false;
		presentation.suspend();
		this.#suspendedDialogs.push(active);
		this.#activeDialog = undefined;
		return true;
	}

	/** Hand the surface to the next queued dialog, or bring back the most recently yielded one. */
	#advanceDialogQueue(): void {
		const next = this.#dialogQueue.shift();
		if (next) {
			next();
			return;
		}
		const resumed = this.#suspendedDialogs.pop();
		if (!resumed) return;
		this.#activeDialog = resumed;
		resumed.presentation?.resume?.();
	}
}

/** A presented dialog; `suspend`/`resume` let it step aside without settling. */
interface DialogPresentation {
	hide: () => void;
	/** Another dialog is taking the surface; stop touching it until `resume`. */
	suspend?: () => void;
	/** Take the surface back and restore focus. */
	resume?: () => void;
}

interface ShownDialog {
	presentation?: DialogPresentation;
	yieldSignal?: AbortSignal;
}
