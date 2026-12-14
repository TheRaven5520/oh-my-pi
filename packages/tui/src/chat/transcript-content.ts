import { Markdown } from "../components/markdown";
import { TERMINAL } from "../terminal-capabilities";
import { type Component, Container } from "../tui";
import { Text } from "../components/text";
import { getWidthConfigEpoch, sliceByColumn, visibleWidth, wrapTextWithAnsi } from "../utils";

/** The transcript reserves column one for prompt/status markers, then one space. */
const CONTENT_GUTTER = "  ";
const indentedRows = new WeakMap<readonly string[], readonly string[]>();

/** Image payloads and empty structural rows must remain byte-identical. */
function indentRow(row: string): string {
	return row === "" || TERMINAL.isImageLine(row) ? row : CONTENT_GUTTER + row;
}

function indentContent(rows: readonly string[]): readonly string[] {
	const cached = indentedRows.get(rows);
	if (cached) return cached;
	const result = rows.map(indentRow);
	indentedRows.set(rows, result);
	return result;
}

/** Markdown owns relative indentation; the transcript owns its outside gutter. */
export class TranscriptMarkdown extends Markdown {
	#source: readonly string[] | undefined;
	#indented: readonly string[] = [];

	override render(width: number): readonly string[] {
		const rows = super.render(Math.max(1, width - CONTENT_GUTTER.length));
		if (rows === this.#source) return this.#indented;
		// A streaming render repeats its frozen prefix as the same row strings;
		// reusing their indented strings keeps those rows identical frame to
		// frame, so the transcript's append-only checks compare references.
		const source = this.#source;
		const indented = this.#indented;
		this.#indented = rows.map((row, index) =>
			source !== undefined && row === source[index] ? indented[index]! : indentRow(row),
		);
		this.#source = rows;
		return this.#indented;
	}
}

class ContentColumn extends Container {
	override render(width: number): readonly string[] {
		return indentContent(super.render(Math.max(1, width - CONTENT_GUTTER.length)));
	}
}

/** Wrap an unpadded content component without modifying its text or native description. */
export function transcriptContent(component: Component): Component {
	const column = new ContentColumn();
	column.addChild(component);
	return column;
}

/** Keep a row's two-column marker rail out of its wrapped continuation text. */
export class TranscriptMarkerText extends Text {
	#source?: string;
	#width?: number;
	#widthEpoch?: number;
	#rows: readonly string[] = [];

	override invalidate(): void {
		super.invalidate();
		this.#source = undefined;
	}

	override render(width: number): readonly string[] {
		const source = this.getText();
		const widthEpoch = getWidthConfigEpoch();
		if (source === this.#source && width === this.#width && widthEpoch === this.#widthEpoch) return this.#rows;
		this.#source = source;
		this.#width = width;
		this.#widthEpoch = widthEpoch;
		this.#rows = source.split("\n").flatMap(line => {
			if (!line) return [""];
			const marker = sliceByColumn(line, 0, 2);
			const body = sliceByColumn(line, 2, Math.max(0, visibleWidth(line) - 2));
			return wrapTextWithAnsi(body, Math.max(1, width - 2)).map(
				(row, index) => (index === 0 ? marker : CONTENT_GUTTER) + row,
			);
		});
		return this.#rows;
	}
}
