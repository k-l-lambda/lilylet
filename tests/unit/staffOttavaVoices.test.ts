/**
 * `\ottava` is staff-scoped in LilyPond: a command written in one voice changes
 * the sounding octave for every voice on the staff, and the 8va line is drawn
 * once across the staff. Two regressions this pins down:
 *
 * 1. Clair de Lune m37: voice 1 writes `\key`/`\time`/`\tempo` before
 *    `\ottava #1`. The onset-order index used to advance for those zero-duration
 *    context events, so the command was placed "later" in the stream than a
 *    sibling voice's first note at the same onset, and that note missed the
 *    shift. Only grace notes may order events within one onset.
 * 2. The 8va span's end must reach the staff's rightmost note, not the declaring
 *    voice's last one (which may be a whole note starting at beat 1).
 *
 * Usage: npx tsx tests/unit/staffOttavaVoices.test.ts
 */

import { parseCode, meiEncoder } from '../../source/lilylet/index.js';

let passed = 0;
let failed = 0;
const test = (name: string, fn: () => void) => {
	try { fn(); console.log(`  ✓ ${name}`); passed++; }
	catch (e: any) { console.log(`  ✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`); failed++; }
};
const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };
const mei = (code: string) => meiEncoder.encode(parseCode(code));

const layers = (m: string) => m.split('<layer ').slice(1);
const notesOf = (block: string) => block.match(/<note\b[^>]*>/g) ?? [];
const octaveSpans = (m: string) => m.match(/<octave\b[^>]*>/g) ?? [];
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

console.log('\nStaff-scoped ottava across voices\n' + '─'.repeat(40));

// Voice 1 declares the ottava after key/time/tempo context changes; voice 2's
// first note shares the onset (Clair de Lune m37).
const M37 = String.raw`\time 9/8 \tempo "En animant" \ottava #1 cs''4( gs8) e'4( cs8) \\
\clef "treble" cs''8.[ cs,16 gs' e] e'8.[ e,16 cs' gs]`;

test('sibling voice takes the shift on its first note at the same onset', () => {
	const ls = layers(mei(M37));
	assert(ls.length === 2, `expected 2 layers, got ${ls.length}`);
	const first = notesOf(ls[1])[0] ?? '';
	assert(!!first, 'voice 2 emitted no notes');
	assert(/\boct\.ges="/.test(first), `voice 2 first note missed the ottava shift: ${first}`);
});

test('every note on the staff carries the gestural octave', () => {
	const ls = layers(mei(M37));
	for (const [i, block] of ls.entries()) {
		for (const note of notesOf(block)) {
			assert(/\boct\.ges="/.test(note), `layer ${i + 1} note without oct.ges: ${note}`);
		}
	}
});

test('the drawn 8va ends at the staff rightmost note, not the declaring voice', () => {
	const m = mei(M37);
	const spans = octaveSpans(m);
	assert(spans.length === 1, `expected 1 octave span, got ${spans.length}`);
	const endId = attr(spans[0], 'endid')?.replace('#', '') ?? '';
	assert(!!endId, `span has no endid: ${spans[0]}`);
	// The span endpoint must be a note in the SECOND layer (the declaring voice
	// ends before the bar line).
	const second = layers(m)[1] ?? '';
	assert(second.includes(`xml:id="${endId}"`), `endid ${endId} is not in voice 2`);
});

test('a stop written after a grace run keeps the shift on the earlier grace notes', () => {
	const m = mei(String.raw`\ottava #1 c''4 \grace { d16 e16 } f4 \ottava #0 g4`);
	const notes = notesOf(m);
	const graces = notes.filter(n => /grace="unacc"/.test(n));
	assert(graces.length === 2, `expected 2 grace notes, got ${graces.length}`);
	for (const g of graces) assert(/\boct\.ges="/.test(g), `grace note lost the shift: ${g}`);
	const last = notes.at(-1) ?? '';
	assert(!!last && !/\boct\.ges="/.test(last), `note after \\ottava #0 must not be shifted: ${last}`);
});

test('single voice: notes between the commands shift, later ones do not (regression)', () => {
	const m = mei(String.raw`\ottava #1 c''4 d4 e4 \ottava #0 g4`);
	const notes = notesOf(m);
	assert(notes.length === 4, `expected 4 notes, got ${notes.length}`);
	for (const n of notes.slice(0, 3)) assert(/\boct\.ges="/.test(n), `note under 8va not shifted: ${n}`);
	assert(!/\boct\.ges="/.test(notes[3]), `note after the stop is shifted: ${notes[3]}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
