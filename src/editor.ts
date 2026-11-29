import type { ComposerDecoration, ComposerDecorator, ExtensionComposerHooks } from "@oh-my-pi/pi-coding-agent";
import { type Signal, signal } from "@oh-my-pi/pi-tui";
import type { Mark } from "./morph";
import { spellRanges } from "./parse";

/** A morph frame on screen: its text and the marks that colour it. */
export interface MorphFrame {
	text: string;
	marks: Mark[];
}

/** Shared between the morph player, the cast and the composer decorator. */
export interface MorphDisplay {
	/**
	 * The frame on screen while a morph runs; undefined otherwise. A signal, so the composer
	 * redraws when a morph ends without an edit.
	 */
	frame: Signal<MorphFrame | undefined>;
	/** The composer text of the cast waiting on the model; that line pulses. A signal, as `frame` is. */
	casting: Signal<string | undefined>;
	/** Called with the composer text after it changes (typing, deleting, setText). */
	onText?: (text: string) => void;
}

/** A display with no morph running and no cast pending. */
export function newMorphDisplay(): MorphDisplay {
	return { frame: signal<MorphFrame | undefined>(undefined), casting: signal<string | undefined>(undefined) };
}

/** Theme colour per mark kind; the same names serve the composer's span tokens. */
export const MARK_COLOR: Record<Mark["kind"], string> = {
	gone: "toolDiffRemoved",
	new: "toolDiffAdded",
	noise: "accent",
};

/**
 * Span tokens on a prompt spell's `??`: accent, plus `mono`, which omp never puts on a composer
 * decoration and which draws nothing visible on its own (tabular figures). The Tern half's sheet
 * finds a spell in the composer by this pair; without the plugin the `??` still shows in accent.
 */
export const SPELL_SIGIL_TOKENS = "accent mono";

/**
 * Span tokens on a shell spell's `??!` / `??!!`: success (green, where omp's bash command lands) plus
 * `mono`, a pair omp never emits in the composer; `??!!` adds `strong` so the sheet can tell it apart
 * (and a plain Tern composer shows it bold).
 */
export const SHELL_SIGIL_TOKENS: Readonly<Record<"!" | "!!", string>> = {
	"!": "success mono",
	"!!": "success mono strong",
};

type SpellKind = { kind: "prompt" } | { kind: "shell"; bang: "!" | "!!" };

/** The span tokens a spell line's prefix takes. */
export function sigilTokens(spell: SpellKind): string {
	return spell.kind === "prompt" ? SPELL_SIGIL_TOKENS : SHELL_SIGIL_TOKENS[spell.bang];
}

/** Period of the description's shimmer on the terminal clock (omp's magic-keyword cadence). */
export const SHIMMER_PERIOD_MS = 1800;
/** Gradient stops across the description, as omp paints each magic keyword. */
const SPELL_STOPS = 14;
/** Spellbook's hue sweep in degrees, purple into magenta, as omp's keyword gradients sweep. */
const SPELL_HUE: readonly [number, number] = [265, 325];

/** The description's gradient: omp's keyword palette (saturation 90%, lightness 62%) across {@link SPELL_HUE}, as `#rrggbb`. */
const SPELL_GRADIENT: readonly string[] = Array.from({ length: SPELL_STOPS }, (_, i) => {
	const [from, to] = SPELL_HUE;
	const hue = Math.round((from + (i / SPELL_STOPS) * (to - from)) % 360);
	return Bun.color(`hsl(${hue}, 90%, 62%)`, "hex") ?? "#ffffff";
});

/**
 * Decorations for a spell line: the prefix (and the spaces after it, which the chip stands in
 * for) marked for the plugin's sheet by kind, the description in accent with omp's gradient; with
 * motion on the description shimmers, and while this line is being cast both pulse. Undefined for
 * any other line.
 */
export function spellDecorations(text: string, state: { casting: boolean; motion: boolean }): ComposerDecoration[] | undefined {
	const spell = spellRanges(text);
	if (!spell) return undefined;
	const fx = !state.motion ? undefined : state.casting ? "pulse" : "shimmer";
	const out: ComposerDecoration[] = [{ ...spell.lead, s: sigilTokens(spell), ...(fx === "pulse" ? { fx } : {}) }];
	if (spell.description) {
		out.push({
			...spell.description,
			s: "accent",
			...(fx ? { fx } : {}),
			gradient: { stops: SPELL_GRADIENT, periodMs: state.motion ? SHIMMER_PERIOD_MS : undefined },
		});
	}
	return out;
}

/** The spell prefix leading a morph frame, so the chip stays until the line turns into `!`. */
function frameSigil(text: string): { lead: { from: number; to: number }; tokens: string } | undefined {
	const match = /^(\s*)\?\?(!{0,2})(?![?!])([ \t]*)/.exec(text);
	if (!match) return undefined;
	const from = match[1]!.length;
	const bangs = match[2]!;
	const to = from + 2 + bangs.length;
	const kind: SpellKind = bangs ? { kind: "shell", bang: bangs as "!" | "!!" } : { kind: "prompt" };
	return { lead: { from, to: to + match[3]!.length }, tokens: sigilTokens(kind) };
}

/** Decorations for a morph frame: its marks in their colours, and the spell prefix's look. */
function frameDecorations(frame: MorphFrame): ComposerDecoration[] {
	const decor: ComposerDecoration[] = frame.marks.map(mark => ({ from: mark.from, to: mark.to, s: MARK_COLOR[mark.kind] }));
	// Like omp's own shell mode: the `!`/`!!` sigil hides behind the bash pill.
	const bang = /^!!?/.exec(frame.text)?.[0].length ?? 0;
	if (bang > 0) return [{ from: 0, to: bang, s: "hide" }, ...decor];
	// The prefix keeps its mark through the morph, so the spell's look lasts until the command lands.
	const sigil = frameSigil(frame.text);
	if (sigil && !decor.some(d => d.from < sigil.lead.to && d.to > sigil.lead.from)) {
		return [{ ...sigil.lead, s: sigil.tokens }, ...decor];
	}
	return decor;
}

/**
 * Spellbook's composer decorator: a running morph marks its frame; a spell line (`?? <description>`)
 * gets its look; anything else is left to omp. It reads the morph and cast signals, so the composer
 * redraws when either changes, and it reports each new composer text to `display.onText`.
 */
export function spellComposerDecorator(display: MorphDisplay, reduceMotion: () => boolean): ComposerDecorator {
	let heard: string | undefined;
	return text => {
		if (text !== heard) {
			heard = text;
			// The composer runs decorators while it draws: the listener waits for the draw to finish.
			if (display.onText) queueMicrotask(() => display.onText?.(text));
		}
		const frame = display.frame();
		if (frame) return frameDecorations(frame);
		return spellDecorations(text, { casting: display.casting() === text, motion: !reduceMotion() }) ?? [];
	};
}

/**
 * Add Spellbook's decorator to the composer. Returns false where there is no composer (print and
 * RPC modes); the spell line then goes unstyled and its cast still works.
 */
export function installSpellDecorator(
	composer: Pick<ExtensionComposerHooks, "addDecorator"> | undefined,
	display: MorphDisplay,
	reduceMotion: () => boolean,
): boolean {
	if (!composer) return false;
	composer.addDecorator(spellComposerDecorator(display, reduceMotion));
	return true;
}
