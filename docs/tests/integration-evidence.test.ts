/**
 * What a run leaves behind after its answer: the files it changed, read
 * from disk around each write, and the commits its Git commands created,
 * however the commands were chained.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MUTATION_MESSAGE_TYPE } from "../../.omp-plugin/messages";
import {
	addBlock,
	assistant,
	beginRun,
	boot,
	type BootedPlugin,
	continueRun,
	dispatch,
	endRun,
	endTool,
	rows,
	runTool,
	startTool,
	stockDescribe,
	textResult,
} from "./integration-kit";
import { cleanupStockSettings } from "./test-stock-host";

afterAll(() => {
	cleanupStockSettings();
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "omp-compact-evidence-"));
	dirs.push(dir);
	return dir;
}

/** The assistant entry that issued a write: the audit's proof of ownership. */
function issueWrite(booted: BootedPlugin, id: string, args: unknown): void {
	booted.branch.push(
		{
			type: "message",
			id: "user-1",
			message: { role: "user", content: [{ type: "text", text: "go" }] },
		},
		{
			type: "message",
			id: `entry-${id}`,
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id, name: "write", arguments: args }],
			},
		},
	);
}

async function write(
	booted: BootedPlugin,
	id: string,
	path: string,
	content: string,
): Promise<void> {
	const args = { path, content };
	issueWrite(booted, id, args);
	const block = await startTool(booted, id, "write", args);
	writeFileSync(path, content);
	await endTool(booted, block, id, "write", wrote(path));
}

/** omp's write result: the file it wrote, resolved. */
function wrote(path: string): unknown {
	return { ...textResult(`Wrote ${path}`), details: { resolvedPath: path } };
}

const commit = (hash: string, subject: string) =>
	textResult(`[main ${hash}] ${subject}\n 1 file changed, 1 insertion(+)`);

stockDescribe("evidence after the answer", () => {
	test("a verified creation shows a signed count and a short preview", async () => {
		const cwd = workspace();
		const path = join(cwd, "notes.txt");
		const content = "preview-first\nb\nc\nd\ne\nf\ng\nh\npreview-last\n";
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await runTool(booted, "g1", "grep", { pattern: "needle" });
		await write(booted, "w1", path, content);
		await endRun(booted);
		const text = rows(booted);
		expect(text).toContain("Created notes.txt +9");
		expect(text).toContain("1 │ preview-first");
		expect(text).toContain("6 │ f");
		expect(text).not.toContain("7 │");
		expect(
			booted.transcript.presentationOf({
				type: "toolCall",
				id: "w1",
				toolName: "write",
				args: { path, content },
				isError: false,
				isPartial: false,
			}),
		).toMatchObject({
			compact: {
				rows: expect.arrayContaining([
					[
						{ t: "1 │ ", s: "dim" },
						{ t: "preview-first", s: "ins" },
					],
				]),
			},
		});
		expect(text).not.toContain("preview-last");
		expect(text).not.toContain("grep: needle");
		expect(
			booted.appendedEntries.find((e) => e.customType === MUTATION_MESSAGE_TYPE)
				?.data,
		).toMatchObject({ added: 9, removed: 0, exact: true, created: true });
		const reopened = await boot("live", {
			cwd,
			branch: [
				...booted.branch,
				...booted.appendedEntries.map((entry) => ({
					...entry,
					type: "custom",
				})),
				{ type: "message", id: "answer", message: assistant("done") },
			],
		});
		const restored = addBlock(reopened, "w1", "write", { path, content });
		restored.updateResult(wrote(path));
		expect(rows(reopened)).toContain("Created notes.txt +9");
	});

	test("overwriting a file shows additions and removals in diff colors", async () => {
		const cwd = workspace();
		const path = join(cwd, "existing.txt");
		const content = "new\nextra\nkeep\n";
		writeFileSync(path, "old\nkeep\n");
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await write(booted, "w1", path, content);
		await endRun(booted);

		const text = rows(booted);
		expect(text).toContain("Wrote existing.txt +2 -1");
		expect(text).toContain("2 │ extra");
		expect(text).toContain("3 │ keep");
		expect(
			booted.transcript.presentationOf({
				type: "toolCall",
				id: "w1",
				toolName: "write",
				args: { path, content },
				isError: false,
				isPartial: false,
			}),
		).toMatchObject({
			compact: {
				label: expect.arrayContaining([
					{ t: "+2", s: "ins" },
					{ t: "-1", s: "del" },
				]),
				rows: expect.arrayContaining([
					[{ t: "3 │ ", s: "dim" }, { t: "keep" }],
				]),
			},
		});
	});

	test("a write preview appears after verification, before the final answer", async () => {
		const cwd = workspace();
		const path = join(cwd, "late.txt");
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		const args = { path, content: "x\ny\n" };
		issueWrite(booted, "w1", args);
		const block = await startTool(booted, "w1", "write", args);
		expect(rows(booted)).toContain("late.txt");
		expect(rows(booted)).not.toContain("1 │ x");
		writeFileSync(path, args.content);
		await endTool(booted, block, "w1", "write", wrote(path));
		// The audit reads the file after the end event, so the row first draws
		// without counts; a continuation's agent_end waits for the audit.
		await continueRun(booted);
		const working = rows(booted);
		expect(working).toContain("Created late.txt +2");
		expect(working).toContain("1 │ x");
		expect(working).toContain("2 │ y");
		await endRun(booted);
		expect(rows(booted)).toBe(working);
	});

	test("collapsed edits keep six numbered diff rows without tab marks", async () => {
		const cwd = workspace();
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await runTool(
			booted,
			"g1",
			"bash",
			{ command: "git commit -m change" },
			commit("abc1234", "change"),
		);
		const path = join(cwd, "a.ts");
		const diff = [
			" 10|context",
			"-11|\t\tconst value = 1;",
			"+11|\t\tconst value = 2;",
			"+12|\t\tfirst addition",
			"+13|second addition",
			"+14|last visible",
			"+15|only expanded",
		].join("\n");
		const block = await startTool(booted, "e1", "edit", { path });
		expect(rows(booted)).toContain("a.ts");
		expect(rows(booted)).not.toContain("const value");
		await endTool(booted, block, "e1", "edit", {
			...textResult("ok"),
			details: {
				path,
				op: "update",
				diff,
				perFileResults: [{ path, op: "update", diff }],
			},
		});
		const working = rows(booted);
		expect(working).toContain("-11 │         const value = 1;");
		expect(working).toContain("+14 │ last visible");
		expect(working).not.toContain("only expanded");
		await endRun(booted);
		const text = rows(booted);
		expect(text).toContain("-11 │         const value = 1;");
		expect(text).toContain("+11 │         const value = 2;");
		expect(text).toContain("+14 │ last visible");
		expect(text).not.toContain("only expanded");
		expect(text).not.toContain("→");
		expect(
			booted.transcript.presentationOf({
				type: "toolCall",
				id: "e1",
				toolName: "edit",
				args: { path },
				result: { content: [], details: { path, op: "update", diff } },
				isPartial: false,
				isError: false,
			}),
		).toMatchObject({
			compact: {
				rows: expect.arrayContaining([
					expect.arrayContaining([{ t: "        const value = 1;", s: "del" }]),
					expect.arrayContaining([{ t: "        const value = 2;", s: "ins" }]),
				]),
			},
		});
		expect(text.match(/abc1234/g)).toHaveLength(1);
		block.setExpanded(true);
		expect(rows(booted)).toContain("only expanded");
	});

	test("a write that changed nothing leaves no row", async () => {
		const cwd = workspace();
		const path = join(cwd, "same.txt");
		writeFileSync(path, "same\n");
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await write(booted, "w1", path, "same\n");
		await endRun(booted);
		expect(rows(booted)).toBe("");
		expect(booted.appendedEntries).toEqual([]);
	});

	test("creating an empty file keeps its row after the answer", async () => {
		const cwd = workspace();
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await write(booted, "w1", join(cwd, ".gitkeep"), "");
		await endRun(booted);
		expect(rows(booted)).toContain("Created .gitkeep");
	});

	test("an abort keeps the write row with its counts", async () => {
		const cwd = workspace();
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		await write(booted, "w1", join(cwd, "a.txt"), "1\n");
		await runTool(booted, "g1", "grep", { pattern: "needle" });
		await endRun(booted, "aborted");
		const text = rows(booted);
		expect(text).toContain("a.txt");
		expect(text).toContain("+1");
		expect(text).toContain("grep: needle");
	});

	test("commits from several calls and a chained command share one summary row", async () => {
		const booted = await boot("live");
		await beginRun(booted);
		await runTool(
			booted,
			"b1",
			"bash",
			{ command: "git add a.ts && git commit -m 'Add a'" },
			commit("abc1234", "Add a"),
		);
		await runTool(booted, "g1", "grep", { pattern: "needle" });
		await runTool(
			booted,
			"b2",
			"bash",
			{ command: "git commit -am 'Fix b'" },
			commit("def5678", "Fix b"),
		);
		await endRun(booted);
		const lines = rows(booted).split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("abc1234");
		expect(lines[0]).toContain("def5678");
	});

	for (const separator of ["; ", "\n"]) {
		test(`an unguarded chain (${JSON.stringify(separator)}) keeps its Bash row and claims no commit`, async () => {
			const booted = await boot("live");
			await beginRun(booted);
			await runTool(
				booted,
				"b1",
				"bash",
				{ command: `git add missing${separator}git status --porcelain` },
				textResult("fatal: pathspec 'missing' did not match any files"),
			);
			expect(rows(booted)).toContain("bash: git add missing");
			await endRun(booted);
			expect(rows(booted)).toBe("");
			expect(booted.appendedEntries).toEqual([]);
		});
	}

	test("a failed or cd-gated commit leaves nothing after the answer", async () => {
		for (const command of [
			"git add a && git commit -m 'x'",
			"cd repo && git add a && git commit -m 'x'",
		]) {
			const booted = await boot("live");
			await beginRun(booted);
			await runTool(
				booted,
				"b1",
				"bash",
				{ command },
				textResult("nothing to commit"),
				true,
			);
			await endRun(booted);
			expect(rows(booted), command).toBe("");
			expect(booted.appendedEntries, command).toEqual([]);
		}
	});

	test("retainGitLive off hides Git rows and the summary", async () => {
		const booted = await boot("live", { settings: { retainGitLive: false } });
		await beginRun(booted);
		await runTool(
			booted,
			"b1",
			"bash",
			{ command: "git commit -m change" },
			commit("abc1234", "change"),
		);
		expect(rows(booted)).toBe("");
		await endRun(booted);
		expect(rows(booted)).toBe("");
		// The evidence is still recorded: the setting only changes the view.
		expect(booted.appendedEntries).toHaveLength(1);
	});

	test("a call that ends after the answer publishes no late evidence", async () => {
		const booted = await boot("live");
		await beginRun(booted);
		const block = await startTool(booted, "b1", "bash", {
			command: "git commit -m late",
		});
		await endRun(booted);
		await dispatch(booted, { type: "agent_start" });
		await endTool(booted, block, "b1", "bash", commit("abc1234", "late"));
		expect(rows(booted)).not.toContain("abc1234");
		expect(booted.appendedEntries).toEqual([]);
	});

	test("edit completing after a branch switch or missed end appends no entries", async () => {
		const cwd = workspace();
		const booted = await boot("live", { cwd });
		await beginRun(booted);
		const editArgs = {
			path: join(cwd, "a.ts"),
			edits: [{ op: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
		};
		const block = await startTool(booted, "e1", "edit", editArgs);
		await dispatch(booted, { type: "session_tree" });
		await endTool(booted, block, "e1", "edit", {
			...textResult("ok"),
			details: {
				diff: "@@ -1 +1 @@\n-a\n+b\n",
				perFileResults: [
					{
						path: join(cwd, "a.ts"),
						op: "update",
						diff: "@@ -1 +1 @@\n-a\n+b\n",
					},
				],
			},
		});
		expect(booted.appendedEntries).toEqual([]);
		await beginRun(booted);
		const lateEdit = await startTool(booted, "e2", "edit", editArgs);
		// Missed agent_end before the next agent_start supersedes the open run.
		await beginRun(booted);
		await endTool(booted, lateEdit, "e2", "edit", {
			...textResult("ok"),
			details: {
				diff: "@@ -1 +1 @@\n-a\n+b\n",
				perFileResults: [
					{
						path: join(cwd, "a.ts"),
						op: "update",
						diff: "@@ -1 +1 @@\n-a\n+b\n",
					},
				],
			},
		});
		expect(booted.appendedEntries).toEqual([]);
	});
	test("write completing after switching away from the issuing branch appends no off-branch entry", async () => {
		const cwd = workspace();
		const path = join(cwd, "branched.txt");
		const booted = await boot("live", { cwd });
		const originalGetEntry = booted.context.sessionManager.getEntry;
		const offBranch = new Map<string, unknown>();
		booted.context.sessionManager.getEntry = (id) =>
			originalGetEntry(id) ?? offBranch.get(id);

		await beginRun(booted);
		const args = { path, content: "a\n" };
		issueWrite(booted, "w1", args);
		const block = await startTool(booted, "w1", "write", args);
		// Simulate switching to another branch where entry-w1 is off-branch
		// (still reachable via getEntry, absent from getBranch).
		const issued = booted.branch.pop();
		offBranch.set("entry-w1", issued);
		writeFileSync(path, args.content);
		await endTool(booted, block, "w1", "write", wrote(path));
		await endRun(booted);
		expect(
			booted.appendedEntries.filter(
				(e) => e.customType === MUTATION_MESSAGE_TYPE,
			),
		).toEqual([]);
	});
});
