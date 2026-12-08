/**
 * LilyPond decoder: staff/group-level declarations, named staff changes,
 * duration multipliers, and zero-length spacer rests.
 *
 * These four behaviours were all needed to decode Debussy's Clair de Lune
 * (topology/debussy/debussy_Ste_Bergamesq_Clair.ly) correctly:
 *
 *  1. A `\key` / `\time` written as a sibling of `\new Voice` inside a
 *     `\new Staff << … >>` governs the voices but lives outside their track
 *     bodies, which is all a lotus TrackContext sees. Without hoisting it down,
 *     every track kept the default 4/4 span and a 9/8 score was chopped into
 *     4/4 bars (Clair came out as 81 measures instead of 72).
 *
 *  2. `\change Staff = "lower"` names a staff rather than a bare number; it must
 *     resolve to that staff's position (here staff 2), and back to 1 on return.
 *
 *  3. `c8*3/2` lengthens a written duration by a multiplier, carried as the
 *     duration's time-modification ratio (Duration.tuplet).
 *
 *  4. `s8*0` is a zero-length spacer (written only to anchor a dynamic or a
 *     hairpin end); it must take no time and emit no rest.
 *
 * Usage: npx tsx tests/unit/groupDeclarationHoist.test.ts
 */

import { decode } from '../../source/lilylet/lilypondDecoder.js';
import type { NoteEvent, ContextChange, LilyletDoc, Event } from '../../source/lilylet/types.js';

let passed = 0;
let failed = 0;
function assert (condition: boolean, message: string): void {
	if (condition) { console.log(`  ✓ ${message}`); passed++; }
	else { console.error(`  ✗ FAIL: ${message}`); failed++; }
}

// Decode with lotus's console noise suppressed.
const quietDecode = (src: string): LilyletDoc => {
	const w = console.warn, a = console.assert;
	console.warn = () => {}; console.assert = () => {};
	try { return decode(src); } finally { console.warn = w; console.assert = a; }
};

const notesOf = (events: Event[]): NoteEvent[] => events.filter(e => e.type === 'note') as NoteEvent[];
const staffChanges = (events: Event[]): number[] =>
	events.filter(e => e.type === 'context' && (e as any).staff != null).map(e => (e as any).staff);

// A PianoStaff whose two staves declare \key/\time as siblings of \new Voice, a
// voice that dips to the lower staff by name and back, a \change-crossing group
// written with a *3/2 multiplier, and two 9/8 bars.
const LY = `\\version "2.12.3"
\\score {
  \\new PianoStaff <<
    \\new Staff = "upper" <<
      \\key df \\major
      \\time 9/8
      \\new Voice = "red" {
        \\change Staff = "lower" c8*3/2 d e f \\change Staff = "upper" g4. |
        a4. b4. c'4. |
      }
    >>
    \\new Staff = "lower" <<
      \\key df \\major
      \\time 9/8
      \\new Voice = "blue" {
        c2. r4. |
        d2. r4. |
      }
    >>
  >>
  \\layout {}
}`;

console.log('\n1. staff/group \\key \\time reach the voices — 9/8 bars are not chopped to 4/4');
{
	const doc = quietDecode(LY);
	assert(doc.measures.length === 2, `2 measures (got ${doc.measures.length})`);
	const ts = doc.measures[0].timeSig;
	assert(!!ts && ts.numerator === 9 && ts.denominator === 8, `measure 1 is 9/8 (got ${ts?.numerator}/${ts?.denominator})`);
	// The hoisted \key reaches the voice as a context event.
	const hasKey = doc.measures[0].parts[0].voices.some(v => v.events.some(e => e.type === 'context' && (e as ContextChange).key));
	assert(hasKey, 'the hoisted \\key reaches a voice as a context event');
}

console.log('\n2. \\change Staff = "lower" / "upper" resolves to staff numbers');
{
	const doc = quietDecode(LY);
	const red = doc.measures[0].parts[0].voices.find(v => staffChanges(v.events).length > 0);
	assert(!!red, 'the red voice carries staff-change context events');
	assert(JSON.stringify(staffChanges(red!.events)) === JSON.stringify([2, 1]),
		`staff goes to 2 then back to 1 (got ${JSON.stringify(staffChanges(red!.events))})`);
}

console.log('\n3. c8*3/2 carries its multiplier as the duration ratio');
{
	const doc = quietDecode(LY);
	const red = doc.measures[0].parts[0].voices.find(v => staffChanges(v.events).length > 0)!;
	const mult = notesOf(red.events).find(n => n.duration.tuplet);
	assert(!!mult, 'a note carries a duration.tuplet');
	assert(!!mult && mult.duration.tuplet!.numerator === 3 && mult.duration.tuplet!.denominator === 2,
		`multiplier is 3/2 (got ${mult?.duration.tuplet?.numerator}/${mult?.duration.tuplet?.denominator})`);
	// The multiplier is inherited by the following bare-duration notes (d e f).
	const withMult = notesOf(red.events).filter(n => n.duration.tuplet?.numerator === 3 && n.duration.tuplet?.denominator === 2);
	assert(withMult.length === 4, `all four *3/2 notes carry the ratio (got ${withMult.length})`);
}

console.log('\n4. s8*0 is a zero-length spacer: no time, no rest');
{
	const doc = quietDecode(`\\score { \\new Staff { \\new Voice { c4 s8*0 d4 } } \\layout {} }`);
	const events = doc.measures[0].parts[0].voices[0].events;
	assert(!events.some(e => e.type === 'rest'), 'no rest event is emitted for s8*0');
	assert(notesOf(events).length === 2, `the two real notes survive (got ${notesOf(events).length})`);
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
