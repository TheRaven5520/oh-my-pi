import { readShellWord } from "../../tools/shell-tokenize";

export const BACKGROUND_USAGE = '/background [--name <name>] "<input>"';

/** Longest `--name`; the name becomes part of the agent id and transcript file name. */
const MAX_NAME_LENGTH = 40;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface ParsedBackgroundArgs {
	/** Chat name from `--name`; the chat is `background-<name>`, or plain `background` when omitted. */
	name?: string;
	input: string;
}

/**
 * Parse `/background [--name <name>] "<input>"`.
 *
 * Only leading `--name` is a flag; everything after it is the input. The input is unquoted when it is
 * exactly one quoted word, so `/background "fix the build"` and `/background fix the build` send the same
 * text. Anything else (including a quote that opens mid-sentence) is taken verbatim.
 * Returns an error message on failure.
 */
export function parseBackgroundArgs(args: string): ParsedBackgroundArgs | string {
	let rest = args.trim();
	let name: string | undefined;

	while (rest.startsWith("--")) {
		const flag = /^(--[a-z][a-z-]*)(?=[\s=]|$)/.exec(rest)?.[1];
		if (flag !== "--name") {
			return `Unknown /background flag ${flag ?? rest.split(/\s+/, 1)[0]}. Usage: ${BACKGROUND_USAGE}`;
		}
		if (name !== undefined) return "Use --name only once.";
		const afterFlag = rest.slice(flag.length);
		const valueText = afterFlag.startsWith("=") ? afterFlag.slice(1) : afterFlag;
		const word = readShellWord(valueText);
		if (word === "unterminated") return "--name has an unterminated quote.";
		if (word === undefined || !word.value || word.value.startsWith("-")) {
			return `--name needs a name. Usage: ${BACKGROUND_USAGE}`;
		}
		if (word.value.length > MAX_NAME_LENGTH || !NAME_PATTERN.test(word.value)) {
			return `Invalid name "${word.value}": use letters, digits, "-" and "_" (at most ${MAX_NAME_LENGTH} characters, starting with a letter or digit).`;
		}
		name = word.value;
		rest = word.rest;
	}

	if (!rest) return `/background needs an input. Usage: ${BACKGROUND_USAGE}`;

	if (rest.startsWith('"') || rest.startsWith("'")) {
		const word = readShellWord(rest);
		if (word === "unterminated") return "The input has an unterminated quote.";
		if (word !== undefined && word.rest === "") {
			if (!word.value.trim()) return `/background needs an input. Usage: ${BACKGROUND_USAGE}`;
			return { name, input: word.value };
		}
	}
	return { name, input: rest };
}
