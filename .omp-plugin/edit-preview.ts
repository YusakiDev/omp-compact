import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";

import { MAX_DIFF_BYTES, MAX_PER_FILE_RESULTS } from "./audit-diff";
import { truncateCodePoints } from "./compact";
import {
	sanitizeOneLine,
	stripAnsi,
	stripRejectedControls,
} from "./display-control";
import { displayPathValue } from "./display-path";
import { objectRecord } from "./object-record";
import type { CallRecord } from "./session-ledger";

const PREVIEW_ROWS = 6;
const PREVIEW_COLUMNS = 220;
const NUMBERED_ROW = /^([+ -])([0-9]+)\|(.*)$/s;
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function* diffRows(diff: string): Generator<TspSpan[]> {
	let oldLine: number | undefined;
	let newLine = 0;
	for (let start = 0; start < diff.length; ) {
		const newline = diff.indexOf("\n", start);
		const end = newline === -1 ? diff.length : newline;
		const line = diff.slice(start, end);
		start = end + 1;
		const hunk = HUNK_HEADER.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			continue;
		}
		if (line.startsWith("diff --git ") || line.startsWith("Index: ")) {
			oldLine = undefined;
			continue;
		}
		const numbered = oldLine === undefined ? NUMBERED_ROW.exec(line) : null;
		const marker = line[0];
		if (marker !== "+" && marker !== "-" && marker !== " ") continue;
		if (!numbered && oldLine === undefined) continue;
		const number = numbered?.[2] ?? String(marker === "-" ? oldLine : newLine);
		if (oldLine !== undefined) {
			if (marker !== "+") oldLine++;
			if (marker !== "-") newLine++;
		}
		const content = stripRejectedControls(
			stripAnsi(numbered?.[3] ?? line.slice(1)),
		)
			.replaceAll("\r", "")
			.replaceAll("\t", "    ");
		const clipped = truncateCodePoints(content, PREVIEW_COLUMNS);
		const body = clipped === content ? clipped : `${clipped}…`;
		const style = marker === "+" ? "ins" : marker === "-" ? "del" : undefined;
		yield [
			{ t: `${marker}${number} │ `, s: "dim" },
			{ t: body, s: style },
		];
	}
}

export function verifiedEditPreview(
	call: CallRecord,
	result: unknown,
): { compact: { label: TspText; rows: TspText[] } } | undefined {
	const details = objectRecord(objectRecord(result).details);
	const files = Array.isArray(details.perFileResults)
		? details.perFileResults
		: [details];
	if (files.length === 0 || files.length > MAX_PER_FILE_RESULTS)
		return undefined;
	const multiple = files.length > 1;
	const rows: TspText[] = [];
	let remaining = PREVIEW_ROWS;
	let target = "";
	for (const file of files) {
		const { path, diff, move, sourcePath, isError } = objectRecord(file);
		if (
			isError ||
			move ||
			sourcePath ||
			typeof path !== "string" ||
			!path ||
			typeof diff !== "string" ||
			!diff ||
			diff.length > MAX_DIFF_BYTES
		)
			return undefined;
		target = sanitizeOneLine(displayPathValue(path, call.run.paths));
		if (remaining < 0) continue;
		const start = rows.length;
		for (const row of diffRows(diff)) {
			if (remaining-- === 0) break;
			if (multiple && rows.length === start)
				rows.push([{ t: target, s: "muted" }]);
			rows.push(row);
		}
	}
	if (rows.length === 0) return undefined;
	if (remaining < 0) rows.push("… (Ctrl+O to expand)");
	const label: TspSpan[] = [
		{ t: `Edited ${multiple ? `${files.length} files` : target}` },
	];
	let added = 0;
	let removed = 0;
	for (const entry of call.mutations) {
		added += entry.added ?? 0;
		removed += entry.removed ?? 0;
	}
	if (added) label.push({ t: " " }, { t: `+${added}`, s: "ins" });
	if (removed) label.push({ t: " " }, { t: `-${removed}`, s: "del" });
	return { compact: { label, rows } };
}
