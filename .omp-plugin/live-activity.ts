import { stringValue } from "./compact";
import { sanitizeOneLine } from "./display-control";
import { objectRecord } from "./object-record";
import type { CallRecord, RunRecord } from "./session-ledger";
import { effectiveToolDisplay } from "./tool-display";
import { normalizeToolName, resolveToolRule } from "./tool-presentation-rules";

type Kind = "read" | "search";

interface Item {
	readonly id: string;
	readonly kind: Kind;
	readonly target: string;
}

interface Group {
	readonly ids: readonly string[];
	readonly pending: Set<string>;
	readonly title: string;
	readonly detail: string;
	failed: boolean;
}

const SEARCH_TOOLS: Readonly<Record<string, true>> = {
	grep: true,
	glob: true,
	find: true,
	ast_grep: true,
	web_search: true,
};
const TARGET_LIMIT = 2;
const TARGET_WIDTH = 48;

function item(value: unknown, run: RunRecord): Item | undefined {
	const part = objectRecord(value);
	if (
		part.type !== "toolCall" ||
		typeof part.id !== "string" ||
		!part.id ||
		typeof part.name !== "string"
	)
		return undefined;
	const name = normalizeToolName(part.name);
	if (effectiveToolDisplay(name, run.mode.tools) !== "rows") return undefined;
	const rule = resolveToolRule(name);
	if (!rule) return undefined;
	const args = objectRecord(part.arguments);
	if (name === "read") {
		const path = stringValue(args, "path") || stringValue(args, "file_path");
		if (!path || path.includes("://")) return undefined;
		return {
			id: part.id,
			kind: "read",
			target: rule.describe(args, run.paths).description,
		};
	}
	if (!Object.hasOwn(SEARCH_TOOLS, name)) return undefined;
	const target =
		(name === "web_search" ? stringValue(args, "query") : "") ||
		(name === "glob" ? stringValue(args, "pattern") : "") ||
		rule.describe(args, run.paths).description;
	return { id: part.id, kind: "search", target };
}

function groupOf(items: readonly Item[]): Group {
	const ids = items.map(({ id }) => id);
	const reads = items[0]?.kind === "read";
	const files =
		reads &&
		items.every(({ target }) => !/[:;,{}*?]/.test(target)) &&
		new Set(items.map(({ target }) => target)).size === items.length;
	const unit = reads ? (files ? "files" : "targets") : "searches";
	const targets = items
		.slice(0, TARGET_LIMIT)
		.map(({ target }) => sanitizeOneLine(target, TARGET_WIDTH))
		.filter(Boolean);
	const remaining = items.length - targets.length;
	if (remaining > 0 && targets.length > 0) targets.push(`+${remaining}`);
	return {
		ids,
		pending: new Set(ids),
		title: reads ? "Read" : "Ran",
		detail: `${items.length} ${unit}${targets.length ? ` · ${targets.join(", ")}` : ""}`,
		failed: false,
	};
}

export class LiveActivityGroups {
	readonly #runs = new WeakMap<RunRecord, Map<string, Group>>();

	observe(run: RunRecord, content: readonly unknown[]): void {
		if (!run.mode.enabled || run.mode.mode !== "live") return;
		let groups = this.#runs.get(run);
		let pending: Item[] = [];
		const flush = () => {
			if (pending.length > 1) {
				const group = groupOf(pending);
				if (group.pending.size === group.ids.length) {
					if (!groups) this.#runs.set(run, (groups = new Map()));
					for (const id of group.ids) groups.set(id, group);
				}
			}
			pending = [];
		};
		for (const part of content) {
			const next = item(part, run);
			if (next?.kind !== pending[0]?.kind) flush();
			if (next) pending.push(next);
		}
		flush();
	}

	settle(call: CallRecord, isError: boolean): readonly string[] | undefined {
		const group = this.#runs.get(call.run)?.get(call.id);
		if (!group || !group.pending.delete(call.id)) return undefined;
		group.failed ||= isError;
		if (!group.failed && group.pending.size === 0) return group.ids;
		return undefined;
	}

	label(call: CallRecord, nativeView: boolean): string | null | undefined {
		const group = this.#runs.get(call.run)?.get(call.id);
		if (!group || group.failed || group.pending.size !== 0) return undefined;
		if (call.id !== group.ids[0]) return null;
		return nativeView ? group.detail : `${group.title} ${group.detail}`;
	}

	forget(run: RunRecord): void {
		this.#runs.delete(run);
	}
}
