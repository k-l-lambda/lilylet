/**
 * Lilylet Document Serializer
 *
 * Converts LilyletDoc to Lilylet (.lyl) string format.
 * Uses relative pitch mode matching the parser's behavior.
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
	TimesEvent,
	TremoloEvent,
	BarlineEvent,
	HarmonyEvent,
	MarkupEvent,
	DynamicEvent,
	Pitch,
	Duration,
	Mark,
	KeySignature,
	Clef,
	StemDirection,
	Accidental,
	ArticulationType,
	LyricLane,
	FigureLane,
	OrnamentType,
	DynamicType,
	HairpinType,
	PedalType,
	Tempo,
	Placement,
	Metadata,
	DYNAMIC_NAMES,
} from "./types";
import { parseMeasureLayout, MeasureLayout } from "./measureLayout";


// Walk a measure-layout AST, recording the FIRST measure index of each alternate
// ending (1st/2nd house) → its ending number, for the `% volta N` serializer
// comment convention. Only the alternates of a VoltaMLayout produce labels.
const collectVoltaLabels = (layout: MeasureLayout, out: Map<number, number>): void => {
	const firstIndexOf = (node: MeasureLayout): number | undefined => {
		switch (node.kind) {
		case "single": return node.measure;
		case "block": return node.seq.length ? firstIndexOf(node.seq[0]) : undefined;
		case "volta": return node.body.length ? firstIndexOf(node.body[0]) : undefined;
		case "aba": return firstIndexOf(node.main);
		}
	};
	const walk = (node: MeasureLayout): void => {
		switch (node.kind) {
		case "block": node.seq.forEach(walk); break;
		case "aba": walk(node.main); node.rest.forEach(walk); break;
		case "volta":
			node.body.forEach(walk);
			if (node.alternates) {
				node.alternates.forEach((alt, ai) => {
					const first = alt.length ? firstIndexOf(alt[0]) : undefined;
					if (first !== undefined && !out.has(first)) out.set(first, ai + 1);
					alt.forEach(walk);
				});
			}
			break;
		default: break;
		}
	};
	walk(layout);
};


const PHONETS = "cdefgab";


// Pitch environment for relative pitch serialization
interface PitchEnv {
	step: number;  // 0-6 for c-b
	octave: number; // absolute octave (0 = middle C octave)
}


/**
 * Calculate the octave markers needed to serialize a pitch in relative mode.
 *
 * The parser logic:
 * - Calculate interval from previous pitch
 * - If |interval| > 3, adjust octave (go the "short way")
 * - Add explicit ' and , markers from the pitch
 *
 * We need to reverse this: given the target absolute octave,
 * calculate what markers are needed.
 */
const getRelativeOctaveMarkers = (env: PitchEnv, pitch: Pitch): { markers: string; newEnv: PitchEnv } => {
	const step = PHONETS.indexOf(pitch.phonet as string);
	if (step === -1) {
		return { markers: '', newEnv: env };
	}

	const interval = step - env.step;

	// Parser's octave adjustment calculation
	const octInc = Math.floor(Math.abs(interval) / 4) * -Math.sign(interval);

	// Without any markers, parser would calculate:
	// env.octave + 0 (marker) + octInc = base octave
	const baseOctave = env.octave + octInc;

	// We need markers to reach pitch.octave from baseOctave
	const markerCount = pitch.octave - baseOctave;

	let markers = '';
	if (markerCount > 0) {
		markers = "'".repeat(markerCount);
	} else if (markerCount < 0) {
		markers = ",".repeat(-markerCount);
	}

	// Update environment (mirrors parser behavior)
	const newEnv: PitchEnv = {
		step: step,
		octave: pitch.octave
	};

	return { markers, newEnv };
};


// Accidental to Lilylet notation
const ACCIDENTAL_MAP: Record<string, string> = {
	natural: '!',
	sharp: 's',
	flat: 'f',
	doubleSharp: 'ss',
	doubleFlat: 'ff',
};


// Clef to Lilylet notation
const CLEF_MAP: Record<string, string> = {
	treble: 'treble',
	bass: 'bass',
	alto: 'alto',
	tenor: 'tenor',
	soprano: 'soprano',
	mezzosoprano: 'mezzosoprano',
	baritone: 'baritone',
	varbaritone: 'varbaritone',
	percussion: 'percussion',
};


// Articulation to Lilylet notation
const ARTICULATION_MAP: Record<string, string> = {
	staccato: '.',
	staccatissimo: '!',
	tenuto: '--',
	marcato: '^',
	accent: '>',
	portato: '-_',
};


// Ornament to Lilylet notation
const ORNAMENT_MAP: Record<string, string> = {
	trill: '\\trill',
	turn: '\\turn',
	mordent: '\\mordent',
	prall: '\\prall',
	fermata: '\\fermata',
	shortFermata: '\\shortfermata',
	arpeggio: '\\arpeggio',
	breath: '\\breathe',
};


// Dynamic to Lilylet notation
const DYNAMIC_MAP: Record<string, string> = {
	ppp: '\\ppp',
	pp: '\\pp',
	p: '\\p',
	mp: '\\mp',
	mf: '\\mf',
	f: '\\f',
	ff: '\\ff',
	fff: '\\fff',
	sfz: '\\sfz',
	rfz: '\\rfz',
	fp: '\\fp',
	...Object.fromEntries(DYNAMIC_NAMES.map((d) => [d, '\\' + d])),
};


// Hairpin to Lilylet notation
const HAIRPIN_MAP: Record<string, string> = {
	crescendoStart: '\\<',
	crescendoEnd: '\\!',
	diminuendoStart: '\\>',
	diminuendoEnd: '\\!',
};


// Pedal to Lilylet notation
const PEDAL_MAP: Record<string, string> = {
	sustainOn: '\\sustainOn',
	sustainOff: '\\sustainOff',
	sostenutoOn: '\\sostenutoOn',
	sostenutoOff: '\\sostenutoOff',
	unaCordaOn: '\\unaCorda',
	unaCordaOff: '\\treCorde',
};


// Serialize a pitch to Lilylet notation (absolute mode - for contexts like key signature)
const serializePitchAbsolute = (pitch: Pitch): string => {
	let result = String(pitch.phonet);

	// Add accidental
	if (pitch.accidental) {
		result += ACCIDENTAL_MAP[pitch.accidental] || '';
	}

	// Add octave markers
	if (pitch.octave > 0) {
		result += "'".repeat(pitch.octave);
	} else if (pitch.octave < 0) {
		result += ",".repeat(-pitch.octave);
	}

	return result;
};


// Serialize a pitch in relative mode
const serializePitchRelative = (pitch: Pitch, env: PitchEnv): { str: string; newEnv: PitchEnv } => {
	let result = String(pitch.phonet);

	// Add accidental
	if (pitch.accidental) {
		result += ACCIDENTAL_MAP[pitch.accidental] || '';
	}

	// Calculate relative octave markers
	const { markers, newEnv } = getRelativeOctaveMarkers(env, pitch);
	result += markers;

	return { str: result, newEnv };
};


// Serialize duration to Lilylet notation
const serializeDuration = (duration: Duration): string => {
	// A breve is division 0.5, which the numeric form cannot spell: `0.5` is not a
	// duration (it parses as `.5`, a dotted nothing). LilyPond spells it `\breve`.
	if (duration.division === 0.5 && !(duration.dots > 0)) return '\\breve';

	let result = duration.division.toString();

	// Add dots
	if (duration.dots > 0) {
		result += '.'.repeat(duration.dots);
	}

	return result;
};


// Serialize marks (articulations, ornaments, dynamics, etc.)
const serializeMarks = (marks: Mark[]): string => {
	const parts: string[] = [];

	for (const mark of marks) {
		switch (mark.markType) {
			case 'tie':
				if (mark.start) parts.push('~');
				break;
			case 'slur':
				parts.push(mark.start ? '(' : ')');
				break;
			case 'beam':
				parts.push(mark.start ? '[' : ']');
				break;
			case 'articulation': {
				const artStr = ARTICULATION_MAP[mark.type];
				if (artStr) {
					const prefix = mark.placement === 'above' ? '^' : mark.placement === 'below' ? '_' : '-';
					// tenuto (`--`) and portato (`-_`) already carry their leading '-'.
					parts.push(artStr.startsWith('-') && prefix === '-' ? artStr : prefix + artStr);
				}
				break;
			}
			case 'ornament': {
				const ornStr = ORNAMENT_MAP[mark.type];
				if (ornStr) parts.push(ornStr);
				break;
			}
			case 'dynamic': {
				const dynStr = DYNAMIC_MAP[mark.type];
				if (dynStr) parts.push(dynStr);
				break;
			}
			case 'hairpin': {
				const hairpinStr = HAIRPIN_MAP[mark.type];
				if (hairpinStr) parts.push(hairpinStr);
				break;
			}
			case 'pedal': {
				const pedalStr = PEDAL_MAP[mark.type];
				if (pedalStr) parts.push(pedalStr);
				break;
			}
			case 'fingering':
				parts.push('-' + mark.finger);
				break;
			case 'markup': {
				// Text direction attached to a note (e.g. ^\markup "cantabile").
				// Placement: above → ^, below → _. A bare `-` would read back as
				// tenuto (`c4-\markup "x"` parses as tenuto + markup), so no
				// placement is written as nothing at all.
				const prefix = mark.placement === 'above' ? '^' : mark.placement === 'below' ? '_' : '';
				parts.push(prefix + '\\markup "' + escapeString(mark.content) + '"');
				break;
			}
			case 'navigation':
				parts.push(mark.type === 'coda' ? '\\coda' : '\\segno');
				break;
			case 'glissando':
				parts.push('\\glissando');
				break;
		}
	}

	return parts.join('');
};


// Serialize a note event with pitch environment tracking
const serializeNoteEvent = (
	event: NoteEvent,
	env: PitchEnv,
	prevDuration?: Duration,
	suppressGracePrefix: boolean = false
): { str: string; newEnv: PitchEnv } => {
	const parts: string[] = [];
	let currentEnv = env;

	// Grace note prefix. When the caller groups consecutive grace notes into a single
	// scoped \grace { ... }, it suppresses the per-note prefix and emits the wrapper.
	if (event.grace && !suppressGracePrefix) {
		parts.push('\\grace ');
	}

	// Single note or chord
	if (event.pitches.length === 1) {
		const { str, newEnv } = serializePitchRelative(event.pitches[0], currentEnv);
		parts.push(str);
		currentEnv = newEnv;
	} else if (event.pitches.length > 1) {
		// Chord: <c e g>
		// First pitch is relative to previous note, subsequent pitches relative to each other
		const pitchStrs: string[] = [];
		const { str: firstStr, newEnv: firstEnv } = serializePitchRelative(event.pitches[0], currentEnv);
		pitchStrs.push(firstStr);
		currentEnv = firstEnv;

		// Chord pitches are relative to each other within the chord
		let chordEnv = { ...currentEnv };
		for (let i = 1; i < event.pitches.length; i++) {
			const { str, newEnv } = serializePitchRelative(event.pitches[i], chordEnv);
			pitchStrs.push(str);
			chordEnv = newEnv;
		}

		parts.push('<' + pitchStrs.join(' ') + '>');
	}

	// Duration (only if different from previous or first note)
	const durStr = serializeDuration(event.duration);
	if (!prevDuration ||
		prevDuration.division !== event.duration.division ||
		prevDuration.dots !== event.duration.dots) {
		parts.push(durStr);
	}

	// Tremolo
	if (event.tremolo) {
		parts.push(':' + event.tremolo);
	}

	// Marks
	if (event.marks && event.marks.length > 0) {
		parts.push(serializeMarks(event.marks));
	}

	return { str: parts.join(''), newEnv: currentEnv };
};


// Serialize a rest event with pitch environment tracking
const serializeRestEvent = (
	event: RestEvent,
	env: PitchEnv,
	prevDuration?: Duration
): { str: string; newEnv: PitchEnv } => {
	const parts: string[] = [];
	let currentEnv = env;
	let isPitchedRest = false;

	// Full measure rest; R1*N keeps the bar count.
	if (event.fullMeasure) {
		parts.push('R');
	}
	// Space rest (invisible)
	else if (event.invisible) {
		parts.push('s');
	}
	// Positioned rest: pitch + duration + \rest
	else if (event.pitch) {
		const { str, newEnv } = serializePitchRelative(event.pitch, currentEnv);
		parts.push(str);
		currentEnv = newEnv;
		isPitchedRest = true;
	} else {
		parts.push('r');
	}

	// Duration
	const durStr = serializeDuration(event.duration);
	if (!prevDuration ||
		prevDuration.division !== event.duration.division ||
		prevDuration.dots !== event.duration.dots) {
		parts.push(durStr);
	}

	// R1*N: the bar count, written straight after the duration.
	if (event.fullMeasure && event.multiMeasure && event.multiMeasure > 1) {
		parts.push('*' + event.multiMeasure);
	}

	// \rest mark comes after duration for positioned rests
	if (isPitchedRest) {
		parts.push('\\rest');
	}

	// Marks on a rest or spacer (a text direction over an empty answer bar, a
	// dynamic, a fermata). Spanners and ties need a note to hang from, so they are
	// left out rather than written as a dangling `(` / `~`.
	if (event.marks?.length) {
		const hostable = event.marks.filter(m => m.markType !== 'tie' && m.markType !== 'slur' && m.markType !== 'beam' && m.markType !== 'glissando');
		if (hostable.length) parts.push(serializeMarks(hostable));
	}

	return { str: parts.join(''), newEnv: currentEnv };
};


// Serialize a context change
const serializeContextChange = (event: ContextChange): string => {
	const parts: string[] = [];

	// \\omit / \\undo \\omit come first: LilyPond honours an \\omit given at the same
	// moment as the \\time it hides.
	if (event.omit) {
		const grobs: [keyof NonNullable<ContextChange['omit']>, string][] = [['timeSignature', 'TimeSignature'], ['barLine', 'BarLine']];
		for (const [field, grob] of grobs) {
			const v = event.omit[field];
			if (v === true) parts.push('\\omit Score.' + grob);
			else if (v === false) parts.push('\\undo \\omit Score.' + grob);
		}
	}

	// Clef
	if (event.clef) {
		parts.push('\\clef "' + (CLEF_MAP[event.clef] ?? event.clef) + '"');
	}

	// Staff line count
	if (event.staffLines !== undefined) {
		parts.push('\\staffLineCount #' + event.staffLines);
	}

	// Key signature
	if (event.key) {
		let keyStr = String(event.key.pitch);
		if (event.key.accidental) {
			keyStr += ACCIDENTAL_MAP[event.key.accidental] || '';
		}
		keyStr += ' \\' + event.key.mode;
		parts.push('\\key ' + keyStr);
	}

	// Time signature
	if (event.time) {
		parts.push('\\time ' + event.time.numerator + '/' + event.time.denominator);
	}

	// Partial (pickup measure duration check)
	if (event.partial) {
		parts.push('\\partial ' + event.partial.division + '.'.repeat(event.partial.dots || 0));
	}

	// Ottava
	if (event.ottava !== undefined) {
		if (event.ottava === 0) {
			parts.push('\\ottava #0');
		} else {
			parts.push('\\ottava #' + event.ottava);
		}
	}

	// Stem direction
	if (event.stemDirection) {
		if (event.stemDirection === StemDirection.up) {
			parts.push('\\stemUp');
		} else if (event.stemDirection === StemDirection.down) {
			parts.push('\\stemDown');
		} else if (event.stemDirection === StemDirection.auto) {
			parts.push('\\stemNeutral');
		}
	}

	// Tempo
	if (event.tempo) {
		parts.push(serializeTempo(event.tempo));
	}

	return parts.join(' ');
};


// Serialize tempo
const serializeTempo = (tempo: Tempo): string => {
	const parts: string[] = ['\\tempo'];

	if (tempo.text) {
		parts.push('"' + tempo.text + '"');
	}

	if (tempo.beat && tempo.bpm) {
		parts.push(tempo.beat.division + '.'.repeat(tempo.beat.dots || 0) + '=' + tempo.bpm);
	}

	return parts.join(' ');
};


// Serialize a tuplet event with pitch environment tracking
const serializeTupletEvent = (
	event: TupletEvent | TimesEvent,
	env: PitchEnv
): { str: string; newEnv: PitchEnv } => {
	const parts: string[] = [];
	let currentEnv = env;

	// \tuplet denominator/numerator { ... } for tuplet type, \times numerator/denominator for times type
	const keyword = event.type === 'times'
		? '\\times ' + event.ratio.numerator + '/' + event.ratio.denominator
		: '\\tuplet ' + event.ratio.denominator + '/' + event.ratio.numerator;
	parts.push(keyword + ' {');

	let prevDuration: Duration | undefined;
	for (const e of event.events) {
		if (e.type === 'note') {
			const { str, newEnv } = serializeNoteEvent(e as NoteEvent, currentEnv, prevDuration);
			parts.push(' ' + str);
			currentEnv = newEnv;
			prevDuration = (e as NoteEvent).duration;
		} else if (e.type === 'rest') {
			const { str, newEnv } = serializeRestEvent(e as RestEvent, currentEnv, prevDuration);
			parts.push(' ' + str);
			currentEnv = newEnv;
			prevDuration = (e as RestEvent).duration;
		} else if (e.type === 'context') {
			const ctx = e as ContextChange;
			// A context event inside a tuplet may carry several components at once
			// (e.g. staff + clef). Emit each present one — previously only staff and
			// stemDirection were handled, so a clef/ottava change inside a tuplet was
			// silently dropped on serialization.
			if (ctx.staff != null) {
				parts.push(' \\staff "' + ctx.staff + '"');
			}
			if (ctx.clef != null) {
				parts.push(' \\clef "' + (CLEF_MAP[ctx.clef] ?? ctx.clef) + '"');
			}
			if (ctx.ottava != null) {
				parts.push(' \\ottava #' + ctx.ottava);
			}
			if (ctx.stemDirection != null) {
				if (ctx.stemDirection === StemDirection.up) parts.push(' \\stemUp');
				else if (ctx.stemDirection === StemDirection.down) parts.push(' \\stemDown');
				else if (ctx.stemDirection === StemDirection.auto) parts.push(' \\stemNeutral');
			}
		}
	}

	parts.push(' }');
	return { str: parts.join(''), newEnv: currentEnv };
};


// Serialize a tremolo event with pitch environment tracking
const serializeTremoloEvent = (
	event: TremoloEvent,
	env: PitchEnv
): { str: string; newEnv: PitchEnv } => {
	const parts: string[] = [];
	let currentEnv = env;

	// \repeat tremolo count { noteA noteB }
	parts.push('\\repeat tremolo ' + event.count + ' {');
	const memberDur = serializeDuration({ division: event.division, dots: event.dots || 0 });

	// First pitch/chord (its post-events follow the duration)
	if (event.pitchA.length === 1) {
		const { str, newEnv } = serializePitchRelative(event.pitchA[0], currentEnv);
		parts.push(' ' + str + memberDur + serializeMarks(event.marksA || []));
		currentEnv = newEnv;
	} else {
		const pitchStrs: string[] = [];
		const { str: firstStr, newEnv: firstEnv } = serializePitchRelative(event.pitchA[0], currentEnv);
		pitchStrs.push(firstStr);
		currentEnv = firstEnv;
		let chordEnv = { ...currentEnv };
		for (let i = 1; i < event.pitchA.length; i++) {
			const { str, newEnv } = serializePitchRelative(event.pitchA[i], chordEnv);
			pitchStrs.push(str);
			chordEnv = newEnv;
		}
		parts.push(' <' + pitchStrs.join(' ') + '>' + memberDur + serializeMarks(event.marksA || []));
	}

	// Second pitch/chord
	if (event.pitchB.length === 1) {
		const { str, newEnv } = serializePitchRelative(event.pitchB[0], currentEnv);
		parts.push(' ' + str + memberDur + serializeMarks(event.marksB || []));
		currentEnv = newEnv;
	} else {
		const pitchStrs: string[] = [];
		const { str: firstStr, newEnv: firstEnv } = serializePitchRelative(event.pitchB[0], currentEnv);
		pitchStrs.push(firstStr);
		currentEnv = firstEnv;
		let chordEnv = { ...currentEnv };
		for (let i = 1; i < event.pitchB.length; i++) {
			const { str, newEnv } = serializePitchRelative(event.pitchB[i], chordEnv);
			pitchStrs.push(str);
			chordEnv = newEnv;
		}
		parts.push(' <' + pitchStrs.join(' ') + '>' + memberDur + serializeMarks(event.marksB || []));
	}

	parts.push(' }');
	return { str: parts.join(''), newEnv: currentEnv };
};


// Serialize a barline event
const serializeBarlineEvent = (event: BarlineEvent): string => {
	// Only output non-default barlines. An empty style (`\\bar ""`) is an invisible
	// barline, not a default one, so it must survive.
	if (event.style !== undefined && event.style !== '|') {
		return '\\bar "' + event.style + '"';
	}
	return '';
};


// Serialize a single event with pitch environment tracking
const serializeEvent = (
	event: Event,
	env: PitchEnv,
	prevDuration?: Duration,
	suppressGracePrefix: boolean = false
): { str: string; newEnv: PitchEnv } => {
	switch (event.type) {
		case 'note':
			return serializeNoteEvent(event as NoteEvent, env, prevDuration, suppressGracePrefix);
		case 'rest':
			return serializeRestEvent(event as RestEvent, env, prevDuration);
		case 'context':
			return { str: serializeContextChange(event as ContextChange), newEnv: env };
		case 'tuplet':
		case 'times':
			return serializeTupletEvent(event as TupletEvent | TimesEvent, env);
		case 'tremolo':
			return serializeTremoloEvent(event as TremoloEvent, env);
		case 'barline':
			return { str: serializeBarlineEvent(event as BarlineEvent), newEnv: env };
		case 'harmony':
			// \chords "…" binds to the PRECEDING note, so it stays where it was parsed.
			return { str: '\\chords "' + escapeString((event as HarmonyEvent).text) + '"', newEnv: env };
		case 'markup': {
			const mk = event as MarkupEvent;
			const prefix = mk.placement === 'above' ? '^' : mk.placement === 'below' ? '_' : '';
			return { str: `${prefix}\\markup "${escapeString(mk.content)}"`, newEnv: env };
		}
		case 'dynamic': {
			const dynStr = DYNAMIC_MAP[(event as DynamicEvent).dynamicType];
			return { str: dynStr || '', newEnv: env };
		}
		default:
			return { str: '', newEnv: env };
	}
};


// Key / time-signature equality, for dropping a declaration that restates the
// one already in force. Time compares the display symbol too (C vs 4/4).
const sameKey = (a?: KeySignature, b?: KeySignature): boolean =>
	!!a && !!b && a.pitch === b.pitch && (a.accidental || null) === (b.accidental || null) && a.mode === b.mode;

const sameTime = (a?: MeasureContext['time'], b?: MeasureContext['time']): boolean =>
	!!a && !!b && a.numerator === b.numerator && a.denominator === b.denominator && (a.symbol || null) === (b.symbol || null);

// Key/time/clef signature info to inject into voices
interface MeasureContext {
	key?: KeySignature;
	time?: { numerator: number; denominator: number; symbol?: 'common' | 'cut' };
	clef?: Clef;
}

// Find the voice's leading clef: the clef in effect at the START of the voice, i.e.
// a clef context event that appears before any musical event on the home staff.
// A clef that first appears AFTER a note is a mid-voice change and must be emitted
// inline where it occurs, not hoisted to the front — so it is not returned here.
const findVoiceClef = (voice: Voice): Clef | undefined => {
	const MUSICAL = new Set(['note', 'rest', 'tuplet', 'times', 'tremolo']);
	let activeStaff = voice.staff;
	for (const event of voice.events) {
		if (event.type === 'context') {
			const ctx = event as ContextChange;
			if (ctx.staff) activeStaff = ctx.staff;
			if (ctx.clef && activeStaff === voice.staff) {
				return ctx.clef;
			}
		} else if (MUSICAL.has(event.type)) {
			// Reached music on the home staff before any clef — no leading clef.
			if (activeStaff === voice.staff) return undefined;
		}
	}
	return undefined;
};

// Serialize a voice with pitch environment tracking
// Takes currentStaff (what parser thinks staff is) and returns { str, newStaff }
// If isGrandStaff is true, always output \staff command for clarity
// measureContext provides key/time for first voice
// allStaffClefs is the clef map for all staves (tracked across measures)
// emittedClefs tracks which clefs have already been output (avoids duplicates)
const serializeVoice = (
	voice: Voice,
	currentStaff: number,
	isGrandStaff: boolean = false,
	measureContext?: MeasureContext,
	isFirstVoice: boolean = false,
	allStaffClefs?: Record<number, Clef>,
	emittedClefs?: Record<number, Clef>
): { str: string; newStaff: number } => {
	const parts: string[] = [];
	let prevDuration: Duration | undefined;
	// Each voice starts fresh from middle C (step=0, octave=0)
	let pitchEnv: PitchEnv = { step: 0, octave: 0 };

	// Scan leading context-staff events (before the first musical event or clef/ottava)
	// to compute the effective initial staff. Multiple consecutive staff switches
	// before any music collapse to the last one (earlier ones are no-ops).
	// leadStaffScanEnd is the index of the first event that ends this scan —
	// context{staff} events before this index are skipped in the main loop.
	let effectiveInitialStaff = voice.staff;
	let leadStaffScanEnd = 0;
	// Staff of the first MUSICAL event (note/rest/...), honouring an explicit
	// note.staff. If it differs from the home staff, the first inline staff switch
	// would emit a `\staff "X"` that the parser mistakes for the LEADING staff (it
	// binds home to the first `\staff` before any music), relocating the voice and
	// any leading clef. We then force an explicit home-staff anchor up front. This
	// scan is independent of leadStaffScanEnd because a leading clef/key stops that
	// scan before the first note is reached.
	let firstMusicalStaff: number | null = null;
	{
		let scanStaff = voice.staff;
		for (const e of voice.events) {
			if (e.type === 'context') {
				const ctx = e as ContextChange;
				if (ctx.staff != null) scanStaff = ctx.staff;
				continue;
			}
			if (e.type === 'pitchReset') continue;
			if (e.type === 'note') firstMusicalStaff = (e as NoteEvent).staff ?? scanStaff;
			else firstMusicalStaff = scanStaff;
			break;
		}
	}
	for (let i = 0; i < voice.events.length; i++) {
		const e = voice.events[i];
		if (e.type === 'pitchReset') { leadStaffScanEnd = i + 1; continue; }
		if (e.type === 'context') {
			const ctx = e as ContextChange;
			if (ctx.staff != null) {
				effectiveInitialStaff = ctx.staff;
				if (!ctx.clef && !ctx.ottava) {
					// Pure staff-only event — absorb
					leadStaffScanEnd = i + 1;
					continue;
				}
				// Compound (staff + clef/ottava) — update effectiveInitialStaff but stop scan
				break;
			}
			if (ctx.clef || ctx.ottava) break; // musical context — stop scan
			leadStaffScanEnd = i + 1; // time/key/stemDir — continue scan
			continue;
		}
		// Any other event (note/rest/tuplet/markup/dynamic/harmony/barline/…) has a
		// visible position; a staff switch after it must not be hoisted ahead of it.
		break;
	}

	// Output staff command if the voice's initial staff is not what the PARSER will
	// assume. The parser (lilylet.jison voice()) assigns every voice with no leading
	// `\staff` directive to staff 1 unconditionally — it does NOT carry staff across
	// voices or measures. So we must emit `\staff "N"` whenever effectiveInitialStaff
	// is not 1, even if the cross-measure carry (currentStaff) happens to match it
	// (e.g. a whole measure sitting on staff 2 after a prior staff-2 measure — without
	// this, the round-trip would silently relocate that voice, and its leading clef,
	// to staff 1). Also emit when it differs from the carry (resets after grand staff)
	// or always in a grand-staff part for clarity. Finally, force an anchor when the
	// first note switches staff via note.staff (otherwise that inline `\staff` would
	// be read as the leading staff and rebind the voice's home).
	const firstNoteSwitches = firstMusicalStaff != null && firstMusicalStaff !== effectiveInitialStaff;
	if (isGrandStaff || effectiveInitialStaff !== 1 || effectiveInitialStaff !== currentStaff || firstNoteSwitches) {
		parts.push('\\staff "' + effectiveInitialStaff + '"');
	}

	// Output key/time signatures after \staff (for first voice only)
	if (measureContext && isFirstVoice) {
		if (measureContext.key) {
			let keyStr = String(measureContext.key.pitch);
			if (measureContext.key.accidental) {
				keyStr += ACCIDENTAL_MAP[measureContext.key.accidental] || '';
			}
			keyStr += ' \\' + measureContext.key.mode;
			parts.push('\\key ' + keyStr);
		}
		if (measureContext.time) {
			const { numerator, denominator, symbol } = measureContext.time;
			// Output \numericTimeSignature before 4/4 or 2/2 if no symbol is set
			// (meaning numeric display was explicitly requested)
			if (!symbol && ((numerator === 4 && denominator === 4) || (numerator === 2 && denominator === 2))) {
				parts.push('\\numericTimeSignature');
			}
			parts.push('\\time ' + numerator + '/' + denominator);
		}
	}

	// Output clef only if not yet emitted or changed for this staff.
	// Prefer this voice's leading clef (a clef before any music); fall back to the
	// carry-in clef from previous measures. A clef that first appears mid-voice is NOT
	// hoisted here — it is emitted inline at its position.
	//
	// The carry-in fallback (`allStaffClefs[staff]`) is the clef state at the START of
	// the measure and is NOT updated mid-measure, whereas `emittedClefs` IS. So a voice
	// with no clef of its own must only use the fallback to ESTABLISH a staff that has
	// not been emitted yet — never to "restate" it once any sibling voice has already
	// emitted/changed this staff's clef this measure, because the fallback would then be
	// stale and would wrongly revert that sibling's change (e.g. v1 moves staff 2 to
	// treble, then v2 with no clef must not re-emit the carried-in bass).
	const ownClef = findVoiceClef(voice);
	const carryClef = allStaffClefs?.[voice.staff];
	const voiceClef = ownClef ?? (emittedClefs?.[voice.staff] === undefined ? carryClef : undefined);
	const clefAlreadyEmitted = voiceClef && emittedClefs?.[voice.staff] === voiceClef;
	if (voiceClef && !clefAlreadyEmitted) {
		parts.push('\\clef "' + (CLEF_MAP[voiceClef] ?? voiceClef) + '"');
		if (emittedClefs) emittedClefs[voice.staff] = voiceClef;
	}

	let activeStaff = effectiveInitialStaff;
	let activeStemDir: StemDirection | undefined;
	let graceGroupOpen = false;  // whether a scoped \grace { ... } is currently open

	// Key/time already stated for this voice — by the head above, or by an earlier
	// inline event. The voice's own events still carry the measure's key/time
	// declaration, so emitting both would double it, and the next parse→serialize
	// would see two declarations and emit three: the output must be a fixed point.
	// A key/time event that restates the active one is dropped, exactly like a
	// redundant clef; one that differs is a genuine change and is kept.
	let statedKey = measureContext && isFirstVoice ? measureContext.key : undefined;
	let statedTime = measureContext && isFirstVoice ? measureContext.time : undefined;

	// A note or rest may carry a time-modification ratio without sitting inside a
	// TupletEvent — that is how MusicXML's <time-modification> without a
	// <tuplet> bracket arrives. Written back as a bare duration the ratio is lost
	// and the bar reads short, so a run of events sharing one ratio is wrapped in
	// \times num/den { … }.
	let openTuplet: { numerator: number; denominator: number; end: number } | null = null;
	const tupletRatioOf = (e: Event): { numerator: number; denominator: number } | undefined =>
		(e.type === 'note' || e.type === 'rest')
			? (e as NoteEvent | RestEvent).duration.tuplet
			: undefined;
	const runEnd = (start: number, ratio: { numerator: number; denominator: number }): number => {
		let k = start + 1;
		while (k < voice.events.length) {
			const r = tupletRatioOf(voice.events[k]);
			if (!r || r.numerator !== ratio.numerator || r.denominator !== ratio.denominator) break;
			k++;
		}
		return k - 1;
	};

	for (let eventIdx = 0; eventIdx < voice.events.length; eventIdx++) {
		const event = voice.events[eventIdx];
		// Skip leading context-staff events already absorbed into effectiveInitialStaff
		if (eventIdx < leadStaffScanEnd && event.type === 'context' && (event as ContextChange).staff != null) {
			continue;
		}

		// Close a \times group that has ended, and open one where a run starts.
		if (openTuplet && eventIdx > openTuplet.end) {
			parts.push('}');
			openTuplet = null;
		}
		const ratio = tupletRatioOf(event);
		if (ratio) {
			const running = openTuplet && openTuplet.numerator === ratio.numerator && openTuplet.denominator === ratio.denominator;
			if (!running) {
				if (openTuplet) parts.push('}');
				parts.push(`\\times ${ratio.numerator}/${ratio.denominator} {`);
				openTuplet = { ...ratio, end: runEnd(eventIdx, ratio) };
			}
		}
		if (event.type === 'context') {
			const ctx = event as ContextChange;
			// Cross-staff context: update activeStaff and emit \staff directive
			if (ctx.staff && ctx.staff !== activeStaff) {
				activeStaff = ctx.staff;
				parts.push('\\staff "' + activeStaff + '"');
				// Emit target staff clef if the event carries one or allStaffClefs knows it
				const ctxClef = ctx.clef ||
					(emittedClefs?.[activeStaff] === undefined ? allStaffClefs?.[activeStaff] : undefined);
				if (ctxClef && emittedClefs?.[activeStaff] !== ctxClef) {
					parts.push('\\clef "' + (CLEF_MAP[ctxClef] ?? ctxClef) + '"');
					if (emittedClefs) emittedClefs[activeStaff] = ctxClef;
				}
				continue;
			}
			if (ctx.staff && !ctx.clef && !ctx.ottava) continue;  // same staff, pure no-op
			if (ctx.staff) { /* same staff but has clef/ottava — fall through to emit them */ }
			// Skip a clef-only context event only if it is REDUNDANT — i.e. it restates the
			// clef already active for this staff. A clef that differs is a genuine change and
			// must be emitted inline at its position.
			if (
				ctx.clef && !ctx.key && !ctx.time && !ctx.ottava && !ctx.stemDirection && !ctx.tempo &&
				emittedClefs?.[ctx.staff || activeStaff] === ctx.clef
			) {
				continue;
			}
			// Drop a key/time that restates the one already in force; serialize what remains.
			const keyRedundant = !!ctx.key && sameKey(ctx.key, statedKey);
			const timeRedundant = !!ctx.time && sameTime(ctx.time, statedTime);
			if (ctx.key && !keyRedundant) statedKey = ctx.key;
			if (ctx.time && !timeRedundant) statedTime = ctx.time;
			if (keyRedundant || timeRedundant) {
				const rest: ContextChange = { ...ctx };
				if (keyRedundant) delete rest.key;
				if (timeRedundant) delete rest.time;
				const restStr = serializeContextChange(rest);
				if (restStr) parts.push(restStr);
				if (rest.clef && emittedClefs) emittedClefs[rest.staff || activeStaff] = rest.clef;
				continue;
			}
		}

		if (event.type === 'note') {
			const noteEvt = event as NoteEvent;

			// Cross-staff via explicit note.staff (lilylet native cross-staff)
			const effectiveStaff = noteEvt.staff || activeStaff;
			if (effectiveStaff !== activeStaff) {
				activeStaff = effectiveStaff;
				parts.push('\\staff "' + activeStaff + '"');
				// Emit the target staff's clef if it differs from what was last emitted for this staff
				const targetClef =
					emittedClefs?.[activeStaff] === undefined ? allStaffClefs?.[activeStaff] : undefined;
				if (targetClef && emittedClefs?.[activeStaff] !== targetClef) {
					parts.push('\\clef "' + (CLEF_MAP[targetClef] ?? targetClef) + '"');
					if (emittedClefs) emittedClefs[activeStaff] = targetClef;
				}
			}

			// Stem direction: emit \stemUp/\stemDown/\stemNeutral on change
			const stemDir = noteEvt.stemDirection;
			if (stemDir !== activeStemDir) {
				if (stemDir === StemDirection.up) {
					parts.push('\\stemUp');
				} else if (stemDir === StemDirection.down) {
					parts.push('\\stemDown');
				} else if (activeStemDir) {
					// Was set, now undefined → reset to neutral
					parts.push('\\stemNeutral');
				}
				activeStemDir = stemDir;
			}
		}

		const isGraceNote = event.type === 'note' && !!(event as NoteEvent).grace;

		// Group consecutive grace notes into one scoped \grace { ... } instead of
		// emitting a separate \grace prefix per note.
		if (isGraceNote && !graceGroupOpen) {
			parts.push('\\grace {');
			graceGroupOpen = true;
		} else if (!isGraceNote && graceGroupOpen) {
			parts.push('}');
			graceGroupOpen = false;
		}

		const { str: eventStr, newEnv } = serializeEvent(event, pitchEnv, prevDuration, graceGroupOpen);
		pitchEnv = newEnv;

		if (eventStr) {
			parts.push(eventStr);
		}

		// Track duration for note/rest events
		if (event.type === 'note') {
			prevDuration = (event as NoteEvent).duration;
		} else if (event.type === 'rest') {
			prevDuration = (event as RestEvent).duration;
		} else if (event.type === 'tremolo') {
			// After `\repeat tremolo N { c16 d16 }` the parser's current duration is the
			// member duration (16), as in LilyPond. Without this a following `e4` that
			// matched the duration BEFORE the tremolo was written bare and read back as e16.
			const tr = event as TremoloEvent;
			prevDuration = { division: tr.division, dots: tr.dots || 0 };
		} else if (event.type === 'tuplet' || event.type === 'times') {
			// After a tuplet/times block the LilyPond parser's "current duration" is the
			// last note duration inside the tuplet, not the duration before the tuplet.
			// Reset prevDuration so the first note after the block always emits its
			// duration explicitly, avoiding wrong inheritance from inside the tuplet.
			prevDuration = undefined;
		} else if (event.type === 'context' && (event as ContextChange).clef && emittedClefs) {
			const ctx = event as ContextChange;
			emittedClefs[ctx.staff || activeStaff] = ctx.clef!;
		}
	}

	// Close a grace group left open at the end of the voice (unusual but possible).
	if (graceGroupOpen) {
		parts.push('}');
	}
	if (openTuplet) {
		parts.push('}');
		openTuplet = null;
	}

	// \addlyrics lanes are scoped to this voice; emit them inside the voice so
	// they bind to THIS voice's notes (e.g. lyrics under staff 1 serialize
	// within staff 1's voice, not as a trailing measure-level block).
	if (voice.figures && voice.figures.length) {
		for (const lane of voice.figures) {
			parts.push(serializeFigureLane(lane));
		}
	}
	if (voice.lyrics && voice.lyrics.length) {
		for (const lane of voice.lyrics) {
			parts.push(serializeLyricLane(lane));
		}
	}

	return { str: parts.join(' '), newStaff: voice.staff };
};


// Serialize a part, tracking staff state across voices
// measureContext is passed to all voices (for clef), but key/time only to first voice
const serializePart = (
	part: Part,
	currentStaff: number,
	isGrandStaff: boolean = false,
	measureContext?: MeasureContext,
	isFirstPart: boolean = false,
	clefsByStaff?: Record<number, Clef>,
	emittedClefs?: Record<number, Clef>
): { str: string; newStaff: number } => {
	if (part.voices.length === 0) {
		return { str: '', newStaff: currentStaff };
	}

	const voiceStrs: string[] = [];
	let staff = currentStaff;

	// A part is a grand staff only if its voices span more than one staff.
	// Only then do we force \staff on every voice; single-staff parts emit \staff
	// solely when the staff actually changes (e.g. resetting after a prior grand staff).
	const partIsGrandStaff = new Set(part.voices.map(v => v.staff)).size > 1;

	for (let i = 0; i < part.voices.length; i++) {
		const voice = part.voices[i];
		// Pass measureContext to all voices, isFirstVoice for key/time
		const isFirstVoice = isFirstPart && i === 0;
		const { str, newStaff } = serializeVoice(voice, staff, partIsGrandStaff, measureContext, isFirstVoice, clefsByStaff, emittedClefs);
		voiceStrs.push(str);
		staff = newStaff;
	}

	// Multiple voices: separated by \\ with newline
	return { str: voiceStrs.join(' \\\\\n'), newStaff: staff };
};


// Serialize a \addlyrics lane: syllables separated by `--` (hyphen), `_` (skip),
// `__` (extender). Bare words are emitted unquoted when they contain no
// reserved characters, otherwise they are quoted and escaped. A syllable may
// carry text AND a connector: the text is emitted first, then `--`/`__`, so
// melismas (`text __`) and hyphenation (`text --`) never lose the syllable text.
// \figures lane: write each group's duration where it changes (always the first),
// so serialize → parse is a fixed point.
const FIGURE_ACCIDENTAL: Record<string, string> = { sharp: '+', flat: '-', natural: '!' };
const serializeFigureLane = (lane: FigureLane): string => {
	const out: string[] = [];
	let prev: Duration | undefined;
	for (const g of lane.groups) {
		const same = prev && prev.division === g.duration.division && (prev.dots || 0) === (g.duration.dots || 0);
		const dur = same ? '' : String(g.duration.division) + '.'.repeat(g.duration.dots || 0);
		prev = g.duration;
		if (!g.lines) { out.push('s' + dur); continue; }
		const lines = g.lines.map(l => {
			const acc = l.accidental ? FIGURE_ACCIDENTAL[l.accidental] : '';
			return l.number !== undefined ? `${l.number}${acc}` : `_${acc}`;
		});
		out.push(`<${lines.join(' ')}>${dur}`);
	}
	const cmd = lane.placement === 'above' ? '^\\figures' : '\\figures';
	return `${cmd} { ${out.join(' ')} }`;
};

const serializeLyricLane = (lane: LyricLane): string => {
	const out: string[] = [];
	for (const s of lane.syllables) {
		if (s.skip) {
			out.push('_');
			continue;
		}
		const t = s.text ?? '';
		// An extender with no preceding text is an orphan (e.g. a leading `__`);
		// emit it alone rather than an empty quoted string.
		if (!t && s.extend) {
			out.push('__');
			continue;
		}
		const bare = /^[^ \t\r\n{}"\\]+$/.test(t);
		out.push(bare ? t : `"${escapeString(t)}"`);
		if (s.hyphen) out.push('--');
		if (s.extend) out.push('__');
	}
	return `\\addlyrics { ${out.join(' ')} }`;
};

// Serialize a measure, tracking staff state across parts
// Always output key/time at start of each measure
const serializeMeasure = (
	measure: Measure,
	_isFirst: boolean,
	currentStaff: number,
	isGrandStaff: boolean = false,
	currentKey?: KeySignature,
	currentTime?: { numerator: number; denominator: number; symbol?: 'common' | 'cut' },
	partStaffClefs?: Record<number, Record<number, Clef>>,
	partEmittedClefs?: Record<number, Record<number, Clef>>
): { str: string; newStaff: number } => {
	const parts: string[] = [];

	// Build measure context for all voices (key/time)
	// Key and time are written to first voice, clef to all voices based on staff
	// Use passed currentKey/currentTime which tracks across all measures
	const measureContext: MeasureContext = {
		key: currentKey,
		time: currentTime,
	};

	// Per-part clef state: each part has its own staff→clef maps so that distinct
	// parts sharing staff number 1 do not clobber each other's clefs.
	const clefsFor = (pi: number) => partStaffClefs?.[pi] || {};
	const emittedFor = (pi: number) => partEmittedClefs?.[pi] || (partEmittedClefs ? (partEmittedClefs[pi] = {}) : {});

	// Parts
	let staff = currentStaff;
	if (measure.parts.length === 1) {
		const { str: partStr, newStaff } = serializePart(measure.parts[0], staff, isGrandStaff, measureContext, true, clefsFor(0), emittedFor(0));
		if (partStr) {
			parts.push(partStr);
		}
		staff = newStaff;
	} else if (measure.parts.length > 1) {
		// Multiple parts: separated by \\\ with newline
		const partStrs: string[] = [];
		for (let i = 0; i < measure.parts.length; i++) {
			const part = measure.parts[i];
			// Pass measureContext to all parts, isFirstPart to first part only
			const { str, newStaff } = serializePart(part, staff, isGrandStaff, measureContext, i === 0, clefsFor(i), emittedFor(i));
			if (str) {
				partStrs.push(str);
			}
			staff = newStaff;
		}
		parts.push(partStrs.join(' \\\\\\\n'));
	}

	return { str: parts.join(' '), newStaff: staff };
};


// Escape string for serialization (quotes and backslashes)
const escapeString = (str: string): string => {
	return str
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\n/g, '\\n')
		.replace(/\r/g, '\\r')
		.replace(/\t/g, '\\t');
};

// Serialize metadata
const serializeMetadata = (metadata: Metadata): string => {
	const lines: string[] = [];

	if (metadata.title) {
		lines.push('[title "' + escapeString(metadata.title) + '"]');
	}
	if (metadata.subtitle) {
		lines.push('[subtitle "' + escapeString(metadata.subtitle) + '"]');
	}
	if (metadata.composer) {
		lines.push('[composer "' + escapeString(metadata.composer) + '"]');
	}
	if (metadata.arranger) {
		lines.push('[arranger "' + escapeString(metadata.arranger) + '"]');
	}
	if (metadata.lyricist) {
		lines.push('[lyricist "' + escapeString(metadata.lyricist) + '"]');
	}
	if (metadata.genre) {
		lines.push('[genre "' + escapeString(metadata.genre) + '"]');
	}
	if (metadata.instrument) {
		lines.push('[instrument "' + escapeString(metadata.instrument) + '"]');
	}
	if (metadata.staves) {
		lines.push('[staves "' + escapeString(metadata.staves) + '"]');
	}
	if (metadata.measureLayout) {
		lines.push('[measures "' + escapeString(metadata.measureLayout) + '"]');
	}
	if (metadata.instruments) {
		for (const [key, instr] of Object.entries(metadata.instruments)) {
			let line = '[instrument-' + key + ' "' + escapeString(instr.name) + '"';
			if (instr.shortName !== undefined) {
				line += ' "' + escapeString(instr.shortName) + '"';
			}
			line += ']';
			lines.push(line);
		}
	}
	if (metadata.autoBeam) {
		lines.push('[auto-beam "' + escapeString(metadata.autoBeam) + '"]');
	}

	return lines.join('\n');
};


/**
 * Serialize a LilyletDoc to Lilylet (.lyl) string format
 */
export const serializeLilyletDoc = (doc: LilyletDoc): string => {
	const parts: string[] = [];

	// Metadata
	if (doc.metadata) {
		const metaStr = serializeMetadata(doc.metadata);
		if (metaStr) {
			parts.push(metaStr);
			parts.push('');
		}
	}

	// Detect grand staff: check if any voice has staff > 1
	const isGrandStaff = doc.measures.some(m =>
		m.parts.some(p =>
			p.voices.some(v => v.staff > 1)
		)
	);

	// Measures with bar lines, measure numbers, and double newlines
	// Track staff state across measures (parser remembers staff across bar lines)
	// Track key/time/clef across measures to output in every measure
	const measureStrs: string[] = [];
	let currentStaff = 1; // Parser starts at staff 1
	let currentKey: KeySignature | undefined;
	let currentTime: { numerator: number; denominator: number; symbol?: 'common' | 'cut' } | undefined;
	// Clefs are tracked per part (each part is an independent instrument). Voice `staff`
	// numbers are staff-within-part, so distinct parts may both use staff 1 — keying clef
	// state by staff alone would conflate them. Outer key = part index, inner key = staff.
	const partStaffClefs: Record<number, Record<number, Clef>> = {};
	const partEmittedClefs: Record<number, Record<number, Clef>> = {};

	for (let i = 0; i < doc.measures.length; i++) {
		const measure = doc.measures[i];
		// Update current key/time if measure has them
		if (measure.key) {
			currentKey = measure.key;
		}
		if (measure.timeSig) {
			currentTime = measure.timeSig;
		}

		// Collect clefs from this measure's voices, per part — but only AFTER serializing
		// the measure, so that during serialization allStaffClefs reflects the clef state
		// CARRIED IN from previous measures (a mid-measure clef change must not be hoisted
		// to the measure's front; it is emitted inline at its position).
		const collectClefs = () => {
			measure.parts.forEach((part, pi) => {
				const staffClefs = partStaffClefs[pi] || (partStaffClefs[pi] = {});
				for (const voice of part.voices) {
					let clefActiveStaff = voice.staff;
					for (const event of voice.events) {
						if (event.type === 'context') {
							const ctx = event as ContextChange;
							if (ctx.staff) {
								clefActiveStaff = ctx.staff;
							}
							if (ctx.clef) {
								staffClefs[clefActiveStaff] = ctx.clef;
							}
						}
					}
				}
			});
		};

		const { str: measureStr, newStaff } = serializeMeasure(measure, i === 0, currentStaff, isGrandStaff, currentKey, currentTime, partStaffClefs, partEmittedClefs);
		collectClefs();
		// Always include measure, even if empty (use space rest for empty measures)
		measureStrs.push(measureStr || 's1');
		currentStaff = newStaff;
	}

	// Volta house-label comments (non-binding convention, like the `% n` measure
	// index): if a measure-layout directive is present, mark the first measure of
	// each alternate ending with a `% volta N` comment. Derived from the layout
	// AST; purely cosmetic, never parsed back.
	const voltaLabels = new Map<number, number>();  // 1-based measure index → ending number
	if (doc.metadata?.measureLayout) {
		try {
			const layout = parseMeasureLayout(doc.metadata.measureLayout);
			collectVoltaLabels(layout, voltaLabels);
		} catch { /* ignore malformed layout */ }
	}

	// Join measures with bar, measure number comment, and double newline. A
	// `% volta N` label (if any) is prepended on its own line before the measure.
	const measuresOutput = measureStrs
		.map((m, i) => {
			const label = voltaLabels.get(i + 1);
			const prefix = label !== undefined ? '% volta ' + label + '\n' : '';
			return prefix + m + ' | %' + (i + 1);
		})
		.join('\n\n');
	parts.push(measuresOutput);

	return parts.join('\n');
};
