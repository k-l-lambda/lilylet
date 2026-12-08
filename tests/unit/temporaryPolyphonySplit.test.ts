/**
 * LilyPond decoder: a `<< A B >>` temporary polyphony inside one Voice splits
 * back into one lilylet voice per branch.
 *
 * lotus runs each branch of a `<< … >>` inside a single Voice as a clone that
 * restarts at the branch's start tick, then merges. Its listener fires on every
 * branch's notes in document order, so the decoder would append branch B right
 * after branch A and the two stop overlapping. The decoder detects the branch
 * restart (a note that begins before the previous note ended, which an ordinary
 * sequential voice never does) and emits each branch as its own voice on the
 * same staff — exactly how the passage is notated.
 *
 * This matches Debussy's Clair de Lune, where bars like m14/m62 are written as
 * `<< bf2. { s8 <f' bf>4~ <f bf>2. } >>` and must decode to two same-staff voices.
 *
 * Usage: npx tsx tests/unit/temporaryPolyphonySplit.test.ts
 */

import { decode } from '../../source/lilylet/lilypondDecoder.js';
import type { NoteEvent, TupletEvent, LilyletDoc, Event } from '../../source/lilylet/types.js';

let passed = 0;
let failed = 0;
function assert (condition: boolean, message: string): void {
	if (condition) { console.log(`  ✓ ${message}`); passed++; }
	else { console.error(`  ✗ FAIL: ${message}`); failed++; }
}

const quietDecode = (src: string): LilyletDoc => {
	const w = console.warn, a = console.assert;
	console.warn = () => {}; console.assert = () => {};
	try { return decode(src); } finally { console.warn = w; console.assert = a; }
};

const phonets = (events: Event[]): string[] =>
	events.filter(e => e.type === 'note').map(e => (e as NoteEvent).pitches.map(p => p.phonet).join(''));

console.log('\n1. << A B >> with a single-note branch A splits into two same-staff voices');
{
	// Branch A is a lone dotted half; branch B restarts at the bar start. The split
	// has to see that B begins before A's dotted half ends, not merely before A's onset.
	const doc = quietDecode(`\\score { \\new Staff { \\new Voice { \\time 9/8 << bf2. { s8 f'4 ~ f2. } >> | } } \\layout {} }`);
	const voices = doc.measures[0].parts[0].voices;
	assert(voices.length === 2, `the one Voice becomes two voices (got ${voices.length})`);
	assert(voices.every(v => v.staff === 1), 'both voices stay on staff 1');
	assert(JSON.stringify(phonets(voices[0].events)) === JSON.stringify(['b']), `branch A is the lone b (got ${JSON.stringify(phonets(voices[0].events))})`);
	assert(voices[1].events[0]?.type === 'rest', 'branch B opens with its leading rest');
	assert(JSON.stringify(phonets(voices[1].events)) === JSON.stringify(['f', 'f']), `branch B is the two f's (got ${JSON.stringify(phonets(voices[1].events))})`);
}

console.log('\n2. an ordinary sequential voice is never split');
{
	const doc = quietDecode(`\\score { \\new Staff { \\new Voice { \\time 3/4 c4 d4 e4 | } } \\layout {} }`);
	const voices = doc.measures[0].parts[0].voices;
	assert(voices.length === 1, `one voice stays one voice (got ${voices.length})`);
	assert(JSON.stringify(phonets(voices[0].events)) === JSON.stringify(['c', 'd', 'e']), 'all three notes in order');
}

console.log('\n3. a grace note inside a tuplet does not trigger a false split');
{
	// The acciaccatura takes no time; counting it would overstate the tuplet's length
	// and make the following note look like a branch restart (regression from Clair m18).
	const doc = quietDecode(`\\score { \\new Staff { \\new Voice { \\time 4/4 c8 d \\times 3/2 { e \\acciaccatura { fs } g } a4. | } } \\layout {} }`);
	const voices = doc.measures[0].parts[0].voices;
	assert(voices.length === 1, `no false split (got ${voices.length} voices)`);
	const tuplet = voices[0].events.find(e => e.type === 'times' || e.type === 'tuplet') as TupletEvent | undefined;
	assert(!!tuplet, 'the tuplet survives');
	assert(!!tuplet && tuplet.events.some(e => e.type === 'note' && (e as NoteEvent).grace), 'the grace note is kept inside the tuplet');
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
