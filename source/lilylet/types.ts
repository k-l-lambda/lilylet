// === Enums ===

export enum Phonet {
	c = 'c',
	d = 'd',
	e = 'e',
	f = 'f',
	g = 'g',
	a = 'a',
	b = 'b',
}

export enum Accidental {
	natural = 'natural',
	sharp = 'sharp',
	flat = 'flat',
	doubleSharp = 'doubleSharp',
	doubleFlat = 'doubleFlat',
}

export enum Clef {
	treble = 'treble',
	bass = 'bass',
	alto = 'alto',
	tenor = 'tenor',		// C clef on the 4th line
	// The rest of LilyPond's clef table (scm/parser-clef.scm). The comment gives
	// the C/F clef line, which is what MEI's clef.line counts.
	soprano = 'soprano',			// C clef on line 1
	mezzosoprano = 'mezzosoprano',	// C clef on line 2
	baritone = 'baritone',			// C clef on line 5
	varbaritone = 'varbaritone',	// F clef on line 3
	percussion = 'percussion',		// neutral clef, no pitch
}

export enum StemDirection {
	up = 'up',
	down = 'down',
	auto = 'auto',
}

export enum ArticulationType {
	staccato = 'staccato',
	staccatissimo = 'staccatissimo',
	tenuto = 'tenuto',
	marcato = 'marcato',
	accent = 'accent',
	portato = 'portato',
}

export enum OrnamentType {
	trill = 'trill',
	turn = 'turn',
	mordent = 'mordent',
	prall = 'prall',
	fermata = 'fermata',
	shortFermata = 'shortFermata',
	arpeggio = 'arpeggio',
	breath = 'breath',	// breath mark (\breathe) — MusicXML <breath-mark>
	caesura = 'caesura',	// caesura (railroad tracks) — MEI <caesura>
}

export enum DynamicType {
	ppp = 'ppp',
	pp = 'pp',
	p = 'p',
	mp = 'mp',
	mf = 'mf',
	f = 'f',
	ff = 'ff',
	fff = 'fff',
	sfz = 'sfz',
	rfz = 'rfz',
	fp = 'fp',
	// Every other name LilyPond predefines, plus common ones it does not
	// (sfpp sffz sfzp rf mfp pf). The value is the written name in every format.
	pppp = 'pppp',
	ppppp = 'ppppp',
	fpp = 'fpp',
	ffff = 'ffff',
	fffff = 'fffff',
	sf = 'sf',
	sff = 'sff',
	sfp = 'sfp',
	sfpp = 'sfpp',
	sffz = 'sffz',
	sfzp = 'sfzp',
	sp = 'sp',
	spp = 'spp',
	fz = 'fz',
	rf = 'rf',
	mfp = 'mfp',
	pf = 'pf',
	n = 'n',
}

/** All dynamic names, for the per-format tables. */
export const DYNAMIC_NAMES: string[] = Object.values(DynamicType);

export enum HairpinType {
	crescendoStart = 'crescendoStart',
	crescendoEnd = 'crescendoEnd',
	diminuendoStart = 'diminuendoStart',
	diminuendoEnd = 'diminuendoEnd',
}

export enum PedalType {
	sustainOn = 'sustainOn',
	sustainOff = 'sustainOff',
	sostenutoOn = 'sostenutoOn',
	sostenutoOff = 'sostenutoOff',
	unaCordaOn = 'unaCordaOn',
	unaCordaOff = 'unaCordaOff',
}

export enum BarlineType {
	single = '|',
	double = '||',
	end = '|.',
	repeatStart = '.|:',
	repeatEnd = ':|.',
	repeatBoth = ':..:'
}

export enum NavigationMarkType {
	coda = 'coda',
	segno = 'segno',
}

// === Basic Types ===

export interface Fraction {
	numerator: number;
	denominator: number;
}

// Time signature with optional symbol display
// symbol: 'common' for C (4/4), 'cut' for C| (2/2), undefined for numeric
export interface TimeSig extends Fraction {
	symbol?: 'common' | 'cut';
}

export interface Pitch {
	phonet: Phonet;
	accidental?: Accidental;
	octave: number; // 0 = middle C octave, positive = higher, negative = lower
	courtesy?: boolean; // force display of accidental (! in LilyPond)
}

export interface Duration {
	division: number; // 1=whole, 2=half, 4=quarter, 8=eighth, etc.
	dots: number;		 // 0, 1, or 2
	tuplet?: Fraction; // e.g., {numerator: 2, denominator: 3} for triplet
}

// === Placement Direction ===

export enum Placement {
	above = 'above',
	below = 'below',
}

// === Expressive Marks ===

export interface Articulation {
	markType: 'articulation';
	type: ArticulationType;
	placement?: Placement;
}

export interface Ornament {
	markType: 'ornament';
	type: OrnamentType;
}

export interface Dynamic {
	markType: 'dynamic';
	type: DynamicType;
}

export interface Hairpin {
	markType: 'hairpin';
	type: HairpinType;
}

export interface Tie {
	markType: 'tie';
	start: boolean;
}

export interface Slur {
	markType: 'slur';
	start: boolean;
	number?: number;	// MusicXML slur number, for pairing cross-voice/overlapping slurs (encoder hint only)
}

export interface Beam {
	markType: 'beam';
	start: boolean;
}

export interface Pedal {
	markType: 'pedal';
	type: PedalType;
}

export interface Fingering {
	markType: 'fingering';
	finger: number;  // 1-5
	placement?: Placement;
}

export interface NavigationMark {
	markType: 'navigation';
	type: NavigationMarkType;
}

export interface MarkupMark {
	markType: 'markup';
	content: string;
	placement?: Placement;
}

// Glissando / slide: a note-to-note slide line. Mirrors LilyPond's \glissando,
// which is emitted only on the START note (the line auto-connects to the next
// note), so this is a single mark — no start/stop pairing. MusicXML <glissando>
// and <slide> both decode to this.
export interface Glissando {
	markType: 'glissando';
}

export type Mark = Articulation | Ornament | Dynamic | Hairpin | Tie | Slur | Beam | Pedal | Fingering | NavigationMark | MarkupMark | Glissando;

// === Key Signature ===

export interface KeySignature {
	pitch: Phonet;
	accidental?: Accidental;
	mode: 'major' | 'minor';
}

// === Tempo ===

export interface Tempo {
	text?: string;
	beat?: Duration;
	bpm?: number;
}

// === Lyrics ===

// A lyric syllable within a lane, aligned by order to a voice's note events
// (like LilyPond \lyricsto / \addlyrics). `hyphen` means the syllable is joined
// to the next with a hyphen (LilyPond `--`); `skip` advances past a note with
// no syllable (LilyPond `_`); `extend` draws an extender line (LilyPond `__`).
export interface LyricSyllable {
	text?: string;
	hyphen?: boolean;
	skip?: boolean;
	extend?: boolean;
}

// A lyrics lane (verse) scoped to a voice. Verse numbers are 1-based and
// assigned by order of \addlyrics blocks within the voice.
export interface LyricLane {
	verse?: number;
	syllables: LyricSyllable[];
}

// One line (row) of a figured-bass group: a number, an accidental, both, or
// neither (a blank line, `_`). The accidental is drawn before the number, as
// LilyPond does for `<6+>`.
export interface FigureLine {
	number?: number;
	accidental?: 'sharp' | 'flat' | 'natural';
}

// One figured-bass group with its own duration. `lines` top → bottom; omitted
// for a span with no figure (`s`).
export interface FigureGroup {
	duration: Duration;
	lines?: FigureLine[];
}

// A \figures lane scoped to a voice, like a LyricLane, but timed by its own
// durations rather than by the voice's notes.
export interface FigureLane {
	placement: 'above' | 'below';
	groups: FigureGroup[];
}

// === Events ===

export interface NoteEvent {
	type: 'note';
	pitches: Pitch[];			 // Single note or chord
	duration: Duration;
	marks?: Mark[];
	grace?: boolean;
	tremolo?: number;			 // Tremolo division (8, 16, 32, etc.)
	staff?: number;				 // For cross-staff notation
	stemDirection?: StemDirection;
	/** Notehead shape: 'x' (\xNote) or 'slash' (\improvisationOn … Off) → MEI head.shape. */
	headShape?: 'x' | 'slash';
}

export interface RestEvent {
	type: 'rest';
	duration: Duration;
	invisible?: boolean;		// space rest (s)
	fullMeasure?: boolean;	// full measure rest (R)
	multiMeasure?: number;	// R1*N: N whole bars of rest, drawn as one multi-measure rest
	pitch?: Pitch;					// positioned rest (e.g., g'\rest)
	marks?: Mark[];					// control-event marks a rest can host (e.g. fermata over a rest / grand pause)
}

export interface ContextChange {
	type: 'context';
	key?: KeySignature;
	time?: Fraction;
	partial?: Duration;				// Pickup measure duration (check-only, warns if mismatch)
	clef?: Clef;
	ottava?: number;				// -1, 0, 1
	stemDirection?: StemDirection;
	tempo?: Tempo;
	staff?: number;					// Staff number for cross-staff notation
	// \staffLineCount #n: number of staff lines (staff-scoped). Odd counts only.
	staffLines?: number;
	// \omit Score.TimeSignature / Score.BarLine (true) or \undo \omit … (false):
	// hide or show that element from this point on, score-wide.
	omit?: { timeSignature?: boolean; barLine?: boolean };
}

export interface TremoloEvent {
	type: 'tremolo';
	pitchA: Pitch[];				// First note/chord
	pitchB: Pitch[];				// Second note/chord
	count: number;					// Number of repetitions
	division: number;			 // Note division (16, 32, etc.)
	dots?: number;					// dots on each member (`\repeat tremolo 2 { c16. d16. }`)
	marksA?: Mark[];				// post-events written after the first pitch's duration
	marksB?: Mark[];				// post-events written after the second pitch's duration
}

export interface TupletEvent {
	type: 'tuplet';
	ratio: Fraction;				// e.g., {numerator: 2, denominator: 3} for triplet
	// A nested \tuplet is a legal member (LilyPond nests them freely), so a tuplet
	// may contain a tuplet.
	events: (NoteEvent | RestEvent | ContextChange | TupletEvent)[];
}

// TimesEvent: from lilylet \times syntax (distinct from \tuplet decoded from LilyPond)
export interface TimesEvent {
	type: 'times';
	ratio: Fraction;
	events: (NoteEvent | RestEvent | ContextChange)[];
}

export interface PitchResetEvent {
	type: 'pitchReset';
}

export interface BarlineEvent {
	type: 'barline';
	style: string;  // "|", "||", "|.", ".|:", ":|.", ":..:", etc.
}

export interface HarmonyEvent {
	type: 'harmony';
	text: string;  // Chord symbol text like "Am7", "Cmaj7", "D/F#"
}

export interface MarkupEvent {
	type: 'markup';
	content: string;  // Text content of the markup
	placement?: Placement;  // Optional placement (above/below)
}

export interface DynamicEvent {
	type: 'dynamic';
	dynamicType: DynamicType;  // Standalone dynamic at a leading position (before any note)
}

export type Event = NoteEvent | RestEvent | ContextChange | TremoloEvent | TupletEvent | TimesEvent | PitchResetEvent | BarlineEvent | HarmonyEvent | MarkupEvent | DynamicEvent;

// === Structure ===

export interface Voice {
	staff: number;
	events: Event[];
	// \addlyrics lanes scoped to this voice. Lyrics align to THIS voice's note
	// events, so a lane is serialized inside the voice it belongs to (e.g. a
	// vocal line under staff 1), not as a trailing measure-level block.
	lyrics?: LyricLane[];
	// \figures lanes (figured bass) scoped to this voice.
	figures?: FigureLane[];
}

export interface Metadata {
	title?: string;
	subtitle?: string;
	composer?: string;
	arranger?: string;
	lyricist?: string;
	opus?: string;
	instrument?: string;
	genre?: string;
	staves?: string;				// Raw staff-layout code, e.g. "<[v1-v2].va> {pl-pr} <b>"
	// Raw measure-layout (performance/repeat order) DSL, lotus-style, e.g.
	// "2*[1..8]{9,10}, 11..16" (index-wise) or "s: 4 <2 6> 2" (segment-wise).
	// Stored verbatim; parsing/expansion to MEI <expansion> is a later phase.
	measureLayout?: string;
	// Per-staff / per-group instrument names, keyed by staff-layout group key (a single
	// staff id like "1"/"v1", or a range like "1-2"/"pl-pr"). Declared via the
	// [instrument-<key> "Name" "Short"] header. Maps to MEI <label>/<labelAbbr>.
	instruments?: { [key: string]: InstrumentName };
	autoBeam?: 'auto' | 'on' | 'off';
}

export interface InstrumentName {
	name: string;
	shortName?: string;
}

// Part within a measure: can be a single staff or grand staff (multiple staves)
// When voices have staff > 1, it's a grand staff
export interface Part {
	name?: string;
	voices: Voice[];
}

// Measure contains parts separated by \\\
export interface Measure {
	key?: KeySignature;
	timeSig?: TimeSig;
	parts: Part[];
	partial?: boolean;
}

// Document structure
export interface LilyletDoc {
	metadata?: Metadata;
	measures: Measure[];
}
