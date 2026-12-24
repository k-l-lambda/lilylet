
import {
	LilyletDoc,
	Measure,
	Voice,
	NoteEvent,
	RestEvent,
	ContextChange,
	TupletEvent,
	TimesEvent,
	TremoloEvent,
	BarlineEvent,
	HarmonyEvent,
	MarkupEvent,
	DynamicEvent,
	Pitch,
	Clef,
	Accidental,
	OrnamentType,
	StemDirection,
	Mark,
	Beam,
	HairpinType,
	PedalType,
	NavigationMarkType,
	Tempo,
	Event,
	InstrumentName,
	Metadata,
	LyricLane,
	LyricSyllable,
	DYNAMIC_NAMES,
} from "./types";
import { parseStaffLayout, StaffGroup, StaffGroupType } from "./staffLayout";
import { gmProgramOf, isPercussionInstrument, percussionDrumNoteOf, PERCUSSION_CHANNEL } from "./gmInstruments";
import { parseMeasureLayout, expandMeasureLayout, decomposeToSegments } from "./measureLayout";
import { clefBaseName, clefSuffixTransposition } from "./clefTransposition";
import { tremoloWrittenDuration, tremoloStrokes, tremoloTotalWhole, quarterBpm } from "./tremolo";
import { computeVelocities } from "./velocity";


// MEI key signatures: positive = sharps, negative = flats
const KEY_SIGS: Record<number, string> = {
	0: "0",
	1: "1s",
	2: "2s",
	3: "3s",
	4: "4s",
	5: "5s",
	6: "6s",
	7: "7s",
	[-1]: "1f",
	[-2]: "2f",
	[-3]: "3f",
	[-4]: "4f",
	[-5]: "5f",
	[-6]: "6f",
	[-7]: "7f",
};


// Key signature to fifths number
const keyToFifths = (key?: { pitch: string; accidental?: Accidental; mode: string }): number => {
	if (!key) return 0;

	// Major keys
	const majorKeys: Record<string, number> = {
		'c': 0, 'd': 2, 'e': 4, 'f': -1, 'g': 1, 'a': 3, 'b': 5,
	};

	let fifths = majorKeys[key.pitch] || 0;

	if (key.accidental === Accidental.sharp) fifths += 7;
	else if (key.accidental === Accidental.flat) fifths -= 7;

	if (key.mode === 'minor') fifths -= 3;

	// Clamp to valid range [-7, 7] since standard notation doesn't support more than 7 sharps/flats
	return Math.max(-7, Math.min(7, fifths));
};


const CLEF_SHAPES: Record<string, { shape: string; line?: number }> = {
	treble: { shape: "G", line: 2 },
	bass: { shape: "F", line: 4 },
	alto: { shape: "C", line: 3 },
	tenor: { shape: "C", line: 4 },
	// The rest of LilyPond's clef table (scm/parser-clef.scm).
	soprano: { shape: "C", line: 1 },
	mezzosoprano: { shape: "C", line: 2 },
	baritone: { shape: "C", line: 5 },
	varbaritone: { shape: "F", line: 3 },
	// A percussion clef sits like an alto clef: LilyPond puts its centre on the
	// middle line (scm/parser-clef.scm gives position 0 = middle C there). Verovio's
	// bare `clef.shape="perc"` would instead place pitches as under a treble clef,
	// so the line must be stated explicitly.
	percussion: { shape: "perc", line: 3 },
	// Also support uppercase letter clef names
	G: { shape: "G", line: 2 },
	F: { shape: "F", line: 4 },
	C: { shape: "C", line: 3 },
};


// Semitone offsets of the major/perfect intervals within one diatonic octave,
// indexed by diatonic step (0 = unison, 1 = 2nd, … 6 = 7th).


// Convert a LilyPond clef interval-number suffix into an MEI written→sounding
// transposition. The number N is a diatonic interval number (2 = 2nd, 3 = 3rd,
// 5 = 5th, 8 = octave, 15 = two octaves); "_" lowers the sounding pitch, "^"
// raises it. Returns { diat, semi } where diat is the diatonic step shift
// (N - 1, signed) and semi is the corresponding chromatic shift in semitones,
// extended octave-wise for compound intervals.


// MEI clef.dis values by octave count: the small 8 / 15 / 22 drawn on the clef.
const CLEF_DIS: Record<number, string> = { 1: "8", 2: "15", 3: "22" };

interface ResolvedClef {
	shape: string;
	/** undefined for a shape that carries no line, i.e. the percussion clef. */
	line?: number;
	/** Octave-displacement glyph (clef.dis / clef.dis.place), whole-octave suffixes only. */
	dis?: { dis: string; place: 'above' | 'below'; octaves: number };
	/** Written→sounding transposition, for suffixes clef.dis cannot express. */
	trans?: { diat: number; semi: number };
}

// Resolve a clef string into MEI shape/line plus the shift its suffix declares —
// see clefTransposition.ts for the suffix grammar ("treble_8" octave down,
// "treble_5" fifth down, "treble_m3" minor third down).
//
// The two shapes of shift are encoded differently, because Verovio reads them
// differently:
//   - A WHOLE-OCTAVE suffix (_8, ^8, _15, _22) is an octave clef. It becomes
//     clef.dis / clef.dis.place, which draws the small 8/15/22 AND makes Verovio
//     read every @oct on the staff relative to the displaced clef. So the octave is
//     folded into each note's @oct (see clefOctaveShift / encodePitch), and no
//     trans.* is emitted — trans.semi on top would transpose MIDI a second time.
//   - Any other interval (_5, ^3, _m3) has no clef.dis form, so it stays as
//     att.transposition (trans.diat / trans.semi) on <staffDef>: notes keep their
//     written @oct and only the sounding pitch moves. A minor interval is why both
//     fields are needed: a minor third is {diat:-2, semi:-3}.
const warnedClefs = new Set<string>();
const resolveClef = (clefStr: string): ResolvedClef => {
	const base = clefBaseName(clefStr);
	if (!CLEF_SHAPES[base] && !warnedClefs.has(base)) {
		// The grammar accepts any \clef string; an unknown one is drawn as treble.
		warnedClefs.add(base);
		console.warn(`[lilylet] unknown clef "${base}", encoded as treble`);
	}
	const clefInfo = CLEF_SHAPES[base] || CLEF_SHAPES.treble;
	const trans = clefSuffixTransposition(clefStr);
	if (trans && trans.semi % 12 === 0 && trans.diat === 7 * (trans.semi / 12)) {
		const octaves = trans.semi / 12;
		const dis = CLEF_DIS[Math.abs(octaves)];
		if (dis) return { shape: clefInfo.shape, line: clefInfo.line, dis: { dis, place: octaves > 0 ? 'above' : 'below', octaves } };
	}
	return {
		shape: clefInfo.shape,
		line: clefInfo.line,
		...(trans ? { trans } : {}),
	};
};

// Octaves an octave clef folds into each note's @oct: -1 for "treble_8", +1 for
// "treble^8", 0 for a plain or non-octave clef (those keep written @oct).
const clefOctaveShift = (clefStr: string | undefined): number =>
	clefStr ? resolveClef(clefStr).dis?.octaves ?? 0 : 0;

// Verovio lays a staff's lines out from the BOTTOM line upwards, while LilyPond
// keeps the middle line in place when the count shrinks (`StaffSymbol.line-count`),
// so the clef line shifts by half the difference. Measured against verovio 6.2:
// a 1-line percussion staff needs line 1 for c' on the line, a 3-line treble staff
// line 1 for b' on the middle line — i.e. base line + (lines − 5) / 2.
// Even counts are not supported (LilyPond's middle line would fall in a space,
// which no clef line expresses); the offset then rounds down.
const clefLineOffset = (lines: number): number => Math.floor((lines - 5) / 2);

// Attributes for a standalone <clef> element (mid-measure clef change).
// A mid-measure <clef> cannot carry att.transposition (that is a staff-level
// property Verovio only reads from <staffDef>); a sounding-pitch transposition
// change is mirrored by a between-measure <scoreDef>/<staffDef trans.*> emitted in
// the measure loop. An octave clef's glyph IS a clef property, so dis/dis.place
// is emitted here alongside shape/line.
const clefElementAttrs = (clefStr: string, staffLines: number = 5): string => {
	const c = resolveClef(clefStr);
	let attrs = c.line === undefined ? `shape="${c.shape}"` : `shape="${c.shape}" line="${c.line + clefLineOffset(staffLines)}"`;
	if (c.dis) attrs += ` dis="${c.dis.dis}" dis.place="${c.dis.place}"`;
	return attrs;
};

// The written→sounding transposition a clef declares, as {diat, semi}; {0,0}
// when the clef declares none — including an octave clef, whose shift lives in
// @oct instead (see resolveClef). Used to detect mid-piece transposition changes
// and to emit the resetting <staffDef> when a transposing clef is replaced by a
// plain one (Verovio retains a prior trans.* until an explicit 0/0 overrides it).
const clefTransOf = (clefStr: string): { diat: number; semi: number } => {
	const c = resolveClef(clefStr);
	return c.trans || { diat: 0, semi: 0 };
};

// Attributes for a <staffDef> clef (clef.* namespace): clef.dis / clef.dis.place
// for an octave clef, att.transposition (trans.diat / trans.semi) for any other
// declared transposition.
const staffDefClefAttrs = (clefStr: string, staffLines: number = 5): string => {
	const c = resolveClef(clefStr);
	let attrs = c.line === undefined
		? `clef.shape="${c.shape}"`
		: `clef.shape="${c.shape}" clef.line="${c.line + clefLineOffset(staffLines)}"`;
	if (c.dis) attrs += ` clef.dis="${c.dis.dis}" clef.dis.place="${c.dis.place}"`;
	if (c.trans) attrs += ` trans.diat="${c.trans.diat}" trans.semi="${c.trans.semi}"`;
	return attrs;
};



// Lilylet duration division to MEI dur
// division: 1=whole, 2=half, 4=quarter, 8=eighth, etc.
const DURATIONS: Record<number, string> = {
	0.5: "breve",	// breve (double whole note), LilyPond \breve
	1: "1",      // whole
	2: "2",      // half
	4: "4",      // quarter
	8: "8",      // eighth
	16: "16",
	32: "32",
	64: "64",
	128: "128",
};


// ── Timing ──────────────────────────────────────────────────────────────────
// One whole note = 1920 ticks at 480 per quarter, the same grid the parser's
// onsets use (see onsets.ts). Used to place staff-scoped context changes such as
// \ottava at the right onset in every voice.
const WHOLE_TICKS = 1920;
const durationTicks = (d: { division: number; dots?: number; tuplet?: { numerator: number; denominator: number } }): number => {
	let t = WHOLE_TICKS / d.division;
	let dot = t / 2;
	for (let i = 0; i < (d.dots || 0); i++) { t += dot; dot /= 2; }
	if (d.tuplet) t = (t * d.tuplet.numerator) / d.tuplet.denominator;
	return Math.round(t);
};
const eventTicks = (e: Event): number => {
	switch (e.type) {
		case 'note':
			return (e as NoteEvent).grace ? 0 : durationTicks((e as NoteEvent).duration);
		case 'rest':
			return durationTicks((e as RestEvent).duration);
		case 'tuplet':
		case 'times': {
			const te = e as TupletEvent;
			const inner = te.events.reduce((s, x) => s + eventTicks(x as Event), 0);
			return Math.round((inner * te.ratio.numerator) / te.ratio.denominator);
		}
		case 'tremolo':
			return Math.round(WHOLE_TICKS * tremoloTotalWhole(e as TremoloEvent));
		default:
			return 0;   // context / barline / markup / dynamic / harmony / pitchReset
	}
};

// Accidental mapping
const ACCIDENTALS: Record<string, string> = {
	natural: "n",
	sharp: "s",
	flat: "f",
	doubleSharp: "x",
	doubleFlat: "ff",
};


// MIDI velocity per note/tremolo event of the document being encoded (velocity.ts).
// Set once per encode(); encode() is synchronous, like the id counter state.
let noteVelocities: WeakMap<object, number> = new WeakMap();


// Articulation to MEI artic
const ARTIC_MAP: Record<string, string> = {
	staccato: "stacc",
	staccatissimo: "stacciss",
	tenuto: "ten",
	marcato: "marc",
	accent: "acc",
	portato: "stacc ten",  // Both staccato and tenuto (portato)
};


// Dynamic to MEI
const DYNAMIC_MAP: Record<string, string> = {
	ppp: "ppp",
	pp: "pp",
	p: "p",
	mp: "mp",
	mf: "mf",
	f: "f",
	ff: "ff",
	fff: "fff",
	sfz: "sfz",
	rfz: "rfz",
	fp: "fp",
	// <dynam> text is the name itself; Verovio draws it from SMuFL dynamic glyphs.
	...Object.fromEntries(DYNAMIC_NAMES.map((d) => [d, d])),
};


// ID generation state - uses session prefix to prevent collisions in concurrent encoding
let idCounter = 0;
let sessionPrefix = '';

const generateId = (prefix: string): string => {
	return `${prefix}-${sessionPrefix}${String(++idCounter).padStart(10, "0")}`;
};

const resetIdCounter = (): void => {
	idCounter = 0;
	// Generate a unique 4-char hex session prefix for this encode call
	sessionPrefix = Math.random().toString(16).substring(2, 6);
};


interface MEIEncoderOptions {
	indent?: string;
	xmlDeclaration?: boolean;
}


// Sharp and flat order for key signatures (circle of fifths)
const SHARP_ORDER = ['f', 'c', 'g', 'd', 'a', 'e', 'b'];
const FLAT_ORDER = ['b', 'e', 'a', 'd', 'g', 'c', 'f'];

// Get the accidentals implied by a key signature
// fifths > 0 = sharps, fifths < 0 = flats
const getKeyAccidentals = (fifths: number): Record<string, string> => {
	const result: Record<string, string> = {};
	if (fifths > 0) {
		// Sharps
		for (let i = 0; i < Math.min(fifths, 7); i++) {
			result[SHARP_ORDER[i]] = 's';  // sharp
		}
	} else if (fifths < 0) {
		// Flats
		for (let i = 0; i < Math.min(-fifths, 7); i++) {
			result[FLAT_ORDER[i]] = 'f';  // flat
		}
	}
	return result;
};

// Convert Pitch to MEI attributes, checking against key signature and in-measure accidentals
// ottavaShift: current ottava level (1 = 8va up, -1 = 8vb down, 2 = 15ma up, etc.)
// The written pitch should be adjusted by subtracting the ottava shift
// clefOctave: octaves an octave clef (treble_8 = -1) adds to the sounding pitch.
//   Lilylet pitch under such a clef is the WRITTEN pitch; MEI @oct under clef.dis is
//   read relative to the displaced clef, i.e. it is the sounding octave.
// measureAccidentals: tracks accidentals used earlier in the same measure (keyed by "pname-oct")
//   - mutated to record new accidentals; used to add cancellation naturals
const encodePitch = (pitch: Pitch, keyFifths: number = 0, ottavaShift: number = 0, measureAccidentals?: Map<string, string>, clefOctave: number = 0): { pname: string; oct: number; octGes?: number; accid?: string; accidGes?: string } => {
	// Lilylet octave: 0 = middle C octave (C4), positive = higher, negative = lower
	// When ottava is active, the source pitch is the sounding pitch, but we need to output the written pitch
	// For 8va up (ottavaShift=1), written pitch is one octave lower than sounding
	const soundingOct = 4 + pitch.octave + clefOctave;
	const oct = soundingOct - ottavaShift;
	const octGes = ottavaShift !== 0 ? soundingOct : undefined;

	// Get the accidental implied by the key signature for this note
	const keyAccidentals = getKeyAccidentals(keyFifths);
	const keyAccid = keyAccidentals[pitch.phonet];

	// Determine accid (written/displayed) and accid.ges (gestural/sounding)
	let accid: string | undefined;
	let accidGes: string | undefined;

	const pitchKey = `${pitch.phonet}-${oct}`;

	// Check what was previously established for this pitch in this measure
	const prevMeasureAccid = measureAccidentals?.get(pitchKey);

	if (pitch.accidental) {
		const noteAccid = ACCIDENTALS[pitch.accidental];
		if (pitch.courtesy) {
			// Courtesy accidental (!) - always display
			accid = noteAccid;
		} else if (prevMeasureAccid === noteAccid) {
			// Already shown earlier in this measure - do not draw it again
			// (LilyPond prints one flat for `bes a bes`).
		} else if (prevMeasureAccid !== undefined && noteAccid !== prevMeasureAccid) {
			// Something else sounded at this pitch earlier in the measure, so this
			// accidental has to be re-asserted even when the key already implies it
			// (`\key g \major f4 f4 f!4 fs4` — the last fs needs its sharp).
			accid = noteAccid;
		} else if (noteAccid !== keyAccid) {
			// Accidental differs from the key signature - display it.
			accid = noteAccid;
		}
		// Always set gestural accidental for MIDI generation. The gestural value set
		// spells a double sharp 'ss' — 'x' is a written-only value Verovio rejects.
		accidGes = noteAccid === 'x' ? 'ss' : noteAccid;
		// Record this accidental for in-measure tracking
		if (measureAccidentals) measureAccidentals.set(pitchKey, noteAccid);
	} else if (keyAccid) {
		// Note has no accidental but key implies one - output natural
		if (pitch.courtesy) {
			// Courtesy accidental (!) - always display
			accid = 'n';
		} else if (prevMeasureAccid === 'n') {
			// Already cancelled earlier in this measure - no need to show again
		} else {
			accid = 'n';
		}
		accidGes = 'n';
		if (measureAccidentals) measureAccidentals.set(pitchKey, 'n');
	} else if (pitch.courtesy) {
		// `a!` with nothing else to say: force the natural sign.
		accid = 'n';
		accidGes = 'n';
		if (measureAccidentals) measureAccidentals.set(pitchKey, 'n');
	} else if (pitch.courtesy && prevMeasureAccid && prevMeasureAccid !== 'n') {
		// Courtesy accidental after an in-measure accidental - force natural display
		accid = 'n';
		accidGes = 'n';
		if (measureAccidentals) measureAccidentals.set(pitchKey, 'n');
	} else if (measureAccidentals) {
		// No explicit accidental, no key accidental - check if earlier note in measure had one
		if (prevMeasureAccid && prevMeasureAccid !== 'n') {
			// Previous note had an accidental - add cancellation natural
			accid = 'n';
			measureAccidentals.set(pitchKey, 'n');
		}
	}

	return { pname: pitch.phonet, oct, octGes, accid, accidGes };
};


// Convert tremolo division to stem.mod value
const tremoloToStemMod = (division: number): string | undefined => {
	// 8 = 1slash (eighth note strokes), 16 = 2slash, 32 = 3slash, etc.
	const slashes = Math.log2(division) - 2;  // 8->1, 16->2, 32->3
	if (slashes >= 1 && slashes <= 6) {
		return `${slashes}slash`;
	}
	return undefined;
};

// Encode the lyric slots attached to one rhythmic event. Lanes are measure-local
// because the parser stores them on the Voice created for that measure.
interface LyricCursor {
	consume(): string;
	consumeRest(): void;
}

// MEI att.syl.log@wordpos: i (initial), m (medial), t (terminal), s (single — a
// whole one-syllable word). A syllable continues a word when its predecessor ends
// in a hyphen, and continues into the next when it ends in one itself.
// Not to be confused with @con, whose 'u' (underscore) marks an extender line.
const lyricWordPosition = (syllables: LyricSyllable[], index: number): 'i' | 'm' | 't' | 's' => {
	const syllable = syllables[index];
	const previous = index > 0 ? syllables[index - 1] : undefined;
	if (previous?.text && previous.hyphen) return syllable?.hyphen ? 'm' : 't';
	return syllable?.hyphen ? 'i' : 's';
};

const lyricSyllableXml = (lane: LyricLane, index: number, indent: string): string => {
	const syllable = lane.syllables[index];
	if (!syllable || syllable.skip || syllable.text === undefined) return '';
	const wordpos = lyricWordPosition(lane.syllables, index);
	const con = syllable.extend ? 'u' : syllable.hyphen ? 'd' : undefined;
	const attrs = ` wordpos="${wordpos}"${con ? ` con="${con}"` : ''}`;
	return `${indent}<syl${attrs}>${escapeXml(syllable.text)}</syl>\n`;
};

const makeLyricCursors = (lanes: LyricLane[] | undefined, indent: string): LyricCursor[] =>
	(lanes || []).map((lane) => {
		let index = 0;
		const consume = (): string => {
			const current = index++;
			const syllable = lane.syllables[current];
			if (!syllable || syllable.skip || syllable.text === undefined) return '';
			const verse = lane.verse || 1;
			return `${indent}<verse n="${verse}">\n${lyricSyllableXml(lane, current, indent + '    ')}${indent}</verse>\n`;
		};
		return { consume, consumeRest: () => { index++; } };
	});

const lyricXmlForEvent = (cursors: LyricCursor[], indent: string): string => {
	let xml = '';
	for (const cursor of cursors) xml += cursor.consume();
	return xml;
};

// Build note element
const buildNoteElement = (
	pitch: { pname: string; oct: number; octGes?: number; accid?: string; accidGes?: string },
	dur: string,
	dots: number,
	indent: string,
	inChord: boolean,
	options: {
		grace?: boolean;
		tie?: 'i' | 'm' | 't';
		stemDir?: string;
		staff?: number;
		layerStaff?: number;
		artics?: { type: string; placement?: 'above' | 'below' }[];
			tremolo?: number;
			lyricXml?: string;
		headShape?: 'x' | 'slash';
		staffOffset?: number;
		vel?: number;
		pnum?: number;
	} = {},
	noteId?: string
): string => {
	const id = noteId || generateId('note');
	let attrs = `xml:id="${id}" pname="${pitch.pname}" oct="${pitch.oct}"`;

	if (!inChord) {
		attrs += ` dur="${dur}"`;
	}
	if (pitch.accid) attrs += ` accid="${pitch.accid}"`;
	if (pitch.octGes !== undefined) attrs += ` oct.ges="${pitch.octGes}"`;
	if (pitch.accidGes) attrs += ` accid.ges="${pitch.accidGes}"`;
	if (!inChord && dots > 0) attrs += ` dots="${dots}"`;
	if (!inChord && options.grace) attrs += ` grace="unacc"`;
	// @tie is allowed on a note inside a <chord>: it is how a partial chord tie
	// (only some chord notes continuing) is expressed.
	if (options.tie) attrs += ` tie="${options.tie}"`;
	if (!inChord && options.stemDir) attrs += ` stem.dir="${options.stemDir}"`;
	if (!inChord && options.layerStaff && options.staff && options.staff !== options.layerStaff) {
		attrs += ` staff="${options.staff + (options.staffOffset || 0)}"`;
	}
	if (!inChord && options.tremolo) {
		const stemMod = tremoloToStemMod(options.tremolo);
		if (stemMod) attrs += ` stem.mod="${stemMod}"`;
	}
	// x / slash noteheads (\xNote, \improvisationOn) are an attribute of every note
	// of the chord, so this is emitted whether or not the note sits in one.
	if (options.headShape) attrs += ` head.shape="${options.headShape}"`;
	// MIDI velocity from dynamics/hairpins/accents (velocity.ts). Verovio reads it per
	// note, so chord members carry it too.
	if (options.vel !== undefined) attrs += ` vel="${options.vel}"`;
	// GM drum-kit key for a named percussion instrument: Verovio's MIDI export
	// uses @pnum as the sounded note when present, while @pname/@oct still lay
	// the note out on the staff.
	if (options.pnum !== undefined) attrs += ` pnum="${options.pnum}"`;

	const hasChildren = !inChord && ((options.artics && options.artics.length > 0) || !!options.lyricXml);

	if (!hasChildren) {
		return `${indent}<note ${attrs} />\n`;
	}

	let result = `${indent}<note ${attrs}>\n`;

	if (options.artics && options.artics.length > 0) {
		// Group artics by placement
		const aboveArtics = options.artics.filter(a => a.placement === 'above').map(a => a.type);
		const belowArtics = options.artics.filter(a => a.placement === 'below').map(a => a.type);
		const defaultArtics = options.artics.filter(a => !a.placement).map(a => a.type);

		if (aboveArtics.length > 0) {
			result += `${indent}    <artic artic="${aboveArtics.join(' ')}" place="above" />\n`;
		}
		if (belowArtics.length > 0) {
			result += `${indent}    <artic artic="${belowArtics.join(' ')}" place="below" />\n`;
		}
		if (defaultArtics.length > 0) {
			result += `${indent}    <artic artic="${defaultArtics.join(' ')}" />\n`;
		}
	}

	if (options.lyricXml) result += options.lyricXml;

	result += `${indent}</note>\n`;
	return result;
};


// Extract mark properties from note event
const extractMarkOptions = (marks?: Mark[]): {
	artics: { type: string; placement?: 'above' | 'below' }[];
	fermata: 'normal' | 'short' | false;
	trill: boolean;
	arpeggio: boolean;
	turn: boolean;
	mordent: 'lower' | 'upper' | false;  // lower = mordent, upper = prall
	slurStart: boolean;
	slurEnd: boolean;
	tieStart: boolean;
	beamStart: boolean;
	beamEnd: boolean;
	dynamic?: string;
	dynamics: string[];  // all dynamics on this event (a note may carry several, e.g. fp written as two marks)
	dynamicPlacement?: 'above' | 'below';
	hairpin?: string;
	pedal?: string;
	pedals?: ('up' | 'down')[];
	tremolo?: number;
	fingerings: { finger: number; placement?: 'above' | 'below' }[];
	navigation?: 'coda' | 'segno';
	navigationPlacement?: 'above' | 'below';
	markups: { content: string; placement?: 'above' | 'below' }[];
	breath: boolean;
	caesura: boolean;
	glissando: boolean;
} => {
	const result = {
		artics: [] as { type: string; placement?: 'above' | 'below' }[],
		fermata: false as 'normal' | 'short' | false,
		trill: false,
		arpeggio: false,
		turn: false,
		mordent: false as 'lower' | 'upper' | false,  // lower = mordent, upper = prall
		slurStart: false,
		slurEnd: false,
		tieStart: false,
		beamStart: false,
		beamEnd: false,
		dynamic: undefined as string | undefined,
		dynamics: [] as string[],
		dynamicPlacement: undefined as 'above' | 'below' | undefined,
		hairpin: undefined as string | undefined,
		pedal: undefined as string | undefined,
		pedals: [] as ('up' | 'down')[],
		tremolo: undefined as number | undefined,
		fingerings: [] as { finger: number; placement?: 'above' | 'below' }[],
		navigation: undefined as 'coda' | 'segno' | undefined,
		navigationPlacement: undefined as 'above' | 'below' | undefined,
		markups: [] as { content: string; placement?: 'above' | 'below' }[],
		breath: false,
		caesura: false,
		glissando: false,
	};

	if (!marks) return result;

	for (const mark of marks) {
		switch (mark.markType) {
			case 'articulation': {
				const articType = ARTIC_MAP[mark.type];
				if (articType) {
					result.artics.push({
						type: articType,
						placement: mark.placement,
					});
				}
				break;
			}
			case 'ornament':
				if (mark.type === OrnamentType.fermata) {
					result.fermata = 'normal';
				} else if (mark.type === OrnamentType.shortFermata) {
					result.fermata = 'short';
				} else if (mark.type === OrnamentType.trill) {
					result.trill = true;
				} else if (mark.type === OrnamentType.arpeggio) {
					result.arpeggio = true;
				} else if (mark.type === OrnamentType.turn) {
					result.turn = true;
				} else if (mark.type === OrnamentType.mordent) {
					result.mordent = 'lower';
				} else if (mark.type === OrnamentType.prall) {
					result.mordent = 'upper';
				} else if (mark.type === OrnamentType.breath) {
					result.breath = true;
				} else if (mark.type === OrnamentType.caesura) {
					result.caesura = true;
				}
				break;
			case 'dynamic': {
				const dynStr = DYNAMIC_MAP[mark.type];
				if (dynStr) {
					result.dynamic = dynStr;  // kept for back-compat (first dynamic)
					result.dynamics.push(dynStr);
					const p = (mark as { placement?: 'above' | 'below' }).placement;
					if (p) result.dynamicPlacement = p;
				}
				break;
			}
			case 'hairpin':
				if (mark.type === HairpinType.crescendoStart) {
					result.hairpin = 'crescStart';
				} else if (mark.type === HairpinType.diminuendoStart) {
					result.hairpin = 'dimStart';
				} else if (mark.type === HairpinType.crescendoEnd) {
					result.hairpin = 'crescEnd';
				} else if (mark.type === HairpinType.diminuendoEnd) {
					result.hairpin = 'dimEnd';
				}
				break;
			case 'pedal':
				// A note can carry more than one pedal mark (a pedal "bounce": an up
				// to release the previous pedal and an immediate down to re-pedal on
				// the same note), so collect ALL of them rather than keep one scalar.
				if (mark.type === PedalType.sustainOn) {
					result.pedals.push('down');
				} else if (mark.type === PedalType.sustainOff) {
					result.pedals.push('up');
				}
				break;
			case 'tie':
				if (mark.start) {
					result.tieStart = true;
				}
				break;
			case 'slur':
				if (mark.start) {
					result.slurStart = true;
				} else {
					result.slurEnd = true;
				}
				break;
			case 'beam':
				if (mark.start) {
					result.beamStart = true;
				} else {
					result.beamEnd = true;
				}
				break;
			case 'fingering':
				result.fingerings.push({
					finger: (mark as { finger: number }).finger,
					placement: (mark as { placement?: 'above' | 'below' }).placement,
				});
				break;
			case 'navigation':
				result.navigation = (mark as { type: 'coda' | 'segno' }).type;
				result.navigationPlacement = (mark as { placement?: 'above' | 'below' }).placement ?? 'above';
				break;
			case 'markup':
				result.markups.push({
					content: (mark as { content: string }).content,
					placement: (mark as { placement?: 'above' | 'below' }).placement,
				});
				break;
			case 'glissando':
				result.glissando = true;
				break;
		}

		// Tremolo (special case - from parser internal mark)
		if ('tremolo' in mark && typeof (mark as { tremolo?: number }).tremolo === 'number') {
			result.tremolo = (mark as { tremolo: number }).tremolo;
		}
	}

	return result;
};


// NoteEventResult - return type for noteEventToMEI
interface NoteEventResult {
	xml: string;
	elementId: string;
	hairpin?: string;
	pedal?: string;
	pedals?: ('up' | 'down')[];
	hasTieStart: boolean;
	pitches: Pitch[];
	arpeggio: boolean;
	fermata: 'normal' | 'short' | false;
	trill: boolean;
	mordent: 'lower' | 'upper' | false;  // lower = mordent, upper = prall
	turn: boolean;
	dynamic?: string;  // dynamic marking (p, pp, f, ff, etc.) — first one (back-compat)
	dynamics: string[];  // all dynamics on this event
	dynamicPlacement?: 'above' | 'below';
	slurStart: boolean;  // For tracking slur spans
	slurEnd: boolean;    // For tracking slur spans
	fingerings: { finger: number; placement?: 'above' | 'below' }[];
	navigation?: 'coda' | 'segno';
	navigationPlacement?: 'above' | 'below';
	markups: { content: string; placement?: 'above' | 'below' }[];
	breath: boolean;
	caesura: boolean;
	glissando: boolean;
}

// Convert NoteEvent to MEI
const noteEventToMEI = (
	event: NoteEvent,
	indent: string,
	layerStaff?: number,
	tieEnd?: boolean,
	contextStemDir?: StemDirection,
	keyFifths: number = 0,
	ottavaShift: number = 0,
	measureAccidentals?: Map<string, string>,
	lyricXml: string = '',
	clefOctave: number = 0,
	tieStartPitches?: Pitch[],
	staffOffset: number = 0,
	vel?: number,
	drumNote?: number
): NoteEventResult => {
	const dur = DURATIONS[event.duration.division] || "4";
	const dots = event.duration.dots || 0;
	const markOptions = extractMarkOptions(event.marks);

	// Stem direction - use event's own or context's
	const effectiveStemDir = event.stemDirection ?? contextStemDir;
	let stemDir: string | undefined;
	if (effectiveStemDir === StemDirection.up) stemDir = 'up';
	else if (effectiveStemDir === StemDirection.down) stemDir = 'down';

	// Which pitches of this event continue a pending tie (step + octave). A chord
	// may tie only some of its notes, e.g. `c4~ <c c'>` ties the lower c alone.
	const tiedIn = event.pitches.map(p => pitchContinuesTie(p, tieStartPitches));
	const anyTiedIn = tiedIn.some(Boolean);

	// Tie attribute for a single note: 'i' initial, 'm' medial, 't' terminal. For a
	// chord the *start* stays chord-level (below) while the *end* is per inner note,
	// so a partial tie draws only the matching lines.
	let tie: 'i' | 'm' | 't' | undefined;
	if (markOptions.tieStart && anyTiedIn) {
		tie = 'm';  // Both start and end = medial
	} else if (markOptions.tieStart) {
		tie = 'i';  // Start only = initial
	} else if (anyTiedIn) {
		tie = 't';  // End only = terminal
	}

	// Note options - ornaments are now control events, not inline
	const noteOptions = {
		grace: event.grace,
		tie,
		stemDir,
		staff: event.staff,
		layerStaff,
		artics: markOptions.artics,
		// NoteEvent.tremolo is the single-note tremolo; the mark form is the old
		// parser representation, still accepted.
		tremolo: event.tremolo ?? markOptions.tremolo,
		headShape: event.headShape,
		staffOffset,
		vel,
		pnum: drumNote,
	};

	// A tie continuation normally does not reprint the accidental: the sign was shown
	// where the tie started. But `b~ bf` is not a real tie (the sounding pitch moves),
	// and the tie detector compares only step+octave, so the suppression must also
	// require the accidental to agree with the tie-start note.
	const suppressTieAccid = <T extends { accid?: string }>(p: T, index: number): T => {
		if (!tiedIn[index] || !p.accid) return p;
		// Match the tie-start pitch by step+octave (chord sizes may differ).
		const start = tieStartPitches?.find(s => s.phonet === event.pitches[index]?.phonet && s.octave === event.pitches[index]?.octave);
		const startAccid = start?.accidental ? ACCIDENTALS[start.accidental] : undefined;
		if (startAccid === undefined) return p;   // tie start carried no accidental change
		const ges = p.accid === 'x' ? 'ss' : p.accid;
		const startGes = startAccid === 'x' ? 'ss' : startAccid;
		if (startGes !== ges) return p;           // the accidental genuinely changed
		const copy = { ...p };
		delete copy.accid;
		return copy;
	};

	// Single note
	if (event.pitches.length === 1) {
		const pitch = suppressTieAccid(encodePitch(event.pitches[0], keyFifths, ottavaShift, measureAccidentals, clefOctave), 0);
		const noteId = generateId('note');
		return {
			xml: buildNoteElement(pitch, dur, dots, indent, false, { ...noteOptions, lyricXml }, noteId),
			elementId: noteId,
			hairpin: markOptions.hairpin,
			pedal: markOptions.pedal,
			pedals: markOptions.pedals,
			hasTieStart: markOptions.tieStart,
			pitches: event.pitches,
			arpeggio: markOptions.arpeggio,
			fermata: markOptions.fermata,
			trill: markOptions.trill,
			mordent: markOptions.mordent,
			turn: markOptions.turn,
			dynamic: markOptions.dynamic,
			dynamics: markOptions.dynamics,
			slurStart: markOptions.slurStart,
			slurEnd: markOptions.slurEnd,
			fingerings: markOptions.fingerings,
			navigation: markOptions.navigation,
			navigationPlacement: markOptions.navigationPlacement,
			dynamicPlacement: markOptions.dynamicPlacement,
			markups: markOptions.markups,
			breath: markOptions.breath,
			caesura: markOptions.caesura,
			glissando: markOptions.glissando,
		};
	}

	// Chord
	const chordId = generateId('chord');
	let chordAttrs = `xml:id="${chordId}" dur="${dur}"`;
	if (dots > 0) chordAttrs += ` dots="${dots}"`;
	if (noteOptions.grace) chordAttrs += ` grace="unacc"`;
	// A chord tie *start* is chord-level (it ties every note). A tie *end* is written
	// per inner note below, so a partial tie such as `c4~ <c c'>` draws only the
	// lines whose notes actually continue it.
	if (markOptions.tieStart) chordAttrs += ` tie="${anyTiedIn ? 'm' : 'i'}"`;
	if (noteOptions.stemDir) chordAttrs += ` stem.dir="${noteOptions.stemDir}"`;
	if (layerStaff && noteOptions.staff && noteOptions.staff !== layerStaff) {
		chordAttrs += ` staff="${noteOptions.staff + (noteOptions.staffOffset || 0)}"`;
	}
	if (noteOptions.tremolo) {
		const stemMod = tremoloToStemMod(noteOptions.tremolo);
		if (stemMod) chordAttrs += ` stem.mod="${stemMod}"`;
	}

	let result = `${indent}<chord ${chordAttrs}>\n`;

	for (let pi = 0; pi < event.pitches.length; pi++) {
		const pitch = suppressTieAccid(encodePitch(event.pitches[pi], keyFifths, ottavaShift, measureAccidentals, clefOctave), pi);
		// Tie end on the individual note when it continues a pending tie. (The chord's
		// own @tie covers starts/medials, so skip this when the chord also starts one.)
		const innerTie: 't' | undefined = !markOptions.tieStart && tiedIn[pi] ? 't' : undefined;
		result += buildNoteElement(pitch, dur, dots, indent + '    ', true, { headShape: noteOptions.headShape, tie: innerTie, vel, pnum: noteOptions.pnum });
	}

	// Artics for chord - group by placement
	if (noteOptions.artics.length > 0) {
		const aboveArtics = noteOptions.artics.filter(a => a.placement === 'above').map(a => a.type);
		const belowArtics = noteOptions.artics.filter(a => a.placement === 'below').map(a => a.type);
		const defaultArtics = noteOptions.artics.filter(a => !a.placement).map(a => a.type);

		if (aboveArtics.length > 0) {
			result += `${indent}    <artic artic="${aboveArtics.join(' ')}" place="above" />\n`;
		}
		if (belowArtics.length > 0) {
			result += `${indent}    <artic artic="${belowArtics.join(' ')}" place="below" />\n`;
		}
		if (defaultArtics.length > 0) {
			result += `${indent}    <artic artic="${defaultArtics.join(' ')}" />\n`;
		}
	}

		if (lyricXml) result += lyricXml;
	result += `${indent}</chord>\n`;
	return {
		xml: result,
		elementId: chordId,
		hairpin: markOptions.hairpin,
		pedal: markOptions.pedal,
		pedals: markOptions.pedals,
		hasTieStart: markOptions.tieStart,
		pitches: event.pitches,
		arpeggio: markOptions.arpeggio,
		fermata: markOptions.fermata,
		trill: markOptions.trill,
		mordent: markOptions.mordent,
		turn: markOptions.turn,
		dynamic: markOptions.dynamic,
		dynamics: markOptions.dynamics,
		slurStart: markOptions.slurStart,
		slurEnd: markOptions.slurEnd,
		fingerings: markOptions.fingerings,
		navigation: markOptions.navigation,
		navigationPlacement: markOptions.navigationPlacement,
		dynamicPlacement: markOptions.dynamicPlacement,
		markups: markOptions.markups,
		breath: markOptions.breath,
		caesura: markOptions.caesura,
		glissando: markOptions.glissando,
	};
};


// Convert RestEvent to MEI
const restEventToMEI = (event: RestEvent, indent: string, keyFifths: number = 0, ottavaShift: number = 0, measureAccidentals?: Map<string, string>, crossStaff?: number, clefOctave: number = 0): { xml: string; elementId: string; fermata?: 'normal' | 'short'; markups: { content: string; placement?: 'above' | 'below' }[]; dynamics: DynamRef[] } => {
	const dur = DURATIONS[event.duration.division] || "4";
	const restId = generateId('rest');
	let attrs = `xml:id="${restId}" dur="${dur}"`;
	if (event.duration.dots > 0) attrs += ` dots="${event.duration.dots}"`;

	// Cross-staff attribute
	if (crossStaff) attrs += ` staff="${crossStaff}"`;

	// A rest may carry marks. A fermata is the oldest case (held silence); text
	// directions (`r1^\markup "B:"`) and dynamics (`r1\p`) come off the same list.
	let fermata: 'normal' | 'short' | undefined;
	const restMarkups: { content: string; placement?: 'above' | 'below' }[] = [];
	const restDynamics: DynamRef[] = [];
	if (event.marks) {
		for (const mk of event.marks) {
			if (mk.markType === 'ornament' && (mk as { type?: string }).type === 'fermata') fermata = 'normal';
			else if (mk.markType === 'markup') {
				restMarkups.push({
					content: (mk as { content: string }).content,
					placement: (mk as { placement?: 'above' | 'below' }).placement,
				});
			} else if (mk.markType === 'dynamic') {
				const label = DYNAMIC_MAP[mk.type];
				if (label) restDynamics.push({ startid: restId, label, placement: (mk as { placement?: 'above' | 'below' }).placement });
			}
		}
	}

	// Pitched rest (positioned at specific pitch)
	if (event.pitch) {
		const pitch = encodePitch(event.pitch, keyFifths, ottavaShift, undefined, clefOctave);
		attrs += ` ploc="${pitch.pname}" oloc="${pitch.oct}"`;
	}

	// Space rest (invisible)
	if (event.invisible) {
		return { xml: `${indent}<space ${attrs} />\n`, elementId: restId, fermata, markups: restMarkups, dynamics: restDynamics };
	}

	// Full measure rest. R1*N is one multi-measure rest spanning N bars.
	if (event.fullMeasure) {
		const mRestId = generateId('mrest');
		if (event.multiMeasure && event.multiMeasure > 1)
			return { xml: `${indent}<multiRest xml:id="${mRestId}" num="${event.multiMeasure}" />\n`, elementId: mRestId, fermata, markups: restMarkups, dynamics: restDynamics };
		return { xml: `${indent}<mRest xml:id="${mRestId}" />\n`, elementId: mRestId, fermata, markups: restMarkups, dynamics: restDynamics };
	}

	return { xml: `${indent}<rest ${attrs} />\n`, elementId: restId, fermata, markups: restMarkups, dynamics: restDynamics };
};


// TupletEventResult - return type for tupletEventToMEI
interface TupletEventResult {
	xml: string;
	firstNoteId: string | null;  // ID of first note in tuplet (for attaching pending markups)
	lastNoteId: string | null;   // ID of last note/rest in tuplet (for closing/extending ottava spans)
	slurStarts: string[];  // Note IDs that start slurs
	slurEnds: string[];    // Note IDs that end slurs
	dynamics: DynamRef[];
	fermatas: FermataRef[];
	trills: TrillRef[];
	mordents: MordentRef[];
	turns: TurnRef[];
	arpeggios: ArpegRef[];
	pedals: PedalMark[];  // pedal marks on notes inside the tuplet (independent events)
	fingerings: FingerRef[];  // fingering marks on notes inside the tuplet
	markups: MarkupRef[];  // text directions (markup) on notes inside the tuplet
	slurActions: { id: string; start: boolean }[];  // slur starts/ends in document order
	pendingTieOut: Pitch[];  // pitches of a tie left open by the tuplet's last note
	hairpinStarts: { id: string; form: 'cres' | 'dim' }[];  // hairpin starts inside the tuplet
	hairpinEnds: string[];  // hairpin stops inside the tuplet
	endingClef?: string;  // Updated clef name if changed inside the tuplet
}

// Check if a tuplet has balanced internal beam groups (both [ and ] inside the same tuplet)
// Returns false for cross-tuplet beams where [ is in one tuplet and ] in another
const tupletHasInternalBeams = (event: TupletEvent): boolean => {
	let starts = 0;
	let ends = 0;
	for (const e of event.events) {
		if (e.type === 'note') {
			const markOptions = extractMarkOptions((e as NoteEvent).marks);
			if (markOptions.beamStart) starts++;
			if (markOptions.beamEnd) ends++;
		}
	}
	return starts > 0 && starts === ends;
};

// A pending tie start continues onto any note of the same step and octave, even
// when the chord sizes differ: `c4~ <c c'>` ties only the lower c. The old
// exact-set comparison required identical pitch sets, so a partial tie was rejected
// outright, the chord got no @tie, and Verovio saw a dangling tie start and drew
// nothing. Matching per pitch lets the chord carry @tie only on the notes that
// actually continue the tie.
const pitchContinuesTie = (p: Pitch, starts: Pitch[] | undefined): boolean =>
	!!starts?.some(s => s.phonet === p.phonet && s.octave === p.octave);

// Convert TupletEvent to MEI
const tupletEventToMEI = (event: TupletEvent, indent: string, layerStaff?: number, keyFifths: number = 0, currentStaff?: number, ottavaShift: number = 0, inParentBeam: boolean = false, measureAccidentals?: Map<string, string>, currentClef?: string, lyricCursors: LyricCursor[] = [], contextStemDir?: StemDirection, initialTiePitches: Pitch[] = [], staffLines: number = 5, drumNotes?: Record<number, number>, staffOffset: number = 0): TupletEventResult => {
	// LilyPond \times 2/3 means "multiply duration by 2/3"
	// So 3 notes × 2/3 = 2 beats worth (3 in time of 2)
	// MEI: num = number of notes written, numbase = normal equivalent
	const num = event.ratio.denominator;      // denominator = actual note count
	const numbase = event.ratio.numerator;    // numerator = time equivalent

	let xml = `${indent}<tuplet xml:id="${generateId('tuplet')}" num="${num}" numbase="${numbase}">\n`;

	const baseIndent = indent + '    ';

	// Effective staff for cross-staff notation. Mutable: a `\staff "N"` inside the
	// tuplet moves the notes after it.
	let effectiveStaff = currentStaff ?? layerStaff;

	// Collect control event info from notes inside tuplet
	let firstNoteId: string | null = null;
	let lastNoteId: string | null = null;  // last note/rest id — anchors an ottava span end
	const slurStarts: string[] = [];
	const slurEnds: string[] = [];
	// Slur actions in document order: a slur that both opens and closes inside the
	// tuplet must pair with itself, not with an outer span.
	const slurActions: { id: string; start: boolean }[] = [];
	const dynamics: DynamRef[] = [];
	const fermatas: FermataRef[] = [];
	const trills: TrillRef[] = [];
	const mordents: MordentRef[] = [];
	const turns: TurnRef[] = [];
	const arpeggios: ArpegRef[] = [];
	const pedals: PedalMark[] = [];
	const fingerings: FingerRef[] = [];
	const markups: MarkupRef[] = [];
	// Spans whose start/stop lives on an inner note (a slur is handled through
	// slurStarts/slurEnds above; a hairpin needs its own pairs).
	const hairpinStarts: { id: string; form: 'cres' | 'dim' }[] = [];
	const hairpinEnds: string[] = [];

	// Handle internal beam groups: if notes have manual beam marks, respect them
	const hasInternalBeams = !inParentBeam && tupletHasInternalBeams(event);
	let beamOpen = false;
	let activeClef = currentClef;
	let endingClef: string | undefined;
	// A tie may open before the tuplet and close on its first note, or open on its
	// last note and close after it. Both directions need carrying.
	let pendingTieIn: Pitch[] = [...initialTiePitches];
	let pendingTieOut: Pitch[] = [];

	for (const e of event.events) {
		if (e.type === 'note') {
			const noteEvent = e as NoteEvent;
			const markOptions = extractMarkOptions(noteEvent.marks);

			// Open beam if this note starts a beam group
			if (hasInternalBeams && markOptions.beamStart && !beamOpen) {
				xml += `${baseIndent}<beam xml:id="${generateId('beam')}">\n`;
				beamOpen = true;
			}

			const noteIndent = beamOpen ? baseIndent + '    ' : baseIndent;

			// For cross-staff notation: set note's staff if different from layerStaff
			const effectiveNoteEvent = effectiveStaff && layerStaff && effectiveStaff !== layerStaff
				? { ...noteEvent, staff: effectiveStaff }
				: noteEvent;
			const lyricXml = lyricCursors.length ? lyricXmlForEvent(lyricCursors, noteIndent + '    ') : '';
				const carryTieEnd = pendingTieIn.length > 0 && noteEvent.pitches.some(p => pitchContinuesTie(p, pendingTieIn));
				const drumNote = drumNotes?.[(effectiveStaff ?? layerStaff ?? 1) + staffOffset];
				const result = noteEventToMEI(effectiveNoteEvent, noteIndent, layerStaff, carryTieEnd, contextStemDir, keyFifths, ottavaShift, measureAccidentals, lyricXml, clefOctaveShift(activeClef), carryTieEnd ? pendingTieIn : undefined, 0, noteVelocities.get(noteEvent), drumNote);
				if (carryTieEnd) pendingTieIn = [];
			xml += result.xml;

			if (!firstNoteId) firstNoteId = result.elementId;
			lastNoteId = result.elementId;

			// Track an open tie so it can close on a note after the tuplet.
			if (result.hasTieStart) pendingTieOut = result.pitches;
			else if (carryTieEnd) pendingTieOut = [];

			// Collect slur info
			if (result.slurStart) slurStarts.push(result.elementId);
			if (result.slurEnd) slurEnds.push(result.elementId);
			// End first: a note may close one slur and open the next.
			if (result.slurEnd) slurActions.push({ id: result.elementId, start: false });
			if (result.slurStart) slurActions.push({ id: result.elementId, start: true });

			// Collect other control events
			if (result.dynamics) for (const label of result.dynamics) dynamics.push({ startid: result.elementId, label, placement: result.dynamicPlacement });
			if (result.fermata) fermatas.push({ startid: result.elementId, shape: result.fermata === 'short' ? 'angular' : undefined });
			if (result.trill) trills.push({ startid: result.elementId });
			if (result.mordent) mordents.push({ startid: result.elementId, form: result.mordent === 'upper' ? 'upper' : undefined });
			if (result.turn) turns.push({ startid: result.elementId });
			if (result.arpeggio) arpeggios.push({ plist: result.elementId });
			if (result.pedals) for (const dir of result.pedals) pedals.push({ startId: result.elementId, dir });
			// Fingerings and text directions (markup) on inner notes are control
			// events that attach by id — collect them so the layer loop can emit
			// <fing>/<dir> for them (previously silently dropped inside tuplets).
			for (const fing of result.fingerings)
				fingerings.push({ startid: result.elementId, finger: fing.finger, placement: fing.placement });
			for (const mkup of result.markups)
				markups.push({ startid: result.elementId, content: mkup.content, placement: mkup.placement });

			// Hairpin spans: `\<` / `\>` open one, `\!` closes it.
			if (markOptions.hairpin === 'crescStart') hairpinStarts.push({ id: result.elementId, form: 'cres' });
			else if (markOptions.hairpin === 'dimStart') hairpinStarts.push({ id: result.elementId, form: 'dim' });
			else if (markOptions.hairpin === 'crescEnd' || markOptions.hairpin === 'dimEnd') hairpinEnds.push(result.elementId);

			// Close beam if this note ends a beam group
			if (hasInternalBeams && markOptions.beamEnd && beamOpen) {
				xml += `${baseIndent}</beam>\n`;
				beamOpen = false;
			}
		} else if (e.type === 'rest') {
			const restIndent = beamOpen ? baseIndent + '    ' : baseIndent;
			const restResult = restEventToMEI(e as RestEvent, restIndent, keyFifths, ottavaShift, measureAccidentals, undefined, clefOctaveShift(activeClef));
			xml += restResult.xml;
			lastNoteId = restResult.elementId;
			if (restResult.fermata) fermatas.push({ startid: restResult.elementId, shape: restResult.fermata === 'short' ? 'angular' : undefined });
			for (const mkup of restResult.markups) markups.push({ startid: restResult.elementId, content: mkup.content, placement: mkup.placement });
			dynamics.push(...restResult.dynamics);
		} else if (e.type === 'tuplet') {
			// Nested tuplet: recurse, and lift its control events into this tuplet so
			// slurs/hairpins/dynamics inside it still reach the layer.
			const nestedIndent = beamOpen ? baseIndent + '    ' : baseIndent;
			const nested = tupletEventToMEI(e as TupletEvent, nestedIndent, layerStaff, keyFifths, effectiveStaff, ottavaShift, inParentBeam, measureAccidentals, activeClef, [], contextStemDir, pendingTieIn, staffLines, drumNotes, staffOffset);
			xml += nested.xml;
			if (!firstNoteId) firstNoteId = nested.firstNoteId;
			lastNoteId = nested.lastNoteId ?? lastNoteId;
			pendingTieIn = [];
			if (nested.pendingTieOut.length) pendingTieOut = nested.pendingTieOut;
			slurStarts.push(...nested.slurStarts);
			slurEnds.push(...nested.slurEnds);
			slurActions.push(...nested.slurActions);
			dynamics.push(...nested.dynamics);
			fermatas.push(...nested.fermatas);
			trills.push(...nested.trills);
			mordents.push(...nested.mordents);
			turns.push(...nested.turns);
			arpeggios.push(...nested.arpeggios);
			pedals.push(...nested.pedals);
			fingerings.push(...nested.fingerings);
			markups.push(...nested.markups);
			hairpinStarts.push(...nested.hairpinStarts);
			hairpinEnds.push(...nested.hairpinEnds);
			if (nested.endingClef) { activeClef = nested.endingClef; endingClef = nested.endingClef; }
		} else if (e.type === 'context') {
			const ctx = e as ContextChange;
			// A staff switch inside the tuplet applies to the notes that follow it.
			if (ctx.staff !== undefined && ctx.staff !== effectiveStaff) effectiveStaff = ctx.staff;
			if (ctx.clef && ctx.clef !== activeClef) {
				const layerStaffNum = layerStaff || 1;
				const effectiveStaffNum = effectiveStaff ?? layerStaffNum;
				if (effectiveStaffNum === layerStaffNum) {
					const clefIndent = beamOpen ? baseIndent + '    ' : baseIndent;
					xml += `${clefIndent}<clef xml:id="${generateId('clef')}" ${clefElementAttrs(ctx.clef, staffLines)} />\n`;
				}
				activeClef = ctx.clef;
				endingClef = ctx.clef;
			}
		}
	}

	// Close any unclosed beam
	if (beamOpen) {
		xml += `${baseIndent}</beam>\n`;
	}

	xml += `${indent}</tuplet>\n`;
	return { xml, firstNoteId, lastNoteId, pendingTieOut, slurStarts, slurEnds, slurActions, dynamics, fermatas, trills, mordents, turns, arpeggios, pedals, fingerings, markups, hairpinStarts, hairpinEnds, endingClef };
};


// Convert TremoloEvent to MEI (fingered tremolo - alternating between two notes)
const tremoloEventToMEI = (event: TremoloEvent, indent: string, keyFifths: number = 0, ottavaShift: number = 0, measureAccidentals?: Map<string, string>, clefOctave: number = 0, drumNote?: number): string => {
	const ftremId = generateId('fTrem');

	// `\repeat tremolo 4 { c16 d16 }` lasts 4 × 2 sixteenths = a half note. In LilyPond
	// and in MEI both members are WRITTEN at that total length (two half notes) and the
	// fTrem occupies it once; Verovio times the fTrem by one child's duration. So each
	// child gets the tremolo's TOTAL duration, not half of it. (Using division/count
	// halved every tremolo and produced dur="5" for an odd count.)
	const beams = tremoloStrokes(event.division);
	const written = tremoloWrittenDuration(event);
	const noteDur = DURATIONS[written.division] || "4";
	const dotsAttr = written.dots > 0 ? ` dots="${written.dots}"` : '';
	const vel = noteVelocities.get(event);
	const velAttr = (vel !== undefined ? ` vel="${vel}"` : '') + (drumNote !== undefined ? ` pnum="${drumNote}"` : '');

	let result = `${indent}<fTrem xml:id="${ftremId}" beams="${beams}">\n`;

	// First note (or chord)
	if (event.pitchA.length === 1) {
		const pitch = encodePitch(event.pitchA[0], keyFifths, ottavaShift, measureAccidentals, clefOctave);
		let attrs = `xml:id="${generateId('note')}" pname="${pitch.pname}" oct="${pitch.oct}" dur="${noteDur}"${dotsAttr}`;
		if (pitch.accid) attrs += ` accid="${pitch.accid}"`;
		if (pitch.octGes !== undefined) attrs += ` oct.ges="${pitch.octGes}"`;
		if (pitch.accidGes) attrs += ` accid.ges="${pitch.accidGes}"`;
		attrs += velAttr;
		result += `${indent}    <note ${attrs} />\n`;
	} else if (event.pitchA.length > 1) {
		result += `${indent}    <chord xml:id="${generateId('chord')}" dur="${noteDur}"${dotsAttr}>\n`;
		for (const p of event.pitchA) {
			const pitch = encodePitch(p, keyFifths, ottavaShift, measureAccidentals, clefOctave);
			let attrs = `xml:id="${generateId('note')}" pname="${pitch.pname}" oct="${pitch.oct}"`;
			if (pitch.accid) attrs += ` accid="${pitch.accid}"`;
			if (pitch.octGes !== undefined) attrs += ` oct.ges="${pitch.octGes}"`;
			if (pitch.accidGes) attrs += ` accid.ges="${pitch.accidGes}"`;
			attrs += velAttr;
			result += `${indent}        <note ${attrs} />\n`;
		}
		result += `${indent}    </chord>\n`;
	}

	// Second note (or chord)
	if (event.pitchB.length === 1) {
		const pitch = encodePitch(event.pitchB[0], keyFifths, ottavaShift, measureAccidentals, clefOctave);
		let attrs = `xml:id="${generateId('note')}" pname="${pitch.pname}" oct="${pitch.oct}" dur="${noteDur}"${dotsAttr}`;
		if (pitch.accid) attrs += ` accid="${pitch.accid}"`;
		if (pitch.octGes !== undefined) attrs += ` oct.ges="${pitch.octGes}"`;
		if (pitch.accidGes) attrs += ` accid.ges="${pitch.accidGes}"`;
		attrs += velAttr;
		result += `${indent}    <note ${attrs} />\n`;
	} else if (event.pitchB.length > 1) {
		result += `${indent}    <chord xml:id="${generateId('chord')}" dur="${noteDur}"${dotsAttr}>\n`;
		for (const p of event.pitchB) {
			const pitch = encodePitch(p, keyFifths, ottavaShift, measureAccidentals, clefOctave);
			let attrs = `xml:id="${generateId('note')}" pname="${pitch.pname}" oct="${pitch.oct}"`;
			if (pitch.accid) attrs += ` accid="${pitch.accid}"`;
			if (pitch.octGes !== undefined) attrs += ` oct.ges="${pitch.octGes}"`;
			if (pitch.accidGes) attrs += ` accid.ges="${pitch.accidGes}"`;
			attrs += velAttr;
			result += `${indent}        <note ${attrs} />\n`;
		}
		result += `${indent}    </chord>\n`;
	}

	result += `${indent}</fTrem>\n`;
	return result;
};


// Hairpin span data
interface HairpinSpan {
	form: 'cres' | 'dim';
	startId: string;
	endId: string;
}

interface PedalMark {
	startId: string;
	dir: 'down' | 'up';
}

interface OctaveSpan {
	dis: 8 | 15;  // 8 = octave, 15 = double octave (not commonly used)
	disPlace: 'above' | 'below';
	startId: string;
	endId: string;
}

interface ArpegRef {
	plist: string;  // Reference to chord/notes that have arpeggio
}

interface FermataRef {
	startid: string;
	shape?: 'angular';  // For short fermata
}

interface TrillRef {
	startid: string;
}

interface BreathRef {
	startid: string;   // the note the breath follows
}

interface CaesuraRef {
	startid: string;   // the note the caesura follows
}

interface GlissRef {
	startid: string;
	endid: string;
}

interface MordentRef {
	startid: string;
	form?: 'upper';  // prall = upper mordent
}

interface TurnRef {
	startid: string;
}

interface DynamRef {
	startid: string;
	label: string;  // p, pp, ppp, f, ff, fff, mf, mp, sfz, rfz
	placement?: 'above' | 'below';  // ^ (above) / _ (below); unset = Verovio's default
}

interface FingerRef {
	startid: string;
	finger: number;
	placement?: 'above' | 'below';
}

interface NavigationRef {
	type: 'coda' | 'segno';
	placement?: 'above' | 'below';
	staff?: number;
}

interface HarmonyRef {
	startid: string;
	text: string;
}

interface BarlineRef {
	style: string;
}

interface MarkupRef {
	startid: string;
	content: string;
	placement?: 'above' | 'below';
}

// Slur span data - slurs must be encoded as control events in MEI
interface SlurSpan {
	startId: string;
	endId: string;
}

// Tie state for cross-measure ties - maps staff:layer to pending pitches
type TieState = Record<string, Pitch[]>;
type SlurState = Record<string, { startId: string; token?: string }[]>;  // voice key -> open slurs (stack, oldest first); token = placeholder end id already emitted
type GlissState = Record<string, string | null>;  // voice key -> pending glissando start id (awaiting next-measure target)
type HairpinState = Record<string, { form: 'cres' | 'dim'; startId: string } | null>;  // voice key -> pending hairpin

// Pending octave span for cross-measure continuation
interface PendingOctave {
	dis: 8 | 15;
	disPlace: 'above' | 'below';
	startId: string;
	shift: number;  // The ottava value (1, -1, 2, -2)
	continued?: boolean;
	emitted?: boolean;
	endToken?: string;
	endFallbackId?: string;
}
type OttavaState = Record<string, PendingOctave | null>;  // voice key -> pending octave span

// Layer result type
interface LayerResult {
	xml: string;
	hairpins: HairpinSpan[];
	pedals: PedalMark[];
	octaves: OctaveSpan[];
	slurs: SlurSpan[];  // Slurs must be control events in MEI
	arpeggios: ArpegRef[];
	fermatas: FermataRef[];
	trills: TrillRef[];
	breaths: BreathRef[];
	caesuras: CaesuraRef[];
	glissandos: GlissRef[];
	mordents: MordentRef[];
	turns: TurnRef[];
	dynamics: DynamRef[];
	fingerings: FingerRef[];
	navigations: NavigationRef[];
	harmonies: HarmonyRef[];
	barlines: BarlineRef[];
	markups: MarkupRef[];
	slurEndReplacements: Record<string, string>;  // placeholder -> real end id, for slurs starting earlier
	pendingTiePitches: Pitch[];  // For cross-measure tie tracking
	pendingSlur: { startId: string; token?: string }[];  // open slurs carried into the next measure
	pendingGliss: string | null;  // For cross-measure glissando (start note awaiting its target in the next measure)
	pendingHairpin: { form: 'cres' | 'dim'; startId: string } | null;  // For cross-measure hairpin tracking
	pendingOctave: PendingOctave | null;  // For cross-measure ottava span tracking
	ottavaExplicitlyClosed: boolean;  // True if ottava was closed by explicit \ottava #0 in this layer
	endingClef?: Clef;  // For cross-measure clef tracking
	lastNoteId: string | null;  // For cross-measure ottava span end tracking
	lastNoteTick: number;  // Onset of the last note/rest — picks the rightmost anchor across voices
	currentOttavaShift: number;  // Current ottava shift for pitch encoding
	octaveEndReplacements: Record<string, string>;
}


// Helper: check if an event (or any note inside a tuplet) has beam start/end
const getEventBeamMarks = (event: NoteEvent | RestEvent | TupletEvent | TimesEvent | TremoloEvent | ContextChange | BarlineEvent | HarmonyEvent | MarkupEvent | DynamicEvent | { type: 'pitchReset' }): { beamStart: boolean; beamEnd: boolean } => {
	if (event.type === 'note') {
		const markOptions = extractMarkOptions((event as NoteEvent).marks);
		return { beamStart: markOptions.beamStart, beamEnd: markOptions.beamEnd };
	}
	if (event.type === 'tuplet' || event.type === 'times') {
		const tuplet = event as TupletEvent;
		// If the tuplet has internal beam groups, don't report beam marks to the parent
		// so the parent won't wrap the tuplet in an external <beam>
		if (tupletHasInternalBeams(tuplet)) {
			return { beamStart: false, beamEnd: false };
		}
		let beamStart = false;
		let beamEnd = false;
		for (const e of tuplet.events) {
			if (e.type === 'note') {
				const markOptions = extractMarkOptions((e as NoteEvent).marks);
				if (markOptions.beamStart) beamStart = true;
				if (markOptions.beamEnd) beamEnd = true;
			}
		}
		return { beamStart, beamEnd };
	}
	return { beamStart: false, beamEnd: false };
};

// Encode a layer (voice)
const encodeLayer = (voice: Voice, layerN: number, indent: string, initialTiePitches: Pitch[] = [], keyFifths: number = 0, initialClef?: Clef, initialSlurs: { startId: string; token?: string }[] = [], initialHairpin: { form: 'cres' | 'dim'; startId: string } | null = null, initialOctave: PendingOctave | null = null, initialGliss: string | null = null, staffOffset: number = 0, staffOttavaMap: Record<number, { points: { tick: number; sub: number; shift: number }[]; initial: number }> | null = null, staffLines: number = 5, drumNotes?: Record<number, number>): LayerResult => {
	const layerId = generateId("layer");
	let xml = `${indent}<layer xml:id="${layerId}" n="${layerN}">\n`;

	let beamElementOpen = false;  // Whether actual <beam> element is open (passed to tuplets)
	const baseIndent = indent + '    ';

	const lyricCursors = makeLyricCursors(voice.lyrics, baseIndent);

	// Track current clef to only emit changes
	let currentClef: Clef | undefined = initialClef;

	// Track hairpin spans. Use a stack of open hairpins (not a single slot): the
	// flattened layer stream can interleave overlapping/cross-staff hairpins
	// (e.g. a crescendo starting before the previous one ended), and a single slot
	// would silently overwrite the earlier one. Seed with any hairpin still open
	// from the previous measure (cross-measure carry).
	const hairpins: HairpinSpan[] = [];
	const openHairpins: { form: 'cres' | 'dim'; startId: string }[] = initialHairpin ? [initialHairpin] : [];

	// Track pedal marks (each is independent, not paired spans)
	const pedals: PedalMark[] = [];

	// Track octave spans - initialize from previous measure if continuing
	const octaves: OctaveSpan[] = [];
	const octaveEndReplacements: Record<string, string> = {};
	let currentOctave: { dis: 8 | 15; disPlace: 'above' | 'below'; startId: string; continued?: boolean; emitted?: boolean; endToken?: string; endFallbackId?: string } | null =
		initialOctave ? { dis: initialOctave.dis, disPlace: initialOctave.disPlace, startId: initialOctave.startId, continued: initialOctave.continued, emitted: initialOctave.emitted, endToken: initialOctave.endToken, endFallbackId: initialOctave.endFallbackId } : null;
	let pendingOttava: number | null = null;  // Track ottava to apply to next note
	// `\ottava` is staff-scoped: when per-staff timelines are supplied every voice on
	// the staff takes its shift from it (see encodeStaff), not only the voice that
	// wrote the command. A cross-staff note printed on another staff takes THAT
	// staff's shift, so the schedule is selected by the event's display staff.
	// Without any timeline, fall back to the voice's own carried state.
	let currentOttavaShift: number = staffOttavaMap
		? (staffOttavaMap[(voice.staff || 1) + staffOffset]?.initial ?? 0)
		: (initialOctave?.shift || 0);
	let ottavaTick = 0;  // Onset of the event being encoded, for the staff timeline
	let ottavaSub = 0;  // Index among same-onset events (grace notes / context changes don't advance time)
	let lastNoteId: string | null = null;  // Track last note id for ending ottava spans
	let lastNoteTick: number = -1;  // Onset of that note/rest, for staff-wide span ends
	let ottavaExplicitlyClosed: boolean = false;  // Track if ottava was explicitly closed by \ottava #0

	// ── Ottava span anchoring (shared by note / rest / tuplet cases) ──
	// Originally the open/extend/close logic lived ONLY in `case 'note'`, so an
	// ottava span running over a tuplet run (ubiquitous in etudes) or over rests
	// was never opened — the whole span vanished (No.26 10→0, No.20 7→0). These
	// helpers let any event type anchor a span. Mirror the note-case ordering:
	// the caller updates lastNoteId to the event's first emitted id, THEN calls
	// these.
	// Apply a pending ottava's pitch shift before the event's notes are encoded.
	// With a staff timeline the shift comes from there instead (staff-scoped).
	const applyPendingOttavaShift = (): void => {
		if (staffOttavaMap) return;
		if (pendingOttava !== null && pendingOttava !== 0) currentOttavaShift = pendingOttava;
	};
	// Shift in force at the current onset, from the schedule of the staff the event
	// is printed on (a cross-staff note belongs to its display staff for `\ottava`).
	// Events that don't advance time (grace notes, a `\ottava` command itself) share
	// an onset, so their stream order matters: a command only affects events written
	// after it.
	const applyStaffOttavaShift = (): void => {
		if (!staffOttavaMap) return;
		const schedule = staffOttavaMap[currentStaff + staffOffset] || staffOttavaMap[(voice.staff || 1) + staffOffset];
		if (!schedule) return;
		let shift = schedule.initial;
		for (const p of schedule.points) {
			if (p.tick < ottavaTick || (p.tick === ottavaTick && p.sub <= ottavaSub)) shift = p.shift;
			else break;
		}
		currentOttavaShift = shift;
	};
	// Extend a carried (endToken) span's end to this event's last emitted id.
	const extendOttavaEnd = (lastId: string): void => {
		if (currentOctave?.endToken) octaveEndReplacements[currentOctave.endToken] = lastId;
	};
	// Open the pending ottava span on `anchorId` (the event's FIRST emitted id),
	// closing any open span of a different value first; or resolve a continued span.
	const applyOttavaAnchor = (anchorId: string): void => {
		if (pendingOttava !== null && pendingOttava !== 0) {
			const dis: 8 | 15 = Math.abs(pendingOttava) === 2 ? 15 : 8;
			const disPlace: 'above' | 'below' = pendingOttava > 0 ? 'above' : 'below';
			if (currentOctave && (currentOctave.dis !== dis || currentOctave.disPlace !== disPlace)) {
				octaves.push({ dis: currentOctave.dis, disPlace: currentOctave.disPlace, startId: currentOctave.startId, endId: anchorId });
				currentOctave = null;
			}
			if (!currentOctave) currentOctave = { dis, disPlace, startId: anchorId };
			pendingOttava = null;
		} else if (currentOctave?.continued) {
			if (!currentOctave.endToken) currentOctave.startId = anchorId;
			currentOctave.continued = false;
		}
	};

	// Track slur spans - slurs must be encoded as control events in MEI.
	// A single slot can't hold the overlapping/concurrent slurs that piano writing
	// produces (measured up to 3 open at once per voice); a new start while one was
	// open overwrote it and the span was lost. Use a STACK and pair each end to the
	// most-recent open slur (LIFO), matching the hairpin fix. `currentSlur` is kept
	// as a view of the stack top for the existing cross-measure carry plumbing.
	const slurs: SlurSpan[] = [];
	// Slur ends resolved in a LATER measure: the span is emitted where it starts,
	// with a placeholder end id that is filled in once the closing note exists.
	const slurEndReplacements: Record<string, string> = {};
	const openSlurs: { startId: string; token?: string }[] = initialSlurs.map(s => ({ ...s }));
	let currentSlur: { startId: string; token?: string } | null = openSlurs.length ? openSlurs[openSlurs.length - 1] : null;

	// Track arpeggio refs
	const arpeggios: ArpegRef[] = [];

	// Track ornament refs
	const fermatas: FermataRef[] = [];
	const trills: TrillRef[] = [];
	const breaths: BreathRef[] = [];
	const caesuras: CaesuraRef[] = [];
	// Glissando: a note-to-note slide. Record the start note id and close it on the
	// NEXT encoded note (endid), mirroring slur start→end pairing. A trailing
	// glissando with no following note in the layer is dropped (no target).
	const glissandos: GlissRef[] = [];
	let pendingGlissStart: string | null = initialGliss;
	const mordents: MordentRef[] = [];
	const turns: TurnRef[] = [];
	const dynamics: DynamRef[] = [];
	const fingerings: FingerRef[] = [];
	const navigations: NavigationRef[] = [];
	const harmonies: HarmonyRef[] = [];
	const barlines: BarlineRef[] = [];
	const markups: MarkupRef[] = [];
	const pendingMarkups: { content: string; placement?: 'above' | 'below' }[] = [];
	const pendingDynamics: string[] = [];

	// Track current stem direction from context changes
	let currentStemDirection: StemDirection | undefined = undefined;

	// Track current staff for cross-staff notation
	let currentStaff: number = voice.staff || 1;

	// Track in-measure accidentals for cancellation naturals
	const measureAccidentals = new Map<string, string>();

	// Track pending tie pitches (for tie="t" on next note) - initialized from previous measure
	let pendingTiePitches: Pitch[] = [...initialTiePitches];

	// Helper to flush pending markups onto a note ID
	const flushPendingMarkups = (noteId: string) => {
		for (const mkup of pendingMarkups) {
			markups.push({ startid: noteId, content: mkup.content, placement: mkup.placement });
		}
		pendingMarkups.length = 0;
	};

	// Helper to flush pending leading dynamics onto a note ID
	const flushPendingDynamics = (noteId: string) => {
		for (const label of pendingDynamics) {
			dynamics.push({ startid: noteId, label });
		}
		pendingDynamics.length = 0;
	};

	let graceBeamOpen = false;  // Whether a grace note <beam> is open (independent of main beam)

	for (const event of voice.events) {
		// Check for beam start/end in this event (including inside tuplets)
		const { beamStart, beamEnd } = getEventBeamMarks(event);

		// Grace notes have independent beam groups - don't interfere with main beam
		const isGraceNote = event.type === 'note' && (event as NoteEvent).grace;

		if (isGraceNote) {
			// Grace beam: open/close independently, nested inside parent beam if open
			const graceBaseIndent = beamElementOpen ? baseIndent + '    ' : baseIndent;
			if (beamStart && !graceBeamOpen) {
				xml += `${graceBaseIndent}<beam xml:id="${generateId('beam')}">\n`;
				graceBeamOpen = true;
			}
		} else {
			// Close any open grace beam before processing a non-grace event
			if (graceBeamOpen) {
				const graceBaseIndent = beamElementOpen ? baseIndent + '    ' : baseIndent;
				xml += `${graceBaseIndent}</beam>\n`;
				graceBeamOpen = false;
			}

			// Open main beam element if beam starts
			if (beamStart && !beamElementOpen) {
				xml += `${baseIndent}<beam xml:id="${generateId('beam')}">\n`;
				beamElementOpen = true;
			}
		}

		const graceIndentBase = beamElementOpen ? baseIndent + '    ' : baseIndent;
		const currentIndent = graceBeamOpen ? graceIndentBase + '    ' : (beamElementOpen ? baseIndent + '    ' : baseIndent);

		// Staff-scoped ottava: take the shift in force at this event's onset. Only a
		// timed event moves the cursor; context/barlines leave it where it is.
		if (event.type === 'note' || event.type === 'rest' || event.type === 'tuplet' || event.type === 'times' || event.type === 'tremolo') {
			applyStaffOttavaShift();
		}

		switch (event.type) {
			case 'note': {
				const noteEvent = event as NoteEvent;
				// Check if this note should have tie="t" (continues a pending tie). A
				// partial tie (different chord sizes) matches on any shared pitch.
				const tieEnd = pendingTiePitches.length > 0 && noteEvent.pitches.some(p => pitchContinuesTie(p, pendingTiePitches));

				// If there's a pending ottava, apply it BEFORE encoding the note
				applyPendingOttavaShift();

				// For cross-staff notation: set note's staff to currentStaff if different from voice.staff
				const effectiveNoteEvent = currentStaff !== voice.staff
					? { ...noteEvent, staff: currentStaff }
					: noteEvent;

				const eventLyricXml = isGraceNote ? '' : lyricXmlForEvent(lyricCursors, currentIndent + '    ');
			const noteDrumNote = drumNotes?.[currentStaff + staffOffset];
			const result = noteEventToMEI(effectiveNoteEvent, currentIndent, voice.staff, tieEnd, currentStemDirection, keyFifths, currentOttavaShift, measureAccidentals, eventLyricXml, clefOctaveShift(currentClef), tieEnd ? pendingTiePitches : undefined, staffOffset, noteVelocities.get(noteEvent), noteDrumNote);
				xml += result.xml;
				lastNoteId = result.elementId;
				lastNoteTick = ottavaTick;
				extendOttavaEnd(result.elementId);

				// Flush any pending markups onto this note
				flushPendingMarkups(result.elementId);

				// Flush any pending leading dynamics onto this note
				flushPendingDynamics(result.elementId);

				// If there's a pending ottava, start the span on this note
				applyOttavaAnchor(result.elementId);

				// Update pending tie pitches
				if (result.hasTieStart) {
					pendingTiePitches = result.pitches;
				} else if (tieEnd) {
					pendingTiePitches = [];
				}

				// Track hairpin spans
				if (result.hairpin === 'crescStart') {
					openHairpins.push({ form: 'cres', startId: result.elementId });
				} else if (result.hairpin === 'dimStart') {
					openHairpins.push({ form: 'dim', startId: result.elementId });
				} else if ((result.hairpin === 'crescEnd' || result.hairpin === 'dimEnd') && openHairpins.length > 0) {
					const endForm: 'cres' | 'dim' = result.hairpin === 'crescEnd' ? 'cres' : 'dim';
					// Close the most-recent open hairpin of the matching form; if none
					// matches (interleaved/malformed input), fall back to the newest open.
					let idx = -1;
					for (let i = openHairpins.length - 1; i >= 0; i--) {
						if (openHairpins[i].form === endForm) { idx = i; break; }
					}
					if (idx < 0) idx = openHairpins.length - 1;
					const open = openHairpins.splice(idx, 1)[0];
					hairpins.push({
						form: open.form,
						startId: open.startId,
						endId: result.elementId,
					});
				}

				// Track pedal marks (each is independent; a note may carry several,
				// e.g. an up+down pedal bounce at the same beat).
				if (result.pedals) {
					for (const dir of result.pedals) {
						pedals.push({ startId: result.elementId, dir });
					}
				}

				// Track slur spans - end must be processed before start
				// in case a note ends one slur and starts another.
				// Pair an end to the most-recent open slur (LIFO). An end in a LATER
				// measure resolves a placeholder emitted where the slur started.
				if (result.slurEnd && openSlurs.length > 0) {
					const open = openSlurs.pop()!;
					if (open.token) {
						// Already emitted in its start measure: fill in the end id.
						slurEndReplacements[open.token] = result.elementId;
					} else {
						slurs.push({ startId: open.startId, endId: result.elementId });
					}
				}
				if (result.slurStart) {
					// Emit the span here, in its start measure, with a placeholder end
					// that the closing note fills in (possibly in a later measure).
					const token = `__SLUR_END_${generateId('slurEnd')}__`;
					openSlurs.push({ startId: result.elementId, token });
					slurs.push({ startId: result.elementId, endId: token });
				}
				currentSlur = openSlurs.length ? openSlurs[openSlurs.length - 1] : null;

				// Track arpeggio refs
				if (result.arpeggio) {
					arpeggios.push({ plist: result.elementId });
				}

				// Track ornament refs (fermata, trill, mordent, turn)
				if (result.fermata) {
					fermatas.push({
						startid: result.elementId,
						shape: result.fermata === 'short' ? 'angular' : undefined,
					});
				}
				if (result.trill) {
					trills.push({ startid: result.elementId });
				}
				// Breath mark follows this note.
				if (result.breath) {
					breaths.push({ startid: result.elementId });
				}
				if (result.caesura) {
					caesuras.push({ startid: result.elementId });
				}
				// Glissando: close a pending start onto this note, then open a new one
				// if this note itself carries a glissando.
				if (pendingGlissStart) {
					glissandos.push({ startid: pendingGlissStart, endid: result.elementId });
					pendingGlissStart = null;
				}
				if (result.glissando) {
					pendingGlissStart = result.elementId;
				}
				if (result.mordent) {
					mordents.push({
						startid: result.elementId,
						form: result.mordent === 'upper' ? 'upper' : undefined,
					});
				}
				if (result.turn) {
					turns.push({ startid: result.elementId });
				}
				if (result.dynamics) {
					for (const label of result.dynamics) dynamics.push({ startid: result.elementId, label, placement: result.dynamicPlacement });
				}
				// Track fingerings
				for (const fing of result.fingerings) {
					fingerings.push({ startid: result.elementId, finger: fing.finger, placement: fing.placement });
				}
				// Track markups from note marks
				for (const mkup of result.markups) {
					markups.push({ startid: result.elementId, content: mkup.content, placement: mkup.placement });
				}
				// Track navigation marks
				if (result.navigation) {
					navigations.push({ type: result.navigation, placement: result.navigationPlacement, staff: voice.staff || 1 });
				}
				break;
			}
			case 'rest': {
				// For cross-staff notation: pass staff number if different from voice's home staff
				const restCrossStaff = currentStaff !== (voice.staff || 1) ? currentStaff : undefined;
				// A pending ottava shift applies to a rest's gestural octave too.
				applyPendingOttavaShift();
				const restResult = restEventToMEI(event as RestEvent, currentIndent, keyFifths, currentOttavaShift, measureAccidentals, restCrossStaff, clefOctaveShift(currentClef));
				xml += restResult.xml;
				lastNoteId = restResult.elementId;
				lastNoteTick = ottavaTick;
				// An ottava span may open on, run through, or close at a rest (e.g. a
				// span that starts just before LH rests). Anchor it like a note.
				extendOttavaEnd(restResult.elementId);
				applyOttavaAnchor(restResult.elementId);
				// Fermata over a rest (held silence) — emit as a control event on the rest.
				if (restResult.fermata) fermatas.push({ startid: restResult.elementId, shape: restResult.fermata === 'short' ? 'angular' : undefined });
				// Marks written on the rest itself (`r1^\markup "B:"`, `r1\p`).
				for (const mkup of restResult.markups) markups.push({ startid: restResult.elementId, content: mkup.content, placement: mkup.placement });
				dynamics.push(...restResult.dynamics);
				// A leading dynamic/markup attaches to the next event, which may be this rest
				flushPendingMarkups(restResult.elementId);
				flushPendingDynamics(restResult.elementId);
				break;
			}
			case 'tuplet':
			case 'times': {
				// Tuplet can be nested inside beam in MEI: <beam><tuplet>...</tuplet></beam>
				// Pass beamElementOpen to tuplet so it knows not to create its own beam
				// A pending ottava shift applies to the tuplet's notes' written octave.
				applyPendingOttavaShift();
				const tupletResult = tupletEventToMEI(event as TupletEvent, currentIndent, voice.staff, keyFifths, currentStaff, currentOttavaShift, beamElementOpen, measureAccidentals, currentClef, lyricCursors, currentStemDirection, pendingTiePitches, staffLines, drumNotes, staffOffset);
				xml += tupletResult.xml;

				// An ottava span can open on, run through, or close at a tuplet (common
				// in etudes where the 8va covers a whole tuplet run). Anchor the span on
				// the tuplet's FIRST note and let its LAST note close/extend it — without
				// this the entire span was dropped (start/close lived only in case 'note').
				if (tupletResult.firstNoteId) applyOttavaAnchor(tupletResult.firstNoteId);
				if (tupletResult.lastNoteId) extendOttavaEnd(tupletResult.lastNoteId);

				// Propagate clef change from inside the tuplet to the parent tracker
				if (tupletResult.endingClef) {
					currentClef = tupletResult.endingClef as Clef;
				}

				// Flush any pending markups onto the first note of the tuplet
				if (tupletResult.firstNoteId) {
					flushPendingMarkups(tupletResult.firstNoteId);
					flushPendingDynamics(tupletResult.firstNoteId);
					lastNoteId = tupletResult.lastNoteId ?? tupletResult.firstNoteId;
					lastNoteTick = ottavaTick;
				}

				// Replay the tuplet's slur starts/ends in document order so a slur wholly
				// inside the tuplet pairs with itself.
				for (const act of tupletResult.slurActions) {
					if (act.start) {
						openSlurs.push({ startId: act.id });
					} else if (openSlurs.length > 0) {
						const open = openSlurs.pop()!;
						slurs.push({ startId: open.startId, endId: act.id });
					}
				}
				currentSlur = openSlurs.length ? openSlurs[openSlurs.length - 1] : null;

				// Hairpins wholly inside the tuplet: pair ends with the most recent
				// same-form start; force-close anything still open onto the tuplet's
				// last note so the span is not lost.
				for (const endId of tupletResult.hairpinEnds) {
					// Pair with the most recent open hairpin of ANY form: the inner stop
					// has no form of its own.
					const pick = openHairpins.length - 1;
					if (pick >= 0) {
						const open = openHairpins.splice(pick, 1)[0];
						hairpins.push({ form: open.form, startId: open.startId, endId });
					}
				}
				for (const hs of tupletResult.hairpinStarts) openHairpins.push({ form: hs.form, startId: hs.id });

				// A tie opened on the tuplet's last note continues after it.
				pendingTiePitches = tupletResult.pendingTieOut;

				// Collect other control events from tuplet
				dynamics.push(...tupletResult.dynamics);
				fermatas.push(...tupletResult.fermatas);
				trills.push(...tupletResult.trills);
				mordents.push(...tupletResult.mordents);
				turns.push(...tupletResult.turns);
				arpeggios.push(...tupletResult.arpeggios);
				pedals.push(...tupletResult.pedals);
				fingerings.push(...tupletResult.fingerings);
				markups.push(...tupletResult.markups);

				break;
			}
			case 'tremolo':
				xml += tremoloEventToMEI(event as TremoloEvent, currentIndent, keyFifths, currentOttavaShift, measureAccidentals, clefOctaveShift(currentClef), drumNotes?.[currentStaff + staffOffset]);
				break;
			case 'context': {
				const ctx = event as ContextChange;
				// Check for clef changes - emit <clef> element only if different from current
				// and only when on the home staff (don't emit cross-staff clefs into this layer)
				if (ctx.clef && ctx.clef !== currentClef) {
					const layerStaff = voice.staff || 1;
					if (currentStaff === layerStaff) {
						xml += `${currentIndent}<clef xml:id="${generateId('clef')}" ${clefElementAttrs(ctx.clef, staffLines)} />\n`;
					}
					currentClef = ctx.clef;
				}
				// Check for ottava changes
				if (ctx.ottava !== undefined) {
					if (ctx.ottava === 0) {
						// End current ottava span
						if (currentOctave && lastNoteId) {
							if (!currentOctave.emitted) {
								octaves.push({
									dis: currentOctave.dis,
									disPlace: currentOctave.disPlace,
									startId: currentOctave.startId,
									endId: lastNoteId,
								});
							}
							currentOctave = null;
							ottavaExplicitlyClosed = true;  // Mark that we explicitly closed the span
						} else if (currentOctave && currentOctave.emitted) {
							// Stop landed at measure START (no note yet in this layer) but the
							// span was carried+emitted in a PREVIOUS measure: it genuinely ends
							// here. Its deferred endToken was already resolved to the correct
							// last note by extendOttavaEnd as the span ran through prior measures
							// (or by the staff-level carry's endFallbackId), so DON'T rewrite it
							// here — just clear the slot and mark closed, so a later same-value
							// ottava opens a NEW span instead of folding into this one.
							// Without this, sequential cross-measure spans collapse into one
							// (No.57: 18 spans → 8).
							currentOctave = null;
							ottavaExplicitlyClosed = true;
						}
						// Note: if no lastNoteId and not yet emitted (e.g., open+close at
						// measure start with no notes), keep currentOctave alive — it may be
						// continued by a subsequent ottava command with the same value.
						// The shift at this point comes from the staff timeline when one
						// is supplied; only the span (8va line) is this voice's business.
						if (!staffOttavaMap) currentOttavaShift = 0;  // Reset the shift (will be restored if continued)
					} else {
						// Check if this continues an existing span (same value)
						const dis: 8 | 15 = Math.abs(ctx.ottava) === 2 ? 15 : 8;
						const disPlace: 'above' | 'below' = ctx.ottava > 0 ? 'above' : 'below';
						if (currentOctave && currentOctave.dis === dis && currentOctave.disPlace === disPlace) {
							// Continuation - restore the shift and let the existing 8va line reach this measure's first note
							if (!staffOttavaMap) currentOttavaShift = ctx.ottava;
						} else {
							// Different value - start new ottava span (will be applied to next note)
							// If there's an existing span with different value, it will be closed when the note is processed
							pendingOttava = ctx.ottava;
						}
					}
				}
				// Check for stem direction changes
				if (ctx.stemDirection !== undefined) {
					currentStemDirection = ctx.stemDirection;
				}
				// Check for staff changes (cross-staff notation)
				if (ctx.staff !== undefined) {
					currentStaff = ctx.staff;
				}
				// Other context changes are handled at measure level
				break;
			}
			case 'pitchReset':
				// Pitch reset events are only used during pitch resolution in the parser.
				// They don't produce any MEI output - just skip them.
				break;
			case 'barline':
				barlines.push({ style: (event as BarlineEvent).style });
				break;
			case 'harmony':
				// Harmony needs a note ID to attach to - use the last note if available
				if (lastNoteId) {
					harmonies.push({ startid: lastNoteId, text: (event as HarmonyEvent).text });
				}
				break;
			case 'markup': {
				// Markup needs a note ID to attach to
				const mkupEvent = event as MarkupEvent;
				if (lastNoteId) {
					markups.push({
						startid: lastNoteId,
						content: mkupEvent.content,
						placement: mkupEvent.placement,
					});
				} else {
					// No note yet - save as pending, will attach to next note
					pendingMarkups.push({ content: mkupEvent.content, placement: mkupEvent.placement });
				}
			}
				break;

			case 'dynamic': {
				// Standalone (leading) dynamic - attaches to the following note
				const dynEvent = event as DynamicEvent;
				pendingDynamics.push(dynEvent.dynamicType);
			}
				break;
		}

		// Close beam element if beam ends
		if (beamEnd) {
			if (isGraceNote && graceBeamOpen) {
				// Close grace beam
				const graceBaseIndent = beamElementOpen ? baseIndent + '    ' : baseIndent;
				xml += `${graceBaseIndent}</beam>\n`;
				graceBeamOpen = false;
			} else if (!isGraceNote && beamElementOpen) {
				// Close main beam
				xml += `${baseIndent}</beam>\n`;
				beamElementOpen = false;
			}
		}

		// Advance the onset cursor for the staff-scoped ottava schedule. Grace notes
		// keep the onset and only advance the within-onset order — a `\ottava` command
		// written after them belongs later in the stream. Context changes (key, time,
		// clef, tempo) neither advance time nor order: counting them made a command's
		// position incomparable across voices, so a sibling voice's note at the same
		// onset missed the shift (Clair de Lune m37).
		const eventDur = eventTicks(event);
		if (eventDur > 0) { ottavaTick += eventDur; ottavaSub = 0; }
		else if (event.type === 'note' && (event as NoteEvent).grace) ottavaSub++;
	}

	// Close any unclosed grace beam
	if (graceBeamOpen) {
		const graceBaseIndent = beamElementOpen ? baseIndent + '    ' : baseIndent;
		xml += `${graceBaseIndent}</beam>\n`;
	}

	// Close any unclosed beam
	if (beamElementOpen) {
		xml += `${baseIndent}</beam>\n`;
	}

	// Emit one visible octave span for a continuing ottava; a repeated same-value command can extend it to the next measure.
	if (currentOctave && lastNoteId && !currentOctave.emitted) {
		const endToken = `__OTTAVA_END_${generateId('octaveEnd')}__`;
		octaves.push({
			dis: currentOctave.dis,
			disPlace: currentOctave.disPlace,
			startId: currentOctave.startId,
			endId: endToken,
		});
		currentOctave.emitted = true;
		currentOctave.endToken = endToken;
		currentOctave.endFallbackId = lastNoteId;
	}
	const pendingOctave: PendingOctave | null = currentOctave
		? { dis: currentOctave.dis, disPlace: currentOctave.disPlace, startId: currentOctave.startId, shift: currentOttavaShift, continued: true, emitted: currentOctave.emitted, endToken: currentOctave.endToken, endFallbackId: currentOctave.endFallbackId }
		: null;

	// Resolve hairpins still open at layer end. The cross-measure carry supports a
	// single pending hairpin, so keep the OLDEST open span (bottom of stack — most
	// likely to legitimately continue into the next measure) as pendingHairpin, and
	// flush the rest here, ending them at the last note so they aren't dropped
	// (MusicXML files routinely leave wedges unclosed). Without a last note id there
	// is nothing to attach to, so those are unavoidably dropped.
	let pendingHairpin: { form: 'cres' | 'dim'; startId: string } | null = null;
	if (openHairpins.length > 0) {
		pendingHairpin = openHairpins[0];
		for (let i = 1; i < openHairpins.length; i++) {
			if (lastNoteId) {
				hairpins.push({ form: openHairpins[i].form, startId: openHairpins[i].startId, endId: lastNoteId });
			}
		}
	}

	// A slur that opened in an earlier measure is emitted THERE, but its end is only
	// known now: emit it here against a placeholder token that the score-level pass
	// substitutes. (Verovio warns "slur … is not encoded in the measure of its start"
	// when it is emitted at the closing measure instead.)
	xml += `${indent}</layer>\n`;
	return { xml, hairpins, pedals, octaves, slurs, arpeggios, fermatas, trills, breaths, caesuras, glissandos, mordents, turns, dynamics, fingerings, navigations, harmonies, barlines, markups, pendingTiePitches, pendingSlur: openSlurs.map(s => ({ startId: s.startId, token: s.token })), slurEndReplacements, pendingGliss: pendingGlissStart, pendingHairpin, pendingOctave, ottavaExplicitlyClosed, endingClef: currentClef, lastNoteId, lastNoteTick, currentOttavaShift, octaveEndReplacements };
};

// Staff result type
interface StaffResult {
	xml: string;
	slurEndReplacements: Record<string, string>;
	hairpins: HairpinSpan[];
	pedals: PedalMark[];
	octaves: OctaveSpan[];
	slurs: SlurSpan[];
	arpeggios: ArpegRef[];
	fermatas: FermataRef[];
	trills: TrillRef[];
	breaths: BreathRef[];
	caesuras: CaesuraRef[];
	glissandos: GlissRef[];
	mordents: MordentRef[];
	turns: TurnRef[];
	dynamics: DynamRef[];
	fingerings: FingerRef[];
	navigations: NavigationRef[];
	harmonies: HarmonyRef[];
	barlines: BarlineRef[];
	markups: MarkupRef[];
	pendingTies: TieState;  // For cross-measure tie tracking
	pendingSlurs: SlurState;  // For cross-measure slur tracking
	pendingGlisses: GlissState;  // For cross-measure glissando tracking
	pendingHairpins: HairpinState;  // For cross-measure hairpin tracking
	pendingOctaves: OttavaState;  // For cross-measure ottava span tracking
	ottavaExplicitlyClosed: Record<string, boolean>;  // Track which layers had ottava explicitly closed
	lastNoteIds: Record<string, string | null>;  // For cross-measure ottava span end tracking
	lastNoteTicks: Record<string, number>;  // Onset of each layer's last note
	staffLastNoteId: string | null;  // Rightmost note/rest across all voices of the staff
	octaveEndReplacements: Record<string, string>;
	endingClef?: Clef;  // For cross-measure clef tracking
}

// Shift schedule of one staff's `\ottava` commands, merged across its voices.
type OttavaSchedule = { points: { tick: number; sub: number; shift: number }[]; initial: number };

// Merge every voice's ottava changes into one onset-based schedule, seeded by the
// shift carried from the previous measure. `sub` is the index among same-onset
// events (only grace notes may order events within an onset).
const buildOttavaSchedule = (voices: Voice[], staffN: number, ottavaState: OttavaState): OttavaSchedule => {
	const points: { tick: number; sub: number; shift: number }[] = [];
	for (const voice of voices) {
		let tick = 0;
		let sub = 0;
		for (const ev of voice.events) {
			if (ev.type === 'context' && (ev as ContextChange).ottava !== undefined) {
				points.push({ tick, sub, shift: (ev as ContextChange).ottava as number });
			}
			const dur = eventTicks(ev);
			if (dur > 0) { tick += dur; sub = 0; }
			else if (ev.type === 'note' && (ev as NoteEvent).grace) sub++;
		}
	}
	points.sort((a, b) => a.tick - b.tick || a.sub - b.sub);
	const carried = voices
		.map((_, i) => ottavaState[`${staffN}-${i + 1}`])
		.find((o): o is PendingOctave => !!o);
	return { points, initial: carried ? carried.shift : 0 };
};

// Encode a staff
const encodeStaff = (voices: Voice[], staffN: number, indent: string, tieState: TieState = {}, slurState: SlurState = {}, hairpinState: HairpinState = {}, ottavaState: OttavaState = {}, keyFifths: number = 0, initialClef?: Clef, glissState: GlissState = {}, staffOffset: number = 0, staffOttavaMap: Record<number, OttavaSchedule> | null = null, staffLines: number = 5, drumNotes?: Record<number, number>): StaffResult => {
	const staffId = generateId("staff");
	let xml = `${indent}<staff xml:id="${staffId}" n="${staffN}">\n`;
	const allHairpins: HairpinSpan[] = [];
	const allPedals: PedalMark[] = [];
	const allOctaves: OctaveSpan[] = [];
	const allSlurs: SlurSpan[] = [];
	const allArpeggios: ArpegRef[] = [];
	const allFermatas: FermataRef[] = [];
	const allTrills: TrillRef[] = [];
	const allBreaths: BreathRef[] = [];
	const allCaesuras: CaesuraRef[] = [];
	const allGlissandos: GlissRef[] = [];
	const allMordents: MordentRef[] = [];
	const allTurns: TurnRef[] = [];
	const allDynamics: DynamRef[] = [];
	const allFingerings: FingerRef[] = [];
	const allNavigations: NavigationRef[] = [];
	const allHarmonies: HarmonyRef[] = [];
	const allBarlines: BarlineRef[] = [];
	const allMarkups: MarkupRef[] = [];
	const pendingTies: TieState = {};
	const pendingSlurs: SlurState = {};
	const pendingGlisses: GlissState = {};
	const pendingHairpins: HairpinState = {};
	const pendingOctaves: OttavaState = {};
	const ottavaExplicitlyClosed: Record<string, boolean> = {};
	const lastNoteIds: Record<string, string | null> = {};
	const lastNoteTicks: Record<string, number> = {};
	const octaveEndReplacements: Record<string, string> = {};
	const slurEndReplacements: Record<string, string> = {};
	let endingClef: Clef | undefined = initialClef;

	if (voices.length === 0) {
		xml += `${indent}    <layer xml:id="${generateId('layer')}" n="1" />\n`;
	} else {
		// `\ottava` is staff-scoped in LilyPond: a change written in one voice sounds
		// for every voice on the staff (and is drawn once). The measure builds one
		// schedule per staff (see encodeMeasure) so a cross-staff note printed on
		// another staff can take THAT staff's shift; fall back to this staff alone.
		const staffOttava = staffOttavaMap || { [staffN]: buildOttavaSchedule(voices, staffN, ottavaState) };

		voices.forEach((voice, vi) => {
			const layerN = vi + 1;
			const tieKey = `${staffN}-${layerN}`;
			const initialTies = tieState[tieKey] || [];
			const initialSlur = slurState[tieKey] || [];
			const initialHairpin = hairpinState[tieKey] || null;
			const initialOctave = ottavaState[tieKey] || null;
			const initialGliss = glissState[tieKey] || null;
			const result = encodeLayer(voice, layerN, indent + '    ', initialTies, keyFifths, endingClef, initialSlur, initialHairpin, initialOctave, initialGliss, staffOffset, staffOttava, staffLines, drumNotes);
			xml += result.xml;
			allHairpins.push(...result.hairpins);
			allPedals.push(...result.pedals);
			allOctaves.push(...result.octaves);
			allSlurs.push(...result.slurs);
			allArpeggios.push(...result.arpeggios);
			allFermatas.push(...result.fermatas);
			allTrills.push(...result.trills);
			allBreaths.push(...result.breaths);
			allCaesuras.push(...result.caesuras);
			allGlissandos.push(...result.glissandos);
			allMordents.push(...result.mordents);
			allTurns.push(...result.turns);
			allDynamics.push(...result.dynamics);
			allFingerings.push(...result.fingerings);
			allNavigations.push(...result.navigations);
			allHarmonies.push(...result.harmonies);
			allBarlines.push(...result.barlines);
			allMarkups.push(...result.markups);
			Object.assign(octaveEndReplacements, result.octaveEndReplacements);
			Object.assign(slurEndReplacements, result.slurEndReplacements);
			// Track pending ties for this layer
			if (result.pendingTiePitches.length > 0) {
				pendingTies[tieKey] = result.pendingTiePitches;
			}
			// Track pending slurs for this layer
			// Always record (even empty) so a measure that closed all its slurs
			// clears the carried stack rather than leaving a stale open slur.
			pendingSlurs[tieKey] = result.pendingSlur;
			pendingGlisses[tieKey] = result.pendingGliss;
			// Track pending hairpins for this layer. ALWAYS record, even when nothing is
			// left open: skipping the empty case left the previous measure's span in the
			// carry, so the next `\<` resumed from a stale start instead of its own.
			pendingHairpins[tieKey] = result.pendingHairpin;
			// Track pending ottava spans for this layer
			if (result.pendingOctave) {
				pendingOctaves[tieKey] = result.pendingOctave;
			}
			// Track if ottava was explicitly closed in this layer
			if (result.ottavaExplicitlyClosed) {
				ottavaExplicitlyClosed[tieKey] = true;
			}
			// Track last note IDs for this layer (for closing ottava spans)
			lastNoteIds[tieKey] = result.lastNoteId;
			lastNoteTicks[tieKey] = result.lastNoteTick;
			// Track ending clef for cross-measure tracking
			if (result.endingClef) {
				endingClef = result.endingClef;
			}
		});
	}

	let staffLastNoteId: string | null = null;
	{
		// Ottava spans are staff-scoped, so their endpoint must reach the staff's
		// rightmost note — the declaring voice's own last note may be a whole note
		// sounding from beat 1 (start == end, a degenerate line) while another voice
		// still has notes later in the bar.
		let bestTick = -1;
		for (const [key, id] of Object.entries(lastNoteIds)) {
			if (!id) continue;
			const tick = lastNoteTicks[key] ?? -1;
			if (tick >= bestTick) {
				bestTick = tick;
				staffLastNoteId = id;
			}
		}
	}

	xml += `${indent}</staff>\n`;
	return {
		xml,
		slurEndReplacements,
		hairpins: allHairpins,
		pedals: allPedals,
		octaves: allOctaves,
		slurs: allSlurs,
		arpeggios: allArpeggios,
		fermatas: allFermatas,
		trills: allTrills,
		breaths: allBreaths,
		caesuras: allCaesuras,
		glissandos: allGlissandos,
		mordents: allMordents,
		turns: allTurns,
		dynamics: allDynamics,
		fingerings: allFingerings,
		navigations: allNavigations,
		harmonies: allHarmonies,
		barlines: allBarlines,
		markups: allMarkups,
		pendingTies,
		pendingSlurs,
		pendingGlisses,
		pendingHairpins,
		pendingOctaves,
		ottavaExplicitlyClosed,
		lastNoteIds,
		lastNoteTicks,
		staffLastNoteId,
		octaveEndReplacements,
		endingClef,
	};
};


// Tempo text to BPM mapping (approximate values based on musical convention)
const TEMPO_TEXT_TO_BPM: Record<string, number> = {
	// Very slow
	'grave': 35,
	'largo': 50,
	'larghetto': 63,
	'lento': 52,
	'adagio': 70,
	// Slow to moderate
	'andante': 92,
	'andantino': 96,
	'moderato': 114,
	// Fast
	'allegretto': 116,
	'allegro': 138,
	'vivace': 166,
	'presto': 184,
	'prestissimo': 208,
};

// Infer BPM from tempo text
const inferBpmFromText = (text: string): number | undefined => {
	const lowerText = text.toLowerCase();
	for (const [keyword, bpm] of Object.entries(TEMPO_TEXT_TO_BPM)) {
		if (lowerText.includes(keyword)) {
			return bpm;
		}
	}
	return undefined;
};

// Generate tempo element
const generateTempoElement = (tempo: Tempo, indent: string, staff: number = 1): string => {
	let attrs = `xml:id="${generateId('tempo')}" tstamp="1" staff="${staff}"`;

	// Determine BPM: use explicit value or infer from text
	let bpm = tempo.bpm;
	if (!bpm && tempo.text) {
		bpm = inferBpmFromText(tempo.text);
	}

	// Add BPM if available
	// midi.bpm is quarter notes per minute (Verovio plays from it), so a dotted or
	// non-quarter beat is converted; mm/mm.unit/mm.dots keep the written marking.
	if (bpm) {
		attrs += ` midi.bpm="${quarterBpm({ ...tempo, bpm })}"`;
		if (tempo.beat) {
			attrs += ` mm="${bpm}" mm.unit="${tempo.beat.division}"`;
			if (tempo.beat.dots) attrs += ` mm.dots="${tempo.beat.dots}"`;
		}
	}

	// Generate content
	let content = '';
	if (tempo.text) {
		content = escapeXml(tempo.text);
	}
	if (tempo.beat && tempo.bpm) {
		const beatSymbol = tempo.beat.division === 4 ? '♩' : tempo.beat.division === 2 ? '𝅗𝅥' : '♪';
		if (content) content += ' ';
		content += `${beatSymbol}${'.'.repeat(tempo.beat.dots || 0)} = ${tempo.bpm}`;
	}

	if (content) {
		return `${indent}<tempo ${attrs}>${content}</tempo>\n`;
	}
	return `${indent}<tempo ${attrs} />\n`;
};

// Clef state for cross-measure clef tracking - maps staff number to current clef
type ClefState = Record<number, Clef>;

// The leading clef change of a measure, per global staff: a \clef that appears
// before the first note/rest of its voice, attributed to the staff the voice is
// on at that point (a leading \staff switch moves it). A clef change occurring
// *after* notes is a mid-measure change; it stays a <clef> element in its layer
// and becomes the carried clef for the next measure via clefState.
//
// Leading changes are emitted as a between-measure <scoreDef>/<staffDef>, never
// as a layer <clef>, for two reasons:
//   - Verovio scopes a layer <clef> to that layer only. With the change written
//     in voice 1 alone, voice 2 kept the previous clef and was drawn at the
//     wrong staff position.
//   - Verovio applies a transposition (trans.*) only from <staffDef>, never from
//     a mid-measure <clef> element.
const measureLeadingClefs = (measure: Measure, partInfos: PartInfo[]): { clefs: Record<number, string>; lines: Record<number, number> } => {
	const clefs: Record<number, string> = {};
	const lines: Record<number, number> = {};
	for (let pi = 0; pi < measure.parts.length; pi++) {
		const partOffset = partInfos[pi]?.staffOffset || 0;
		for (const voice of measure.parts[pi].voices) {
			let staff = voice.staff || 1;
			for (const event of voice.events) {
				if (event.type === 'note' || event.type === 'rest' ||
					event.type === 'tuplet' || event.type === 'times' || event.type === 'tremolo') {
					break; // notes have started; a later clef change is mid-measure
				}
				if (event.type === 'context') {
					const ctx = event as ContextChange;
					if (ctx.staff !== undefined) staff = ctx.staff;
					if (ctx.clef) clefs[partOffset + staff] = ctx.clef;
					// A \staffLineCount at the head of a bar applies from that bar on.
					if (ctx.staffLines !== undefined) lines[partOffset + staff] = ctx.staffLines;
				}
			}
		}
	}
	return { clefs, lines };
};


// Barline style to MEI @right attribute mapping
const BARLINE_TO_MEI: Record<string, string> = {
	'': 'invis',
	'|': 'single',
	'||': 'dbl',
	'|.': 'end',
	'.|:': 'rptstart',
	':|.': 'rptend',
	':..:|': 'rptboth',
	':..:': 'rptboth',
};

// Encode a measure
// encodeMeasure accepts mutable tieState, slurState, hairpinState, ottavaState and clefState that persist across measures
const encodeMeasure = (measure: Measure, measureN: number, indent: string, totalStaves: number, tieState: TieState, slurState: SlurState, hairpinState: HairpinState, ottavaState: OttavaState, keyFifths: number = 0, partInfos: PartInfo[] = [], clefState: ClefState = {}, octaveEndReplacements: Record<string, string> = {}, measureIds?: string[], glissState: GlissState = {}, barHidden: boolean = false, meterUnit: number = 4, slurEndReplacements: Record<string, string> = {}, linesByStaff: Record<number, number> = {}, drumNotes?: Record<number, number>): string => {
	const measureId = generateId("measure");
	if (measureIds) measureIds.push(measureId);
	let staffContent = '';  // Build staff content first, then add measure tag with barline
	const allHairpins: HairpinSpan[] = [];
	const allPedals: PedalMark[] = [];
	const allOctaves: OctaveSpan[] = [];
	const allSlurs: SlurSpan[] = [];
	const allArpeggios: ArpegRef[] = [];
	const allFermatas: FermataRef[] = [];
	const allTrills: TrillRef[] = [];
	const allBreaths: BreathRef[] = [];
	const allCaesuras: CaesuraRef[] = [];
	const allGlissandos: GlissRef[] = [];
	const allMordents: MordentRef[] = [];
	const allTurns: TurnRef[] = [];
	const allDynamics: DynamRef[] = [];
	const allFingerings: FingerRef[] = [];
	const allNavigations: NavigationRef[] = [];
	const allHarmonies: HarmonyRef[] = [];
	const allBarlines: BarlineRef[] = [];
	const allMarkups: MarkupRef[] = [];

	// Extract tempo from context changes (track which staff it came from)
	let measureTempo: Tempo | undefined;
	let tempoStaff = 1;
	for (let pi = 0; pi < measure.parts.length; pi++) {
		const part = measure.parts[pi];
		const partOffset = partInfos[pi]?.staffOffset || 0;
		for (const voice of part.voices) {
			const localStaff = voice.staff || 1;
			const globalStaff = partOffset + localStaff;
			for (const event of voice.events) {
				if (event.type === 'context') {
					const ctx = event as ContextChange;
					if (ctx.tempo) {
						measureTempo = ctx.tempo;
						tempoStaff = globalStaff;
					}
				}
			}
		}
	}

	// Group voices by global staff (local staff + part offset)
	const voicesByStaff: Record<number, Voice[]> = {};
	const staffOffsets: Record<number, number> = {};
	for (let pi = 0; pi < measure.parts.length; pi++) {
		const part = measure.parts[pi];
		const partOffset = partInfos[pi]?.staffOffset || 0;
		for (const voice of part.voices) {
			const localStaff = voice.staff || 1;
			const globalStaff = partOffset + localStaff;
			staffOffsets[globalStaff] = partOffset;
			if (!voicesByStaff[globalStaff]) {
				voicesByStaff[globalStaff] = [];
			}
			voicesByStaff[globalStaff].push(voice);
		}
	}

	// `\ottava` is staff-scoped AND a note follows the staff it is PRINTED on, so a
	// cross-staff note under another staff's `\ottava` takes that staff's shift.
	// Build every staff's schedule up front and hand the whole map to each layer.
	const staffOttavaMap: Record<number, OttavaSchedule> = {};
	for (let si = 1; si <= totalStaves; si++) {
		staffOttavaMap[si] = buildOttavaSchedule(voicesByStaff[si] || [], si, ottavaState);
	}

	// Encode each staff, passing and updating tie state, slur state, hairpin state, ottava state and clef state
	for (let si = 1; si <= totalStaves; si++) {
		const voices = voicesByStaff[si] || [];
		const initialClef = clefState[si];
		const result = encodeStaff(voices, si, indent + '    ', tieState, slurState, hairpinState, ottavaState, keyFifths, initialClef, glissState, staffOffsets[si] || 0, staffOttavaMap, linesByStaff[si] ?? 5, drumNotes);
		staffContent += result.xml;
		allHairpins.push(...result.hairpins);
		allPedals.push(...result.pedals);
		allOctaves.push(...result.octaves);
		allSlurs.push(...result.slurs);
		allArpeggios.push(...result.arpeggios);
		allFermatas.push(...result.fermatas);
		allTrills.push(...result.trills);
		allBreaths.push(...result.breaths);
		allCaesuras.push(...result.caesuras);
		allGlissandos.push(...result.glissandos);
		allMordents.push(...result.mordents);
		allTurns.push(...result.turns);
		allDynamics.push(...result.dynamics);
		allFingerings.push(...result.fingerings);
		allNavigations.push(...result.navigations);
		allHarmonies.push(...result.harmonies);
		allBarlines.push(...result.barlines);
		allMarkups.push(...result.markups);
		Object.assign(octaveEndReplacements, result.octaveEndReplacements);
		Object.assign(slurEndReplacements, result.slurEndReplacements);
		// Update tie state with pending ties from this staff
		Object.assign(tieState, result.pendingTies);
		// Update slur state with pending slurs from this staff
		Object.assign(slurState, result.pendingSlurs);
		Object.assign(glissState, result.pendingGlisses);
		// Update hairpin state with pending hairpins from this staff
		Object.assign(hairpinState, result.pendingHairpins);
		// Update ottava state with pending octaves from this staff.
		// encodeLayer already emits measure-local octave spans, so keep the next measure's start independent.
		const currentStaffPrefix = `${si}-`;
		for (const [key, pending] of Object.entries(result.pendingOctaves)) {
			if (pending) {
				// A staff-scoped span must reach the staff's rightmost note, not just
				// the declaring voice's last one.
				const endFallback = result.staffLastNoteId || pending.endFallbackId;
				if (pending.endToken && endFallback && !octaveEndReplacements[pending.endToken]) {
					octaveEndReplacements[pending.endToken] = endFallback;
				}
				ottavaState[key] = pending;
			}
		}
		// For layers in this staff that had pending octaves but didn't in this measure, close the spans
		for (const [key, pending] of Object.entries(ottavaState)) {
			// Only process keys for the current staff
			if (key.startsWith(currentStaffPrefix) && pending && !result.pendingOctaves[key]) {
				// Check if the span was already explicitly closed in encodeLayer
				// If so, don't generate another span (it was already pushed to octaves in encodeLayer)
				if (!result.ottavaExplicitlyClosed[key]) {
					// Ottava ended without explicit close - generate the closing span
					const lastNoteId = result.staffLastNoteId || result.lastNoteIds[key];
					if (lastNoteId) {
						allOctaves.push({
							dis: pending.dis,
							disPlace: pending.disPlace,
							startId: pending.startId,
							endId: lastNoteId,
						});
					}
				}
				delete ottavaState[key];
			}
		}
		// Update clef state with ending clef from this staff
		if (result.endingClef) {
			clefState[si] = result.endingClef;
		}
	}

	// Generate tempo element if present
	if (measureTempo) {
		staffContent += generateTempoElement(measureTempo, indent + '    ', tempoStaff);
	}

	// Generate hairpin control events
	for (const hp of allHairpins) {
		staffContent += `${indent}    <hairpin xml:id="${generateId('hairpin')}" form="${hp.form}" startid="#${hp.startId}" endid="#${hp.endId}" />\n`;
	}

	// Generate pedal control events (each mark is independent)
	for (const ped of allPedals) {
		staffContent += `${indent}    <pedal xml:id="${generateId('pedal')}" dir="${ped.dir}" startid="#${ped.startId}" />\n`;
	}

	// Generate octave control events
	for (const oct of allOctaves) {
		staffContent += `${indent}    <octave xml:id="${generateId('octave')}" dis="${oct.dis}" dis.place="${oct.disPlace}" startid="#${oct.startId}" endid="#${oct.endId}" />\n`;
	}

	// Generate slur control events
	for (const sl of allSlurs) {
		staffContent += `${indent}    <slur xml:id="${generateId('slur')}" startid="#${sl.startId}" endid="#${sl.endId}" />\n`;
	}

	// Generate arpeggio control events
	for (const arp of allArpeggios) {
		staffContent += `${indent}    <arpeg xml:id="${generateId('arpeg')}" plist="#${arp.plist}" />\n`;
	}

	// Generate fermata control events
	for (const ferm of allFermatas) {
		const shapeAttr = ferm.shape ? ` shape="${ferm.shape}"` : '';
		staffContent += `${indent}    <fermata xml:id="${generateId('fermata')}" startid="#${ferm.startid}"${shapeAttr} />\n`;
	}

	// Generate trill control events
	for (const tr of allTrills) {
		staffContent += `${indent}    <trill xml:id="${generateId('trill')}" startid="#${tr.startid}" />\n`;
	}

	// Generate breath marks (the breath follows its startid note)
	for (const br of allBreaths) {
		staffContent += `${indent}    <breath xml:id="${generateId('breath')}" startid="#${br.startid}" />\n`;
	}

	// Caesura (railroad tracks), same shape as a breath mark
	for (const ca of allCaesuras) {
		staffContent += `${indent}    <caesura xml:id="${generateId('caesura')}" startid="#${ca.startid}" />\n`;
	}

	// Generate glissando spans (note-to-note slide)
	for (const gl of allGlissandos) {
		staffContent += `${indent}    <gliss xml:id="${generateId('gliss')}" startid="#${gl.startid}" endid="#${gl.endid}" />\n`;
	}

	// Generate mordent control events
	for (const mord of allMordents) {
		const formAttr = mord.form ? ` form="${mord.form}"` : '';
		staffContent += `${indent}    <mordent xml:id="${generateId('mordent')}" startid="#${mord.startid}"${formAttr} />\n`;
	}

	// Generate turn control events
	for (const tu of allTurns) {
		staffContent += `${indent}    <turn xml:id="${generateId('turn')}" startid="#${tu.startid}" />\n`;
	}

	// Generate dynamic control events
	for (const dyn of allDynamics) {
		const placeAttr = dyn.placement ? ` place="${dyn.placement}"` : '';
		staffContent += `${indent}    <dynam xml:id="${generateId('dynam')}" startid="#${dyn.startid}"${placeAttr}>${dyn.label}</dynam>\n`;
	}

	// Generate fingering control events
	for (const fing of allFingerings) {
		const placeAttr = fing.placement ? ` place="${fing.placement}"` : '';
		staffContent += `${indent}    <fing xml:id="${generateId('fing')}" startid="#${fing.startid}"${placeAttr}>${fing.finger}</fing>\n`;
	}

	// Generate dir elements for navigation marks (coda, segno)
	for (const nav of allNavigations) {
		// A <dir> with the SMuFL glyph. Verovio 6.2.0 ignores <repeatMark> entirely
		// ("Element <repeatMark> is unknown and will be ignored"), so this stays a <dir>;
		// place and staff are what put it over the right staff.
		const glyph = nav.type === 'coda' ? '𝄌' : '𝄋';  // Unicode coda/segno symbols
		const placeAttr = nav.placement ? ` place="${nav.placement}"` : '';
		const staffAttr = nav.staff ? ` staff="${nav.staff}"` : '';
		staffContent += `${indent}    <dir xml:id="${generateId('dir')}" tstamp="1"${placeAttr}${staffAttr}>${glyph}</dir>\n`;
	}

	// Generate harm elements for chord symbols
	for (const harm of allHarmonies) {
		staffContent += `${indent}    <harm xml:id="${generateId('harm')}" startid="#${harm.startid}">${escapeXml(harm.text)}</harm>\n`;
	}

	// Figured bass (\\figures): one <harm><fb> per figure group, placed by tstamp in
	// the current meter's beat unit (6/8 counts eighths: dotted quarters at 1 and 4).
	staffContent += encodeFigureLanes(measure, partInfos, meterUnit, indent + '    ');

	// Generate dir elements for markups
	for (const mkup of allMarkups) {
		const placeAttr = mkup.placement ? ` place="${mkup.placement}"` : '';
		staffContent += `${indent}    <dir xml:id="${generateId('dir')}" startid="#${mkup.startid}"${placeAttr}>${escapeXml(mkup.content)}</dir>\n`;
	}

	// Determine barline attribute from collected barlines. Under \\omit Score.BarLine
	// the right barline is hidden whatever its style, as in LilyPond.
	let barlineAttr = '';
	if (barHidden) {
		barlineAttr = ' right="invis"';
	} else if (allBarlines.length > 0) {
		const lastBarline = allBarlines[allBarlines.length - 1];
		const meiBarline = BARLINE_TO_MEI[lastBarline.style];
		if (meiBarline && meiBarline !== 'single') {
			barlineAttr = ` right="${meiBarline}"`;
		}
	}

	// Build final XML with measure tag including barline
	let xml = `${indent}<measure xml:id="${measureId}" n="${measureN}"${barlineAttr}>\n`;
	xml += staffContent;
	xml += `${indent}</measure>\n`;
	return xml;
};


const FIGURE_ACCIDENTAL_TEXT: Record<string, string> = { sharp: '♯', flat: '♭', natural: '♮' };

// <harm staff tstamp place><fb><f>…</f></fb></harm> for every \\figures lane of
// the measure. Accidentals are Unicode ♯ ♭ ♮, which Verovio draws as SMuFL
// figured-bass glyphs (ASCII #/b/n would stay plain text), placed before the
// number as LilyPond draws <6+>.
const encodeFigureLanes = (measure: Measure, partInfos: PartInfo[], meterUnit: number, indent: string): string => {
	let xml = '';
	for (let pi = 0; pi < measure.parts.length; pi++) {
		const partOffset = partInfos[pi]?.staffOffset || 0;
		for (const voice of measure.parts[pi].voices) {
			if (!voice.figures) continue;
			const staffN = partOffset + (voice.staff || 1);
			for (const lane of voice.figures) {
				let at = 0;	// whole notes from the start of the measure
				for (const g of lane.groups) {
					const len = (1 / g.duration.division) * (2 - 2 ** -(g.duration.dots || 0));
					if (g.lines) {
						const tstamp = +(1 + at * meterUnit).toFixed(4);
						const lines = g.lines.map(l =>
							`<f>${l.accidental ? FIGURE_ACCIDENTAL_TEXT[l.accidental] : ''}${l.number !== undefined ? l.number : ''}</f>`).join('');
						xml += `${indent}<harm xml:id="${generateId('harm')}" staff="${staffN}" tstamp="${tstamp}" place="${lane.placement}"><fb>${lines}</fb></harm>\n`;
					}
					at += len;
				}
			}
		}
	}
	return xml;
};

// Part structure info for encoding
interface PartInfo {
	maxStaff: number;      // Maximum staff number within this part
	staffOffset: number;   // Global staff number offset (0-based)
	clefs: Record<number, Clef>;  // Local staff -> clef mapping
	lines: Record<number, number>;  // Local staff -> staff line count (\staffLineCount)
}

// Analyze document to get part structure
const analyzePartStructure = (doc: LilyletDoc): PartInfo[] => {
	// Find maximum number of parts in any measure
	let maxParts = 0;
	for (const measure of doc.measures) {
		maxParts = Math.max(maxParts, measure.parts.length);
	}

	// Initialize part info
	const partInfos: PartInfo[] = [];
	for (let i = 0; i < maxParts; i++) {
		partInfos.push({ maxStaff: 1, staffOffset: 0, clefs: {}, lines: {} });
	}

	// Analyze each measure to find max staff per part and clefs
	const firstMeasureIndex = 0;
	for (const [mi, measure] of doc.measures.entries()) {
		for (let pi = 0; pi < measure.parts.length; pi++) {
			const part = measure.parts[pi];
			for (const voice of part.voices) {
				let currentStaff = voice.staff || 1;
				partInfos[pi].maxStaff = Math.max(partInfos[pi].maxStaff, currentStaff);

				// Scan context changes for staff switches and clefs
				for (const event of voice.events) {
					if (event.type === 'context') {
						const ctx = event as ContextChange;
						if (ctx.staff !== undefined) {
							currentStaff = ctx.staff;
							partInfos[pi].maxStaff = Math.max(partInfos[pi].maxStaff, currentStaff);
						}
						if (ctx.clef && !partInfos[pi].clefs[currentStaff]) {
							// Only set if not already set - take the FIRST clef per staff
							partInfos[pi].clefs[currentStaff] = ctx.clef;
						}
						if (mi === firstMeasureIndex && ctx.staffLines !== undefined && partInfos[pi].lines[currentStaff] === undefined) {
							// The line count in force when the piece opens; later changes are
							// picked up by the measure loop, not here.
							partInfos[pi].lines[currentStaff] = ctx.staffLines;
						}
					}
				}
			}
		}
	}

	// Calculate staff offsets
	let offset = 0;
	for (const info of partInfos) {
		info.staffOffset = offset;
		offset += info.maxStaff;
	}

	return partInfos;
};

// MEI staffGrp @symbol for a layout group type (Default → none; Square → bracketsq).
const LAYOUT_SYMBOL: (string | null)[] = [null, "brace", "bracket", "bracketsq"];

// MIDI channel allocator: assigns one channel per distinct GM program so that
// instruments get separate timbres. Verovio defaults every staff to channel 0
// unless <instrDef midi.channel> is set, which would make all ProgramChanges
// collide on one channel (only the last program would sound). We dedup by
// program number — duplicate desks (e.g. two "Violins" staves) share a channel
// — and skip channel 9 (the GM percussion channel) for pitched instruments.
interface ChannelAllocator {
	byProgram: Map<number, number>;
	nextChannel: number;
}

const newChannelAllocator = (): ChannelAllocator => ({ byProgram: new Map(), nextChannel: 0 });

// Channel for a program: reuse the channel already assigned to that program,
// else take the next free channel (skipping 9). Wraps past 16 as graceful
// degradation for scores with more than 15 distinct timbres.
const allocChannel = (alloc: ChannelAllocator, program: number): number => {
	const existing = alloc.byProgram.get(program);
	if (existing !== undefined) return existing;
	let ch = alloc.nextChannel;
	if (ch % 16 === 9) ch++;		// skip GM drum channel
	const assigned = ch % 16;
	alloc.byProgram.set(program, assigned);
	alloc.nextChannel = ch + 1;
	return assigned;
};

// Build <label>/<labelAbbr> child XML for an instrument entry, or "" if none.
// Also emit an <instrDef midi.instrnum midi.channel> sibling so Verovio's MIDI
// export assigns the timbre on its own channel (it honors only the numeric
// @midi.instrnum; without @midi.channel, or without an instrDef at all, a part
// inherits the previous part's channel and program). Percussion instruments go
// to GM channel 9 with kit 0; names that don't resolve to a GM program keep
// Verovio's default program 0 (piano), but still get a pinned channel so they
// don't silently borrow the preceding instrument's timbre.
const instrumentLabelXML = (
	instr: InstrumentName | undefined,
	indent: string,
	channels?: ChannelAllocator,
): string => {
	if (!instr) return "";
	let xml = `${indent}<label>${escapeXml(instr.name)}</label>\n`;
	if (instr.shortName !== undefined) {
		xml += `${indent}<labelAbbr>${escapeXml(instr.shortName)}</labelAbbr>\n`;
	}
	if (isPercussionInstrument(instr.name)) {
		const chanAttr = channels ? ` midi.channel="${PERCUSSION_CHANNEL}"` : "";
		xml += `${indent}<instrDef xml:id="${generateId("instrdef")}" midi.instrnum="0"${chanAttr} />\n`;
		return xml;
	}
	const program = gmProgramOf(instr.name) ?? 0;
	const chanAttr = channels ? ` midi.channel="${allocChannel(channels, program)}"` : "";
	xml += `${indent}<instrDef xml:id="${generateId("instrdef")}" midi.instrnum="${program}"${chanAttr} />\n`;
	return xml;
};

// Recursively emit a <staffGrp>/<staffDef> tree from a parsed [staves] layout group.
// `staffDefAttrs` maps a leaf staff index (0-based, in layout order) to the attribute
// string for the matching global staff's <staffDef>. `instruments` maps a layout group
// key (staffLayout's groupKey: a staff id or range) to its instrument name; matching
// names are emitted as <label>/<labelAbbr> on the staffGrp (groups) or staffDef (leaves).
// bar.thru reflects the group's conjunction (Solid).
const layoutGroupToMEI = (
	group: StaffGroup,
	staffDefAttrs: string[],
	leafCounter: { i: number },
	indent: string,
	instruments: { [key: string]: InstrumentName },
	channels: ChannelAllocator,
): string => {
	const isLeaf = !!group.staff && (!group.subs || group.subs.length === 0);
	const instr = group.key !== undefined ? instruments[group.key] : undefined;

	// A leaf with no grouping symbol (Default) emits just the next staffDef (with label).
	if (isLeaf && (group.type === StaffGroupType.Default || !LAYOUT_SYMBOL[group.type])) {
		return staffDefWithLabel(staffDefAttrs[leafCounter.i++], instr, indent, channels);
	}

	const symbol = LAYOUT_SYMBOL[group.type] ? ` symbol="${LAYOUT_SYMBOL[group.type]}"` : "";
	const barThru = (group.bar ?? 0) > 1 ? ' bar.thru="true"' : '';
	let xml = `${indent}<staffGrp xml:id="${generateId("staffgrp")}"${symbol}${barThru}>\n`;
	// A multi-staff group's instrument name labels the whole group.
	if (!isLeaf) xml += instrumentLabelXML(instr, indent + "    ", channels);
	if (isLeaf) {
		// A single staff that still carries a grouping bracket (e.g. "<b>"): MEI allows
		// a staffGrp wrapping one staffDef. The instrument names the lone staff, so the
		// label goes on the staffDef inside.
		xml += staffDefWithLabel(staffDefAttrs[leafCounter.i++], instr, indent + "    ", channels);
	} else {
		for (const sub of group.subs || []) {
			xml += layoutGroupToMEI(sub, staffDefAttrs, leafCounter, indent + "    ", instruments, channels);
		}
	}
	xml += `${indent}</staffGrp>\n`;
	return xml;
};

// Emit a <staffDef> from its attribute string, with optional instrument <label> children.
const staffDefWithLabel = (
	attrs: string | undefined,
	instr: InstrumentName | undefined,
	indent: string,
	channels?: ChannelAllocator,
): string => {
	if (attrs === undefined) return "";
	if (!instr) return `${indent}<staffDef ${attrs} />\n`;
	let xml = `${indent}<staffDef ${attrs}>\n`;
	xml += instrumentLabelXML(instr, indent + "    ", channels);
	xml += `${indent}</staffDef>\n`;
	return xml;
};

// Encode scoreDef with part groups
const encodePgHead = (metadata: Metadata, indent: string): string => {
	// Verovio's automatic pgHead from MEI titleStmt renders title/subtitle/composer
	// but ignores arranger and lyricist. Emit a pgHead explicitly when either of
	// those is present so all header roles appear (and include the fields Verovio
	// would otherwise auto-render).
	if (!metadata.arranger && !metadata.lyricist) return '';
	let xml = `${indent}<pgHead func="first">\n`;
	const rend = (halign: string, value: string, fontsize?: string) => {
		const fontAttr = fontsize ? ` fontsize="${fontsize}"` : '';
		return `${indent}    <rend halign="${halign}" valign="top"${fontAttr}>${escapeXml(value)}</rend>\n`;
	};
	if (metadata.title) xml += rend('center', metadata.title, 'x-large');
	if (metadata.subtitle) xml += rend('center', metadata.subtitle, 'small');
	if (metadata.composer) xml += rend('right', metadata.composer);
	if (metadata.arranger) xml += rend('right', metadata.arranger);
	if (metadata.lyricist) xml += rend('left', metadata.lyricist);
	xml += `${indent}</pgHead>\n`;
	return xml;
};

const encodeScoreDef = (
	keySig: string,
	timeNum: number,
	timeDen: number,
	partInfos: PartInfo[],
	indent: string,
	meterSymbol?: 'common' | 'cut',
	stavesCode?: string,
	instruments: { [key: string]: InstrumentName } = {},
	meterHidden: boolean = false,
	staffKeys: Record<number, number> = {},
	metadata?: Metadata
): string => {
	const scoreDefId = generateId("scoredef");

	// One MIDI channel allocator per score: assigns a distinct channel per GM
	// program so instruments don't collide on channel 0 (see allocChannel).
	const channels = newChannelAllocator();

	// Build meter attributes
	const meterSymAttr = meterSymbol ? ` meter.sym="${meterSymbol}"` : '';
	const meterVisAttr = meterHidden ? ' meter.visible="false"' : '';
	let xml = `${indent}<scoreDef xml:id="${scoreDefId}" key.sig="${keySig}"${meterSymAttr} meter.count="${timeNum}" meter.unit="${timeDen}"${meterVisAttr}>\n`;
	if (metadata) xml += encodePgHead(metadata, `${indent}    `);

	// Flat ordered list of global staves (n + clef), in part/voice order.
	const flatStaves: { n: number; clef: Clef; lines: number }[] = [];
	for (const info of partInfos) {
		for (let ls = 1; ls <= info.maxStaff; ls++) {
			flatStaves.push({ n: info.staffOffset + ls, clef: info.clefs[ls] || Clef.treble, lines: info.lines[ls] ?? 5 });
		}
	}

	// If a [staves] layout is present and its leaf count matches the staves, drive
	// the nested staffGrp (bracket/bracketsq/brace) from it. Otherwise fall back to
	// the per-part grand-staff grouping.
	let layoutUsed = false;
	if (stavesCode) {
		const layout = parseStaffLayout(stavesCode);
		if (layout.stavesCount === flatStaves.length) {
			const staffDefAttrs = flatStaves.map(
				s => `xml:id="${generateId('staffdef')}" n="${s.n}" lines="${s.lines}" ${staffDefClefAttrs(s.clef, s.lines)}` +
					(staffKeys[s.n] !== undefined ? ` key.sig="${KEY_SIGS[staffKeys[s.n]] || '0'}"` : '')
			);
			xml += layoutGroupToMEI(layout.group, staffDefAttrs, { i: 0 }, `${indent}    `, instruments, channels);
			layoutUsed = true;
		}
	}

	if (!layoutUsed) {
		xml += `${indent}    <staffGrp xml:id="${generateId("staffgrp")}">\n`;

		for (let pi = 0; pi < partInfos.length; pi++) {
			const info = partInfos[pi];

			// If part has multiple staves (grand staff), wrap in staffGrp with brace.
			// Instrument key for a part follows staffLayout's groupKey: a single staff
			// number, or "first-last" for a grand staff.
			if (info.maxStaff > 1) {
				const first = info.staffOffset + 1;
				const last = info.staffOffset + info.maxStaff;
				const instr = instruments[`${first}-${last}`];
				xml += `${indent}        <staffGrp xml:id="${generateId("staffgrp")}" symbol="brace" bar.thru="true">\n`;
				xml += instrumentLabelXML(instr, `${indent}            `, channels);
				for (let ls = 1; ls <= info.maxStaff; ls++) {
					const globalStaff = info.staffOffset + ls;
					const clef = info.clefs[ls] || Clef.treble;
					const leafInstr = instruments[`${globalStaff}`];
					const lines = info.lines[ls] ?? 5;
					const attrs = `xml:id="${generateId('staffdef')}" n="${globalStaff}" lines="${lines}" ${staffDefClefAttrs(clef, lines)}` +
					(staffKeys[globalStaff] !== undefined ? ` key.sig="${KEY_SIGS[staffKeys[globalStaff]] || '0'}"` : '');
					xml += staffDefWithLabel(attrs, leafInstr, `${indent}            `, channels);
				}
				xml += `${indent}        </staffGrp>\n`;
			} else {
				// Single staff part
				const globalStaff = info.staffOffset + 1;
				const clef = info.clefs[1] || Clef.treble;
				const leafInstr = instruments[`${globalStaff}`];
				const lines = info.lines[1] ?? 5;
				const attrs = `xml:id="${generateId('staffdef')}" n="${globalStaff}" lines="${lines}" ${staffDefClefAttrs(clef, lines)}`;
				xml += staffDefWithLabel(attrs, leafInstr, `${indent}        `, channels);
			}
		}

		xml += `${indent}    </staffGrp>\n`;
	}

	xml += `${indent}</scoreDef>\n`;
	return xml;
};


// === Auto-beam logic ===

// Check if any NoteEvent in the document has a beam mark
const docHasBeamMarks = (doc: LilyletDoc): boolean => {
	for (const measure of doc.measures) {
		for (const part of measure.parts) {
			for (const voice of part.voices) {
				for (const event of voice.events) {
					if (event.type === 'note') {
						const note = event as NoteEvent;
						if (note.marks) {
							for (const m of note.marks) {
								if (m.markType === 'beam') return true;
							}
						}
					} else if (event.type === 'tuplet' || event.type === 'times') {
						const tuplet = event as TupletEvent;
						for (const e of tuplet.events) {
							if (e.type === 'note') {
								const note = e as NoteEvent;
								if (note.marks) {
									for (const m of note.marks) {
										if (m.markType === 'beam') return true;
									}
								}
							}
						}
					}
				}
			}
		}
	}
	return false;
};

// Resolve whether auto-beam should be applied
const resolveAutoBeam = (doc: LilyletDoc): boolean => {
	if (doc.metadata?.autoBeam === 'off') return false;
	if (doc.metadata?.autoBeam === 'on') return true;
	// 'auto' or undefined: auto-beam if no manual beam marks exist
	return !docHasBeamMarks(doc);
};

// Compute beam group sizes in eighth-note units for a given time signature
const getBeamGroups = (timeNum: number, timeDen: number): number[] => {
	// Compound meters (n/8 where n is divisible by 3, and n > 3)
	if (timeDen === 8 && timeNum % 3 === 0 && timeNum > 3) {
		const groupCount = timeNum / 3;
		return Array(groupCount).fill(3);
	}

	// Specific common time signatures (LilyPond defaults)
	if (timeDen === 8 && timeNum === 3) return [3];
	if (timeDen === 4 && timeNum === 2) return [2, 2];
	if (timeDen === 4 && timeNum === 3) return [3, 3];
	if (timeDen === 4 && timeNum === 4) return [4, 4];
	if (timeDen === 2 && timeNum === 2) return [4, 4];

	// Generic simple meters: each beat = 8/den eighths
	const eighthsPerBeat = 8 / timeDen;
	if (eighthsPerBeat >= 1) {
		return Array(timeNum).fill(eighthsPerBeat);
	}

	// Fallback: one group for the whole measure
	const totalEighths = timeNum * 8 / timeDen;
	return [totalEighths];
};

// Calculate duration in eighth-note units
const durationInEighths = (division: number, dots: number, tupletRatio?: { numerator: number; denominator: number }): number => {
	// Base duration in eighths: 8 / division
	let dur = 8 / division;
	// Dot multiplier: 1 + 1/2 + 1/4 + ... = 2 - 1/2^dots
	if (dots > 0) {
		dur *= (2 - Math.pow(0.5, dots));
	}
	// Tuplet ratio: multiply by num/den (LilyPond semantics)
	if (tupletRatio) {
		dur *= tupletRatio.numerator / tupletRatio.denominator;
	}
	return dur;
};

// Apply auto-beam to the document, mutating events' marks arrays in-place
const applyAutoBeam = (doc: LilyletDoc): void => {
	// Track time signature across measures
	let timeNum = 4;
	let timeDen = 4;

	// Get initial time signature
	if (doc.measures.length > 0 && doc.measures[0].timeSig) {
		timeNum = doc.measures[0].timeSig.numerator;
		timeDen = doc.measures[0].timeSig.denominator;
	}

	for (const measure of doc.measures) {
		// Update time signature if changed
		if (measure.timeSig) {
			timeNum = measure.timeSig.numerator;
			timeDen = measure.timeSig.denominator;
		}

		const beamGroups = getBeamGroups(timeNum, timeDen);

		for (const part of measure.parts) {
			for (const voice of part.voices) {
				applyAutoBeamToVoice(voice.events, beamGroups);
			}
		}
	}
};

// A beamable note reference: points to a NoteEvent that can receive beam marks
interface BeamableNote {
	note: NoteEvent;
	position: number; // position in eighths at start of this note
}

// Apply auto-beam to a single voice's events
const applyAutoBeamToVoice = (events: Event[], beamGroups: number[]): void => {
	// Compute group boundary positions in eighths
	const groupBoundaries: number[] = [];
	let boundary = 0;
	for (const size of beamGroups) {
		boundary += size;
		groupBoundaries.push(boundary);
	}
	const totalMeasureEighths = boundary;

	// Collect beamable notes with their positions
	let position = 0;
	const beamableRuns: BeamableNote[][] = [];
	let currentRun: BeamableNote[] = [];

	// Helper: find which group index a position belongs to
	const getGroupIndex = (pos: number): number => {
		for (let i = 0; i < groupBoundaries.length; i++) {
			if (pos < groupBoundaries[i]) return i;
		}
		return groupBoundaries.length - 1;
	};

	// Helper: flush current run into beamableRuns
	const flushRun = () => {
		if (currentRun.length >= 2) {
			beamableRuns.push(currentRun);
		}
		currentRun = [];
	};

	for (const event of events) {
		if (event.type === 'note') {
			const note = event as NoteEvent;
			if (note.grace) continue; // skip grace notes

			const dur = durationInEighths(note.duration.division, note.duration.dots);

			if (note.duration.division >= 8) {
				// Beamable note
				const groupIdx = getGroupIndex(position);
				const noteEndPos = position + dur;
				const endGroupIdx = getGroupIndex(Math.min(noteEndPos - 0.001, totalMeasureEighths - 0.001));

				// Note must start and end within the same group
				if (groupIdx === endGroupIdx) {
					// Check if current run is in the same group
					if (currentRun.length > 0) {
						const lastGroupIdx = getGroupIndex(currentRun[0].position);
						if (lastGroupIdx !== groupIdx) {
							flushRun();
						}
					}
					currentRun.push({ note, position });
				} else {
					// Note spans group boundary — break
					flushRun();
				}
			} else {
				// Non-beamable note (quarter or longer) — break
				flushRun();
			}

			position += dur;
		} else if (event.type === 'rest') {
			const rest = event as RestEvent;
			const dur = durationInEighths(rest.duration.division, rest.duration.dots);
			// Rests break beam groups
			flushRun();
			position += dur;
		} else if (event.type === 'tuplet' || event.type === 'times') {
			const tuplet = event as TupletEvent;
			const ratio = tuplet.ratio; // LilyPond ratio: num/den

			// Check if all inner notes are beamable (division >= 8)
			const innerNotes: { note: NoteEvent; dur: number }[] = [];
			let allBeamable = true;
			let tupletDur = 0;

			for (const e of tuplet.events) {
				if (e.type === 'note') {
					const note = e as NoteEvent;
					if (note.grace) continue;
					const dur = durationInEighths(note.duration.division, note.duration.dots, ratio);
					innerNotes.push({ note, dur });
					tupletDur += dur;
					if (note.duration.division < 8) {
						allBeamable = false;
					}
				} else if (e.type === 'rest') {
					allBeamable = false;
					const dur = durationInEighths(e.duration.division, e.duration.dots, ratio);
					tupletDur += dur;
				}
			}

			if (allBeamable && innerNotes.length > 0) {
				const groupIdx = getGroupIndex(position);
				const endGroupIdx = getGroupIndex(Math.min(position + tupletDur - 0.001, totalMeasureEighths - 0.001));

				if (groupIdx === endGroupIdx) {
					// Tuplet fits within one group — add inner notes to current run
					if (currentRun.length > 0) {
						const lastGroupIdx = getGroupIndex(currentRun[0].position);
						if (lastGroupIdx !== groupIdx) {
							flushRun();
						}
					}
					let innerPos = position;
					for (const { note, dur } of innerNotes) {
						currentRun.push({ note, position: innerPos });
						innerPos += dur;
					}
				} else {
					flushRun();
				}
			} else {
				flushRun();
			}

			position += tupletDur;
		} else if (event.type === 'context' || event.type === 'pitchReset' || event.type === 'barline' || event.type === 'harmony' || event.type === 'markup') {
			// Non-musical events: don't advance position, don't break beams
			continue;
		} else if (event.type === 'tremolo') {
			// Tremolo breaks beams
			const trem = event as TremoloEvent;
			// Total duration in eighths (dotted members included)
			const dur = tremoloTotalWhole(trem) * 8;
			flushRun();
			position += dur;
		}
	}

	// Flush any remaining run
	flushRun();

	// Apply beam marks to collected runs
	for (const run of beamableRuns) {
		const first = run[0].note;
		const last = run[run.length - 1].note;

		if (!first.marks) first.marks = [];
		first.marks.push({ markType: 'beam', start: true } as Beam);

		if (!last.marks) last.marks = [];
		last.marks.push({ markType: 'beam', start: false } as Beam);
	}
};


// Main encode function
// Visibility under \\omit / \\undo \\omit Score.TimeSignature / Score.BarLine, per
// measure. LilyPond creates a measure's time signature, and the barline that
// closes the PREVIOUS measure, at the measure's first moment, after that moment's
// \\omit/\\undo has taken effect. So a change written before a measure's first
// note governs its time signature and the barline before it; a change later in
// the measure governs only what comes after. The last measure's closing barline
// follows the state at the end of the piece.
//   meterHidden[i]: a time signature drawn at the start of measure i is hidden
//   barHidden[i]:   the right barline of measure i is hidden
const computeOmitStates = (measures: Measure[]): { meterHidden: boolean[]; barHidden: boolean[] } => {
	type State = { timeSignature: boolean; barLine: boolean };
	const MUSICAL = new Set(['note', 'rest', 'tuplet', 'times', 'tremolo']);
	const apply = (state: State, omit: ContextChange['omit']): void => {
		if (!omit) return;
		if (omit.timeSignature !== undefined) state.timeSignature = omit.timeSignature;
		if (omit.barLine !== undefined) state.barLine = omit.barLine;
	};
	// Changes before / after each voice's first musical event, in voice order.
	const split = (measure: Measure): { lead: ContextChange['omit'][]; rest: ContextChange['omit'][] } => {
		const lead: ContextChange['omit'][] = [];
		const rest: ContextChange['omit'][] = [];
		for (const part of measure.parts) {
			for (const voice of part.voices) {
				let started = false;
				const walk = (events: Event[]): void => {
					for (const e of events) {
						if (!e) continue;
						if (e.type === 'context' && (e as ContextChange).omit) (started ? rest : lead).push((e as ContextChange).omit);
						else if (e.type === 'tuplet' || e.type === 'times') walk((e as TupletEvent).events as Event[]);
						if (MUSICAL.has(e.type)) started = true;
					}
				};
				walk(voice.events);
			}
		}
		return { lead, rest };
	};
	const parts = measures.map(split);
	const state: State = { timeSignature: false, barLine: false };
	const meterHidden: boolean[] = [];
	const atStart: State[] = [];
	for (let i = 0; i < measures.length; i++) {
		parts[i].lead.forEach(o => apply(state, o));
		atStart.push({ ...state });
		meterHidden.push(state.timeSignature);
		parts[i].rest.forEach(o => apply(state, o));
	}
	// Right barline of measure i is drawn at the start of measure i + 1.
	const barHidden = measures.map((_, i) => (i + 1 < measures.length ? atStart[i + 1].barLine : state.barLine));
	return { meterHidden, barHidden };
};

const encode = (doc: LilyletDoc, options: MEIEncoderOptions = {}): string => {
	const indent = options.indent || "    ";
	resetIdCounter();

	if (!doc.measures || doc.measures.length === 0) {
		return "";
	}

	// Analyze part structure to get staff offsets
	const partInfos = analyzePartStructure(doc);

	// Calculate total staff count
	const totalStaves = partInfos.reduce((sum, info) => sum + info.maxStaff, 0);

	// Named percussion instruments (Kick Drum, Snare Drum, Low Tom, …) on a staff
	// map to a GM Standard drum-kit key via @pnum on every note of that staff.
	// Resolve each global staff to its instrument the same way encodeScoreDef
	// pairs layout keys: by [staves] leaf id when the layout matches, else by the
	// part/staff numbering ("1", "3-4", …).
	const staffDrumNotes: Record<number, number> = {};
	{
		const instruments = doc.metadata?.instruments || {};
		if (Object.keys(instruments).length > 0) {
			const layout = doc.metadata?.staves ? parseStaffLayout(doc.metadata.staves) : null;
			const useLayout = !!layout && layout.stavesCount === totalStaves;
			let offset = 0;
			for (const info of partInfos) {
				for (let ls = 1; ls <= info.maxStaff; ls++) {
					const globalStaff = offset + ls;
					let key: string;
					if (useLayout && layout) {
						key = layout.staffIds[globalStaff - 1];
					} else {
						key = info.maxStaff > 1 ? `${offset + 1}-${offset + info.maxStaff}` : `${globalStaff}`;
					}
					const name = instruments[key]?.name;
					const drum = percussionDrumNoteOf(name);
					if (drum !== undefined) staffDrumNotes[globalStaff] = drum;
				}
				offset += info.maxStaff;
			}
		}
	}

	// Collect initial key/time from first measure
	let currentKey = 0;
	let currentTimeNum = 4;
	let currentTimeDen = 4;
	let currentMeterSymbol: 'common' | 'cut' | undefined = undefined;

	const firstMeasure = doc.measures[0];
	if (firstMeasure.key) {
		currentKey = keyToFifths(firstMeasure.key);
	}
	if (firstMeasure.timeSig) {
		currentTimeNum = firstMeasure.timeSig.numerator;
		currentTimeDen = firstMeasure.timeSig.denominator;
		currentMeterSymbol = firstMeasure.timeSig.symbol;
	}

	// Each voice may state its own \key (a transposing instrument, or bitonal writing).
	// The scoreDef carries the FIRST voice's key; every staff that declares a different
	// one gets its own key.sig on its <staffDef>, which is what Verovio reads per staff.
	// (The measure-level key is the parser's last-wins, so it cannot serve as the base.)
	const voiceKeys: { staff: number; fifths: number }[] = [];
	{
		const offsets: number[] = [];
		let running = 0;
		for (const info of partInfos) { offsets.push(running); running += info.maxStaff; }
		firstMeasure.parts.forEach((part, pi) => {
			for (const voice of part.voices) {
				const keyEv = voice.events.find(
					(e): e is ContextChange => e.type === 'context' && !!(e as ContextChange).key,
				);
				if (!keyEv) continue;
				voiceKeys.push({
					staff: (offsets[pi] ?? 0) + (voice.staff || 1),
					fifths: keyToFifths((keyEv as ContextChange).key),
				});
			}
		});
	}
	if (voiceKeys.length > 0) currentKey = voiceKeys[0].fifths;
	const staffKeys: Record<number, number> = {};
	for (const vk of voiceKeys) {
		if (vk.fifths !== currentKey) staffKeys[vk.staff] = vk.fifths;
	}

	const keySig = KEY_SIGS[currentKey] || "0";

	// Apply auto-beam if needed (before encoding so beam marks are picked up by encodeLayer)
	const shouldAutoBeam = resolveAutoBeam(doc);
	if (shouldAutoBeam) {
		applyAutoBeam(doc);
	}

	noteVelocities = computeVelocities(doc);

	// Build MEI document
	const xmlDecl = options.xmlDeclaration !== false
		? '<?xml version="1.0" encoding="UTF-8"?>\n'
		: "";

	let mei = xmlDecl;
	mei += '<mei xmlns="http://www.music-encoding.org/ns/mei" meiversion="5.0">\n';
	mei += `${indent}<meiHead>\n`;
	mei += `${indent}${indent}<fileDesc>\n`;
	mei += `${indent}${indent}${indent}<titleStmt>\n`;

	// Add title from metadata if available
	if (doc.metadata?.title) {
		mei += `${indent}${indent}${indent}${indent}<title>${escapeXml(doc.metadata.title)}</title>\n`;
	}

	// Add subtitle as second title (verovio reads subsequent titles as subtitle)
	if (doc.metadata?.subtitle) {
		mei += `${indent}${indent}${indent}${indent}<title>${escapeXml(doc.metadata.subtitle)}</title>\n`;
	}

	// Add composer (right-aligned in verovio)
	if (doc.metadata?.composer) {
		mei += `${indent}${indent}${indent}${indent}<composer>${escapeXml(doc.metadata.composer)}</composer>\n`;
	}

	// Add arranger (right-aligned in verovio)
	if (doc.metadata?.arranger) {
		mei += `${indent}${indent}${indent}${indent}<arranger>${escapeXml(doc.metadata.arranger)}</arranger>\n`;
	}

	// Add lyricist (left-aligned in verovio)
	if (doc.metadata?.lyricist) {
		mei += `${indent}${indent}${indent}${indent}<lyricist>${escapeXml(doc.metadata.lyricist)}</lyricist>\n`;
	}

	mei += `${indent}${indent}${indent}</titleStmt>\n`;
	mei += `${indent}${indent}${indent}<pubStmt />\n`;
	mei += `${indent}${indent}</fileDesc>\n`;
	mei += `${indent}${indent}<encodingDesc>\n`;
	mei += `${indent}${indent}${indent}<projectDesc>\n`;
	mei += `${indent}${indent}${indent}${indent}<p>Encoded with Lilylet MEIEncoder</p>\n`;
	mei += `${indent}${indent}${indent}</projectDesc>\n`;
	mei += `${indent}${indent}</encodingDesc>\n`;
	mei += `${indent}</meiHead>\n`;
	mei += `${indent}<music>\n`;
	mei += `${indent}${indent}<body>\n`;
	mei += `${indent}${indent}${indent}<mdiv xml:id="${generateId("mdiv")}">\n`;
	mei += `${indent}${indent}${indent}${indent}<score xml:id="${generateId("score")}">\n`;
	const omitStates = computeOmitStates(doc.measures);
	mei += encodeScoreDef(keySig, currentTimeNum, currentTimeDen, partInfos, `${indent}${indent}${indent}${indent}${indent}`, currentMeterSymbol, doc.metadata?.staves, doc.metadata?.instruments, omitStates.meterHidden[0], staffKeys, doc.metadata);
	mei += `${indent}${indent}${indent}${indent}${indent}<section xml:id="${generateId("section")}">\n`;
	// Splice point for an <expansion> element (must be the FIRST child of
	// <section>, but its plist needs the measure ids collected during the loop
	// below — so remember where to insert it and build it afterwards).
	const expansionInsertPos = mei.length;
	const measureIds: string[] = [];

	// Volta playback + house brackets. A flat measure-level <expansion> conflicts
	// with <ending> wrappers in verovio (it then drops the volta measures). Verovio
	// instead wants nested <section>/<ending> groups with a SECTION-LEVEL expansion
	// whose plist references those segment ids. So when the layout decomposes into
	// volta segments, emit that structure; otherwise keep the simpler flat path.
	// See [[volta-rendering-gaps]] / [[lilylet-measure-layout]].
	// Helper to check if a measure has any musical content
	const measureHasContent = (measure: Measure): boolean => {
		for (const part of measure.parts) {
			for (const voice of part.voices) {
				for (const event of voice.events) {
					// Check for actual musical content (not just context changes or pitch resets)
					if (event.type === 'note' || event.type === 'rest' ||
						event.type === 'tuplet' || event.type === 'times' || event.type === 'tremolo') {
						return true;
					}
				}
			}
		}
		return false;
	};

	// Filter out trailing empty measures (done before segment setup so the segment
	// guard below knows the true emitted measure count).
	let measures = doc.measures;
	while (measures.length > 0 && !measureHasContent(measures[measures.length - 1])) {
		measures = measures.slice(0, -1);
	}

	let segDecomp: ReturnType<typeof decomposeToSegments> = null;
	const segOpenAt = new Map<number, string>();    // measure index → opening tag for its segment
	const segCloseAt = new Map<number, string>();   // measure index → closing tag after it
	const segIdById = new Map<string, string>();    // layout segment id → emitted xml:id
	if (doc.metadata?.measureLayout) {
		try {
			segDecomp = decomposeToSegments(parseMeasureLayout(doc.metadata.measureLayout));
		} catch { segDecomp = null; }
	}
	// A layout that references a measure beyond the emitted range (e.g. a volta
	// alternate whose bar was a trailing empty measure that got trimmed) cannot be
	// emitted as nested sections without a dangling <ending>/<section> id or an
	// unbalanced wrapper. Drop to the flat measure-level expansion path, which
	// already warns-and-skips out-of-range refs.
	if (segDecomp && segDecomp.segments.some(seg => seg.measures.some(m => m > measures.length))) {
		segDecomp = null;
	}
	if (segDecomp) {
		const segIndent = `${indent}${indent}${indent}${indent}${indent}${indent}`;
		for (const seg of segDecomp.segments) {
			const xmlId = generateId(seg.kind === "ending" ? "ending" : "section");
			segIdById.set(seg.id, xmlId);
			const lo = seg.measures[0];
			const hi = seg.measures[seg.measures.length - 1];
			if (seg.kind === "ending") {
				const lendsym = seg.endingNumber === 1 ? ' lendsym="angledown"' : '';
				segOpenAt.set(lo, `${segIndent}<ending xml:id="${xmlId}" n="${seg.endingNumber}"${lendsym}>\n`);
			} else {
				segOpenAt.set(lo, `${segIndent}<section xml:id="${xmlId}">\n`);
			}
			segCloseAt.set(hi, `${segIndent}</${seg.kind === "ending" ? "ending" : "section"}>\n`);
		}
	}

	// Track tie state across measures for cross-measure ties
	const tieState: TieState = {};

	// Track slur state across measures for cross-measure slurs
	const slurState: SlurState = {};
	const glissState: GlissState = {};

	// Track hairpin state across measures for cross-measure hairpins
	const hairpinState: HairpinState = {};

	// Track ottava state across measures for cross-measure ottava spans
	const ottavaState: OttavaState = {};
	const octaveEndReplacements: Record<string, string> = {};
	const slurEndReplacements: Record<string, string> = {};

	// Initialize clef state from partInfos (convert local staff to global staff)
	const clefState: ClefState = {};
	// Running written→sounding transposition per global staff, as the verbatim
	// "diat,semi" key. Seeded from the initial clefs (which the leading <scoreDef>
	// already encoded via staffDefClefAttrs), then advanced whenever a measure
	// starts under a clef with a different transposition.
	const transState: Record<number, string> = {};
	// Staff line count per global staff (\staffLineCount), as of the last measure.
	const linesState: Record<number, number> = {};
	for (let pi = 0; pi < partInfos.length; pi++) {
		for (const [localStaffStr, lines] of Object.entries(partInfos[pi].lines)) {
			linesState[partInfos[pi].staffOffset + parseInt(localStaffStr)] = lines;
		}
	}
	for (let pi = 0; pi < partInfos.length; pi++) {
		const partInfo = partInfos[pi];
		for (const [localStaffStr, clef] of Object.entries(partInfo.clefs)) {
			const globalStaff = partInfo.staffOffset + parseInt(localStaffStr);
			clefState[globalStaff] = clef;
			const t = clefTransOf(clef);
			transState[globalStaff] = `${t.diat},${t.semi}`;
		}
	}

	// Encode measures
	measures.forEach((measure, mi) => {
		// Check for key signature change and output scoreDef if needed
		if (measure.key) {
			const newKey = keyToFifths(measure.key);
			if (newKey !== currentKey) {
				currentKey = newKey;
				const newKeySig = KEY_SIGS[currentKey] || "0";
				// Output a scoreDef with the new key signature
				mei += `${indent}${indent}${indent}${indent}${indent}${indent}<scoreDef xml:id="${generateId('scoredef')}" key.sig="${newKeySig}" />\n`;
			}
		}
		// Check for time signature change and output scoreDef if needed
		if (measure.timeSig && mi > 0) {
			const newTimeNum = measure.timeSig.numerator;
			const newTimeDen = measure.timeSig.denominator;
			const newMeterSymbol = measure.timeSig.symbol;
			if (newTimeNum !== currentTimeNum || newTimeDen !== currentTimeDen || newMeterSymbol !== currentMeterSymbol) {
				currentTimeNum = newTimeNum;
				currentTimeDen = newTimeDen;
				currentMeterSymbol = newMeterSymbol;
				// Output a scoreDef with the new time signature
				const meterSymAttr = currentMeterSymbol ? ` meter.sym="${currentMeterSymbol}"` : '';
				// meter.visible is not inherited by a later scoreDef: state it on each one.
				const meterVisAttr = omitStates.meterHidden[mi] ? ' meter.visible="false"' : '';
				mei += `${indent}${indent}${indent}${indent}${indent}${indent}<scoreDef xml:id="${generateId('scoredef')}"${meterSymAttr} meter.count="${currentTimeNum}" meter.unit="${currentTimeDen}"${meterVisAttr} />\n`;
			}
		}
		// Re-declare a staff's clef at this measure boundary when the measure opens
		// with a clef change (see measureLeadingClefs), or when its written→sounding
		// transposition changes. We emit only the staves that changed (a partial
		// <staffGrp> leaves the others' state intact). trans.* is stated whenever
		// it changed, using explicit "0,0" to clear a prior transposition when a
		// transposing clef is replaced by a plain one, and whenever it is non-zero.
		// The clef is stored into clefState before the measure is encoded, so the
		// layers see it as already active and do not repeat it as a <clef>.
		// mi === 0 is already covered by the leading <scoreDef>.
		if (mi > 0) {
			const changed: string[] = [];
			const leading = measureLeadingClefs(measure, partInfos);
			for (let si = 1; si <= totalStaves; si++) {
				const startClef = leading.clefs[si] ?? clefState[si];
				// A \staffLineCount at the head of this bar re-declares the staff even
				// when its clef is unchanged: the clef's line depends on the count.
				const startLines = leading.lines[si] ?? linesState[si] ?? 5;
				const linesChanged = startLines !== (linesState[si] ?? 5);
				linesState[si] = startLines;
				if (startClef === undefined && !linesChanged) continue;
				const t = clefTransOf(startClef ?? Clef.treble);
				const key = `${t.diat},${t.semi}`;
				const transChanged = transState[si] !== undefined && key !== transState[si];
				// A staff with no clef of its own is declared treble in the leading <staffDef>.
				const clefChanged = startClef !== (clefState[si] ?? Clef.treble);
				if (startClef !== undefined) {
					transState[si] = key;
					clefState[si] = startClef as Clef;
				}
				if (clefChanged || transChanged || linesChanged) {
					let clefAttrs = staffDefClefAttrs(startClef ?? Clef.treble, startLines).replace(/ trans\.diat="[^"]*" trans\.semi="[^"]*"/, '');
					if (transChanged || key !== '0,0') clefAttrs += ` trans.diat="${t.diat}" trans.semi="${t.semi}"`;
					changed.push(`${indent}${indent}${indent}${indent}${indent}${indent}${indent}${indent}<staffDef xml:id="${generateId('staffdef')}" n="${si}" lines="${startLines}" ${clefAttrs} />`);
				}
			}
			if (changed.length > 0) {
				const sd = `${indent}${indent}${indent}${indent}${indent}${indent}`;
				mei += `${sd}<scoreDef xml:id="${generateId('scoredef')}">\n`;
				mei += `${sd}${indent}<staffGrp xml:id="${generateId('staffgrp')}">\n`;
				mei += changed.join("\n") + "\n";
				mei += `${sd}${indent}</staffGrp>\n`;
				mei += `${sd}</scoreDef>\n`;
			}
		}
		const mIndex = mi + 1;
		const mIndent = `${indent}${indent}${indent}${indent}${indent}${indent}`;
		// When the layout decomposes into volta segments, wrap each measure run in
		// its <section>/<ending> container (opened/closed by measure index).
		const openTag = segOpenAt.get(mIndex);
		if (openTag) mei += openTag;
		const measureIndent = segDecomp ? `${mIndent}${indent}` : mIndent;
		mei += encodeMeasure(measure, mIndex, measureIndent, totalStaves, tieState, slurState, hairpinState, ottavaState, currentKey, partInfos, clefState, octaveEndReplacements, measureIds, glissState, omitStates.barHidden[mi], currentTimeDen, slurEndReplacements, linesState, staffDrumNotes);
		const closeTag = segCloseAt.get(mIndex);
		if (closeTag) mei += closeTag;
	});

	// Emit an <expansion> describing playback order from the measure-layout
	// directive ([measures "..."]). Verovio consumes its plist to unfold repeats
	// for MIDI/time-map output. Inserted as the first child of <section>.
	//   - voltas present (segDecomp): plist references the SECTION/ENDING segment
	//     ids in performed order (a body segment id repeats per pass). This is the
	//     only form verovio plays correctly alongside <ending> house brackets.
	//   - otherwise: the simpler flat measure-level plist (one ref per played bar).
	if (segDecomp) {
		const refs = segDecomp.order.map(segId => segIdById.get(segId)).filter((x): x is string => x !== undefined).map(id => `#${id}`);
		if (refs.length > 0) {
			const expIndent = `${indent}${indent}${indent}${indent}${indent}${indent}`;
			const expXml = `${expIndent}<expansion xml:id="${generateId("expansion")}" plist="${refs.join(" ")}" />\n`;
			mei = mei.slice(0, expansionInsertPos) + expXml + mei.slice(expansionInsertPos);
		}
	}
	else if (doc.metadata?.measureLayout) {
		try {
			const layout = parseMeasureLayout(doc.metadata.measureLayout);
			const order = expandMeasureLayout(layout);
			const refs: string[] = [];
			for (const idx of order) {
				const id = measureIds[idx - 1];   // 1-based index into notated measures
				if (id === undefined) {
					console.warn(`[measures] index ${idx} out of range (only ${measureIds.length} measures); skipping`);
					continue;
				}
				refs.push(`#${id}`);
			}
			if (refs.length > 0) {
				const expIndent = `${indent}${indent}${indent}${indent}${indent}${indent}`;
				const expXml = `${expIndent}<expansion xml:id="${generateId("expansion")}" plist="${refs.join(" ")}" />\n`;
				mei = mei.slice(0, expansionInsertPos) + expXml + mei.slice(expansionInsertPos);
			}
		}
		catch (err) {
			console.warn(`[measures] failed to parse "${doc.metadata.measureLayout}": ${(err as Error).message}`);
		}
	}

	mei += `${indent}${indent}${indent}${indent}${indent}</section>\n`;
	mei += `${indent}${indent}${indent}${indent}</score>\n`;
	mei += `${indent}${indent}${indent}</mdiv>\n`;
	mei += `${indent}${indent}</body>\n`;
	mei += `${indent}</music>\n`;
	mei += '</mei>\n';

	for (const [token, endId] of Object.entries(octaveEndReplacements)) {
		mei = mei.replaceAll(token, endId);
	}
	// Slur spans emitted at their start measure: fill in the end id now that the
	// closing note exists.
	for (const [token, endId] of Object.entries(slurEndReplacements)) {
		mei = mei.replaceAll(token, endId);
	}

	return mei;
};


// Escape XML special characters
const escapeXml = (text: string): string => {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
};


export {
	encode,
	resetIdCounter,
	MEIEncoderOptions,
};
