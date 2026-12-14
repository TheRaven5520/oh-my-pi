/**
 * What a transcript turn copies as: its inner blocks (fenced code, quotes,
 * commands, tool output, links), its whole-turn clipboard text, and a preview
 * node of that text. Shared by the copy, rewind and tree pickers.
 */
import { code, md, span, text } from "../native/describe";
import type { NativeNode } from "../native/node";
import { commandFromToolCall, extractBlocks, extractLinks } from "../overlays/copy-targets";
import { theme } from "../theme/theme";
import {
	type SessionMessageEntryLike as SessionMessageEntry,
	type TranscriptEntryLike as TranscriptEntry,
	transcriptEntryMessage,
	userTurnDraft,
} from "./transcript-entry";
import type { OutlineTarget } from "./transcript-outline";

/** One copyable inner block of a transcript turn. */
export interface CopyBlock {
	/** Short kind label ("code · ts", "bash command", "read result", …). */
	label: string;
	/** Exact text placed on the clipboard. */
	content: string;
	/** Transcript entry that produced this block. */
	entry: TranscriptEntry;
	/** Markdown code/quote block, or a bash/eval tool-call command. */
	kind?: "code" | "quote" | "command";
	/** Highlight language for the block preview. */
	language?: string;
	/** Set for link blocks: the URL `o` opens. `content` is the same URL. */
	href?: string;
}

/** Preview of a turn's text: prose as markdown, command/tool output as a plain code block. */
export function turnPreview(target: OutlineTarget, content: string): NativeNode {
	if (!content.trim()) return text([span("(no text)", "muted")]);
	const message = transcriptEntryMessage(target.entries[0]!);
	switch (message?.role) {
		case "assistant":
			// A pure tool turn previews its joined commands/results, not prose.
			return message.content.some(part => part.type === "text" && part.text.trim())
				? md(content)
				: code(content, { wrap: true });
		case "user":
		case "custom":
		case "hookMessage":
		case "compactionSummary":
		case "branchSummary":
			return md(content);
		default:
			return code(content, { wrap: true });
	}
}

/** Raw multi-line text of a user message (string or text blocks). */
function rawUserText(message: Extract<SessionMessageEntry["message"], { role: "user" }>): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

/** Concatenated visible text blocks of an assistant message. */
function assistantVisibleText(message: Extract<SessionMessageEntry["message"], { role: "assistant" }>): string {
	let text = "";
	for (const content of message.content) {
		if (content.type === "text") text += content.text;
	}
	return text.trim();
}

/** Joined text content of a tool result. */
function toolResultText(message: Extract<SessionMessageEntry["message"], { role: "toolResult" }>): string {
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n")
		.trim();
}

function pushMarkdownBlocks(blocks: CopyBlock[], text: string, entry: TranscriptEntry): void {
	for (const block of extractBlocks(text)) {
		if (block.kind === "code") {
			blocks.push({
				label: block.lang ? `${block.lang} code` : "code",
				content: block.code,
				entry,
				kind: "code",
				language: block.lang || undefined,
			});
		} else {
			blocks.push({ label: "quote", content: block.text, entry, kind: "quote" });
		}
	}
	// Links follow the message's blocks. The preview shows the whole URL on one
	// row, so a link the transcript wrapped is copied or opened intact.
	for (const link of extractLinks(text)) {
		blocks.push({
			label: link.text !== link.href ? `link${theme.sep.dot}${link.text}` : "link",
			content: link.href,
			entry,
			href: link.href,
		});
	}
}

/** Inner blocks of one turn: markdown code/quotes, commands, and tool output. */
export function collectBlocks(entries: readonly TranscriptEntry[]): CopyBlock[] {
	const blocks: CopyBlock[] = [];
	for (const entry of entries) {
		const message = transcriptEntryMessage(entry);
		if (!message) continue;
		switch (message.role) {
			case "user":
				pushMarkdownBlocks(blocks, rawUserText(message), entry);
				break;
			case "assistant": {
				pushMarkdownBlocks(blocks, assistantVisibleText(message), entry);
				for (const content of message.content) {
					if (content.type !== "toolCall") continue;
					const command = commandFromToolCall(content);
					if (command) {
						blocks.push({
							label: command.kind === "bash" ? "bash command" : "eval code",
							content: command.code,
							entry,
							kind: "command",
							language: command.language,
						});
					}
				}
				break;
			}
			case "toolResult": {
				const text = toolResultText(message);
				if (text) blocks.push({ label: `${message.toolName} result`, content: text, entry });
				break;
			}
			case "bashExecution":
				blocks.push({ label: "command", content: message.command, entry, language: "bash" });
				if (message.output.trim()) blocks.push({ label: "output", content: message.output, entry });
				break;
			case "pythonExecution":
				blocks.push({ label: "eval code", content: message.code, entry, language: "python" });
				if (message.output.trim()) blocks.push({ label: "output", content: message.output, entry });
				break;
			default:
				break;
		}
	}
	return blocks;
}

/** Clipboard payload for a whole turn, falling back to its blocks when the turn has no prose. */
export function targetCopy(target: OutlineTarget, blocks: readonly CopyBlock[]): { content: string; label: string } {
	const entry = target.entries[0]!;
	const message = transcriptEntryMessage(entry);
	switch (message?.role) {
		case "user":
			return { content: rawUserText(message), label: "user message" };
		case "assistant": {
			const text = assistantVisibleText(message);
			if (text) return { content: text, label: "assistant message" };
			break;
		}
		case "toolResult": {
			const text = toolResultText(message);
			if (text) return { content: text, label: `${message.toolName} result` };
			break;
		}
		case "bashExecution":
			return {
				content: [message.command, message.output].filter(part => part.trim()).join("\n"),
				label: "bash execution",
			};
		case "pythonExecution":
			return {
				content: [message.code, message.output].filter(part => part.trim()).join("\n"),
				label: "eval execution",
			};
		case "compactionSummary":
		case "branchSummary":
			return { content: message.summary, label: "summary" };
		case "custom":
		case "hookMessage": {
			// A user-invoked skill/collab prompt copies as what the user typed, not the expanded body.
			const draft = message.role === "custom" ? userTurnDraft(entry) : undefined;
			if (draft?.trim()) return { content: draft, label: "user message" };
			const content =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((block): block is { type: "text"; text: string } => block.type === "text")
							.map(block => block.text)
							.join("\n");
			if (content.trim()) return { content, label: "message" };
			break;
		}
		default:
			break;
	}
	// No direct prose (e.g. a pure tool turn): fall back to its blocks joined.
	return { content: blocks.map(block => block.content).join("\n\n"), label: "turn content" };
}
