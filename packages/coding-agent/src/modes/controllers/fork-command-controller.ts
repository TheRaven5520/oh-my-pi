import { type } from "@oh-my-pi/omptype";
import { Snowflake } from "@oh-my-pi/pi-utils";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import { IrcBus } from "../../irc/bus";
import backgroundContextPrompt from "../../prompts/system/background-context.md" with { type: "text" };
import forkContextPrompt from "../../prompts/system/fork-context.md" with { type: "text" };
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { AgentRegistry, type AgentRef } from "../../registry/agent-registry";
import * as sdk from "../../sdk";
import type { PromptOptions } from "../../session/agent-session-types";
import type { AgentSession } from "../../session/agent-session";
import { SessionManager } from "../../session/session-manager";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../../tools/todo";
import type { InteractiveModeContext } from "../types";
import { captureSessionCloneParent, removeCloneSession, type SessionCloneParent } from "./session-clone";

const FORK_LABEL_PREVIEW_LENGTH = 60;

function previewRequest(request: string): string {
	const line = request.trim().replace(/\s+/g, " ");
	return line.length <= FORK_LABEL_PREVIEW_LENGTH ? line : `${line.slice(0, FORK_LABEL_PREVIEW_LENGTH - 1)}…`;
}

const handBackSchema = type({
	message: type("string").describe("update or final report for the main session"),
	"done?": type("boolean").describe("true when this fork's purpose is complete; keeps the fork open for follow-ups"),
});

interface HandBackDetails {
	delivered: boolean;
	done: boolean;
}

function createHandBackTool(forkId: string, parentId: string): CustomTool<typeof handBackSchema, HandBackDetails> {
	return {
		name: "hand_back",
		label: "Hand back",
		description:
			"Send the main session an update (done: false) or this fork's final report (done: true). The fork stays open for follow-ups after either report.",
		parameters: handBackSchema,
		loadMode: "essential",
		approval: "read",
		execute: async (_toolCallId, params) => {
			const message = params.message.trim();
			const done = params.done === true;
			if (!message) {
				return { content: [{ type: "text", text: "`message` is required." }], details: { delivered: false, done } };
			}
			// The recipient frames the report (`forkReport`) and shows it as a card, so
			// the body stays exactly what the fork wrote.
			const receipt = await IrcBus.global().send({
				from: forkId,
				to: parentId,
				body: message,
				forkReport: { done },
			});
			if (receipt.outcome === "failed") {
				return {
					content: [
						{ type: "text", text: `Not delivered: ${receipt.error ?? "the main session is unavailable"}` },
					],
					details: { delivered: false, done },
				};
			}
			return {
				content: [
					{
						type: "text",
						text: done
							? "Final report delivered to the main session. End this turn; the fork stays open for follow-ups."
							: "Update delivered to the main session.",
					},
				],
				details: { delivered: true, done },
			};
		},
	};
}

interface ForkEntry {
	readonly id: string;
	/** Persisted developer notice that tells the chat its role; restored after compaction. */
	readonly notice: string;
	/** Whether the chat gets `hand_back` (`/fork` reports to main; `/background` does not). */
	readonly handBack: boolean;
	closing: boolean;
	detach: (() => void)[];
}

/** What distinguishes one kind of fork chat from another when opening it. */
interface ForkSpec {
	/** Slash command that opened it, for error messages. */
	command: "/fork" | "/background";
	/** Noun for error messages. */
	label: string;
	id: string;
	/** Transcript file stem inside the parent's artifact dir. */
	fileId: string;
	displayName: string;
	notice: string;
	handBack: boolean;
}

/**
 * `/fork` and `/background`: clones of the current chat that live in the agents
 * panel. A `/fork` chat is opened from the panel and talked to directly; it posts
 * updates and a final report back to the main session with `hand_back`. A
 * `/background` chat is fed inputs by name and works unattended, reading or
 * messaging main for context. Both stay live for follow-ups until closed from the
 * panel or the main session changes.
 */
export class ForkCommandController {
	readonly #forks = new Map<string, ForkEntry>();
	/** Background chat ids whose first open is still in flight. */
	readonly #opening = new Set<string>();

	constructor(private readonly ctx: InteractiveModeContext) {}

	/** Whether `id` is a live fork this controller owns. */
	has(id: string): boolean {
		return this.#forks.has(id);
	}

	/** Live forks, including idle ones waiting in the agents panel for follow-ups. */
	get size(): number {
		return this.#forks.size;
	}

	async start(request: string): Promise<void> {
		const id = `Fork-${Snowflake.next()}`;
		const live = await this.#open({
			command: "/fork",
			label: "fork",
			id,
			fileId: id,
			displayName: request ? previewRequest(request) : "fork",
			notice: forkContextPrompt,
			handBack: true,
		});
		if (!live) return;
		if (request) {
			this.#prompt(id, live, request, { attribution: "user" });
			this.ctx.showStatus(`Forked to ${id} — open it from the agents panel (↓ then Enter)`);
			return;
		}
		try {
			await this.ctx.focusAgentSession(id);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * `/background`: send `input` to the background chat `background-<name>` (`background` without a name),
	 * creating it from the current main session the first time. A chat that is mid-turn is steered; the
	 * snapshot of main is taken once, at creation.
	 */
	async sendBackground(name: string | undefined, input: string): Promise<void> {
		const id = name ? `background-${name}` : "background";
		if (this.#opening.has(id)) {
			this.ctx.showError(`${id} is still starting; send again in a moment.`);
			return;
		}
		const existing = this.#forks.get(id);
		if (existing?.closing) {
			this.ctx.showError(`${id} is closing; send again in a moment.`);
			return;
		}
		let live: AgentSession | undefined;
		if (existing) {
			live = AgentRegistry.global().get(id)?.session ?? undefined;
			if (!live) {
				this.ctx.showError(`${id} is no longer running; close it from the agents panel and send again.`);
				return;
			}
		} else {
			this.#opening.add(id);
			try {
				live = await this.#open({
					command: "/background",
					label: "background chat",
					id,
					fileId: `${id}-${Snowflake.next()}`,
					displayName: id,
					notice: backgroundContextPrompt,
					handBack: false,
				});
			} finally {
				this.#opening.delete(id);
			}
			if (!live) return;
		}
		const steering = existing !== undefined && live.isStreaming;
		this.#prompt(id, live, input, { attribution: "user", streamingBehavior: "steer" });
		this.ctx.showStatus(
			!existing
				? `Started ${id} — open it from the agents panel (↓ then Enter)`
				: steering
					? `Steered ${id}'s running turn`
					: `Sent to ${id}`,
		);
	}

	/** Fork the main transcript into a live, registered chat; shows the error and returns undefined on failure. */
	async #open(spec: ForkSpec): Promise<AgentSession | undefined> {
		const session = this.ctx.session;
		const model = session.model;
		if (!model) {
			this.ctx.showError(`No active model available for ${spec.command}.`);
			return undefined;
		}
		const parentFile = this.ctx.sessionManager.getSessionFile();
		if (!parentFile) {
			this.ctx.showError(`${spec.command} requires a persisted session.`);
			return undefined;
		}

		const parent = captureSessionCloneParent(this.ctx, model, parentFile);
		const cloneFile = parent.cloneFile(spec.fileId);

		await this.ctx.sessionManager.ensureOnDisk();
		await this.ctx.sessionManager.flush();

		const entry: ForkEntry = {
			id: spec.id,
			notice: spec.notice,
			handBack: spec.handBack,
			closing: false,
			detach: [],
		};
		this.#forks.set(spec.id, entry);
		let live: AgentSession;
		try {
			const manager = await parent.forkTranscript(cloneFile);
			live = await this.#createSession(parent, entry, spec.displayName, manager, undefined);
			live.setTodoPhases([]);
			manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
			this.#appendNotice(live, entry.notice);
		} catch (error) {
			this.#forks.delete(spec.id);
			for (const detach of entry.detach) detach();
			await removeCloneSession(cloneFile);
			this.ctx.showError(`Cannot open ${spec.label}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}

		const lifecycle = AgentLifecycleManager.global();
		const ref = AgentRegistry.global().get(spec.id);
		if (ref) {
			// No idle TTL: a fork waits for follow-ups until explicitly closed.
			lifecycle.adopt(
				spec.id,
				{
					idleTtlMs: 0,
					revive: async expected => {
						const reopened = await SessionManager.open(cloneFile, undefined, undefined, {
							suppressBreadcrumb: true,
							throwIfMissing: true,
						});
						try {
							return await this.#createSession(parent, entry, spec.displayName, reopened, expected);
						} catch (error) {
							await reopened.close();
							throw error;
						}
					},
				},
				ref,
			);
		}
		return live;
	}

	/** Close a fork from the agents panel, whether or not it has reported. */
	async close(id: string): Promise<boolean> {
		const entry = this.#forks.get(id);
		if (!entry || entry.closing) return false;
		entry.closing = true;
		const live = AgentRegistry.global().get(id)?.session;
		if (live?.isStreaming) await live.abort({ reason: "Fork closed" });
		await this.#release(entry);
		this.ctx.showStatus(`Closed fork ${id}`);
		return true;
	}

	/** Release every fork: the main session is changing or shutting down. */
	async dispose(): Promise<void> {
		await Promise.allSettled([...this.#forks.values()].map(entry => this.#release(entry)));
	}

	async #createSession(
		parent: SessionCloneParent,
		entry: ForkEntry,
		displayName: string,
		sessionManager: SessionManager,
		expectedAgentRef: AgentRef | undefined,
	): Promise<AgentSession> {
		const handBack = entry.handBack ? [createHandBackTool(entry.id, parent.ownerId)] : undefined;
		const { session } = await sdk.createAgentSession(
			parent.sessionOptions({
				sessionManager,
				agentId: entry.id,
				displayName,
				providerSessionId: `${parent.parentSessionId}:fork:${entry.id}`,
				expectedAgentRef,
				extraTools: handBack,
			}),
		);
		for (const detach of entry.detach.splice(0)) detach();
		const registry = AgentRegistry.global();
		entry.detach.push(registry.syncSessionStatus(entry.id, session));
		// The SDK registers new agents as running; a fork waiting for the user is idle.
		if (!session.isStreaming) registry.setStatus(entry.id, "idle", session);
		// Compaction can summarize the notice away; restore it so the fork keeps its role.
		entry.detach.push(
			session.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.result && !event.aborted) {
					this.#appendNotice(session, entry.notice);
				}
			}),
		);
		return session;
	}

	/** Persist the fork's role so a revived or compacted fork still knows the main chat's work is not its own. */
	#appendNotice(session: AgentSession, content: string): void {
		const notice = {
			role: "developer" as const,
			content,
			attribution: "agent" as const,
			timestamp: Date.now(),
		};
		session.agent.appendMessage(notice);
		session.sessionManager.appendMessage(notice);
	}

	#prompt(forkId: string, live: AgentSession, request: string, options: PromptOptions): void {
		live.prompt(request, options).catch((error: unknown) => {
			this.ctx.showError(`Fork ${forkId}: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	async #release(entry: ForkEntry): Promise<void> {
		if (this.#forks.get(entry.id) !== entry) return;
		this.#forks.delete(entry.id);
		for (const detach of entry.detach.splice(0)) detach();
		await AgentLifecycleManager.global().release(entry.id);
	}
}
