/**
 * The `/spellbook` panel: a sheet that stays until Esc, also mid-turn, and never enters the
 * session. Three sections: Spells (saved spells, searchable; Enter lands one, Ctrl+X forgets one),
 * Now (settings, the cast model, the shell, where to change them) and Recent casts (read from the
 * cast logs). One picker sheet draws all three, in Tern and in a plain terminal alike.
 */
import { type JSXNode, type KeyEvent, signal, type Signal } from "@oh-my-pi/pi-tui";
// No JSX here: 19.2's loader can't resolve the pragma's runtime import; JSX can return once 19.3 (#20840) is the floor.
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { Spell } from "./book";
import type { CastSummary } from "./castlog";

export type PanelSection = "spells" | "now" | "casts";
const SECTIONS: readonly { id: PanelSection; label: string }[] = [
	{ id: "spells", label: "Spells" },
	{ id: "now", label: "Now" },
	{ id: "casts", label: "Recent casts" },
];

/** One saved spell as the panel lists it; `id` is stable while the list is shown. */
export interface PanelSpell {
	id: string;
	spell: Spell;
}

/** One `Now` row. */
export interface NowRow {
	label: string;
	value: string;
	/** Shown in the warning colour (a settings problem, a model that fell back). */
	warn?: boolean;
}

/**
 * The panel's Spells list for `query`: saved commands, then saved prompts, each kind in the order
 * `find` gives (the Tab menu's own matcher, `findSpells`).
 */
export function panelSpells(find: (query: string, kind: Spell["kind"]) => Spell[], query: string): PanelSpell[] {
	return [
		...find(query, "command").map((spell, i) => ({ id: `command:${i}`, spell })),
		...find(query, "prompt").map((spell, i) => ({ id: `prompt:${i}`, spell })),
	];
}

/** What the Now section shows, from the values in use. */
export interface NowState {
	style: string;
	bookFile: string;
	/** The `model` setting as configured. */
	modelSetting: string;
	/** What it resolved to (`provider/id:level`), or the session's model a fallback uses. */
	model: string | undefined;
	/** Why the setting wasn't used, when it wasn't. */
	fallback: string | undefined;
	shell: string;
	castsDir: string;
	problems: readonly string[];
	/** Environment variables overriding a setting (`SPELLBOOK_STYLE=decode`). */
	overrides: readonly string[];
}

/** The Now rows: each setting's value, the model in use, the shell, where logs go and where to change settings. */
export function nowRows(now: NowState): NowRow[] {
	const model = now.fallback
		? { value: `${now.modelSetting} not usable (${now.fallback}); casts use the session's ${now.model ?? "model"}`, warn: true }
		: { value: `${now.modelSetting} → ${now.model ?? "unknown"}` };
	return [
		{ label: "Style", value: now.style },
		{ label: "Spellbook file", value: now.bookFile },
		{ label: "Model", ...model },
		{ label: "Shell", value: now.shell },
		{ label: "Cast logs", value: now.castsDir },
		{ label: "Change settings", value: "/settings → Plugins → Installed → omp-spellbook → Configure" },
		...now.overrides.map(override => ({ label: "Set by environment", value: override })),
		...now.problems.map(problem => ({ label: "Settings problem", value: problem, warn: true })),
	];
}

/** A compact age: `now`, `5m`, `2h`, `3d`, `2w`, `6mo`, `1y`. */
export function age(at: string | number, now = Date.now()): string {
	const ms = now - (typeof at === "number" ? at : Date.parse(at));
	if (!Number.isFinite(ms) || ms < 60_000) return "now";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 14) return `${days}d`;
	if (days < 60) return `${Math.floor(days / 7)}w`;
	if (days < 365) return `${Math.floor(days / 30)}mo`;
	return `${Math.floor(days / 365)}y`;
}

/** Seconds with one decimal: `8.2s`; `?` when unknown. */
export function took(ms: number | undefined): string {
	return ms === undefined ? "?" : `${(ms / 1000).toFixed(1)}s`;
}

/** A cast's prefix as typed: `??`, `??!` or `??!!`. */
function castPrefix(cast: CastSummary): string {
	if (cast.kind === "prompt") return "??";
	return cast.sigil === "!!" ? "??!!" : "??!";
}

/** One Recent casts row: what was asked, then model, time and outcome. */
export function castLine(cast: CastSummary): { label: string; detail: string } {
	const model = `${cast.model ?? "?"}${cast.thinkingLevel ? `:${cast.thinkingLevel}` : ""}`;
	const looked = cast.lookups.length === 1 ? "1 lookup" : `${cast.lookups.length} lookups`;
	return { label: `${castPrefix(cast)} ${cast.description}`, detail: `${model} · ${took(cast.totalMs)} · ${cast.outcome} · ${looked}` };
}

/** A recent cast in full, as label/value pairs; lookups and the log path last. */
export function castDetail(cast: CastSummary): [string, string][] {
	const pairs: [string, string | undefined][] = [
		["Asked", `${castPrefix(cast)} ${cast.description}`],
		["Model", `${cast.model ?? "?"}${cast.thinkingLevel ? `:${cast.thinkingLevel}` : ""}`],
		["Note", cast.note],
		["Outcome", cast.reason ? `${cast.outcome}: ${cast.reason}` : cast.outcome],
		["Landed", cast.landed],
		["Took", took(cast.totalMs)],
		["Tokens", cast.totalTokens === undefined ? undefined : String(cast.totalTokens)],
		["Cost", cast.cost === undefined ? undefined : `$${cast.cost.toFixed(4)}`],
		["Started", cast.at],
		...cast.lookups.map((lookup, i): [string, string] => [i === 0 ? "Looked up" : "", lookup]),
		["Log", cast.file],
	];
	return pairs.filter((pair): pair is [string, string] => pair[1] !== undefined && pair[1] !== "");
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The offset one character before `at`, a surrogate pair taken whole. */
function before(text: string, at: number): number {
	const low = text.charCodeAt(at - 1);
	const high = text.charCodeAt(at - 2);
	if (at >= 2 && low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) return at - 2;
	return Math.max(0, at - 1);
}

/** The offset one character after `at`, a surrogate pair taken whole. */
function after(text: string, at: number): number {
	const high = text.charCodeAt(at);
	const low = text.charCodeAt(at + 1);
	if (at + 1 < text.length && high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return at + 2;
	return Math.min(text.length, at + 1);
}

/**
 * The search field after `key`: printed text at the caret, Backspace, Delete, the arrows, Home and End.
 * Undefined for any key the field does not take (the picker and the panel handle those).
 */
export function editField(field: { text: string; cursor: number }, key: KeyEvent): { text: string; cursor: number } | undefined {
	const { text, cursor } = field;
	switch (key.id) {
		case "backspace": {
			if (cursor === 0) return field;
			const from = before(text, cursor);
			return { text: text.slice(0, from) + text.slice(cursor), cursor: from };
		}
		case "delete":
			if (cursor >= text.length) return field;
			return { text: text.slice(0, cursor) + text.slice(after(text, cursor)), cursor };
		case "left":
			return { text, cursor: before(text, cursor) };
		case "right":
			return { text, cursor: after(text, cursor) };
		case "home":
			return { text, cursor: 0 };
		case "end":
			return { text, cursor: text.length };
	}
	// Modifiers other than Shift are shortcuts, not text.
	if (key.text && !/(^|\+)(ctrl|alt|super)\+/.test(key.id)) {
		return { text: text.slice(0, cursor) + key.text + text.slice(cursor), cursor: cursor + key.text.length };
	}
	return undefined;
}

export interface PanelDeps {
	/** Saved spells of a kind matching a query, best first (`findSpells`). */
	find(query: string, kind: Spell["kind"]): Spell[];
	now(): NowRow[];
	casts(): CastSummary[];
	/** Put a spell in the composer, as a Tab pick does. */
	land(spell: Spell): void;
	/** Take a spell out of the book; whether it was there. */
	forget(spell: Spell): boolean;
	/** Close the panel. */
	close(): void;
}

export class SpellbookPanel {
	readonly #deps: PanelDeps;
	/** Bumped on every change; reading it makes the sheet's props live. */
	readonly #version: Signal<number> = signal(0);
	#section: PanelSection;
	#query: string;
	#cursor: number;
	#spells: PanelSpell[] = [];
	#now: NowRow[] = [];
	#casts: CastSummary[] = [];
	#selected: Record<PanelSection, number> = { spells: 0, now: 0, casts: 0 };
	/** The spell Ctrl+X asked to forget, waiting for Enter or a second Ctrl+X. */
	#forgetting: PanelSpell | undefined;
	#status: string | undefined;

	constructor(deps: PanelDeps, section: PanelSection = "spells", query = "") {
		this.#deps = deps;
		this.#section = section;
		this.#query = query;
		this.#cursor = query.length;
		this.#refresh();
	}

	/** Re-read every section's data (the book, the settings, the cast logs). */
	#refresh(): void {
		this.#spells = panelSpells(this.#deps.find, this.#query);
		this.#now = this.#deps.now();
		this.#casts = this.#deps.casts();
		this.#clamp();
	}

	#clamp(): void {
		const lengths = { spells: this.#spells.length, now: this.#now.length, casts: this.#casts.length };
		for (const id of ["spells", "now", "casts"] as const) {
			this.#selected[id] = Math.max(0, Math.min(this.#selected[id], lengths[id] - 1));
		}
	}

	#changed(): void {
		this.#version.set(this.#version() + 1);
	}

	/** The item ids of the section on screen, in list order. */
	#ids(): string[] {
		if (this.#section === "spells") return this.#spells.map(entry => entry.id);
		if (this.#section === "now") return this.#now.map((_, i) => `now:${i}`);
		return this.#casts.map((_, i) => `cast:${i}`);
	}

	#setSection(section: PanelSection): void {
		if (section === this.#section) return;
		this.#section = section;
		this.#forgetting = undefined;
		this.#refresh();
		this.#changed();
	}

	#selectedSpell(): PanelSpell | undefined {
		return this.#section === "spells" ? this.#spells[this.#selected.spells] : undefined;
	}

	#land(): void {
		const picked = this.#selectedSpell();
		if (!picked) return;
		// Enter answers the forget question: Ctrl+X, then Enter, forgets.
		if (this.#forgetting?.id === picked.id) return this.#forget(true);
		this.#forgetting = undefined;
		this.#deps.close();
		this.#deps.land(picked.spell);
	}

	/** Ctrl+X asks; Enter or a second Ctrl+X forgets. */
	#forget(confirmed: boolean): void {
		const picked = this.#selectedSpell();
		if (!picked) return;
		if (!confirmed && this.#forgetting?.id !== picked.id) {
			this.#forgetting = picked;
			this.#changed();
			return;
		}
		this.#forgetting = undefined;
		this.#status = this.#deps.forget(picked.spell) ? `Forgot "${picked.spell.words}".` : `"${picked.spell.words}" was not in the book.`;
		this.#refresh();
		this.#changed();
	}

	/** The picker reports the item the user moved to. */
	select(item: string): void {
		const at = this.#ids().indexOf(item);
		if (at === -1) return;
		if (this.#selected[this.#section] === at) return;
		this.#selected[this.#section] = at;
		this.#forgetting = undefined;
		this.#changed();
	}

	activate(item: string): void {
		this.select(item);
		if (this.#section === "spells") this.#land();
	}

	/** Keys the picker did not take: typing edits the Spells search. */
	key(key: KeyEvent): boolean {
		if (this.#section !== "spells") return false;
		const field = editField({ text: this.#query, cursor: this.#cursor }, key);
		if (!field) return false;
		this.#cursor = field.cursor;
		if (field.text !== this.#query) {
			this.#query = field.text;
			this.#selected.spells = 0;
			this.#forgetting = undefined;
			this.#status = undefined;
			this.#spells = panelSpells(this.#deps.find, this.#query);
		}
		this.#changed();
		return true;
	}

	action(act: string, value: unknown): void {
		switch (act) {
			case "tab":
				if (SECTIONS.some(section => section.id === value)) this.#setSection(value as PanelSection);
				return;
			case "land":
				return this.#land();
			case "forget":
				return this.#forget(false);
			case "forget-confirm":
				return this.#forget(true);
			case "cancel":
				// Esc on the forget question keeps the spell and the panel.
				if (this.#forgetting) {
					this.#forgetting = undefined;
					this.#changed();
					return;
				}
				this.#deps.close();
				return;
			case "close":
				this.#deps.close();
				return;
		}
	}

	/** The picker's props as they stand: reading them subscribes the caller to the panel's changes. */
	props(): TspPickerProps {
		this.#version();
		const tabs = SECTIONS.map(section => ({
			id: section.id,
			label: section.label,
			count: section.id === "spells" ? this.#spells.length : section.id === "casts" ? this.#casts.length : undefined,
		}));
		const close = { id: "close", label: "Close", keys: ["esc"], end: true };
		const base: TspPickerProps = { title: "Spellbook", noun: "spells", size: "lg", layout: "rows", tabs, tab: this.#section };
		if (this.#section === "spells") {
			const picked = this.#spells[this.#selected.spells];
			const commands = this.#spells.filter(entry => entry.spell.kind === "command");
			const prompts = this.#spells.filter(entry => entry.spell.kind === "prompt");
			return {
				...base,
				query: this.#query,
				cursor: this.#cursor,
				placeholder: "Search saved spells…",
				columns: [
					{ id: "uses", head: "Uses", format: "num" },
					{ id: "last", head: "Last used", format: "time" },
				],
				items: this.#spells.map(({ id, spell }) => ({
					id,
					label: spell.words,
					detail: spell.kind === "command" ? `! ${spell.command}` : `?? ${spell.prompt.split(/\r?\n/, 1)[0]}`,
					facts: { uses: spell.uses, last: age(spell.lastUsed) },
				})),
				order: [
					...(commands.length ? [{ group: "command", label: "Commands", count: commands.length }, ...commands.map(e => e.id)] : []),
					...(prompts.length ? [{ group: "prompt", label: "Prompts", count: prompts.length }, ...prompts.map(e => e.id)] : []),
				],
				selected: picked?.id ?? null,
				empty: this.#query ? "No saved spell matches." : "No saved spells yet.",
				message: this.#status,
				preview: "side",
				confirm: this.#forgetting
					? { text: `Forget "${this.#forgetting.spell.words}"?`, act: "forget-confirm", label: "Forget" }
					: null,
				actions: [
					{ id: "land", label: "Land", keys: ["enter"], primary: true, disabled: picked ? undefined : "Select a spell" },
					{ id: "forget", label: "Forget", keys: ["ctrl", "x"], danger: true, disabled: picked ? undefined : "Select a spell" },
					close,
				],
			};
		}
		if (this.#section === "now") {
			return {
				...base,
				query: null,
				items: this.#now.map((row, i) => ({
					id: `now:${i}`,
					label: row.label,
					detail: row.value,
					tone: row.warn ? ("warning" as const) : undefined,
				})),
				selected: `now:${this.#selected.now}`,
				preview: "none",
				actions: [close],
			};
		}
		const picked = this.#casts[this.#selected.casts];
		return {
			...base,
			query: null,
			columns: [
				{ id: "took", head: "Took", format: "text" },
				{ id: "when", head: "When", format: "time" },
			],
			items: this.#casts.map((cast, i) => ({
				id: `cast:${i}`,
				...castLine(cast),
				tone:
					cast.outcome === "landed"
						? undefined
						: cast.outcome === "model error" || cast.outcome === "unparseable reply"
							? ("error" as const)
							: ("warning" as const),
				facts: { took: took(cast.totalMs), when: age(cast.at) },
			})),
			selected: picked ? `cast:${this.#selected.casts}` : null,
			empty: "No casts logged yet.",
			preview: "side",
			actions: [close],
		};
	}

	/** The selected item's preview: the spell in full, or the cast's detail. */
	preview(): JSXNode {
		// Read the version so the sheet redraws the preview when the list or the selection changes.
		this.#version();
		if (this.#section === "spells") {
			const picked = this.#spells[this.#selected.spells];
			return picked
				? jsx("text", { text: picked.spell.kind === "command" ? picked.spell.command : picked.spell.prompt, wrap: "word" })
				: null;
		}
		if (this.#section === "casts") {
			const picked = this.#casts[this.#selected.casts];
			return picked ? jsx("kv", { items: castDetail(picked).map(([k, v]) => ({ k, v })) }) : null;
		}
		return null;
	}

	/** The panel as a node: one picker sheet over the three sections. */
	node(): JSXNode {
		const live = <K extends keyof TspPickerProps>(key: K) => () => this.props()[key];
		return jsx("picker", {
			title: "Spellbook",
			noun: "spells",
			size: "lg",
			layout: "rows",
			tabs: live("tabs"),
			tab: live("tab"),
			query: live("query"),
			cursor: live("cursor"),
			placeholder: live("placeholder"),
			columns: live("columns"),
			items: live("items"),
			order: live("order"),
			selected: live("selected"),
			empty: live("empty"),
			message: live("message"),
			preview: live("preview"),
			confirm: live("confirm"),
			actions: live("actions"),
			focus: "list",
			onSelect: (item: string) => this.select(item),
			onActivate: (item: string) => this.activate(item),
			onAction: (act: string, event: { value?: unknown }) => this.action(act, event.value),
			onKey: (key: KeyEvent) => this.key(key),
			children: () => this.preview(),
		});
	}
}
