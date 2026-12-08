/**
 * LilyPond to Lilylet Decoder
 *
 * Converts LilyPond notation files to Lilylet document format using the lotus parser.
 * This module is browser-compatible - it uses pre-compiled parser from lotus.
 */

// Import directly from the compiled lib directory to avoid ESM issues
import * as lilyParser from "@k-l-lambda/lotus/lib/inc/lilyParser/index.js";

// Import pre-compiled LilyPond parser (browser-compatible)
// @ts-ignore - CommonJS module
import * as lilypondParser from "@k-l-lambda/lotus/lib.browser/lib/lilyParser.js";

import {
	LilyletDoc,
	Measure,
	Event,
	NoteEvent,
	RestEvent,
	ContextChange,
	MarkupEvent,
	HarmonyEvent,
	TupletEvent,
	TremoloEvent,
	Pitch,
	Duration,
	Mark,
	KeySignature,
	Clef,
	StemDirection,
	Accidental,
	Phonet,
	Fraction,
	ArticulationType,
	OrnamentType,
	DynamicType,
	HairpinType,
	PedalType,
	NavigationMarkType,
	Placement,
	Metadata,
	Tempo,
	DYNAMIC_NAMES,
} from "./types";

import { clefBaseName, parseClefSuffix, withClefTransposition } from "./clefTransposition";
import { durationFromWhole, durationWhole } from "./tremolo";


// Phonet names mapping
const PHONET_NAMES: Record<number, Phonet> = {
	0: Phonet.c,
	1: Phonet.d,
	2: Phonet.e,
	3: Phonet.f,
	4: Phonet.g,
	5: Phonet.a,
	6: Phonet.b,
};


// Alter value to accidental
const ALTER_TO_ACCIDENTAL: Record<number, Accidental> = {
	[-2]: Accidental.doubleFlat,
	[-1]: Accidental.flat,
	[0]: Accidental.natural,
	[1]: Accidental.sharp,
	[2]: Accidental.doubleSharp,
};


// LilyPond clef names to Lilylet clef
const LILYPOND_CLEF_MAP: Record<string, Clef> = {
	treble: Clef.treble,
	G: Clef.treble,
	bass: Clef.bass,
	F: Clef.bass,
	alto: Clef.alto,
	C: Clef.alto,
	tenor: Clef.tenor,
	soprano: Clef.soprano,
	mezzosoprano: Clef.mezzosoprano,
	baritone: Clef.baritone,
	varbaritone: Clef.varbaritone,
	baritonevarC: Clef.baritone,	// the same C5 clef under its variant name
	baritonevarF: Clef.varbaritone,	// F3, also spelled baritonevarF
	percussion: Clef.percussion,
	varpercussion: Clef.percussion,
};


/**
 * Fold a standing `\transposition` shift onto a clef as a lilylet suffix.
 *
 * The two carry different things in LilyPond and must not be added: a clef suffix
 * there is notational and moves no pitch, while `\transposition` moves pitch and
 * draws nothing. lilylet's suffix means sounding shift, so `\transposition` is the
 * authority whenever it is present — a file with BOTH `\clef "treble_8"` and
 * `\transposition c` (which is what lilypondEncoder emits for an octave clef) states
 * one octave, not two.
 *
 * With no `\transposition`, a suffix already on the clef is kept as-is: that is the
 * plain octave-clef part, where the notation is taken to imply its own shift.
 */
const applyTransposition = (clef: Clef | undefined, semitones: number): Clef | undefined => {
	if (!clef || semitones === 0) return clef;
	const base = clefBaseName(clef as string);
	const shifted = withClefTransposition(base, semitones);
	if (shifted === undefined) {
		console.warn(`lilypondDecoder: \\transposition of ${semitones} semitones has no exact clef suffix; dropped for clef "${clef}"`);
		return clef;
	}
	return shifted as Clef;
};

// Semitones above c for each diatonic step index (0 = c ... 6 = b).
const PHONET_SEMITONES = [0, 2, 4, 5, 7, 9, 11];

/**
 * Semitone offset from c' of a `\transposition` pitch term, which is how LilyPond
 * states a transposing instrument's written->sounding shift (the clef suffix there is
 * notational and states nothing). Returns 0 for a pitch that cannot be read.
 */
const transpositionSemitones = (term: any): number => {
	const el = term?.args?.[0];
	if (!el) return 0;
	const step = el.phonetStep;
	const octave = el.absolutePitch?.octave;
	if (typeof step !== 'number' || typeof octave !== 'number') return 0;
	// c' is the no-transposition reference, and sits at 12 in this scale.
	return (PHONET_SEMITONES[step] + (el.alterValue || 0) + 12 * octave) - 12;
};

/**
 * A LilyPond clef name to a lilylet Clef, keeping any transposing suffix.
 *
 * The map is keyed on BASE names, so looking up the whole string missed every
 * suffixed clef ("treble_8" is not a key) and `if (clef)` then dropped the clef
 * event altogether — the transposition went with it. Resolve the base through the
 * map and reattach the suffix, which is the form lilylet's own model uses.
 *
 * A suffix LilyPond cannot write (the `m` minor-interval form) cannot appear in
 * LilyPond input, so nothing here has to handle it; parseClefSuffix simply returns
 * undefined for an unsuffixed name and the base is used as-is.
 */
const resolveLilyPondClef = (clefName: string): Clef | undefined => {
	const direct = LILYPOND_CLEF_MAP[clefName];
	if (direct) return direct;

	const parsed = parseClefSuffix(clefName);
	if (!parsed) return undefined;
	const base = LILYPOND_CLEF_MAP[parsed.base];
	if (!base) return undefined;
	return (base + clefName.slice(parsed.base.length)) as Clef;
};


// Key signature fifths to pitch/accidental mapping
const KEY_FIFTHS_MAP: Record<number, { pitch: Phonet; accidental?: Accidental; mode: 'major' | 'minor' }> = {
	[-7]: { pitch: Phonet.c, accidental: Accidental.flat, mode: 'major' },
	[-6]: { pitch: Phonet.g, accidental: Accidental.flat, mode: 'major' },
	[-5]: { pitch: Phonet.d, accidental: Accidental.flat, mode: 'major' },
	[-4]: { pitch: Phonet.a, accidental: Accidental.flat, mode: 'major' },
	[-3]: { pitch: Phonet.e, accidental: Accidental.flat, mode: 'major' },
	[-2]: { pitch: Phonet.b, accidental: Accidental.flat, mode: 'major' },
	[-1]: { pitch: Phonet.f, mode: 'major' },
	[0]: { pitch: Phonet.c, mode: 'major' },
	[1]: { pitch: Phonet.g, mode: 'major' },
	[2]: { pitch: Phonet.d, mode: 'major' },
	[3]: { pitch: Phonet.a, mode: 'major' },
	[4]: { pitch: Phonet.e, mode: 'major' },
	[5]: { pitch: Phonet.b, mode: 'major' },
	[6]: { pitch: Phonet.f, accidental: Accidental.sharp, mode: 'major' },
	[7]: { pitch: Phonet.c, accidental: Accidental.sharp, mode: 'major' },
};


// Articulation mapping from LilyPond
const ARTICULATION_MAP: Record<string, ArticulationType> = {
	staccato: ArticulationType.staccato,
	staccatissimo: ArticulationType.staccatissimo,
	tenuto: ArticulationType.tenuto,
	marcato: ArticulationType.marcato,
	accent: ArticulationType.accent,
	portato: ArticulationType.portato,
};


// Ornament mapping from LilyPond
const ORNAMENT_MAP: Record<string, OrnamentType> = {
	trill: OrnamentType.trill,
	turn: OrnamentType.turn,
	mordent: OrnamentType.mordent,
	prall: OrnamentType.prall,
	fermata: OrnamentType.fermata,
	shortfermata: OrnamentType.shortFermata,
	arpeggio: OrnamentType.arpeggio,
};


// Dynamic regex and mapping
const DYNAMIC_REGEX = /^[fpmrszn]+$/;
const DYNAMIC_MAP: Record<string, DynamicType> = {
	ppp: DynamicType.ppp,
	pp: DynamicType.pp,
	p: DynamicType.p,
	mp: DynamicType.mp,
	mf: DynamicType.mf,
	f: DynamicType.f,
	ff: DynamicType.ff,
	fff: DynamicType.fff,
	sfz: DynamicType.sfz,
	rfz: DynamicType.rfz,
	...Object.fromEntries(DYNAMIC_NAMES.map((d) => [d, d as DynamicType])),
};


// Common tempo text words (from fprod corpus analysis)
// Single words, lowercase for case-insensitive matching
const TEMPO_WORDS = new Set([
	// Basic tempo markings (Italian) - very slow to very fast
	'grave', 'largo', 'larghetto', 'lento', 'adagio', 'adagietto',
	'andante', 'andantino', 'moderato', 'allegretto', 'allegro',
	'vivace', 'presto', 'prestissimo',
	// Tempo modifiers
	'molto', 'poco', 'più', 'meno', 'assai', 'con', 'moto', 'brio',
	'ma', 'non', 'troppo', 'cantabile', 'sostenuto', 'espressivo',
	'grazioso', 'maestoso', 'agitato', 'animato', 'tranquillo',
	// Tempo changes
	'tempo', 'primo',
	'rit', 'ritard', 'ritardando', 'riten', 'ritenuto',
	'rall', 'rallentando',
	'accel', 'accelerando',
	'allarg', 'allargando',
	'calando', 'morendo', 'smorzando', 'smorz',
	'rubato',
]);


// Check if text contains any tempo-related word (case-insensitive)
const containsTempoWord = (text: string): boolean => {
	// Remove punctuation and split into words
	const words = text.toLowerCase().replace(/[.,!?]/g, '').split(/\s+/);
	return words.some(word => TEMPO_WORDS.has(word));
};


// Convert lotus Tempo to Lilylet Tempo
const convertTempo = (lotusTempo: any): Tempo | undefined => {
	if (!lotusTempo) return undefined;

	const tempo: Tempo = {};

	// Text (e.g., "Allegro")
	if (lotusTempo.text) {
		tempo.text = typeof lotusTempo.text === 'string'
			? lotusTempo.text
			: extractTextFromObject(lotusTempo.text);
	}

	// Metronome mark (e.g., ♩ = 120)
	if (lotusTempo.beatsPerMinute !== undefined && Number.isFinite(lotusTempo.beatsPerMinute)) {
		tempo.bpm = lotusTempo.beatsPerMinute;

		// Beat unit (note value)
		if (lotusTempo.unit) {
			tempo.beat = convertDuration(lotusTempo.unit);
		}
	}

	// Return undefined if no meaningful tempo data
	if (!tempo.text && !tempo.bpm) {
		return undefined;
	}

	return tempo;
};


// Internal measure representation during parsing
interface ParsedMeasure {
	key: number | null;
	timeSig: Fraction | null;
	voices: ParsedVoice[];
	partial: boolean;
}


interface ParsedVoice {
	staff: number;
	partIndex: number;  // 1-based part index (from staff ID format "partIndex_staffIndex")
	events: Event[];
}


// Convert LilyPond pitch to Lilylet pitch
const convertPitch = (phonetStep: number, alterValue: number, octave: number): Pitch => {
	const phonet = PHONET_NAMES[phonetStep % 7];
	const accidental = alterValue !== 0 ? ALTER_TO_ACCIDENTAL[alterValue] : undefined;

	// Lotus parser absolute octave: 0 = C3, 1 = C4, 2 = C5
	// Lilylet octave: 0 = C4, 1 = C5, -1 = C3
	// Conversion: lilyletOctave = lotusAbsoluteOctave - 1
	const lilyletOctave = octave - 1;

	return {
		phonet,
		accidental,
		octave: lilyletOctave,
	};
};


/**
 * The duration multiplier a LilyPond duration carries, as a reduced fraction.
 *
 * `c4*3/2` lengthens the note by 3/2 without changing how it is written, and the
 * multiplier is part of the duration a following bare note inherits (lotus hands
 * back the same Duration term, so `gf8*3/2[ f d ef]` gives all four notes the
 * multiplier). Returns undefined when there is none.
 */
const durationMultiplier = (duration: any): Fraction | undefined => {
	const multipliers: string[] | undefined = duration?.multipliers;
	if (!multipliers || multipliers.length === 0) return undefined;
	let num = 1, den = 1;
	for (const m of multipliers) {
		const parts = String(m).trim().match(/^(\d+)(?:\s*\/\s*(\d+))?$/);
		if (!parts) return undefined;	// unparsable — treat as no multiplier
		num *= parseInt(parts[1], 10);
		den *= parts[2] ? parseInt(parts[2], 10) : 1;
	}
	if (den === 0) return undefined;
	const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
	const g = gcd(num, den) || 1;
	num /= g; den /= g;
	if (num === den) return undefined;	// *1, *2/2 — nothing to carry
	return { numerator: num, denominator: den };
};


// Convert LilyPond duration to Lilylet duration. A `*n/m` multiplier becomes the
// duration's time-modification ratio, which is how lilylet scales a written
// duration (see Duration.tuplet / calculateDuration).
const convertDuration = (duration: any): Duration => {
	const result: Duration = {
		division: Math.pow(2, duration.division),
		dots: duration.dots || 0,
	};
	const multiplier = durationMultiplier(duration);
	if (multiplier) result.tuplet = multiplier;
	return result;
};


// Parse raw pitch string (e.g., "c'", "fis''", "bes,") to Pitch
const parseRawPitch = (pitchStr: string): Pitch | undefined => {
	if (!pitchStr) return undefined;

	// Match: base note (a-g), optional accidentals (is/es/isis/eses), optional octave marks ('/, or ,)
	const match = pitchStr.match(/^([a-g])(isis|eses|is|es)?([',]*)$/);
	if (!match) return undefined;

	const [, note, accidental, octaveMarks] = match;

	// Map note to phonet
	const phonetMap: Record<string, Phonet> = {
		c: Phonet.c, d: Phonet.d, e: Phonet.e, f: Phonet.f,
		g: Phonet.g, a: Phonet.a, b: Phonet.b,
	};
	const phonet = phonetMap[note];
	if (!phonet) return undefined;

	// Map accidental
	const accidentalMap: Record<string, Accidental> = {
		is: Accidental.sharp,
		es: Accidental.flat,
		isis: Accidental.doubleSharp,
		eses: Accidental.doubleFlat,
	};
	const acc = accidental ? accidentalMap[accidental] : undefined;

	// Calculate octave from marks (default octave 0 = C4)
	let octave = 0;
	for (const mark of octaveMarks || '') {
		if (mark === "'") octave++;
		else if (mark === ",") octave--;
	}

	return { phonet, accidental: acc, octave };
};


// Parse raw duration object from tuplet body
const parseRawDuration = (duration: any): Duration | undefined => {
	if (!duration) return undefined;
	const number = parseInt(duration.number, 10);
	if (isNaN(number)) return undefined;
	return {
		division: number,
		dots: duration.dots || 0,
	};
};


// Convert raw Chord from tuplet body to NoteEvent
const convertRawChord = (chord: any, defaultDuration?: Duration): NoteEvent | undefined => {
	if (!chord || chord.proto !== 'Chord') return undefined;

	const pitches: Pitch[] = [];
	for (const pitchElem of chord.pitches || []) {
		const pitch = parseRawPitch(pitchElem.pitch);
		if (pitch) pitches.push(pitch);
	}

	if (pitches.length === 0) return undefined;

	const duration = parseRawDuration(chord.duration) || defaultDuration;
	if (!duration) return undefined;

	return {
		type: 'note',
		pitches,
		duration,
	};
};


// Parse pitch name with accidental (e.g., "cf" -> { pitch: Phonet.c, accidental: Accidental.flat })
const parsePitchName = (name: string): { pitch: Phonet; accidental?: Accidental } | undefined => {
	if (!name || name.length === 0) return undefined;

	const phonetChar = name[0].toLowerCase();
	const phonet = {
		'c': Phonet.c, 'd': Phonet.d, 'e': Phonet.e, 'f': Phonet.f,
		'g': Phonet.g, 'a': Phonet.a, 'b': Phonet.b
	}[phonetChar];

	if (!phonet) return undefined;

	const accidentalPart = name.slice(1);
	let accidental: Accidental | undefined;
	if (accidentalPart === 's' || accidentalPart === 'is') {
		accidental = Accidental.sharp;
	} else if (accidentalPart === 'ss' || accidentalPart === 'isis') {
		accidental = Accidental.doubleSharp;
	} else if (accidentalPart === 'f' || accidentalPart === 'es') {
		accidental = Accidental.flat;
	} else if (accidentalPart === 'ff' || accidentalPart === 'eses') {
		accidental = Accidental.doubleFlat;
	}

	return { pitch: phonet, accidental };
};

// Convert key from context to KeySignature
const convertKeySignature = (keyContext: any): KeySignature | undefined => {
	const args = keyContext?.args;

	// Always parse from args to get correct pitch and mode
	if (Array.isArray(args) && args.length >= 2) {
		const pitchStr = args[0];
		const modeStr = args[1];

		const pitchInfo = parsePitchName(pitchStr);
		if (pitchInfo) {
			const mode = modeStr?.includes('minor') ? 'minor' : 'major';
			return {
				pitch: pitchInfo.pitch,
				accidental: pitchInfo.accidental,
				mode,
			};
		}
	}

	// Fallback to fifths lookup for compatibility (major keys only)
	const fifths = keyContext?.key;
	if (fifths !== undefined && KEY_FIFTHS_MAP[fifths]) {
		const mapping = KEY_FIFTHS_MAP[fifths];
		return {
			pitch: mapping.pitch,
			accidental: mapping.accidental,
			mode: mapping.mode,
		};
	}

	return undefined;
};


// Parse post-events to marks and detect harmony events
interface PostEventResult {
	marks: Mark[];
	harmonyText?: string;
}

const parsePostEvents = (postEvents: any[]): PostEventResult => {
	const marks: Mark[] = [];
	let harmonyText: string | undefined;

	if (!postEvents) return { marks };

	for (const event of postEvents) {
		// String events
		if (typeof event === 'string') {
			if (event === '~') {
				marks.push({ markType: 'tie', start: true });
			} else if (event === '(') {
				marks.push({ markType: 'slur', start: true });
			} else if (event === ')') {
				marks.push({ markType: 'slur', start: false });
			}
			continue;
		}

		// PostEvent objects
		if (event && typeof event === 'object') {
			const arg = event.arg;

			// String articulation/ornament
			if (typeof arg === 'string') {
				const cleanArg = arg.replace(/^-/, '');
				if (ARTICULATION_MAP[cleanArg]) {
					marks.push({ markType: 'articulation', type: ARTICULATION_MAP[cleanArg] });
				} else if (ORNAMENT_MAP[cleanArg]) {
					marks.push({ markType: 'ornament', type: ORNAMENT_MAP[cleanArg] });
				}
			}

			// Fingering (number 1-5)
			if (typeof arg === 'number' && arg >= 1 && arg <= 5) {
				marks.push({ markType: 'fingering', finger: arg });
			}

			// Command (dynamics, hairpins, etc.)
			if (arg && typeof arg === 'object' && 'cmd' in arg) {
				const cmd = arg.cmd;
				if (DYNAMIC_REGEX.test(cmd) && DYNAMIC_MAP[cmd]) {
					marks.push({ markType: 'dynamic', type: DYNAMIC_MAP[cmd] });
				} else if (cmd === '<') {
					marks.push({ markType: 'hairpin', type: HairpinType.crescendoStart });
				} else if (cmd === '>') {
					marks.push({ markType: 'hairpin', type: HairpinType.diminuendoStart });
				} else if (cmd === '!') {
					marks.push({ markType: 'hairpin', type: HairpinType.crescendoEnd }); // or diminuendoEnd
				} else if (cmd === 'sustainOn') {
					marks.push({ markType: 'pedal', type: PedalType.sustainOn });
				} else if (cmd === 'sustainOff') {
					marks.push({ markType: 'pedal', type: PedalType.sustainOff });
				} else if (cmd === 'coda') {
					marks.push({ markType: 'navigation', type: NavigationMarkType.coda });
				} else if (cmd === 'segno') {
					marks.push({ markType: 'navigation', type: NavigationMarkType.segno });
				} else if (cmd === '\\markup' || cmd === 'markup') {
					// Check if this is a harmony (chord symbol) - marked with \bold
					const harmony = extractHarmonyFromMarkup(arg.args);
					if (harmony) {
						harmonyText = harmony;
					} else {
						// Regular markup attached to note
						const text = extractTextFromObject(arg.args);
						if (text && !containsTempoWord(text)) {
							const direction = event.direction;
							const placement: Placement | undefined =
								direction === 'up' ? Placement.above :
								direction === 'down' ? Placement.below : undefined;
							marks.push({ markType: 'markup', content: text, placement });
						}
					}
				}
			}

			// Handle markup command directly (proto: 'MarkupCommand')
			if (arg && typeof arg === 'object' && arg.proto === 'MarkupCommand') {
				// Check if this is a harmony (chord symbol) - marked with \bold
				const harmony = extractHarmonyFromMarkup(arg.args);
				if (harmony) {
					harmonyText = harmony;
				} else {
					const text = extractTextFromObject(arg.args);
					if (text && !containsTempoWord(text)) {
						const direction = event.direction;
						const placement: Placement | undefined =
							direction === 'up' ? Placement.above :
							direction === 'down' ? Placement.below : undefined;
						marks.push({ markType: 'markup', content: text, placement });
					}
				}
			}
		}
	}

	return { marks, harmonyText };
};


// Context declarations that belong to a whole Staff / StaffGroup rather than to one
// voice. `\time` and `\partial` set the measure length, `\key` the key signature.
const isGroupDeclaration = (term: any): boolean =>
	term instanceof lilyParser.LilyTerms.TimeSignature ||
	term instanceof lilyParser.LilyTerms.KeySignature ||
	term instanceof lilyParser.LilyTerms.Partial;

/**
 * Push a staff- or group-level `\time` / `\key` / `\partial` down into every voice
 * music block it governs.
 *
 * lotus interprets each `\new Voice` body as its own track, and a track's
 * TrackContext only sees the terms inside that body. A declaration written as a
 * sibling of the voices —
 *
 *     \new Staff = "upper" << \key df \major \time 9/8 \new Voice { … } … >>
 *
 * — therefore never reaches them, so every track keeps the default 4/4 measure
 * span. On a 9/8 score that splits the music into 4/4 bars: Clair de Lune came
 * out as 81 measures instead of 72, with notes drifting across barlines and no
 * key or time signature anywhere in the output.
 *
 * Declarations accumulate down the tree (a `\time` on a PianoStaff reaches the
 * voices of each staff inside it) and are prepended, so a voice's own leading
 * `\time` still wins. Each voice gets its own clone: lotus stamps `_measure` and
 * `_tick` onto the terms it executes, so a shared term would carry one track's
 * state into the next.
 */
const hoistGroupDeclarations = (root: any): void => {
	const T = lilyParser.LilyTerms;

	const descend = (term: any, inherited: any[]): void => {
		if (!term || typeof term !== 'object') return;

		if (term instanceof T.MusicBlock) {
			if (inherited.length > 0)
				term.body = [...inherited.map(d => d.clone()), ...term.body];
			// A nested `\new Voice` cannot appear inside a music block we just seeded,
			// and seeding twice would restate the same declarations.
			return;
		}

		// A simultaneous list (or a \score block body) may declare for its siblings.
		const siblings: any[] | undefined =
			term instanceof T.SimultaneousList ? term.list :
			(term instanceof T.Block && term.head === '\\score') ? term.body :
			undefined;
		if (siblings) {
			const own = siblings.filter(isGroupDeclaration);
			const next = own.length > 0 ? [...inherited, ...own] : inherited;
			for (const item of siblings)
				if (!isGroupDeclaration(item)) descend(item, next);
			return;
		}

		if (term instanceof T.ContextedMusic) {
			descend(term.body, inherited);
			return;
		}

		for (const key of ['body', 'list', 'sections', 'music', 'value']) {
			const value = term[key];
			if (Array.isArray(value)) value.forEach(item => descend(item, inherited));
			else if (value && typeof value === 'object') descend(value, inherited);
		}
	};

	descend(root, []);
};


// The onset tick (absolute, from the lotus term) of a note/rest/tuplet event,
// as recorded in `eventTick` during decoding. A tuplet/times takes the tick of
// its first inner note or rest. Returns undefined when nothing carries one.
const onsetTickOf = (ev: any, eventTick: WeakMap<object, number>): number | undefined => {
	if (ev.type === 'note' || ev.type === 'rest' || ev.type === 'tremolo')
		return eventTick.get(ev);
	if (ev.type === 'tuplet' || ev.type === 'times') {
		for (const inner of ev.events || []) {
			const t = onsetTickOf(inner, eventTick);
			if (t !== undefined) return t;
		}
	}
	return undefined;
};


// Length of a decoded event in lotus ticks (a whole note = 1920). Honors dots and
// a duration multiplier (Duration.tuplet on a note), and sums a tuplet/times block
// scaled by its ratio. Used only to find where one event ends when splitting a
// flattened `<< … >>`.
const EVENT_WHOLE_TICKS = 1920;
const eventDurationTicks = (ev: any): number => {
	if (ev.type === 'note' || ev.type === 'rest') {
		if (ev.type === 'note' && ev.grace) return 0;	// grace notes take no measure time
		const d = ev.duration;
		if (!d || !d.division) return 0;
		let t = EVENT_WHOLE_TICKS / d.division;
		if (d.dots) t *= 2 - Math.pow(2, -d.dots);
		if (d.tuplet) t *= d.tuplet.numerator / d.tuplet.denominator;
		return t;
	}
	if (ev.type === 'tuplet' || ev.type === 'times') {
		const r = ev.ratio || { numerator: 1, denominator: 1 };
		let sum = 0;
		for (const inner of ev.events || []) sum += eventDurationTicks(inner);
		return sum * r.numerator / r.denominator;
	}
	return 0;
};


/**
 * Split a voice's event stream into the parallel branches of a `<< … >>` that
 * lotus flattened into one sequence.
 *
 * lotus runs each branch of a `<< A B >>` inside a single Voice as a clone that
 * restarts at the branch's start tick, then merges. Its listener fires on every
 * branch's notes in document order, so the decoder appends B right after A and
 * the two stop overlapping. Within one measure a branch restart is the only place
 * a note begins BEFORE the previous note ended (an ordinary voice is sequential —
 * each note begins exactly where the last one ended), so that is the cut. Each
 * branch becomes its own voice on the same staff, which is how the passage is
 * notated (and how a `\\`-split lilylet voice reads).
 *
 * Leading context / markup / grace events attach to the next timed event's
 * branch; a stream with no restart is returned unchanged.
 */
const splitParallelBranches = (events: Event[], eventTick: WeakMap<object, number>): Event[][] => {
	const isTimed = (e: any): boolean =>
		(e.type === 'note' && !e.grace) || e.type === 'rest' ||
		e.type === 'tuplet' || e.type === 'times' || e.type === 'tremolo';

	const branches: Event[][] = [];
	let current: Event[] = [];
	let pending: Event[] = [];	// leading context / grace / markup for the next timed event
	let lastEnd = -Infinity;
	let sawBackward = false;

	for (const ev of events) {
		if (!isTimed(ev)) { pending.push(ev); continue; }
		const tick = onsetTickOf(ev, eventTick);
		if (tick !== undefined && tick < lastEnd) {
			branches.push(current);
			current = [];
			lastEnd = -Infinity;
			sawBackward = true;
		}
		current.push(...pending, ev);
		pending = [];
		if (tick !== undefined) lastEnd = tick + eventDurationTicks(ev);
	}
	current.push(...pending);
	branches.push(current);

	return sawBackward ? branches : [events];
};


// Parse a LilyPond document to measures
const parseLilyDocument = (lilyDocument: lilyParser.LilyDocument): ParsedMeasure[] => {
	const measureMap = new Map<number, ParsedMeasure>();
	const staffNames: string[] = [];

	// Onset tick (absolute, from the lotus term) of each note/rest event we emit.
	// Used only to split a flattened `<< … >>` back into parallel voices — see
	// splitParallelBranches. A WeakMap keeps the tick off the event object, so it
	// never leaks into the decoded document.
	const eventTick = new WeakMap<object, number>();

	// Must run before interpret(), which is what builds the tracks and splits measures.
	hoistGroupDeclarations((lilyDocument as any).root);

	const interpreter = lilyDocument.interpret();

	// Pre-compute partIndex for each track using staff-number-sequence heuristic.
	// When staff numbers reset (decrease), a new part starts — this handles multi-PianoStaff
	// scores where both pianos reuse the same staff names ("1" and "2").
	// Scores that embed partIndex in the staff name ("1_1", "1_2", "2_1") are handled
	// by parseStaffName; this heuristic only kicks in for plain numeric names.
	let _seqPart = 1;
	let _seqMaxStaff = 0;
	const _trackPartIndices: number[] = interpreter.layoutMusic.musicTracks.map((track: any) => {
		const staffName: string | undefined = track.contextDict?.Staff;
		if (staffName && /^\d+_\d+$/.test(staffName)) {
			// Staff name encodes partIndex explicitly — don't apply heuristic
			return parseInt(staffName.split('_')[0], 10);
		}
		// PianoStaff is present (even as empty string "") when inside a grand-staff group;
		// undefined means standalone instrument → different part from grand-staff tracks.
		const hasPianoStaff = (track.contextDict?.PianoStaff !== undefined);
		const staffNum = parseInt(staffName || '1', 10) || 1;

		if (hasPianoStaff) {
			// Grand-staff: new part if transitioning from standalone or staff resets
			if (_seqMaxStaff > 0 && staffNum < _seqMaxStaff) {
				_seqPart++;
				_seqMaxStaff = 0;
			} else if (_seqMaxStaff === -1) {
				// Transitioning from a standalone group
				_seqPart++;
				_seqMaxStaff = 0;
			}
			_seqMaxStaff = Math.max(_seqMaxStaff, staffNum);
		} else {
			// Standalone: mark with -1 so next grand-staff group increments
			_seqMaxStaff = -1;
		}
		return _seqPart;
	});

	// Staff names in track order. A `\change Staff = "lower"` may name a staff whose
	// own track has not been visited yet, so the whole table has to exist before any
	// track is walked. Each track appends its own name anyway (appendStaff below), so
	// this only makes the same list available earlier.
	for (const track of interpreter.layoutMusic.musicTracks) {
		const name: string | undefined = (track as any).contextDict?.Staff;
		if (name && !staffNames.includes(name)) staffNames.push(name);
	}

	/**
	 * Resolve a `\change Staff = "..."` target to a lilylet staff number.
	 *
	 * Three spellings, matching parseStaffName below: a bare number ("2"), a
	 * part-qualified name ("1_2" = part 1, staff 2), and a declared staff name
	 * ("upper", "lower"), resolved by its position among the score's staves.
	 * A name belonging to no staff is left unresolved — guessing a number from it
	 * would move notes to a staff the writer never named.
	 */
	const resolveStaffTarget = (raw: string): number | undefined => {
		const qualified = raw.match(/^(\d+)_(\d+)$/);
		if (qualified) return parseInt(qualified[2], 10);
		if (/^\d+$/.test(raw)) return parseInt(raw, 10);
		const index = staffNames.indexOf(raw);
		return index >= 0 ? index + 1 : undefined;
	};

	interpreter.layoutMusic.musicTracks.forEach((track, vi) => {
		const appendStaff = (staffName: string): void => {
			if (!staffNames.includes(staffName)) {
				staffNames.push(staffName);
			}
		};
		// Parse staff name to extract partIndex and staff number
		// Format: "partIndex_staffIndex" (e.g., "1_1", "1_2", "2_1")
		// Falls back to positional ordering for non-numeric names (e.g., "upper"→1, "lower"→2)
		const parseStaffName = (name: string): { partIndex: number; staffNum: number } => {
			const match = name.match(/^(\d+)_(\d+)$/);
			if (match) {
				return { partIndex: parseInt(match[1], 10), staffNum: parseInt(match[2], 10) };
			}
			const num = parseInt(name, 10);
			if (!isNaN(num)) {
				return { partIndex: 1, staffNum: num };
			}
			// Non-numeric name: assign staffNum by order of first appearance in staffNames
			appendStaff(name);
			const idx = staffNames.indexOf(name);
			return { partIndex: 1, staffNum: idx + 1 };
		};

		// Use track.contextDict.Staff as the authoritative staff name (from Staff definition)
		// This won't be affected by \change Staff commands inside the track
		const initialStaffName = track.contextDict?.Staff;
		if (initialStaffName) {
			appendStaff(initialStaffName);
		}
		// Empty string staff name ("") means unnamed staff — treat as staff 1 within its part
		const parsedStaff = (initialStaffName != null && initialStaffName !== '')
			? parseStaffName(initialStaffName)
			: { partIndex: 1, staffNum: 1 };
		// Use these as fixed values for this track - don't update from context.staffName
		const trackStaff = parsedStaff.staffNum;
		// Use sequence-based partIndex (detects multi-PianoStaff via staff number reset)
		const trackPartIndex = _trackPartIndices[vi] ?? parsedStaff.partIndex;

		// Track emitted context events across measures for this voice
		let lastKey: number | undefined = undefined;  // Track value changes (key fifths)
		let lastTimeSig: string | undefined = undefined;  // Track value changes (as string for comparison)
		let lastClef: Clef | undefined = undefined;  // Track value changes
		// \transposition is a standing declaration: it applies to every clef emitted
		// after it, and lilylet folds the shift into the clef suffix.
		let transposeSemis = 0;
		let lastOttava: number | undefined = undefined;  // Track value changes
		let lastStemDirection: string | undefined = undefined;  // Track value changes
		let partialEmitted = false;  // Emit \partial context once per track

		const context = new lilyParser.TrackContext(undefined, {
			listener: (term: lilyParser.BaseTerm, context: lilyParser.TrackContext) => {
				const mi = term._measure;
				if (mi === undefined) return;

				if (!measureMap.has(mi)) {
					measureMap.set(mi, {
						key: null,
						timeSig: null,
						voices: [],
						partial: false,
					});
				}

				const measure = measureMap.get(mi)!;

				// Initialize voice for this track (use fixed staff/part from track definition)
				if (!measure.voices[vi]) {
					measure.voices[vi] = {
						staff: trackStaff,
						partIndex: trackPartIndex,
						events: [],
					};
				}
				const voice = measure.voices[vi];

				// Update key/time/partial from context on music events
				if (term instanceof lilyParser.MusicEvent ||
					term instanceof lilyParser.LilyTerms.StemDirection ||
					term instanceof lilyParser.LilyTerms.OctaveShift ||
					term instanceof lilyParser.LilyTerms.Change ||
					term instanceof lilyParser.LilyTerms.Partial) {

					if (context.key && measure.key === null) {
						measure.key = context.key.key;
					}
					if (context.time && measure.timeSig === null) {
						measure.timeSig = {
							numerator: context.time.value.numerator,
							denominator: context.time.value.denominator,
						};
					}
					if (context.partialDuration) {
						measure.partial = true;
					}
				}

				// Emit \partial context event when the Partial term fires (before partialDuration is cleared)
				if (term instanceof lilyParser.LilyTerms.Partial && context.partialDuration && !partialEmitted) {
					const mag = (context.partialDuration as any).magnitude;
					const WHOLE = 1920;
					let division = 1, dots = 0;
					for (const div of [1, 2, 4, 8, 16, 32, 64]) {
						const base = WHOLE / div;
						if (Math.abs(mag - base) < 1) { division = div; dots = 0; break; }
						if (Math.abs(mag - Math.round(base * 1.5)) < 1) { division = div; dots = 1; break; }
						if (Math.abs(mag - Math.round(base * 1.75)) < 1) { division = div; dots = 2; break; }
					}
					voice.events.push({ type: 'context', partial: { division, dots } });
					partialEmitted = true;
				}

				// Handle music events
				if (term instanceof lilyParser.MusicEvent) {
					// Staff is fixed per track (from track definition)
					voice.staff = trackStaff;

					// Handle key context change (emit when value changes)
					if (context.key && context.key.key !== lastKey) {
						const key = convertKeySignature(context.key);
						if (key) {
							voice.events.push({
								type: 'context',
								key,
							});
							lastKey = context.key.key;
						}
					}

					// Handle time signature context change (emit when value changes)
					if (context.time) {
						const timeSigStr = `${context.time.value.numerator}/${context.time.value.denominator}`;
						if (timeSigStr !== lastTimeSig) {
							voice.events.push({
								type: 'context',
								time: {
									numerator: context.time.value.numerator,
									denominator: context.time.value.denominator,
								},
							});
							lastTimeSig = timeSigStr;
						}
					}

					// Handle clef context change (emit when value changes)
					if (context.clef) {
						const clef = applyTransposition(resolveLilyPondClef(context.clef.clefName), transposeSemis);
						if (clef && clef !== lastClef) {
							voice.events.push({
								type: 'context',
								clef,
							});
							lastClef = clef;
						}
					}

					// Handle ottava (emit when value changes)
					if (context.octave != null) {
						const currentOttava = context.octave.value ?? 0;
						if (currentOttava !== lastOttava) {
							voice.events.push({
								type: 'context',
								ottava: currentOttava,
							});
							lastOttava = currentOttava;
						}
					}

					// Handle stem direction context change (emit when value changes)
					if (context.stemDirection && context.stemDirection !== lastStemDirection) {
						const stemDir = context.stemDirection === 'Up' ? StemDirection.up :
							context.stemDirection === 'Down' ? StemDirection.down : undefined;
						if (stemDir) {
							voice.events.push({
								type: 'context',
								stemDirection: stemDir,
							});
							lastStemDirection = context.stemDirection;
						}
					}

					// Process Chord (note or chord, or positioned rest if isRest)
					if (term instanceof lilyParser.LilyTerms.Chord) {
						const pitches: Pitch[] = [];

						for (const pitch of term.pitchesValue) {
							if (pitch instanceof lilyParser.LilyTerms.ChordElement) {
								pitches.push(convertPitch(
									pitch.phonetStep,
									pitch.alterValue || 0,
									pitch.absolutePitch.octave
								));
							}
						}

						if (pitches.length > 0) {
							// Check if this is a positioned rest (a\rest syntax)
							if (term.isRest) {
								const restEvent: RestEvent = {
									type: 'rest',
									duration: convertDuration(term.durationValue),
									pitch: pitches[0],  // Use first pitch for positioning
								};
								eventTick.set(restEvent, (term as any)._tick);
								voice.events.push(restEvent);
							} else {
								const { marks, harmonyText } = parsePostEvents(term.post_events);

								// Add beam marks
								if (term.beamOn) {
									marks.push({ markType: 'beam', start: true });
								} else if (term.beamOff) {
									marks.push({ markType: 'beam', start: false });
								}

								// Add tie
								if (term.isTying) {
									marks.push({ markType: 'tie', start: true });
								}

								const noteEvent: NoteEvent = {
									type: 'note',
									pitches,
									duration: convertDuration(term.durationValue),
									grace: context.inGrace || undefined,
								};

								if (marks.length > 0) {
									noteEvent.marks = marks;
								}

								eventTick.set(noteEvent, (term as any)._tick);
								voice.events.push(noteEvent);

								// Add harmony event if detected (chord symbol encoded as \bold markup)
								if (harmonyText) {
									const harmonyEvent: HarmonyEvent = {
										type: 'harmony',
										text: harmonyText,
									};
									voice.events.push(harmonyEvent);
								}
							}
						}
					}
					// Process Rest
					else if (term instanceof lilyParser.LilyTerms.Rest) {
						// Ignore spacer rests inside grace contexts (e.g. \acciaccatura s8,
						// \grace s4 — these are notation-only placeholders with no musical content)
						// and zero-length ones (`s8*0`, written only to hang a dynamic or a
						// hairpin end on an exact moment): lilylet has no zero duration, and
						// writing the multiplier off would make the rest consume real time.
						const zeroLength = durationMultiplier(term.durationValue)?.numerator === 0;
						if (!(term.isSpacer && context.inGrace) && !zeroLength) {
							const restEvent: RestEvent = {
								type: 'rest',
								duration: convertDuration(term.durationValue),
								fullMeasure: (term.name === 'R') || undefined,
								invisible: term.isSpacer || undefined,
							};

							eventTick.set(restEvent, (term as any)._tick);
							voice.events.push(restEvent);
						}
					}
				}
				// Handle standalone stem direction (emit when value changes)
				else if (term instanceof lilyParser.LilyTerms.StemDirection) {
					if (term.direction !== lastStemDirection) {
						const stemDir = term.direction === 'Up' ? StemDirection.up :
							term.direction === 'Down' ? StemDirection.down : undefined;
						if (stemDir) {
							voice.events.push({
								type: 'context',
								stemDirection: stemDir,
							});
							lastStemDirection = term.direction;
						}
					}
				}
				else if (term instanceof lilyParser.LilyTerms.Transposition) {
					const semis = transpositionSemitones(term);
					if (semis !== transposeSemis) {
						transposeSemis = semis;
						// A `\transposition` AFTER the clef still governs it, so re-emit the
						// clef with the shift folded in rather than let the already-emitted
						// plain clef stand. Order between the two is not fixed in the wild.
						if (lastClef) {
							const corrected = applyTransposition(clefBaseName(lastClef as string) as Clef, transposeSemis);
							if (corrected && corrected !== lastClef) {
								voice.events.push({ type: 'context', clef: corrected });
								lastClef = corrected;
							}
						}
					}
				}
				// Handle standalone clef (emit when value changes)
				else if (term instanceof lilyParser.LilyTerms.Clef) {
					const clef = applyTransposition(resolveLilyPondClef(term.clefName), transposeSemis);
					if (clef && clef !== lastClef) {
						voice.events.push({
							type: 'context',
							clef,
						});
						lastClef = clef;
					}
				}
				// Handle ottava shift
				else if (term instanceof lilyParser.LilyTerms.OctaveShift) {
					if (term.value !== lastOttava) {
						voice.events.push({
							type: 'context',
							ottava: term.value,
						});
						lastOttava = term.value;
					}
				}
				// Handle staff change (\change Staff = "N")
				// args[0] is Assignment { key: "Staff", value: { exp: '"N"' } }
				else if (term instanceof lilyParser.LilyTerms.Change) {
					const assignment = (term as any).args?.[0];
					if (assignment?.key === 'Staff') {
						// exp is like '"2"' — strip surrounding quotes, then resolve
						const exp: string = assignment?.value?.exp ?? '';
						const staffNum = resolveStaffTarget(exp.replace(/^"|"$/g, ''));
						if (staffNum !== undefined) {
							voice.events.push({ type: 'context', staff: staffNum } as any);
						}
					}
				}
				// Handle tempo
				else if (term instanceof lilyParser.LilyTerms.Tempo) {
					const tempo = convertTempo(term);
					if (tempo) {
						voice.events.push({
							type: 'context',
							tempo,
						});
					}
				}
				// Handle standalone markup command and barlines
				else {
					const termAny = term as any;
					if (termAny.proto === 'Command' && (termAny.cmd === '\\markup' || termAny.cmd === 'markup')) {
						// Check if this is a harmony (chord symbol) - marked with \bold
						const harmonyText = extractHarmonyFromMarkup(termAny.args);
						if (harmonyText) {
							const harmonyEvent: HarmonyEvent = {
								type: 'harmony',
								text: harmonyText,
							};
							voice.events.push(harmonyEvent);
						} else {
							const text = extractTextFromObject(termAny.args);
							if (text && !containsTempoWord(text)) {
								const markupEvent: MarkupEvent = {
									type: 'markup',
									content: text,
								};
								voice.events.push(markupEvent);
							}
						}
					}
					// Handle barline command - barlines belong to the previous measure
					else if (termAny.proto === 'Command' && termAny.cmd === 'bar') {
						const style = termAny.args?.[0]?.exp;
						if (style && mi > 0) {
							// Remove quotes from the style string
							const barStyle = style.replace(/^"|"$/g, '');
							// Add to previous measure's voice
							const prevMeasure = measureMap.get(mi - 1);
							if (prevMeasure && prevMeasure.voices[vi]) {
								prevMeasure.voices[vi].events.push({
									type: 'barline',
									style: barStyle,
								});
							}
						}
					}
					// Handle ChordSymbol (inline chord symbol: \chords "text")
					else if (termAny.proto === 'ChordSymbol') {
						// Extract text from LiteralString (e.g., { exp: '"C"' } -> "C")
						let text = termAny.text;
						if (typeof text === 'object' && text?.exp) {
							text = text.exp.replace(/^"|"$/g, '');
						} else if (typeof text === 'string') {
							text = text.replace(/^"|"$/g, '');
						}
						const harmonyEvent: HarmonyEvent = {
							type: 'harmony',
							text: text,
						};
						voice.events.push(harmonyEvent);
					}
					// Handle tuplet
					// Note: Lotus emits Chord events BEFORE the Tuplet term, so we need to
					// remove the already-added notes and wrap them in a TupletEvent
					else if (termAny.proto === 'Tuplet' || termAny.proto === 'Times') {
						const isTimes = termAny.proto === 'Times';
						const ratioStr = termAny.args?.[0];  // "3/2" for \tuplet, "2/3" for \times
						// \tuplet supports an optional base-duration arg: \tuplet 3/2 4 { notes }
						// making args = [ratio, baseDur?, body]. Use the last arg (= music block),
						// matching what lotus Tuplet.music getter does: this.args[this.args.length-1]
						const body = termAny.args?.[termAny.args.length - 1]?.body || [];

						if (ratioStr && body.length > 0) {
							const ratioMatch = ratioStr.match(/^(\d+)\/(\d+)$/);
							if (ratioMatch) {
								const [, num, denom] = ratioMatch;
								// \tuplet 3/2: divider = 3/2, lilylet ratio = 2/3 → swap
								// \times 2/3: factor = 2/3, lilylet ratio = 2/3 → no swap
								const ratio: Fraction = isTimes
									? { numerator: parseInt(num, 10), denominator: parseInt(denom, 10) }
									: { numerator: parseInt(denom, 10), denominator: parseInt(num, 10) };

								// Count sounding (non-grace) notes/rests in the tuplet body,
								// recursing into AfterGrace.body (main note) but not AfterGrace.grace.
								// Grace / Acciaccatura / Appoggiatura blocks count as 0.
								const countSounding = (items: any[]): number => {
									let n = 0;
									for (const item of items) {
										if (!item) continue;
										switch (item.proto) {
											case 'Chord': case 'Rest': n++; break;
											case 'AfterGrace': {
												// args[0] = main note, args[1] = after-grace notes (0-dur, skip)
												const main = item.args?.[0];
												if (main?.proto === 'Chord' || main?.proto === 'Rest') n++;
												else if (main?.body) n += countSounding(main.body);
												break;
											}
											case 'Grace': case 'Acciaccatura': case 'Appoggiatura': break;
											default: if (item.body) n += countSounding(item.body); break;
										}
									}
									return n;
								};
								const noteCount = countSounding(body);

								const tupletEvents: (NoteEvent | RestEvent)[] = [];
								let removed = 0;
								// Pop notes/rests from voice.events, skipping context events.
								// Grace notes are moved inside the tuplet but do NOT consume a
								// sounding-note slot (they have 0 duration in the time signature).
								while (removed < noteCount && voice.events.length > 0) {
									const lastEvent = voice.events[voice.events.length - 1];
									if (lastEvent.type === 'note' || lastEvent.type === 'rest') {
										tupletEvents.unshift(voice.events.pop()! as NoteEvent | RestEvent);
										if (!(lastEvent as NoteEvent).grace) removed++;
									} else if (lastEvent.type === 'context' || lastEvent.type === 'pitchReset') {
										// Context event between tuplet notes — move it inside tuplet too
										tupletEvents.unshift(voice.events.pop()! as any);
									} else {
										break;
									}
								}

								if (tupletEvents.length > 0) {
									voice.events.push(isTimes
										? { type: 'times', ratio, events: tupletEvents } as any
										: { type: 'tuplet', ratio, events: tupletEvents } as TupletEvent
									);
								}
							}
						}
					}
					// Handle repeat tremolo. The body's notes were already added to the voice as
					// ordinary note events (with their chords, dots and post-events), so take
					// them back off the voice and rebuild them as a tremolo — re-reading the raw
					// terms kept only each member's first pitch and dropped dots and marks.
					else if (termAny.proto === 'Repeat' && termAny.args?.[0] === 'tremolo') {
						const count = parseInt(termAny.args?.[1], 10);
						const body = termAny.args?.[2]?.body;
						const memberCount = Array.isArray(body) ? body.length : 1;	// `\repeat tremolo 8 c16` has no braces

						const tail = voice.events.slice(-memberCount);
						if (!isNaN(count) && (memberCount === 1 || memberCount === 2)
							&& tail.length === memberCount && tail.every(e => e.type === 'note')) {
							voice.events.splice(voice.events.length - memberCount, memberCount);
							const [a, b] = tail as NoteEvent[];
							if (memberCount === 2) {
								const tremoloEvent: TremoloEvent = {
									type: 'tremolo',
									pitchA: a.pitches,
									pitchB: b.pitches,
									count,
									division: a.duration.division,
									...(a.duration.dots ? { dots: a.duration.dots } : {}),
									...(a.marks?.length ? { marksA: a.marks } : {}),
									...(b.marks?.length ? { marksB: b.marks } : {}),
								};
								voice.events.push(tremoloEvent);
							} else {
								// Single-note tremolo: one note lasting `count` members, with strokes
								// of the member value (`\repeat tremolo 8 c16` = `c2:16`).
								const total = durationFromWhole(count * durationWhole(a.duration));
								voice.events.push(total
									? { ...a, duration: total, tremolo: a.duration.division }
									: a);
							}
						}
					}
				}
			},
		});

		context.execute(track.music);

		// Post-process: carry staff state across measure boundaries for this voice.
		// If measure N ends on staff 2 (via \change Staff), measure N+1 must begin
		// with context { staff: 2 } so notes at the start of that measure serialize
		// on the correct staff.
		{
			const measureIndices = Array.from(measureMap.keys()).sort((a, b) => a - b);
			let carryStaff = trackStaff;
			for (const mi of measureIndices) {
				const voice = measureMap.get(mi)?.voices[vi];
				if (!voice) continue;

				// Prepend carry-over event if previous measure ended on a different staff,
				// but skip if the voice's first explicit staff event already resets to
				// trackStaff — the carry-over would be immediately cancelled (no-op).
				if (carryStaff !== trackStaff) {
					// Suppress carry-over if the first staff event resets to trackStaff
					// AND no musical events (notes/rests/etc.) precede it — meaning the
					// carry-over would be immediately cancelled with no effect.
					const firstStaffCtxIdx = voice.events.findIndex(
						e => e.type === 'context' && (e as any).staff != null
					);
					const musicalTypes = new Set(['note', 'rest', 'tuplet', 'times', 'tremolo']);
					const hasMusicBeforeFirstStaff = firstStaffCtxIdx > 0 &&
						voice.events.slice(0, firstStaffCtxIdx).some(e => musicalTypes.has(e.type));
					const immediatelyCancelled = firstStaffCtxIdx >= 0 &&
						(voice.events[firstStaffCtxIdx] as any).staff === trackStaff &&
						!hasMusicBeforeFirstStaff;
					if (!immediatelyCancelled) {
						voice.events.unshift({ type: 'context', staff: carryStaff } as any);
					}
				}

				// Update carryStaff from this measure's events (including inside tuplets)
				const scanStaff = (events: any[]): void => {
					for (const e of events) {
						if (e.type === 'context' && (e as any).staff) {
							carryStaff = (e as any).staff;
						} else if ((e.type === 'tuplet' || e.type === 'times') && e.events) {
							scanStaff(e.events);
						}
					}
				};
				scanStaff(voice.events);
			}
		}
	});

	// Filter out empty voices and convert to array, sorted by measure number.
	// A voice that flattened a `<< … >>` is split into one voice per branch
	// (same staff), which is how the passage is notated.
	const measures = Array.from(measureMap.entries())
		.sort(([a], [b]) => a - b)
		.map(([, measure]) => measure);
	for (const measure of measures) {
		const expanded: ParsedVoice[] = [];
		for (const voice of measure.voices) {
			if (!voice) continue;
			const branches = splitParallelBranches(voice.events, eventTick);
			if (branches.length <= 1) {
				expanded.push(voice);
			} else {
				for (const events of branches)
					expanded.push({ staff: voice.staff, partIndex: voice.partIndex, events });
			}
		}
		measure.voices = expanded;
	}

	return measures;
};


// Check if a voice has real music content (not just spacer rests and context changes)
const hasRealContent = (events: Event[]): boolean => {
	return events.some(e => {
		if (e.type === 'note') return true;
		if (e.type === 'rest' && !(e as RestEvent).invisible) return true;
		if (e.type === 'tuplet') return true;
		if (e.type === 'times') return true;
		if (e.type === 'tremolo') return true;
		return false;
	});
};


// Remove quotes from string literal
const unquoteString = (str: string): string => {
	if (str.startsWith('"') && str.endsWith('"')) {
		return str.slice(1, -1);
	}
	return str;
};


// Extract text from lotus parser objects recursively
const extractTextFromObject = (obj: any): string | undefined => {
	if (!obj) return undefined;

	// Simple string
	if (typeof obj === 'string') {
		return obj;
	}

	// Array - concatenate all text
	if (Array.isArray(obj)) {
		const texts: string[] = [];
		for (const item of obj) {
			const text = extractTextFromObject(item);
			if (text) texts.push(text);
		}
		return texts.join(' ').trim() || undefined;
	}

	// Object with proto property (lotus parser objects)
	if (obj && typeof obj === 'object' && obj.proto) {
		switch (obj.proto) {
			case 'LiteralString':
				// exp contains quoted string like '"Hello"'
				if (obj.exp) {
					return unquoteString(obj.exp);
				}
				break;

			case 'MarkupCommand':
			case 'Command':
				// Recursively extract from args
				if (obj.args) {
					return extractTextFromObject(obj.args);
				}
				break;

			case 'InlineBlock':
				// Extract from body, skip primitive commands
				if (obj.body) {
					const texts: string[] = [];
					for (const item of obj.body) {
						if (item.proto !== 'Primitive') {
							const text = extractTextFromObject(item);
							if (text) texts.push(text);
						}
					}
					return texts.join(' ').trim() || undefined;
				}
				break;

			case 'String':
				if (obj.value) {
					return obj.value;
				}
				break;
		}
	}

	// Fallback: try value property
	if (obj.value !== undefined) {
		return extractTextFromObject(obj.value);
	}

	return undefined;
};


// Check if markup contains \bold command (indicates harmony/chord symbol)
// Returns the text if it's a harmony, undefined otherwise
const extractHarmonyFromMarkup = (obj: any): string | undefined => {
	if (!obj) return undefined;

	// Check array of args
	if (Array.isArray(obj)) {
		for (const item of obj) {
			const result = extractHarmonyFromMarkup(item);
			if (result !== undefined) return result;
		}
		return undefined;
	}

	if (obj && typeof obj === 'object') {
		// Check if this is a \bold command (can be Command or MarkupCommand)
		if ((obj.proto === 'Command' || obj.proto === 'MarkupCommand') &&
			(obj.cmd === 'bold' || obj.cmd === '\\bold')) {
			// Extract the text from args
			return extractTextFromObject(obj.args);
		}

		// Recursively search InlineBlock body
		if (obj.proto === 'InlineBlock' && obj.body) {
			return extractHarmonyFromMarkup(obj.body);
		}

		// Recursively search args
		if (obj.args) {
			return extractHarmonyFromMarkup(obj.args);
		}
	}

	return undefined;
};


// Extract string value from header field
const extractStringValue = (value: any): string | undefined => {
	const text = extractTextFromObject(value);
	return text ? text.trim() : undefined;
};


// Extract metadata from LilyDocument
const extractMetadata = (lilyDocument: lilyParser.LilyDocument): Metadata | undefined => {
	try {
		const attrs = lilyDocument.globalAttributesReadOnly();

		const metadata: Metadata = {};

		// Extract each field, handling markup structures
		if (attrs.title) {
			metadata.title = extractStringValue(attrs.title);
		}
		if (attrs.subtitle) {
			metadata.subtitle = extractStringValue(attrs.subtitle);
		}
		if (attrs.composer) {
			metadata.composer = extractStringValue(attrs.composer);
		}
		if (attrs.arranger) {
			metadata.arranger = extractStringValue(attrs.arranger);
		}
		if (attrs.poet) {
			metadata.lyricist = extractStringValue(attrs.poet);
		}
		if (attrs.opus) {
			metadata.opus = extractStringValue(attrs.opus);
		}
		if (attrs.instrument) {
			metadata.instrument = extractStringValue(attrs.instrument);
		}

		// Return undefined if no metadata fields were populated
		if (Object.keys(metadata).length === 0) {
			return undefined;
		}

		return metadata;
	} catch (e) {
		// If metadata extraction fails, continue without it
		return undefined;
	}
};


// Dedupe consecutive context events in merged voice
// This is needed because multiple tracks merged into one voice may have redundant context events
const dedupeContextEvents = (events: Event[]): Event[] => {
	const result: Event[] = [];
	let lastStemDirection: string | undefined;
	let lastClef: string | undefined;

	for (const e of events) {
		if (e.type === 'context') {
			const ctx = e as ContextChange;

			// Dedupe stemDirection
			if ('stemDirection' in ctx) {
				if (ctx.stemDirection === lastStemDirection) continue;
				lastStemDirection = ctx.stemDirection;
			}

			// Dedupe clef
			if ('clef' in ctx) {
				if (ctx.clef === lastClef) continue;
				lastClef = ctx.clef;
			}
		}
		result.push(e);
	}
	return result;
};


// Convert parsed measures to LilyletDoc
const parsedMeasuresToDoc = (parsedMeasures: ParsedMeasure[], metadata?: Metadata): LilyletDoc => {
	const measures: Measure[] = parsedMeasures.map(pm => {
		// Filter out voices that only contain spacer rests and context changes
		const filteredVoices = pm.voices.filter(v => hasRealContent(v.events));

		// Group voices by partIndex, then collect voice arrays per staff
		const partMap = new Map<number, Map<number, Event[][]>>();
		for (const v of filteredVoices) {
			const pi = v.partIndex || 1;
			if (!partMap.has(pi)) {
				partMap.set(pi, new Map());
			}
			const staffMap = partMap.get(pi)!;

			// Preserve each voice as a separate array
			if (!staffMap.has(v.staff)) {
				staffMap.set(v.staff, []);
			}
			staffMap.get(v.staff)!.push(v.events);
		}

		// Convert to parts array (sorted by part index, then by staff)
		// Apply deduplication to each voice's events
		const partIndices = Array.from(partMap.keys()).sort((a, b) => a - b);
		const parts = partIndices.map(pi => {
			const staffMap = partMap.get(pi)!;
			const staffNums = Array.from(staffMap.keys()).sort((a, b) => a - b);
			return {
				voices: staffNums.flatMap(staff =>
					staffMap.get(staff)!.map(events => ({
						staff,
						events: dedupeContextEvents(events),
					}))
				),
			};
		});

		// Fallback to single empty part if no voices
		const measure: Measure = {
			parts: parts.length > 0 ? parts : [{ voices: [] }],
		};

		if (pm.key !== null) {
			measure.key = convertKeySignature(pm.key);
		}
		if (pm.timeSig) {
			measure.timeSig = pm.timeSig;
		}
		if (pm.partial) {
			measure.partial = true;
		}

		return measure;
	})
	// Filter out empty measures (no voices in any part)
	.filter(m => m.parts.some(p => p.voices.length > 0));

	const doc: LilyletDoc = { measures };
	if (metadata) {
		doc.metadata = metadata;
	}
	return doc;
};


/**
 * Decode a LilyPond string to LilyletDoc (synchronous, browser-compatible)
 */
const decode = (lilypondSource: string): LilyletDoc => {
	const rawData = lilypondParser.parse(lilypondSource);
	const lilyDocument = new lilyParser.LilyDocument(rawData);
	const parsedMeasures = parseLilyDocument(lilyDocument);
	const metadata = extractMetadata(lilyDocument);
	return parsedMeasuresToDoc(parsedMeasures, metadata);
};


/**
 * Decode from pre-parsed LilyDocument (synchronous, for when you already have parsed data)
 */
const decodeFromDocument = (lilyDocument: lilyParser.LilyDocument): LilyletDoc => {
	const parsedMeasures = parseLilyDocument(lilyDocument);
	const metadata = extractMetadata(lilyDocument);
	return parsedMeasuresToDoc(parsedMeasures, metadata);
};


export {
	decode,
	decodeFromDocument,
	parseLilyDocument,
};
