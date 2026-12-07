/**
 * Lilylet to MusicXML Encoder
 *
 * Converts LilyletDoc to MusicXML format.
 * Produces valid MusicXML 4.0 partwise documents.
 */

import {
	LilyletDoc,
	Measure,
	Part,
	Voice,
	Event,
	NoteEvent,
	RestEvent,
	ContextChange,
	TupletEvent,
	TremoloEvent,
	BarlineEvent,
	HarmonyEvent,
	MarkupEvent,
	Pitch,
	Duration,
	Mark,
	KeySignature,
	Clef,
	StemDirection,
	Accidental,
	Phonet,
	ArticulationType,
	OrnamentType,
	DynamicType,
	HairpinType,
	PedalType,
	NavigationMarkType,
	Tempo,
	Metadata,
	Fraction,
	LyricLane,
	LyricSyllable,
	DYNAMIC_NAMES,
} from "./types";

import {
	DIVISIONS,
	DIVISION_TO_TYPE,
	calculateDuration,
} from "./musicXmlUtils";

import { parseStaffLayout, StaffGroup, StaffGroupType } from "./staffLayout";

import { clefBaseName, clefSuffixSemitones, clefSuffixTransposition } from "./clefTransposition";
import { tremoloWrittenDuration, tremoloStrokes, quarterBpm } from "./tremolo";


// === Constants and Reverse Mappings ===

// Phonet to MusicXML step
const PHONET_TO_STEP: Record<string, string> = {
	c: 'C',
	d: 'D',
	e: 'E',
	f: 'F',
	g: 'G',
	a: 'A',
	b: 'B',
};

// Accidental to MusicXML alter
const ACCIDENTAL_TO_ALTER: Record<string, number> = {
	sharp: 1,
	flat: -1,
	doubleSharp: 2,
	doubleFlat: -2,
	natural: 0,
};

// Key signature to fifths (major keys)
const KEY_TO_FIFTHS: Record<string, number> = {
	'c': 0,
	'g': 1,
	'd': 2,
	'a': 3,
	'e': 4,
	'b': 5,
	'f#': 6, 'fs': 6,
	'c#': 7, 'cs': 7,
	'f': -1,
	'bb': -2, 'bf': -2,
	'eb': -3, 'ef': -3,
	'ab': -4, 'af': -4,
	'db': -5, 'df': -5,
	'gb': -6, 'gf': -6,
	'cb': -7, 'cf': -7,
};

// Clef to MusicXML sign
// MusicXML <clef> sign/line per lilylet clef. A percussion clef is <sign>percussion</sign>
// with no <line>.
const CLEF_TO_SIGN: Record<string, { sign: string; line?: number }> = {
	treble: { sign: 'G', line: 2 },
	bass: { sign: 'F', line: 4 },
	alto: { sign: 'C', line: 3 },
	tenor: { sign: 'C', line: 4 },
	soprano: { sign: 'C', line: 1 },
	mezzosoprano: { sign: 'C', line: 2 },
	baritone: { sign: 'C', line: 5 },
	varbaritone: { sign: 'F', line: 3 },
	percussion: { sign: 'percussion' },
};

// Articulation to MusicXML element name
const ARTICULATION_TO_XML: Record<string, string> = {
	staccato: 'staccato',
	staccatissimo: 'staccatissimo',
	tenuto: 'tenuto',
	accent: 'accent',
	marcato: 'strong-accent',
	portato: 'detached-legato',
};

// Ornament to MusicXML element name
const ORNAMENT_TO_XML: Record<string, string> = {
	trill: 'trill-mark',
	turn: 'turn',
	mordent: 'mordent',
	prall: 'inverted-mordent',
};

// Dynamic to MusicXML element name
const DYNAMIC_TO_XML: Record<string, string> = {
	ppp: 'ppp',
	pp: 'pp',
	p: 'p',
	mp: 'mp',
	mf: 'mf',
	f: 'f',
	ff: 'ff',
	fff: 'fff',
	sfz: 'sfz',
	rfz: 'rfz',
	fp: 'fp',
	// MusicXML has an element for these; the rest go in <other-dynamics> (see encodeDirection).
	...Object.fromEntries(['pppp', 'ppppp', 'ffff', 'fffff', 'sf', 'sfp', 'sfpp', 'sffz', 'sfzp', 'fz', 'rf', 'pf', 'n'].map((d) => [d, d])),
};

// Barline style to MusicXML
const BARLINE_TO_XML: Record<string, { barStyle: string; repeat?: string }> = {
	'|': { barStyle: 'regular' },
	'||': { barStyle: 'light-light' },
	'|.': { barStyle: 'light-heavy' },
	'.|:': { barStyle: 'heavy-light', repeat: 'forward' },
	':|.': { barStyle: 'light-heavy', repeat: 'backward' },
	':..:': { barStyle: 'light-heavy', repeat: 'backward' },  // Will need special handling
};


// MusicXML <group-symbol> value by StaffGroupType (Default → none). MusicXML's
// allowed values are brace | bracket | line | square | none — note that, unlike
// MEI (which uses "bracketsq"), MusicXML's square variant IS spelled "square".
const GROUP_SYMBOLS_XML: (string | null)[] = [null, "brace", "bracket", "square"];

// === XML Helper Functions ===

const escapeXml = (text: string): string => {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
};

const indent = (level: number): string => '  '.repeat(level);

interface MusicXmlLyricCursor {
	lane: LyricLane;
	index: number;
	inChain: boolean;
}

const makeLyricCursors = (lanes: LyricLane[] | undefined): MusicXmlLyricCursor[] =>
	(lanes || []).map(lane => ({ lane, index: 0, inChain: false }));

const lyricForCursor = (cursor: MusicXmlLyricCursor): string | undefined => {
	const syllable = cursor.lane.syllables[cursor.index++];
	if (!syllable || syllable.skip || syllable.text === undefined) return undefined;
	const syllabic = cursor.inChain
		? (syllable.hyphen ? 'middle' : 'end')
		: (syllable.hyphen ? 'begin' : 'single');
	cursor.inChain = !!syllable.hyphen;
	return `<lyric number="${cursor.lane.verse || 1}"><syllabic>${syllabic}</syllabic>` +
		`<text>${escapeXml(syllable.text)}</text>${syllable.extend ? '<extend/>' : ''}</lyric>`;
};

const lyricXmlForNote = (cursors: MusicXmlLyricCursor[], level: number, grace?: boolean): string => {
	if (grace) return '';
	let xml = '';
	for (const cursor of cursors) {
		const lyric = lyricForCursor(cursor);
		if (lyric) {
			xml += `${indent(level)}${lyric}\n`;
		}
	}
	return xml;
};


// === Encoding Functions ===

/**
 * Encode pitch to MusicXML
 */
// octaveShift: whole octaves an octave clef adds (treble_8 = -1). Under such a clef
// MusicXML <pitch> is the sounding pitch while lilylet's is the written one.
const encodePitch = (pitch: Pitch, level: number, octaveShift: number = 0): string => {
	const step = PHONET_TO_STEP[pitch.phonet] || 'C';
	const octave = pitch.octave + 4 + octaveShift;  // Lilylet octave 0 = MusicXML octave 4
	const alter = pitch.accidental ? ACCIDENTAL_TO_ALTER[pitch.accidental] : undefined;

	let xml = `${indent(level)}<pitch>\n`;
	xml += `${indent(level + 1)}<step>${step}</step>\n`;
	if (alter !== undefined && alter !== 0) {
		xml += `${indent(level + 1)}<alter>${alter}</alter>\n`;
	}
	xml += `${indent(level + 1)}<octave>${octave}</octave>\n`;
	xml += `${indent(level)}</pitch>\n`;

	return xml;
};


/**
 * Encode duration elements
 */
const encodeDuration = (duration: Duration, level: number): string => {
	const dur = calculateDuration(duration);
	const type = DIVISION_TO_TYPE[duration.division] || 'quarter';

	let xml = `${indent(level)}<duration>${dur}</duration>\n`;
	xml += `${indent(level)}<type>${type}</type>\n`;

	for (let i = 0; i < duration.dots; i++) {
		xml += `${indent(level)}<dot/>\n`;
	}

	if (duration.tuplet) {
		// MusicXML: actual-notes = notes played (Lilylet denominator)
		//           normal-notes = normal count (Lilylet numerator)
		// e.g., \times 2/3 → actual=3, normal=2
		xml += `${indent(level)}<time-modification>\n`;
		xml += `${indent(level + 1)}<actual-notes>${duration.tuplet.denominator}</actual-notes>\n`;
		xml += `${indent(level + 1)}<normal-notes>${duration.tuplet.numerator}</normal-notes>\n`;
		xml += `${indent(level)}</time-modification>\n`;
	}

	return xml;
};


/**
 * Encode key signature to fifths
 */
const getKeyFifths = (key: KeySignature): number => {
	let keyStr = key.pitch as string;
	if (key.accidental === Accidental.sharp) {
		keyStr += 's';
	} else if (key.accidental === Accidental.flat) {
		keyStr += 'f';
	}

	let fifths = KEY_TO_FIFTHS[keyStr.toLowerCase()] ?? 0;

	// Adjust for minor mode (relative minor is 3 fifths down)
	if (key.mode === 'minor') {
		// Minor keys have same fifths as their relative major
		// e.g., A minor = C major = 0 fifths
	}

	return fifths;
};


// A whole-octave clef suffix (treble_8, bass_8, treble^8, treble_15) is written as an
// octave clef, <clef-octave-change>, over the SOUNDING pitch, as MuseScore, Finale and
// music21 do; readers then draw the notes where the plain clef would. Any other
// suffix (treble_m3, treble_5, treble_9 …) has no clef form and is <transpose> over
// the written pitch. Writing both for an octave clef, as up to 0.1.94, made readers
// count the octave twice: Verovio drew `\clef "treble_8" c4` an octave high.
const clefOctaves = (clef: Clef | undefined): number => {
	const semitones = clef ? clefSuffixSemitones(clef as string) : 0;
	return semitones % 12 === 0 ? semitones / 12 : 0;
};
const clefTransposeSemitones = (clef: Clef | undefined): number => {
	const semitones = clef ? clefSuffixSemitones(clef as string) : 0;
	return semitones % 12 === 0 ? 0 : semitones;
};

/**
 * Encode attributes element (key, time, clef, divisions)
 */
const encodeAttributes = (
	level: number,
	options: {
		divisions?: boolean;
		key?: KeySignature;
		time?: Fraction;
		// clefs to state, by staff; `number` is written when the part has several staves
		clefs?: { staff: number; clef: Clef }[];
		multiStaff?: boolean;
		// the clef whose <transpose> to state (the part's new transposition); a plain or
		// octave clef here writes a zero <transpose>, which clears a previous one
		transposeClef?: Clef | null;
		staves?: number;
	}
): string => {
	let xml = `${indent(level)}<attributes>\n`;

	if (options.divisions) {
		xml += `${indent(level + 1)}<divisions>${DIVISIONS}</divisions>\n`;
	}

	if (options.key) {
		const fifths = getKeyFifths(options.key);
		xml += `${indent(level + 1)}<key>\n`;
		xml += `${indent(level + 2)}<fifths>${fifths}</fifths>\n`;
		xml += `${indent(level + 2)}<mode>${options.key.mode}</mode>\n`;
		xml += `${indent(level + 1)}</key>\n`;
	}

	if (options.time) {
		xml += `${indent(level + 1)}<time>\n`;
		xml += `${indent(level + 2)}<beats>${options.time.numerator}</beats>\n`;
		xml += `${indent(level + 2)}<beat-type>${options.time.denominator}</beat-type>\n`;
		xml += `${indent(level + 1)}</time>\n`;
	}

	if (options.staves && options.staves > 1) {
		xml += `${indent(level + 1)}<staves>${options.staves}</staves>\n`;
	}

	for (const { staff, clef } of options.clefs || []) {
		// Look the sign/line up under the BASE name. A lilylet clef may carry a
		// transposition suffix ("treble_8", "treble_m3"), and keying the table on the
		// whole string missed every one of them — `clefInfo` came back undefined and
		// the <clef> element was dropped entirely, sign and line with it.
		const clefInfo = CLEF_TO_SIGN[clefBaseName(clef as string)];
		if (!clefInfo) continue;
		const numberAttr = options.multiStaff || staff !== 1 ? ` number="${staff}"` : '';
		xml += `${indent(level + 1)}<clef${numberAttr}>\n`;
		xml += `${indent(level + 2)}<sign>${clefInfo.sign}</sign>\n`;
		if (clefInfo.line !== undefined)
			xml += `${indent(level + 2)}<line>${clefInfo.line}</line>\n`;
		// An octave clef: the "8" drawn under or over it, and the notes under it are
		// written at sounding pitch (see clefOctaves / encodePitch).
		const octaves = clefOctaves(clef);
		if (octaves !== 0)
			xml += `${indent(level + 2)}<clef-octave-change>${octaves}</clef-octave-change>\n`;
		xml += `${indent(level + 1)}</clef>\n`;
	}

	if (options.transposeClef !== undefined) {
		// The written->sounding transposition of a non-octave clef suffix. MusicXML carries
		// the diatonic step count and the chromatic semitone count separately, which is
		// what lets a minor third (-2 steps, -3 semitones) be expressed exactly.
		// <transpose> follows <clef> in the attributes content order.
		const trans = options.transposeClef && clefTransposeSemitones(options.transposeClef) !== 0
			? clefSuffixTransposition(options.transposeClef as string)
			: undefined;
		const t = trans ?? { diat: 0, semi: 0 };
		// <diatonic> and <chromatic> hold the WITHIN-OCTAVE remainder and whole octaves go
		// in <octave-change>, so both must be reduced by the same octave count: 7 diatonic
		// steps and 12 semitones each. Reducing only the semitones would make a compound
		// interval (a ninth) read as two octaves.
		const octaveChange = Math.trunc(t.semi / 12);
		const diatonic = t.diat - 7 * octaveChange;
		const chromatic = t.semi - 12 * octaveChange;
		xml += `${indent(level + 1)}<transpose>\n`;
		xml += `${indent(level + 2)}<diatonic>${diatonic}</diatonic>\n`;
		xml += `${indent(level + 2)}<chromatic>${chromatic}</chromatic>\n`;
		if (octaveChange !== 0)
			xml += `${indent(level + 2)}<octave-change>${octaveChange}</octave-change>\n`;
		xml += `${indent(level + 1)}</transpose>\n`;
	}

	xml += `${indent(level)}</attributes>\n`;

	return xml;
};


/**
 * Encode notations (articulations, ornaments, ties, slurs, etc.)
 */
const encodeNotations = (marks: Mark[], level: number): string => {
	const articulations: string[] = [];
	const ornaments: string[] = [];
	const technical: string[] = [];
	const otherNotations: string[] = [];

	for (const mark of marks) {
		switch (mark.markType) {
			case 'articulation':
				const artXml = ARTICULATION_TO_XML[mark.type];
				if (artXml) {
					articulations.push(`<${artXml}/>`);
				}
				break;

			case 'ornament':
				// fermata / arpeggio live at the <notations> level; breath-mark is an
				// <articulations> child; the rest are true <ornaments>. (shortFermata is
				// a fermata with an "angled" shape — decoder maps it back.)
				if (mark.type === 'fermata') {
					otherNotations.push('<fermata/>');
				} else if (mark.type === 'shortFermata') {
					otherNotations.push('<fermata>angled</fermata>');
				} else if (mark.type === 'arpeggio') {
					otherNotations.push('<arpeggiate/>');
				} else if (mark.type === 'breath') {
					articulations.push('<breath-mark/>');
				} else {
					const ornXml = ORNAMENT_TO_XML[mark.type];
					if (ornXml) ornaments.push(`<${ornXml}/>`);
				}
				break;

			case 'tie':
				otherNotations.push(`<tied type="${mark.start ? 'start' : 'stop'}"/>`);
				break;

			case 'slur':
				otherNotations.push(`<slur type="${mark.start ? 'start' : 'stop'}" number="1"/>`);
				break;

			case 'tuplet' as any:
				otherNotations.push(`<tuplet type="${(mark as any).start ? 'start' : 'stop'}"/>`);
				break;

			// Internal only: a tremolo (single, or one member of a two-note tremolo).
			case 'tremolo' as any:
				ornaments.push(`<tremolo type="${(mark as any).type}">${(mark as any).strokes}</tremolo>`);
				break;

			case 'glissando':
				// Lilylet \glissando is start-only (the line auto-connects to the next
				// note); emit just the start spanner so the decoder reads it back.
				otherNotations.push('<glissando type="start" number="1"/>');
				break;

			case 'fingering':
				technical.push(`<fingering>${mark.finger}</fingering>`);
				break;
		}
	}

	if (
		articulations.length === 0 && ornaments.length === 0 &&
		technical.length === 0 && otherNotations.length === 0
	) {
		return '';
	}

	let xml = `${indent(level)}<notations>\n`;

	for (const notation of otherNotations) {
		xml += `${indent(level + 1)}${notation}\n`;
	}

	if (articulations.length > 0) {
		xml += `${indent(level + 1)}<articulations>\n`;
		for (const art of articulations) {
			xml += `${indent(level + 2)}${art}\n`;
		}
		xml += `${indent(level + 1)}</articulations>\n`;
	}

	if (ornaments.length > 0) {
		xml += `${indent(level + 1)}<ornaments>\n`;
		for (const orn of ornaments) {
			xml += `${indent(level + 2)}${orn}\n`;
		}
		xml += `${indent(level + 1)}</ornaments>\n`;
	}

	if (technical.length > 0) {
		xml += `${indent(level + 1)}<technical>\n`;
		for (const tech of technical) {
			xml += `${indent(level + 2)}${tech}\n`;
		}
		xml += `${indent(level + 1)}</technical>\n`;
	}

	xml += `${indent(level)}</notations>\n`;

	return xml;
};


/**
 * Encode a note event
 */
const encodeNote = (
	event: NoteEvent,
	voice: number,
	staff: number,
	level: number,
	isChord: boolean = false,
	lyricXml: string = '',
	octaveShift: number = 0
): string => {
	let xml = `${indent(level)}<note>\n`;

	if (isChord) {
		xml += `${indent(level + 1)}<chord/>\n`;
	}

	if (event.grace) {
		xml += `${indent(level + 1)}<grace/>\n`;
	}

	// Pitch (use first pitch, additional pitches become chord notes)
	const pitch = isChord ? event.pitches[0] : event.pitches[0];
	xml += encodePitch(pitch, level + 1, octaveShift);

	// Duration (not for grace notes)
	if (!event.grace) {
		xml += encodeDuration(event.duration, level + 1);
	} else {
		// Grace notes still need type
		const type = DIVISION_TO_TYPE[event.duration.division] || 'eighth';
		xml += `${indent(level + 1)}<type>${type}</type>\n`;
	}

	// Tie notation in note element
	const hasTieStart = event.marks?.some(m => m.markType === 'tie' && m.start);
	const hasTieStop = event.marks?.some(m => m.markType === 'tie' && !m.start);
	if (hasTieStart) {
		xml += `${indent(level + 1)}<tie type="start"/>\n`;
	}
	if (hasTieStop) {
		xml += `${indent(level + 1)}<tie type="stop"/>\n`;
	}

	// Voice
	xml += `${indent(level + 1)}<voice>${voice}</voice>\n`;

	// Staff (for grand staff)
	if (staff > 0) {
		xml += `${indent(level + 1)}<staff>${staff}</staff>\n`;
	}

	// Stem direction
	if (event.stemDirection && event.stemDirection !== StemDirection.auto) {
		xml += `${indent(level + 1)}<stem>${event.stemDirection}</stem>\n`;
	}

	// Beam marks
	const beamStart = event.marks?.find(m => m.markType === 'beam' && m.start);
	const beamEnd = event.marks?.find(m => m.markType === 'beam' && !m.start);
	if (beamStart) {
		xml += `${indent(level + 1)}<beam number="1">begin</beam>\n`;
	} else if (beamEnd) {
		xml += `${indent(level + 1)}<beam number="1">end</beam>\n`;
	}

	// Notations. A single-note tremolo (`c4:32`) lives on NoteEvent.tremolo, not in
	// marks; MusicXML writes it as <tremolo type="single"> with the stroke count.
	const notationMarks: Mark[] = [...(event.marks || [])];
	if (event.tremolo && !isChord) {
		notationMarks.push({ markType: 'tremolo', type: 'single', strokes: tremoloStrokes(event.tremolo) } as any);
	}
	if (notationMarks.length > 0) {
		xml += encodeNotations(notationMarks, level + 1);
	}

	xml += lyricXml;
	xml += `${indent(level)}</note>\n`;

	return xml;
};


/**
 * Encode a rest event
 */
const encodeRest = (
	event: RestEvent,
	voice: number,
	staff: number,
	level: number
): string => {
	let xml = `${indent(level)}<note>\n`;

	xml += `${indent(level + 1)}<rest`;
	if (event.fullMeasure) {
		xml += ' measure="yes"';
	}
	xml += '/>\n';

	xml += encodeDuration(event.duration, level + 1);

	xml += `${indent(level + 1)}<voice>${voice}</voice>\n`;

	if (staff > 0) {
		xml += `${indent(level + 1)}<staff>${staff}</staff>\n`;
	}

	xml += `${indent(level)}</note>\n`;

	return xml;
};


/**
 * Encode a rest event with tuplet notation start/stop
 */
const encodeRestWithTuplet = (
	event: RestEvent,
	voice: number,
	staff: number,
	level: number,
	isFirst: boolean,
	isLast: boolean
): string => {
	let xml = `${indent(level)}<note>\n`;

	xml += `${indent(level + 1)}<rest`;
	if (event.fullMeasure) {
		xml += ' measure="yes"';
	}
	xml += '/>\n';

	xml += encodeDuration(event.duration, level + 1);

	xml += `${indent(level + 1)}<voice>${voice}</voice>\n`;

	if (staff > 0) {
		xml += `${indent(level + 1)}<staff>${staff}</staff>\n`;
	}

	// Add tuplet notations
	xml += `${indent(level + 1)}<notations>\n`;
	if (isFirst) {
		xml += `${indent(level + 2)}<tuplet type="start"/>\n`;
	}
	if (isLast) {
		xml += `${indent(level + 2)}<tuplet type="stop"/>\n`;
	}
	xml += `${indent(level + 1)}</notations>\n`;

	xml += `${indent(level)}</note>\n`;

	return xml;
};


/**
 * Encode direction element (dynamics, tempo, etc.)
 */
const encodeDirection = (
	marks: Mark[],
	level: number,
	staff: number = 0,
	emitStaff: boolean = false
): string => {
	let xml = '';

	// In a grand-staff part, a <direction> must name its <staff> or the decoder
	// can't route the mark back to the right staff (it would attach to the current
	// voice/staff and drift — observed on chopin dynamics and cross-measure pedals).
	const staffTag = (emitStaff && staff > 0)
		? `${indent(level + 1)}<staff>${staff}</staff>\n`
		: '';

	for (const mark of marks) {
		if (mark.markType === 'dynamic') {
			// MusicXML has no element for some names (sff sp spp mfp): <other-dynamics>name</other-dynamics>
			const dynXml = DYNAMIC_TO_XML[mark.type] ? `<${DYNAMIC_TO_XML[mark.type]}/>`
				: DYNAMIC_NAMES.includes(mark.type) ? `<other-dynamics>${mark.type}</other-dynamics>` : undefined;
			if (dynXml) {
				xml += `${indent(level)}<direction placement="below">\n`;
				xml += `${indent(level + 1)}<direction-type>\n`;
				xml += `${indent(level + 2)}<dynamics>\n`;
				xml += `${indent(level + 3)}${dynXml}\n`;
				xml += `${indent(level + 2)}</dynamics>\n`;
				xml += `${indent(level + 1)}</direction-type>\n`;
				xml += staffTag;
				xml += `${indent(level)}</direction>\n`;
			}
		} else if (mark.markType === 'hairpin') {
			let wedgeType = '';
			if (mark.type === HairpinType.crescendoStart) {
				wedgeType = 'crescendo';
			} else if (mark.type === HairpinType.diminuendoStart) {
				wedgeType = 'diminuendo';
			} else if (mark.type === HairpinType.crescendoEnd || mark.type === HairpinType.diminuendoEnd) {
				wedgeType = 'stop';
			}
			if (wedgeType) {
				xml += `${indent(level)}<direction>\n`;
				xml += `${indent(level + 1)}<direction-type>\n`;
				xml += `${indent(level + 2)}<wedge type="${wedgeType}"/>\n`;
				xml += `${indent(level + 1)}</direction-type>\n`;
				xml += staffTag;
				xml += `${indent(level)}</direction>\n`;
			}
		} else if (mark.markType === 'pedal') {
			let pedalType = '';
			if (mark.type === PedalType.sustainOn) {
				pedalType = 'start';
			} else if (mark.type === PedalType.sustainOff) {
				pedalType = 'stop';
			}
			if (pedalType) {
				xml += `${indent(level)}<direction>\n`;
				xml += `${indent(level + 1)}<direction-type>\n`;
				xml += `${indent(level + 2)}<pedal type="${pedalType}"/>\n`;
				xml += `${indent(level + 1)}</direction-type>\n`;
				xml += staffTag;
				xml += `${indent(level)}</direction>\n`;
			}
		} else if (mark.markType === 'markup') {
			// Text direction → <words>. The decoder reads any non-tempo <words> back
			// as a markup mark (text-as-markup convention).
			const placement = mark.placement ? ` placement="${mark.placement}"` : '';
			xml += `${indent(level)}<direction${placement}>\n`;
			xml += `${indent(level + 1)}<direction-type>\n`;
			xml += `${indent(level + 2)}<words>${escapeXml(mark.content)}</words>\n`;
			xml += `${indent(level + 1)}</direction-type>\n`;
			xml += staffTag;
			xml += `${indent(level)}</direction>\n`;
		} else if (mark.markType === 'navigation') {
			// \coda / \segno glyph → <direction-type><coda|segno>.
			const glyph = mark.type === NavigationMarkType.coda ? 'coda' : 'segno';
			xml += `${indent(level)}<direction>\n`;
			xml += `${indent(level + 1)}<direction-type>\n`;
			xml += `${indent(level + 2)}<${glyph}/>\n`;
			xml += `${indent(level + 1)}</direction-type>\n`;
			xml += staffTag;
			xml += `${indent(level)}</direction>\n`;
		}
	}

	return xml;
};


/**
 * Encode tempo marking
 */
const encodeTempo = (tempo: Tempo, level: number): string => {
	let xml = `${indent(level)}<direction placement="above">\n`;
	xml += `${indent(level + 1)}<direction-type>\n`;

	if (tempo.beat && tempo.bpm) {
		xml += `${indent(level + 2)}<metronome>\n`;
		const beatUnit = DIVISION_TO_TYPE[tempo.beat.division] || 'quarter';
		xml += `${indent(level + 3)}<beat-unit>${beatUnit}</beat-unit>\n`;
		if (tempo.beat.dots) {
			for (let i = 0; i < tempo.beat.dots; i++) {
				xml += `${indent(level + 3)}<beat-unit-dot/>\n`;
			}
		}
		xml += `${indent(level + 3)}<per-minute>${tempo.bpm}</per-minute>\n`;
		xml += `${indent(level + 2)}</metronome>\n`;
	}

	if (tempo.text) {
		xml += `${indent(level + 2)}<words>${escapeXml(tempo.text)}</words>\n`;
	}

	xml += `${indent(level + 1)}</direction-type>\n`;

	if (tempo.bpm) {
		xml += `${indent(level + 1)}<sound tempo="${quarterBpm(tempo)}"/>\n`;
	}

	xml += `${indent(level)}</direction>\n`;

	return xml;
};


/**
 * Encode barline
 */
const encodeBarline = (event: BarlineEvent, level: number): string => {
	const barInfo = BARLINE_TO_XML[event.style];
	if (!barInfo || event.style === '|') {
		return '';  // Regular barline, no need to encode
	}

	let xml = `${indent(level)}<barline location="right">\n`;
	xml += `${indent(level + 1)}<bar-style>${barInfo.barStyle}</bar-style>\n`;

	if (barInfo.repeat) {
		xml += `${indent(level + 1)}<repeat direction="${barInfo.repeat}"/>\n`;
	}

	xml += `${indent(level)}</barline>\n`;

	return xml;
};


/**
 * Encode harmony (chord symbol)
 */
const encodeHarmony = (event: HarmonyEvent, level: number): string => {
	// Simple text-based harmony for now
	let xml = `${indent(level)}<harmony>\n`;
	xml += `${indent(level + 1)}<root>\n`;
	xml += `${indent(level + 2)}<root-step>C</root-step>\n`;  // Placeholder
	xml += `${indent(level + 1)}</root>\n`;
	xml += `${indent(level + 1)}<kind text="${escapeXml(event.text)}">major</kind>\n`;
	xml += `${indent(level)}</harmony>\n`;

	return xml;
};


/**
 * Encode a complete measure for a single part
 */
const encodeMeasure = (
	measure: Measure,
	partIndex: number,
	measureNumber: number,
	isFirst: boolean,
	prevKey: KeySignature | undefined,
	prevTime: Fraction | undefined,
	level: number,
	// clef in force per staff, carried across measures (updated here)
	clefState: Map<number, Clef> = new Map(),
	// the part's current <transpose>, in semitones (updated here)
	transposeState: { semitones: number } = { semitones: 0 }
): string => {
	let xml = `${indent(level)}<measure number="${measureNumber}">\n`;

	const part = measure.parts[partIndex];
	if (!part) {
		xml += `${indent(level)}</measure>\n`;
		return xml;
	}

	// Find max staff number within this part
	let maxStaff = 1;
	for (const voice of part.voices) {
		maxStaff = Math.max(maxStaff, voice.staff || 1);
	}

	const MUSICAL = new Set(['note', 'rest', 'tuplet', 'times', 'tremolo']);

	// Leading clefs: a clef before a voice's first musical event belongs at the bar start,
	// on the staff the voice is on at that point.
	const leadingClefs = new Map<number, Clef>();
	for (const voice of part.voices) {
		let staff = voice.staff || 1;
		for (const event of voice.events) {
			if (MUSICAL.has(event.type)) break;
			if (event.type === 'context') {
				if (event.staff) staff = event.staff;
				if (event.clef) leadingClefs.set(staff, event.clef);
			}
		}
	}
	const changedClefs = [...leadingClefs]
		.filter(([staff, clef]) => isFirst || clefState.get(staff) !== clef)
		.sort((a, b) => a[0] - b[0])
		.map(([staff, clef]) => ({ staff, clef }));

	const keyChanged = !!measure.key && JSON.stringify(measure.key) !== JSON.stringify(prevKey);
	const timeChanged = !!measure.timeSig && JSON.stringify(measure.timeSig) !== JSON.stringify(prevTime);

	// A clef change also changes the part's transposition when its suffix is not a
	// whole octave (or when it clears one).
	const transposeClef = changedClefs.map(c => c.clef).find(c => clefTransposeSemitones(c) !== transposeState.semitones);
	const newTranspose = transposeClef !== undefined ? clefTransposeSemitones(transposeClef) : transposeState.semitones;

	if (isFirst || keyChanged || timeChanged || changedClefs.length > 0) {
		xml += encodeAttributes(level + 1, {
			divisions: isFirst,
			key: isFirst ? measure.key || prevKey : keyChanged ? measure.key : undefined,
			time: isFirst ? measure.timeSig || prevTime : timeChanged ? measure.timeSig : undefined,
			clefs: changedClefs,
			multiStaff: maxStaff > 1,
			transposeClef: newTranspose !== transposeState.semitones ? transposeClef : undefined,
			staves: isFirst && maxStaff > 1 ? maxStaff : undefined,
		});
	}
	for (const [staff, clef] of leadingClefs) clefState.set(staff, clef);
	transposeState.semitones = newTranspose;

	// Each voice starts from the bar-start clefs; a clef after its first note is a
	// mid-measure change, written inline at that point and in force for the rest of
	// that voice. The bar-end state is what the last change on each staff leaves.
	const barStartClefs = new Map(clefState);

	// Encode voices (voice numbering starts at 1 for each part)
	let voiceNum = 1;
	let currentPosition = 0;

	for (const voice of part.voices) {
		let currentStaff = voice.staff || 1;
		let voicePosition = 0;
		const lyricCursors = makeLyricCursors(voice.lyrics);
		// clef in force per staff for THIS voice, from the bar start
		const voiceClefs = new Map(barStartClefs);
		const shiftOn = (staff: number): number => clefOctaves(voiceClefs.get(staff));
		let started = false;

		// Backup if needed
		if (currentPosition > 0 && voiceNum > 1) {
			xml += `${indent(level + 1)}<backup>\n`;
			xml += `${indent(level + 2)}<duration>${currentPosition}</duration>\n`;
			xml += `${indent(level + 1)}</backup>\n`;
			voicePosition = 0;
		}

		for (const event of voice.events) {
			switch (event.type) {
				case 'note': {
					// Check for direction marks (dynamics, hairpins, pedals, text, nav)
					const directionMarks = event.marks?.filter(m =>
						m.markType === 'dynamic' || m.markType === 'hairpin' ||
						m.markType === 'pedal' || m.markType === 'markup' ||
						m.markType === 'navigation'
					) || [];
					if (directionMarks.length > 0) {
						xml += encodeDirection(directionMarks, level + 1, currentStaff, maxStaff > 1);
					}

					// Encode main note
					started = true;
					const noteStaff = event.staff || currentStaff;
					xml += encodeNote(event, voiceNum, currentStaff, level + 1, false,
						lyricXmlForNote(lyricCursors, level + 2, event.grace), shiftOn(noteStaff));
					const dur = calculateDuration(event.duration);
					voicePosition += dur;

					// Encode chord notes. Marks live on the parent NoteEvent (the whole
					// chord) and are emitted on the first note only — re-emitting them on
					// each member would multiply them on decode (the decoder aggregates
					// every member's marks back onto the one chord event).
					for (let i = 1; i < event.pitches.length; i++) {
						const chordEvent: NoteEvent = {
							...event,
							pitches: [event.pitches[i]],
							marks: undefined,
						};
						xml += encodeNote(chordEvent, voiceNum, currentStaff, level + 1, true, '', shiftOn(noteStaff));
					}
					break;
				}

				case 'rest': {
					started = true;
					xml += encodeRest(event, voiceNum, currentStaff, level + 1);
					const dur = calculateDuration(event.duration);
					voicePosition += dur;
					break;
				}

				case 'context': {
					if (event.tempo) {
						xml += encodeTempo(event.tempo, level + 1);
					}
					if (event.staff) {
						currentStaff = event.staff;
					}
					if (event.clef) {
						const staff = event.staff || currentStaff;
						// A clef after this voice's first note is a mid-measure change: state it
						// here. (A leading one was written in the bar's <attributes>.)
						if (started && voiceClefs.get(staff) !== event.clef) {
							const trans = clefTransposeSemitones(event.clef);
							xml += encodeAttributes(level + 1, {
								clefs: [{ staff, clef: event.clef }],
								multiStaff: maxStaff > 1,
								transposeClef: trans !== transposeState.semitones ? event.clef : undefined,
							});
							transposeState.semitones = trans;
						}
						voiceClefs.set(staff, event.clef);
						clefState.set(staff, event.clef);
					}
					// Other context changes (key, time) are handled in attributes
					break;
				}

				case 'times':
				case 'tuplet': {
					started = true;
					const tupletEvents = event.events.filter(e => e.type === 'note' || e.type === 'rest') as (NoteEvent | RestEvent)[];
					for (let ti = 0; ti < tupletEvents.length; ti++) {
						const subEvent = tupletEvents[ti];
						// Set tuplet ratio on duration so encodeDuration emits <time-modification>
						const originalTuplet = subEvent.duration.tuplet;
						subEvent.duration.tuplet = event.ratio;

						const isFirst = ti === 0;
						const isLast = ti === tupletEvents.length - 1;

						if (subEvent.type === 'note') {
							// Direction marks (dynamics, hairpins, pedals, text, nav) — same
							// as the plain-note case; without this they vanish inside tuplets.
							const directionMarks = subEvent.marks?.filter(m =>
								m.markType === 'dynamic' || m.markType === 'hairpin' ||
								m.markType === 'pedal' || m.markType === 'markup' ||
								m.markType === 'navigation'
							) || [];
							if (directionMarks.length > 0) {
								xml += encodeDirection(directionMarks, level + 1, currentStaff, maxStaff > 1);
							}

							// Add tuplet notation marks
							const tupletMarks: Mark[] = [];
							if (isFirst) tupletMarks.push({ markType: 'tuplet', start: true } as any);
							if (isLast) tupletMarks.push({ markType: 'tuplet', start: false } as any);

							if (tupletMarks.length > 0) {
								const origMarks = subEvent.marks;
								subEvent.marks = [...(subEvent.marks || []), ...tupletMarks];
									xml += encodeNote(subEvent, voiceNum, currentStaff, level + 1, false,
										lyricXmlForNote(lyricCursors, level + 2, subEvent.grace), shiftOn(subEvent.staff || currentStaff));
								subEvent.marks = origMarks;
							} else {
									xml += encodeNote(subEvent, voiceNum, currentStaff, level + 1, false,
										lyricXmlForNote(lyricCursors, level + 2, subEvent.grace), shiftOn(subEvent.staff || currentStaff));
							}
							const dur = calculateDuration(subEvent.duration);
							voicePosition += dur;
						} else if (subEvent.type === 'rest') {
							if (isFirst || isLast) {
								xml += encodeRestWithTuplet(subEvent, voiceNum, currentStaff, level + 1, isFirst, isLast);
							} else {
								xml += encodeRest(subEvent, voiceNum, currentStaff, level + 1);
							}
							const dur = calculateDuration(subEvent.duration);
							voicePosition += dur;
						}

						// Restore original tuplet value
						subEvent.duration.tuplet = originalTuplet;
					}
					break;
				}

				case 'tremolo': {
					// Two-note tremolo: both members are WRITTEN at the tremolo's total
					// length and each sounds half of it — a 2:1 time-modification, as
					// MuseScore exports it — tagged <tremolo type="start|stop">.
					started = true;
					const written = tremoloWrittenDuration(event);
					const strokes = tremoloStrokes(event.division);
					const members: [Pitch[], Mark[] | undefined, 'start' | 'stop'][] = [
						[event.pitchA, event.marksA, 'start'],
						[event.pitchB, event.marksB, 'stop'],
					];
					for (const [pitches, marks, type] of members) {
						const directionMarks = marks?.filter(m =>
							m.markType === 'dynamic' || m.markType === 'hairpin' ||
							m.markType === 'pedal' || m.markType === 'markup' ||
							m.markType === 'navigation'
						) || [];
						if (directionMarks.length > 0) {
							xml += encodeDirection(directionMarks, level + 1, currentStaff, maxStaff > 1);
						}
						const member: NoteEvent = {
							type: 'note',
							pitches,
							duration: { ...written, tuplet: { numerator: 1, denominator: 2 } },
							marks: [...(marks || []), { markType: 'tremolo', type, strokes } as any],
						};
						xml += encodeNote(member, voiceNum, currentStaff, level + 1, false,
							lyricXmlForNote(lyricCursors, level + 2, false), shiftOn(currentStaff));
						for (let pi = 1; pi < pitches.length; pi++) {
							xml += encodeNote({ ...member, pitches: [pitches[pi]], marks: undefined },
								voiceNum, currentStaff, level + 1, true, '', shiftOn(currentStaff));
						}
						voicePosition += calculateDuration(member.duration);
					}
					break;
				}

				case 'barline': {
					xml += encodeBarline(event, level + 1);
					break;
				}

				case 'harmony': {
					xml += encodeHarmony(event, level + 1);
					break;
				}
			}
		}

		currentPosition = Math.max(currentPosition, voicePosition);
		voiceNum++;
	}

	xml += `${indent(level)}</measure>\n`;

	return xml;
};


/**
 * Encode metadata to MusicXML elements
 */
const encodeMetadata = (metadata: Metadata, level: number): string => {
	let xml = '';

	if (metadata.title) {
		xml += `${indent(level)}<work>\n`;
		xml += `${indent(level + 1)}<work-title>${escapeXml(metadata.title)}</work-title>\n`;
		xml += `${indent(level)}</work>\n`;
	}

	xml += `${indent(level)}<identification>\n`;

	if (metadata.composer) {
		xml += `${indent(level + 1)}<creator type="composer">${escapeXml(metadata.composer)}</creator>\n`;
	}
	if (metadata.arranger) {
		xml += `${indent(level + 1)}<creator type="arranger">${escapeXml(metadata.arranger)}</creator>\n`;
	}
	if (metadata.lyricist) {
		xml += `${indent(level + 1)}<creator type="lyricist">${escapeXml(metadata.lyricist)}</creator>\n`;
	}

	xml += `${indent(level + 1)}<encoding>\n`;
	xml += `${indent(level + 2)}<software>Lilylet</software>\n`;
	xml += `${indent(level + 2)}<encoding-date>${new Date().toISOString().split('T')[0]}</encoding-date>\n`;
	xml += `${indent(level + 1)}</encoding>\n`;

	// Preserve the raw staff-layout string for a lossless round-trip. MusicXML has
	// no native carrier for it (its <part-group> only expresses grouping, not the
	// conjunction/anonymous-id detail), so we stash the verbatim code here.
	if (metadata.staves) {
		xml += `${indent(level + 1)}<miscellaneous>\n`;
		xml += `${indent(level + 2)}<miscellaneous-field name="lilylet-staves">${escapeXml(metadata.staves)}</miscellaneous-field>\n`;
		xml += `${indent(level + 1)}</miscellaneous>\n`;
	}

	xml += `${indent(level)}</identification>\n`;

	return xml;
};


/**
 * Build <part-group> start/stop brackets from a parsed staff-layout, keyed by the
 * part index they wrap around.
 *
 * The layout is staff-leaf (one leaf per staff); MusicXML <part-group> brackets group
 * *parts*. We map each part to the consecutive run of staff-leaves it owns (a grand-staff
 * part owns `maxStaff` leaves), then translate every layout group whose leaf-span aligns
 * with whole-part boundaries into a part-group. Groups that fall entirely inside one part
 * (e.g. the brace over a single grand-staff part) are intrinsic to that part's <staves>
 * and are skipped here. Returns { starts, stops } maps: partIndex → XML snippets.
 */
const buildPartGroups = (
	stavesCode: string,
	staffCountPerPart: number[],
	level: number,
): { starts: Map<number, string>; stops: Map<number, string> } => {
	const starts = new Map<number, string>();
	const stops = new Map<number, string>();

	const layout = parseStaffLayout(stavesCode);
	const totalLeaves = staffCountPerPart.reduce((a, b) => a + b, 0);
	if (layout.stavesCount !== totalLeaves) {
		// Layout/parts mismatch — skip grouping rather than emit something wrong.
		return { starts, stops };
	}

	// leaf index → part index, and the [firstLeaf, lastLeaf] each part spans.
	const partFirstLeaf: number[] = [];
	const partLastLeaf: number[] = [];
	let leaf = 0;
	for (let pi = 0; pi < staffCountPerPart.length; pi++) {
		partFirstLeaf[pi] = leaf;
		leaf += staffCountPerPart[pi];
		partLastLeaf[pi] = leaf - 1;
	}

	const leafToPart = (leafIdx: number): number => {
		for (let pi = 0; pi < staffCountPerPart.length; pi++) {
			if (leafIdx >= partFirstLeaf[pi] && leafIdx <= partLastLeaf[pi]) return pi;
		}
		return -1;
	};

	let groupNumber = 0;
	const leafCounter = { i: 0 };

	const walk = (group: StaffGroup): void => {
		const isLeaf = !!group.staff && (!group.subs || group.subs.length === 0);
		const symbol = GROUP_SYMBOLS_XML[group.type];

		if (isLeaf) {
			// A leaf may itself carry a bracket (e.g. <b>): a one-staff part-group.
			const li = leafCounter.i++;
			if (symbol) {
				const pi = leafToPart(li);
				if (pi >= 0 && partFirstLeaf[pi] === li && partLastLeaf[pi] === li) {
					emit(pi, pi, symbol, group.bar);
				}
			}
			return;
		}

		// Span the leaves covered by this group's subtree, then recurse.
		const firstLeaf = leafCounter.i;
		for (const sub of group.subs || []) walk(sub);
		const lastLeaf = leafCounter.i - 1;

		if (symbol) {
			const startPart = leafToPart(firstLeaf);
			const endPart = leafToPart(lastLeaf);
			// Only emit when the span aligns with whole-part boundaries AND wraps >1 part
			// (a group inside a single part is the part's own grand staff, not a part-group).
			if (
				startPart >= 0 && endPart >= 0 && startPart !== endPart &&
				partFirstLeaf[startPart] === firstLeaf && partLastLeaf[endPart] === lastLeaf
			) {
				emit(startPart, endPart, symbol, group.bar);
			}
		}
	};

	const emit = (startPart: number, endPart: number, symbol: string, bar?: number): void => {
		const num = ++groupNumber;
		const barLine = (bar ?? 0) > 1;
		let s = `${indent(level)}<part-group type="start" number="${num}">\n`;
		s += `${indent(level + 1)}<group-symbol>${symbol}</group-symbol>\n`;
		s += `${indent(level + 1)}<group-barline>${barLine ? 'yes' : 'no'}</group-barline>\n`;
		s += `${indent(level)}</part-group>\n`;
		starts.set(startPart, (starts.get(startPart) || '') + s);

		const e = `${indent(level)}<part-group type="stop" number="${num}"/>\n`;
		// Stops are emitted after the end part; inner groups must close before outer ones,
		// so prepend (deepest group, emitted last, closes first).
		stops.set(endPart, e + (stops.get(endPart) || ''));
	};

	walk(layout.group);
	return { starts, stops };
};


/**
 * Encode complete LilyletDoc to MusicXML
 */
export const encode = (doc: LilyletDoc): string => {
	let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
	xml += '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n';
	xml += '<score-partwise version="4.0">\n';

	// Metadata
	if (doc.metadata) {
		xml += encodeMetadata(doc.metadata, 1);
	}

	// Determine number of parts from first measure
	const numParts = doc.measures.length > 0 ? doc.measures[0].parts.length : 1;

	// Staff-layout → <part-group> brackets/braces (if a [staves] layout is present and
	// its staff count matches the parts' total staves).
	let partGroups: { starts: Map<number, string>; stops: Map<number, string> } = {
		starts: new Map(), stops: new Map(),
	};
	if (doc.metadata?.staves && doc.measures.length > 0) {
		const staffCountPerPart = doc.measures[0].parts.map(part => {
			let maxStaff = 1;
			for (const voice of part.voices) maxStaff = Math.max(maxStaff, voice.staff || 1);
			return maxStaff;
		});
		partGroups = buildPartGroups(doc.metadata.staves, staffCountPerPart, 2);
	}

	// Part list
	xml += `${indent(1)}<part-list>\n`;
	for (let pi = 0; pi < numParts; pi++) {
		const partId = `P${pi + 1}`;
		const partName = doc.measures[0]?.parts[pi]?.name
			|| (numParts === 1 ? (doc.metadata?.title ? escapeXml(doc.metadata.title) : 'Music') : `Part ${pi + 1}`);
		xml += partGroups.starts.get(pi) || '';
		xml += `${indent(2)}<score-part id="${partId}">\n`;
		xml += `${indent(3)}<part-name>${escapeXml(partName)}</part-name>\n`;
		xml += `${indent(2)}</score-part>\n`;
		xml += partGroups.stops.get(pi) || '';
	}
	xml += `${indent(1)}</part-list>\n`;

	// Encode each part
	for (let pi = 0; pi < numParts; pi++) {
		const partId = `P${pi + 1}`;
		xml += `${indent(1)}<part id="${partId}">\n`;

		let prevKey: KeySignature | undefined;
		let prevTime: Fraction | undefined;
		const clefState = new Map<number, Clef>();
		const transposeState = { semitones: 0 };

		for (let i = 0; i < doc.measures.length; i++) {
			const measure = doc.measures[i];
			const isFirst = i === 0;

			xml += encodeMeasure(measure, pi, i + 1, isFirst, prevKey, prevTime, 2, clefState, transposeState);

			if (measure.key) prevKey = measure.key;
			if (measure.timeSig) prevTime = measure.timeSig;
		}

		xml += `${indent(1)}</part>\n`;
	}

	xml += '</score-partwise>\n';

	return xml;
};


export default {
	encode,
};
