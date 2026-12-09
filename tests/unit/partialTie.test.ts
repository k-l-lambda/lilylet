/**
 * Partial ties: a tie may join chords whose note sets differ, e.g. `c4~ <c c'>`
 * ties only the lower c. The encoder must express that on the individual inner
 * note (MEI allows @tie on a note inside a <chord>), not on the whole chord; the
 * old exact-set comparison rejected the partial tie entirely, so Verovio saw a
 * dangling tie start and drew nothing (case ties-partial.lyl).
 *
 * Usage: npx tsx tests/unit/partialTie.test.ts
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

// Split the MEI into the leading single note (if any) and the chord block. A chain
// can contain several chords, so take the LAST one (the tie's endpoint here).
const chordBlocks = (m: string) => m.match(/<chord\b[\s\S]*?<\/chord>/g) ?? [];
const lastChord = (m: string) => chordBlocks(m).at(-1) ?? '';
const chordOpenTag = (m: string) => lastChord(m).match(/<chord\b[^>]*>/)?.[0] ?? '';
const innerNotes = (m: string) => (lastChord(m).match(/<note\b[^>]*>/g) ?? []);
const loneNotes = (m: string) => m.replace(/<chord\b[\s\S]*?<\/chord>/g, '').match(/<note\b[^>]*>/g) ?? [];

console.log('\nPartial ties\n' + '─'.repeat(40));

test('single → chord ties only the matching inner note', () => {
	const m = mei(String.raw`\clef "treble" c4~ <c c'>2.`);
	const lone = loneNotes(m)[0] ?? '';
	assert(/tie="i"/.test(lone), `tie start missing: ${lone}`);
	const notes = innerNotes(m);
	const lower = notes.find(n => /pname="c" oct="4"/.test(n)) ?? '';
	const upper = notes.find(n => /pname="c" oct="5"/.test(n)) ?? '';
	assert(!!lower && /tie="t"/.test(lower), `lower c lost its tie end: ${lower}`);
	assert(!!upper && !/tie="/.test(upper), `upper c must not be tied: ${upper}`);
	assert(!/tie="/.test(chordOpenTag(m)), `chord-level tie should not be emitted for a partial tie: ${chordOpenTag(m)}`);
});

test('chord → single keeps a chord-level start and ties the matching note', () => {
	const m = mei(String.raw`<c c'>4~ c2.`);
	assert(/tie="i"/.test(chordOpenTag(m)), `chord start lost: ${chordOpenTag(m)}`);
	const end = loneNotes(m)[0] ?? '';
	assert(/pname="c" oct="4"/.test(end) && /tie="t"/.test(end), `end note: ${end}`);
});

test('a fully matched chord chord keeps both ties (regression)', () => {
	const m = mei(String.raw`<c e>4~ <c e>2.`);
	const notes = innerNotes(m);
	const firstChordOpen = (chordBlocks(m)[0] ?? '').match(/<chord\b[^>]*>/)?.[0] ?? '';
	assert(/tie="i"/.test(firstChordOpen), `a chord-level tie start should still be emitted: ${firstChordOpen}`);
	const tied = notes.filter(n => /tie="t"/.test(n));
	assert(tied.length === 2, `expected both inner notes to tie, got ${tied.length}: ${notes.join(' | ')}`);
});

test('single → single is unchanged (regression)', () => {
	const m = mei(String.raw`c4~ c2`);
	const [a, b] = m.match(/<note\b[^>]*>/g) ?? [];
	assert(/tie="i"/.test(a ?? ''), `start: ${a}`);
	assert(/tie="t"/.test(b ?? ''), `end: ${b}`);
});

test('a medial note reports tie="m"', () => {
	const m = mei(String.raw`c4~ c4~ c2`);
	const tags = m.match(/<note\b[^>]*>/g) ?? [];
	assert(tags.some(t => /tie="m"/.test(t)), `no medial tie: ${tags.join(' | ')}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
