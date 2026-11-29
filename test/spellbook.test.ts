import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readBook } from "../src/book";
import { type CompletionProvider, wrapAutocomplete } from "../src/autocomplete";
import type { ComposerDecoration } from "@oh-my-pi/pi-coding-agent";
import {
	newMorphDisplay,
	SHELL_SIGIL_TOKENS,
	SHIMMER_PERIOD_MS,
	SPELL_SIGIL_TOKENS,
	spellComposerDecorator,
} from "../src/editor";
import { SUPERSEDED } from "../src/castlog";
import type { CastSettle } from "../src/helper";
import spellbook from "../src/index";
import type { CastAnswer, PromptAnswer } from "../src/prompt";
import type { MorphStyle } from "../src/settings";
import { Spellbook } from "../src/spellbook";

const PROMPT: PromptAnswer = {
	text: "Review this repo with skill://reviewer; split the work across subagents. orchestrate",
	explain: "Asks omp's agent to review the repo with several subagents.",
};

/** A fake composer plus a manual clock, so frames can be counted and stepped. */
function harness(
	options: {
		answer?: CastAnswer;
		prompt?: PromptAnswer;
		style?: MorphStyle;
		reduceMotion?: boolean;
		gate?: Promise<void>;
		note?: string;
		/** The cast fails with this error. */
		fail?: string;
	} = {},
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spellbook-flow-"));
	const state = {
		text: "",
		line: undefined as string | undefined,
		history: [] as string[],
		notes: [] as string[],
		asked: [] as string[],
		askedPrompts: [] as string[],
		timers: [] as (() => void)[],
		/** How each answered cast was settled for its log. */
		settled: [] as CastSettle[],
		/** Each cast's abort signal. */
		signals: [] as AbortSignal[],
	};
	const display = newMorphDisplay();
	const answer: CastAnswer = options.answer ?? { text: "ls -la", explain: "Lists every file here.", destructive: false };
	const book = new Spellbook({
		ui: {
			getText: () => state.text,
			setText: text => {
				state.text = text;
				state.history.push(text);
			},
			setLine: line => {
				state.line = line;
			},
			notify: message => {
				state.notes.push(message);
			},
		},
		display,
		settings: () => ({ style: options.style ?? "diff", bookPath: "book.json", model: "@smol" }),
		bookFile: () => path.join(dir, "book.json"),
		reduceMotion: () => options.reduceMotion === true,
		ask: async (description, signal) => {
			state.asked.push(description);
			state.signals.push(signal);
			await options.gate;
			if (options.fail) throw new Error(options.fail);
			return { answer, model: "test/model", note: options.note, settle: async s => void state.settled.push(s) };
		},
		askPrompt: async (description, signal) => {
			state.askedPrompts.push(description);
			state.signals.push(signal);
			await options.gate;
			if (options.fail) throw new Error(options.fail);
			return { answer: options.prompt ?? PROMPT, model: "test/model", note: options.note, settle: async s => void state.settled.push(s) };
		},
		setTimeout: fn => {
			state.timers.push(fn);
			return state.timers.length;
		},
		clearTimeout: () => {
			state.timers = [];
		},
		paint: (color, text) => `<${color}>${text}</${color}>`,
	});
	/** Submit like omp: the editor resets, then the input hook runs. */
	const submit = (text: string) => {
		state.text = "";
		const taken = book.onInput(text);
		return taken;
	};
	const flush = async () => {
		for (let i = 0; i < 5; i++) await Promise.resolve();
		while (state.timers.length) state.timers.shift()!();
	};
	return { dir, state, book, display, submit, flush };
}

let h: ReturnType<typeof harness>;
afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe("??! and ??!!", () => {
	beforeEach(() => {
		h = harness();
	});

	test("??! <desc> is taken from omp and ends as !<command> in the composer, never run", async () => {
		expect(h.submit("??! list files here")).toEqual({ handled: true });
		await h.flush();
		expect(h.state.text).toBe("!ls -la");
		expect(h.state.history[0]).toBe("??! list files here");
		expect(h.state.history.length).toBeGreaterThan(10);
		expect(h.state.line).toContain("Lists every file here.");
		expect(h.display.frame()).toBeUndefined();
		expect(h.state.asked).toEqual(["list files here"]);
	});

	test("a model fallback note shows on the line under the composer, after the explanation", async () => {
		h = harness({ note: 'model "@nope": not found; used the session\'s a/b:medium' });
		h.submit("??! list files here");
		await h.flush();
		expect(h.state.text).toBe("!ls -la");
		expect(h.state.line).toContain("Lists every file here. <warning>(model \"@nope\": not found; used the session's a/b:medium)</warning>");
		h = harness({ note: "fell back" });
		h.submit("?? review the repo");
		await h.flush();
		expect(h.state.line).toContain("<warning>(fell back)</warning>");
	});

	test("??!! <desc> ends as !!<command>", async () => {
		expect(h.submit("??!! list files here")).toEqual({ handled: true });
		await h.flush();
		expect(h.state.text).toBe("!!ls -la");
	});

	test("the command lands exactly as the model's text field: nothing stripped or added but the sigil", async () => {
		const text = "$ ls `pwd` | head -n 3 ";
		h = harness({ answer: { text, explain: "Lists.", destructive: false }, reduceMotion: true });
		h.submit("??! list files here");
		await h.flush();
		expect(h.state.text).toBe(`!${text}`);
		h.submit("??!! list files here");
		await h.flush();
		expect(h.state.text).toBe(`!!${text}`);
	});

	test("ordinary prompts and ! lines pass through to omp", () => {
		expect(h.submit("explain this code")).toBeUndefined();
		expect(h.submit("!ls")).toBeUndefined();
	});

	test("?? <desc> is taken from omp and cast as a prompt: the description alone goes to the prompt model", async () => {
		expect(h.submit("?? get a few agents to review this repo")).toEqual({ handled: true });
		await h.flush();
		expect(h.state.asked).toHaveLength(0);
		expect(h.state.askedPrompts).toEqual(["get a few agents to review this repo"]);
		expect(h.state.text).toBe(PROMPT.text);
	});

	test("single ?, ?!, ??? and ??!!! are not spells", async () => {
		for (const text of ["? list files here", "?! list files here", "??? list", "??!!! list files here"]) {
			expect(h.submit(text)).toBeUndefined();
		}
		await h.flush();
		expect(h.state.asked).toHaveLength(0);
	});

	test("typing over the composer mid-morph stops the morph and keeps the user's text", async () => {
		h.submit("??! list files here");
		for (let i = 0; i < 5; i++) await Promise.resolve();
		h.state.timers.shift()!();
		h.state.text = "my own text";
		while (h.state.timers.length) h.state.timers.shift()!();
		expect(h.state.text).toBe("my own text");
		expect(h.display.frame()).toBeUndefined();
	});

	test("Enter mid-morph never sends a half-drawn command: it finishes the morph and waits", async () => {
		h.submit("??! list files here");
		for (let i = 0; i < 5; i++) await Promise.resolve();
		for (let i = 0; i < 3; i++) h.state.timers.shift()!();
		const halfDrawn = h.state.text;
		expect(halfDrawn).not.toBe("!ls -la");
		// omp clears the editor, then asks the input hook; handled means nothing is sent or run.
		expect(h.submit(halfDrawn)).toEqual({ handled: true });
		expect(h.state.text).toBe("!ls -la");
		expect(h.state.timers).toHaveLength(0);
		expect(h.display.frame()).toBeUndefined();
		// The next Enter is the user's: the full command passes through to omp.
		expect(h.submit("!ls -la")).toBeUndefined();
	});
});

describe("destructive commands", () => {
	test("the plain-words line carries a warning (local check, even if the model says safe)", async () => {
		h = harness({ answer: { text: "rm -rf build", explain: "Deletes the build folder.", destructive: false } });
		h.submit("??! delete the build folder");
		await h.flush();
		expect(h.state.text).toBe("!rm -rf build");
		expect(h.state.line).toContain("⚠ Destructive: deletes files.");
		expect(h.state.line).toContain("Deletes the build folder.");
	});

	test("the model's own destructive flag also warns", async () => {
		h = harness({ answer: { text: "my-tool --purge", explain: "Purges the cache.", destructive: true } });
		h.submit("??! purge the tool cache");
		await h.flush();
		expect(h.state.line).toContain("⚠ Destructive");
	});
});

describe("reduce motion", () => {
	test("motion off: the command appears in one step, no frames", async () => {
		h = harness({ reduceMotion: true });
		h.submit("??! list files here");
		await h.flush();
		expect(h.state.history).toEqual(["??! list files here", "!ls -la"]);
	});

	for (const style of ["diff", "decode", "rewind"] as const) {
		test(`${style}: animates when motion is on`, async () => {
			h = harness({ style });
			h.submit("??! list files here");
			await h.flush();
			expect(h.state.history.length).toBeGreaterThan(10);
			expect(h.state.text).toBe("!ls -la");
		});
	}
});

describe("spellbook file and Tab", () => {
	beforeEach(() => {
		h = harness();
	});

	test("a sent ??! command is saved under the words, and Tab on a new ??! line offers it", async () => {
		h.submit("??! list files here");
		await h.flush();
		// The user edits the command before sending; the edited one is what gets saved.
		expect(h.submit("!ls -la --color")).toBeUndefined();
		h.book.onUserBash("ls -la --color");
		expect(readBook(path.join(h.dir, "book.json")).entries).toMatchObject([
			{ words: "list files here", command: "ls -la --color", uses: 1 },
		]);

		const base: CompletionProvider & { extra(): string } = {
			applyCompletion: () => ({ lines: ["base"], cursorLine: 0, cursorCol: 4 }),
			getForceFileSuggestions: async () => ({ items: [{ value: "file", label: "file" }], prefix: "" }),
			extra: () => "kept",
		};
		const picks: string[] = [];
		const provider = wrapAutocomplete(base, {
			find: (q, kind) => h.book.find(q, undefined, kind),
			onPick: pick => {
				if (pick.kind === "command") picks.push(pick.command);
				h.book.pick(pick);
			},
		});
		expect(provider.extra()).toBe("kept");
		expect(provider.shouldTriggerFileCompletion!(["??! list"], 0, 8)).toBe(true);
		const suggestions = await provider.getForceFileSuggestions!(["??! list"], 0, 8);
		expect(suggestions?.items).toEqual([
			{ value: "spellbook:0", label: "list files here", description: "ls -la --color" },
		]);
		// Non-spell lines still get omp's own completion; a ?? line never offers saved commands.
		expect((await provider.getForceFileSuggestions!(["src/"], 0, 4))?.items[0]!.value).toBe("file");
		expect(await provider.getForceFileSuggestions!(["?? list"], 0, 7)).toBeNull();
		expect((await provider.getForceFileSuggestions!(["? list"], 0, 6))?.items[0]!.value).toBe("file");

		// Picking needs no model call and lands as !<command>.
		const asked = h.state.asked.length;
		h.state.text = "??! list";
		const applied = provider.applyCompletion(["??! list"], 0, 8, suggestions!.items[0]!, "??! list");
		applied.onApplied!();
		await h.flush();
		expect(picks).toEqual(["ls -la --color"]);
		expect(h.state.asked.length).toBe(asked);
		expect(h.state.text).toBe("!ls -la --color");
	});

	test("Tab on ??!! lands the saved command as !!<command>", async () => {
		h.submit("??! list files here");
		await h.flush();
		h.submit("!ls -la");
		h.book.onUserBash("ls -la");
		const base: CompletionProvider = { applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }) };
		const provider = wrapAutocomplete(base, {
			find: (q, kind) => h.book.find(q, undefined, kind),
			onPick: pick => h.book.pick(pick),
		});
		const suggestions = await provider.getForceFileSuggestions!(["??!! list"], 0, 9);
		h.state.text = "??!! list";
		provider.applyCompletion(["??!! list"], 0, 9, suggestions!.items[0]!, "??!! list").onApplied!();
		await h.flush();
		expect(h.state.text).toBe("!!ls -la");
	});

	test("a ??! command replaced by a normal prompt is not saved", async () => {
		h.submit("??! list files here");
		await h.flush();
		h.submit("never mind, explain the repo");
		h.book.onUserBash("ls");
		expect(fs.existsSync(path.join(h.dir, "book.json"))).toBe(false);
	});

	test("an edited command is saved as sent; a command for another program is not", async () => {
		h.submit("??! list files here");
		await h.flush();
		h.submit("!ls -la src");
		h.book.onUserBash("ls -la src");
		h.submit("??! list files here");
		await h.flush();
		h.submit("!git status");
		h.book.onUserBash("git status");
		const book = JSON.parse(fs.readFileSync(path.join(h.dir, "book.json"), "utf8"));
		expect(book.entries.map((s: { command: string }) => s.command)).toEqual(["ls -la src"]);
	});

	test("an unreadable spellbook is reported and never overwritten", async () => {
		fs.writeFileSync(path.join(h.dir, "book.json"), "{ broken");
		h.submit("??! list files here");
		await h.flush();
		h.book.onUserBash("ls -la");
		expect(fs.readFileSync(path.join(h.dir, "book.json"), "utf8")).toBe("{ broken");
		expect(h.state.notes.join("\n")).toContain("not valid");
	});
});

describe("composer decorations", () => {
	/** A decorator over a fresh display; `motion: false` is reduced motion. */
	function spellEditor(options: { motion?: boolean } = {}) {
		const display = newMorphDisplay();
		return { display, decorate: spellComposerDecorator(display, () => options.motion === false) };
	}

	/** The decorations without their gradient, which the gradient test checks on its own. */
	const plain = (decorations: readonly ComposerDecoration[]) => decorations.map(({ gradient: _gradient, ...rest }) => rest);

	test("during a morph the frame's marks paint; otherwise the spell line is styled", () => {
		const { display, decorate } = spellEditor();
		display.frame.set({
			text: "?? ab\ncdef",
			marks: [
				{ from: 3, to: 4, kind: "gone" },
				{ from: 7, to: 9, kind: "new" },
			],
		});
		// The prefix keeps the spell's mark through the morph, so Tern's chip and glow last until `!` lands.
		expect(plain(decorate("?? ab\ncdef"))).toEqual([
			{ from: 0, to: 3, s: SPELL_SIGIL_TOKENS },
			{ from: 3, to: 4, s: "toolDiffRemoved" },
			{ from: 7, to: 9, s: "toolDiffAdded" },
		]);
		// A shell spell's frame keeps its own kind's mark.
		display.frame.set({ text: "??!! ab", marks: [{ from: 5, to: 6, kind: "gone" }] });
		expect(plain(decorate("??!! ab"))).toEqual([
			{ from: 0, to: 5, s: SHELL_SIGIL_TOKENS["!!"] },
			{ from: 5, to: 6, s: "toolDiffRemoved" },
		]);
		// Once the line is `!…`, its sigil hides behind omp's bash chip as omp's own shell mode does.
		display.frame.set({ text: "!!ls", marks: [] });
		expect(plain(decorate("!!ls"))).toEqual([{ from: 0, to: 2, s: "hide" }]);
		// Morph over: a line that is not a spell gets no decorations of Spellbook's own.
		display.frame.set(undefined);
		expect(decorate("!!ls")).toEqual([]);
	});

	test("a ?? line: the prefix carries the plugin's marker pair, the description shimmers like a magic keyword", () => {
		const { display, decorate } = spellEditor();
		// The marker covers the prefix and the space after it: the chip stands in for both.
		expect(plain(decorate("?? find big files"))).toEqual([
			{ from: 0, to: 3, s: "accent mono" },
			{ from: 3, to: 17, s: "accent", fx: "shimmer" },
		]);
		display.casting.set("?? find big files");
		expect(plain(decorate("?? find big files"))).toEqual([
			{ from: 0, to: 3, s: "accent mono", fx: "pulse" },
			{ from: 3, to: 17, s: "accent", fx: "pulse" },
		]);
		// Only the line being cast pulses: a spell typed over it while the model answers shimmers.
		display.casting.set("?? find big file");
		expect(plain(decorate("?? find big files"))[1]!.fx).toBe("shimmer");
	});

	test("the description carries omp's keyword gradient, on the shimmer period", () => {
		const [, description] = spellEditor().decorate("?? find big files");
		expect(description!.gradient!.stops.length).toBeGreaterThan(1);
		for (const stop of description!.gradient!.stops) expect(stop).toMatch(/^#[0-9a-f]{6}$/i);
		expect(description!.gradient!.periodMs).toBe(SHIMMER_PERIOD_MS);
		const [, still] = spellEditor({ motion: false }).decorate("?? find big files");
		expect(still!.fx).toBeUndefined();
		expect(still!.gradient!.periodMs).toBeUndefined();
	});

	test("??! and ??!! lines: each kind has its own marker, the description shimmers", () => {
		expect(plain(spellEditor().decorate("??! find big files"))).toEqual([
			{ from: 0, to: 4, s: "success mono" },
			{ from: 4, to: 18, s: "accent", fx: "shimmer" },
		]);
		expect(plain(spellEditor().decorate("  ??!!list it"))).toEqual([
			{ from: 2, to: 6, s: "success mono strong" },
			{ from: 6, to: 13, s: "accent", fx: "shimmer" },
		]);
		const { display, decorate } = spellEditor();
		display.casting.set("??! find big files");
		expect(plain(decorate("??! find big files"))[0]).toEqual({ from: 0, to: 4, s: "success mono", fx: "pulse" });
	});

	test("the three markers are distinct, coloured, never hidden, and never a pair omp emits in the composer", () => {
		const markers = [SPELL_SIGIL_TOKENS, SHELL_SIGIL_TOKENS["!"], SHELL_SIGIL_TOKENS["!!"]];
		expect(new Set(markers).size).toBe(3);
		// omp 18.20.2's own composer decorations (custom-editor.ts).
		const omp = ["accent", "accent strong", "customMessageLabel strong", "statusLineModel strong", "dim", "typo", "hide"];
		for (const marker of markers) {
			const tokens = marker.split(" ");
			expect(tokens).not.toContain("hide");
			expect(tokens).toContain("mono");
			expect(tokens.some(t => t === "accent" || t === "success")).toBe(true);
			expect(omp).not.toContain(marker);
		}
		// The sheet tells ??!! from ??! by a token ??! lacks.
		expect(SHELL_SIGIL_TOKENS["!!"].split(" ").some(t => !SHELL_SIGIL_TOKENS["!"].split(" ").includes(t))).toBe(true);
	});

	test("the prefix never hides: without Tern's plugin it is the only mark of a spell", () => {
		expect(SPELL_SIGIL_TOKENS.split(" ")).toContain("accent");
		expect(SPELL_SIGIL_TOKENS.split(" ")).not.toContain("hide");
	});

	test("reduced motion: no shimmer, no pulse; the look stays", () => {
		const { display, decorate } = spellEditor({ motion: false });
		display.casting.set("?? find big files");
		expect(plain(decorate("?? find big files"))).toEqual([
			{ from: 0, to: 3, s: "accent mono" },
			{ from: 3, to: 17, s: "accent" },
		]);
	});

	test("a bare ??, ??! or ??!! is already a spell: the prefix is marked before any words are typed", () => {
		const cases = [
			["??", 0, 2, "accent mono"],
			["??! ", 0, 4, "success mono"],
			["  ??!!", 2, 6, "success mono strong"],
		] as const;
		for (const [text, from, lead, s] of cases) {
			expect(plain(spellEditor().decorate(text))).toEqual([{ from, to: lead, s }]);
		}
	});

	for (const text of [
		"please orchestrate this",
		"look at @src/index.ts",
		"/skill:kata do it",
		"!ls",
		"?",
		"? list files",
		"?! list files",
		"???",
		"??!!!",
		"??!!! list files",
		"what? no",
		"?\nnot a spell",
	]) {
		test(`not a spell, so Spellbook adds no decorations: ${JSON.stringify(text)}`, () => {
			expect(spellEditor().decorate(text)).toEqual([]);
		});
	}
});

describe("composer changes", () => {
	test("Spellbook hears each composer text once, after the draw that saw it", async () => {
		const display = newMorphDisplay();
		const heard: string[] = [];
		display.onText = text => heard.push(text);
		const decorate = spellComposerDecorator(display, () => false);
		decorate("?? hi");
		decorate("?? hi");
		decorate("");
		expect(heard).toEqual([]);
		await Promise.resolve();
		expect(heard).toEqual(["?? hi", ""]);
	});
});

describe("the line under the composer", () => {
	/** Edit the composer as the user would: the text changes, then omp's editor reports it. */
	const edit = (text: string) => {
		h.state.text = text;
		h.book.onTextChange(text);
	};

	test("wiping a landed prompt clears its line; an edit that keeps the prompt keeps it", async () => {
		h = harness({ reduceMotion: true });
		h.submit("?? review this repo");
		await h.flush();
		expect(h.state.line).toContain(PROMPT.explain);
		edit(`${PROMPT.text} Focus on src/.`);
		expect(h.state.line).toContain(PROMPT.explain);
		edit("");
		expect(h.state.line).toBeUndefined();
	});

	test("a landed command's line stays while it's the same program and goes when it isn't or is wiped", async () => {
		h = harness({ reduceMotion: true });
		h.submit("??! list files here");
		await h.flush();
		edit("!ls -la src");
		expect(h.state.line).toContain("Lists every file here.");
		edit("!git status");
		expect(h.state.line).toBeUndefined();

		h.submit("??! list files here");
		await h.flush();
		edit("");
		expect(h.state.line).toBeUndefined();
	});

	test("the spell line waiting on the model and the morph frames never clear it", async () => {
		const gate = Promise.withResolvers<void>();
		h = harness({ gate: gate.promise });
		h.submit("??! list files here");
		await Promise.resolve();
		h.book.onTextChange("");
		expect(h.state.line).toContain("finding the command");
		gate.resolve();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		// Frames are drawn now; each one reaches onTextChange as omp's editor would report it.
		while (h.state.timers.length) {
			h.state.timers.shift()!();
			h.book.onTextChange(h.state.text);
		}
		expect(h.state.text).toBe("!ls -la");
		expect(h.state.line).toContain("Lists every file here.");
	});

	test("sending a landed spell after the line went still saves it", async () => {
		h = harness({ reduceMotion: true });
		h.submit("?? review this repo");
		await h.flush();
		edit("");
		edit(PROMPT.text);
		h.submit(PROMPT.text);
		expect(readBook(path.join(h.dir, "book.json")).entries).toMatchObject([{ kind: "prompt", words: "review this repo" }]);
	});
});

describe("a morph", () => {
	test("Enter that only finishes a morph is taken and sends nothing", async () => {
		h = harness();
		h.submit("??! list files here");
		for (let i = 0; i < 5; i++) await Promise.resolve();
		h.state.timers.shift()!();
		expect(h.submit(h.state.text)).toEqual({ handled: true });
	});
});

describe("casting state", () => {
	test("the spell line is marked as casting while the model answers, and not once the command lands", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		h = harness({ gate });
		h.submit("??! list files here");
		await Promise.resolve();
		expect(h.display.casting()).toBe("??! list files here");
		release();
		await h.flush();
		expect(h.display.casting()).toBeUndefined();
		expect(h.state.text).toBe("!ls -la");
	});

	test("an abandoned cast stops casting too", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		h = harness({ gate });
		h.submit("??! list files here");
		await Promise.resolve();
		h.submit("never mind");
		release();
		await h.flush();
		expect(h.display.casting()).toBeUndefined();
		expect(h.state.text).toBe("");
	});
});

describe("what each cast's log is told", () => {
	test("a landed answer is settled as landed, with the composer text it became", async () => {
		h = harness();
		h.submit("??!! list files here");
		await h.flush();
		expect(h.state.settled).toEqual([{ outcome: "landed", landed: "!!ls -la" }]);
	});

	test("an answer that arrives after the composer changed is settled as superseded and not inserted", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		h = harness({ gate });
		h.submit("?? review the repo");
		await Promise.resolve();
		h.state.text = "something I typed meanwhile";
		release();
		await h.flush();
		expect(h.state.text).toBe("something I typed meanwhile");
		expect(h.state.settled).toEqual([{ outcome: "superseded", reason: "the composer changed while the model answered" }]);
	});

	test("a cast replaced by a newer one is aborted as superseded; one dropped for other input, as aborted", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		h = harness({ gate });
		h.submit("??! list files here");
		await Promise.resolve();
		h.submit("??! show disk usage");
		await Promise.resolve();
		h.submit("never mind");
		release();
		await h.flush();
		expect(h.state.signals.map(signal => signal.reason)).toEqual([SUPERSEDED, "aborted: something else was sent"]);
	});

	test("a failed cast is one toast line, pointing at Recent casts; the full error stays in its log", async () => {
		h = harness({ fail: `anthropic/claude-haiku-5-5 gave no command; ${"x".repeat(300)}\nsecond line` });
		h.submit("??! list files here");
		await h.flush();
		expect(h.state.notes).toHaveLength(1);
		expect(h.state.notes[0]).not.toContain("\n");
		expect(h.state.notes[0]).toEndWith("… (/spellbook → Recent casts)");
		expect(h.state.notes[0]!.length).toBeLessThan(160);
	});
});

describe("/spellbook cast", () => {
	test("casts its words as a ??! shell spell", async () => {
		const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
		spellbook({
			setLabel() {},
			on() {},
			registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => {
				commands.set(name, command);
			},
		} as never);
		const texts: string[] = [];
		const notes: string[] = [];
		let text = "";
		const ctx = {
			hasUI: true,
			cwd: os.tmpdir(),
			ui: {
				getEditorText: () => text,
				setEditorText: (t: string) => {
					text = t;
					texts.push(t);
				},
				setWidget() {},
				notify: (message: string) => notes.push(message),
			},
			// No model: the cast stops at the model call, after the spell line is in the composer.
			modelRegistry: { getAvailable: () => [] },
			model: undefined,
			sessionManager: { getSessionFile: () => undefined },
		};
		await commands.get("spellbook")!.handler("cast list files here", ctx);
		expect(texts[0]).toBe("??! list files here");
		expect(notes.join("\n")).toContain("no model");
	});
});

describe("the composer in omp", () => {
	test("session start adds Spellbook's composer decorator once; the input hook takes spell lines only", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		spellbook({
			setLabel() {},
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(name, handler);
			},
			registerCommand() {},
		} as never);
		let decorators = 0;
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: os.tmpdir(),
			ui: {
				getEditorText: () => "",
				setEditorText() {},
				setWidget() {},
				notify() {},
				addAutocompleteProvider() {},
				composer: {
					addDecorator: () => {
						decorators++;
						return () => {};
					},
					addKeyHandler: () => () => {},
					setSubmitTransform() {},
					setShape() {},
				},
			},
			modelRegistry: { getAvailable: () => [] },
			model: undefined,
			sessionManager: { getSessionFile: () => undefined },
		};
		await handlers.get("session_start")!({}, ctx);
		await handlers.get("session_start")!({}, ctx);
		expect(decorators).toBe(1);
		// Synchronous, not a promise: the decision happens in the same tick as Enter, before a morph frame can land.
		expect(handlers.get("input")!({ text: "?? review this repo", source: "interactive" }, ctx)).toEqual({ handled: true });
		expect(handlers.get("input")!({ text: "review this repo", source: "interactive" }, ctx)).toBeUndefined();
	});
});

describe("prompt spells", () => {
	/** omp's input hook for `text`, then (for a `!` line) its user_bash hook, as Enter does. */
	const send = (text: string) => {
		const result = h.submit(text);
		if (text.startsWith("!")) h.book.onUserBash(text.replace(/^!!?/, ""));
		return result;
	};
	const provider = () =>
		wrapAutocomplete<CompletionProvider>(
			{
				applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }),
				getForceFileSuggestions: async () => ({ items: [{ value: "file", label: "file" }], prefix: "" }),
			},
			{ find: (q, kind) => h.book.find(q, undefined, kind), onPick: pick => h.book.pick(pick) },
		);

	test("?? <desc> morphs into the prompt and waits: nothing is sent until Enter", async () => {
		h = harness();
		expect(h.submit("?? get a few agents to review this repo")).toEqual({ handled: true });
		await h.flush();
		expect(h.state.history[0]).toBe("?? get a few agents to review this repo");
		// Played as a morph (frames between the spell line and the prompt), as commands are.
		expect(h.state.history.length).toBeGreaterThan(10);
		expect(h.state.text).toBe(PROMPT.text);
		expect(h.state.text.startsWith("!")).toBe(false);
		expect(h.state.line).toContain(PROMPT.explain);
		expect(h.display.frame()).toBeUndefined();
	});

	test("motion off: the prompt appears in one step", async () => {
		h = harness({ reduceMotion: true });
		h.submit("?? review this repo");
		await h.flush();
		expect(h.state.history).toEqual(["?? review this repo", PROMPT.text]);
	});

	test("the prompt lands exactly as the model's text field, and its explanation is the line under it", async () => {
		const text = "  /compact? no: `orchestrate` a review of src/\n\nthen stop. ";
		h = harness({ prompt: { text, explain: "Asks for a review." }, reduceMotion: true });
		h.submit("?? review this repo");
		await h.flush();
		expect(h.state.text).toBe(text);
		expect(h.state.line).toBe("<accent>✦</accent> Asks for a review.");
	});

	test("Enter mid-morph finishes the prompt instead of sending half of it", async () => {
		h = harness();
		h.submit("?? review this repo");
		for (let i = 0; i < 5; i++) await Promise.resolve();
		for (let i = 0; i < 3; i++) h.state.timers.shift()!();
		expect(h.submit(h.state.text)).toEqual({ handled: true });
		expect(h.state.text).toBe(PROMPT.text);
	});

	test("a sent prompt spell is saved, and Tab on a new ?? line offers it; ??! never does", async () => {
		h = harness();
		h.submit("?? review this repo with agents");
		await h.flush();
		// Sent with an edit: saved as sent.
		const sent = `${PROMPT.text} Focus on src/.`;
		expect(send(sent)).toBeUndefined();
		expect(readBook(path.join(h.dir, "book.json")).entries).toMatchObject([
			{ kind: "prompt", words: "review this repo with agents", prompt: sent, uses: 1 },
		]);

		const tab = provider();
		const suggestions = await tab.getForceFileSuggestions!(["?? review"], 0, 9);
		expect(suggestions?.items).toEqual([
			{ value: "spellbook:0", label: "review this repo with agents", description: `${sent.slice(0, 79)}…` },
		]);
		expect(await tab.getForceFileSuggestions!(["??! review"], 0, 10)).toBeNull();

		// Picking needs no model call and lands the prompt as saved.
		const asked = h.state.askedPrompts.length;
		h.state.text = "?? review";
		tab.applyCompletion(["?? review"], 0, 9, suggestions!.items[0]!, "?? review").onApplied!();
		await h.flush();
		expect(h.state.askedPrompts).toHaveLength(asked);
		expect(h.state.text).toBe(sent);
		// Sending the picked prompt again bumps its use count.
		send(sent);
		expect(readBook(path.join(h.dir, "book.json")).entries).toMatchObject([{ kind: "prompt", uses: 2 }]);
	});

	test("a saved command is never offered on a ?? line, a saved prompt never on ??!", async () => {
		h = harness();
		h.submit("??! list files here");
		await h.flush();
		send("!ls -la");
		h.submit("?? list files here");
		await h.flush();
		send(PROMPT.text);
		const tab = provider();
		const onPrompt = await tab.getForceFileSuggestions!(["?? list"], 0, 7);
		const onShell = await tab.getForceFileSuggestions!(["??! list"], 0, 8);
		expect(onPrompt?.items.map(i => i.description)).toEqual([`${PROMPT.text.slice(0, 79)}…`]);
		expect(onShell?.items.map(i => i.description)).toEqual(["ls -la"]);
	});

	test("a prompt replaced by something else is not saved", async () => {
		h = harness();
		h.submit("?? review this repo");
		await h.flush();
		send("never mind, what time is it");
		expect(fs.existsSync(path.join(h.dir, "book.json"))).toBe(false);
	});

	test("a ! line sent while a prompt spell waits saves nothing", async () => {
		h = harness();
		h.submit("?? review this repo");
		await h.flush();
		send("!ls");
		expect(fs.existsSync(path.join(h.dir, "book.json"))).toBe(false);
	});

	test("/spellbook prompt casts its words as a ?? spell", async () => {
		const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
		spellbook({
			setLabel() {},
			on() {},
			registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => {
				commands.set(name, command);
			},
			getCommands: () => [],
		} as never);
		const texts: string[] = [];
		const notes: string[] = [];
		let text = "";
		const ctx = {
			hasUI: true,
			cwd: os.tmpdir(),
			ui: {
				getEditorText: () => text,
				setEditorText: (t: string) => {
					text = t;
					texts.push(t);
				},
				setWidget() {},
				notify: (message: string) => notes.push(message),
			},
			modelRegistry: { getAvailable: () => [] },
			model: undefined,
			sessionManager: { getSessionFile: () => undefined },
		};
		await commands.get("spellbook")!.handler("prompt review this repo", ctx);
		expect(texts[0]).toBe("?? review this repo");
		expect(notes.join("\n")).toContain("no model");
	});
});
