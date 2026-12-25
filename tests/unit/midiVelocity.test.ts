/**
 * MIDI velocity: Verovio's MIDI export ignores <dynam>, <hairpin> and <artic> and
 * plays every note at 90 unless the note carries @vel. The encoder computes @vel
 * from dynamics, hairpins and accents (source/lilylet/velocity.ts); these cases
 * check the velocities Verovio actually writes into the MIDI file.
 *
 * Usage: npx tsx tests/unit/midiVelocity.test.ts
 */

import fs from 'fs';
// @ts-ignore
import createVerovioModule from 'verovio/wasm';
// @ts-ignore
import { VerovioToolkit } from 'verovio/esm';
import { parseCode, meiEncoder } from '../../source/lilylet/index.js';

let passed = 0;
let failed = 0;
const test = (name: string, fn: () => void) => {
	try { fn(); console.log(`  ✓ ${name}`); passed++; }
	catch (e: any) { console.log(`  ✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`); failed++; }
};
const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };
const eq = (actual: any, expected: any, what: string) =>
	assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

// Note-ons of a standard MIDI file, in time order: { tick, pitch, vel }.
const noteOns = (buf: Buffer): { tick: number; pitch: number; vel: number }[] => {
	const out: { tick: number; pitch: number; vel: number }[] = [];
	let pos = 8 + buf.readUInt32BE(4);
	const readVar = () => { let v = 0; for (;;) { const b = buf[pos++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) return v; } };
	while (pos < buf.length) {
		pos += 4;
		const end = pos + 4 + buf.readUInt32BE(pos);
		pos += 4;
		let tick = 0, status = 0;
		while (pos < end) {
			tick += readVar();
			if (buf[pos] & 0x80) status = buf[pos++];
			const hi = status & 0xf0;
			if (hi === 0x90 || hi === 0x80) {
				const pitch = buf[pos++], vel = buf[pos++];
				if (hi === 0x90 && vel > 0) out.push({ tick, pitch, vel });
			}
			else if (hi === 0xc0 || hi === 0xd0) pos += 1;
			else if (hi === 0xa0 || hi === 0xb0 || hi === 0xe0) pos += 2;
			else if (status === 0xff) { pos++; const len = readVar(); pos += len; }
			else if (status === 0xf0 || status === 0xf7) { const len = readVar(); pos += len; }
		}
	}
	return out.sort((a, b) => a.tick - b.tick || b.pitch - a.pitch);
};

const main = async () => {
	const vrv = new VerovioToolkit(await createVerovioModule());
	const midi = (code: string) => {
		assert(vrv.loadData(meiEncoder.encode(parseCode(code))), 'verovio failed to load the MEI');
		return noteOns(Buffer.from(vrv.renderToMIDI(), 'base64'));
	};
	const vels = (code: string) => midi(code).map(n => n.vel);
	const caseFile = (name: string) => fs.readFileSync(`tests/assets/unit-cases/${name}.lyl`, 'utf-8');

	console.log('\nMIDI velocity\n' + '─'.repeat(40));

	test('no dynamics: piano defaults to mp 64 and emits @vel', () => {
		const code = String.raw`\clef "treble" c'4 d e f`;
		eq(vels(code), [64, 64, 64, 64], 'velocities');
		assert(/ vel="64"/.test(meiEncoder.encode(parseCode(code))), 'piano unmarked notes emit @vel 64');
	});

	test('non-piano instruments without dynamics keep Verovio default 90 and no @vel', () => {
		const code = '[instrument-1 "Flute" "Fl."]\n\n\\clef "treble" c\'4 d e f';
		eq(vels(code), [90, 90, 90, 90], 'velocities');
		assert(!/ vel="/.test(meiEncoder.encode(parseCode(code))), '@vel emitted for unmarked flute');
	});

	test('piano opening before its first dynamic defaults to 64; the dynamic applies after', () => {
		// Both staves have dynamics, so they are independent. The right hand's first
		// two notes precede \p and default to mp 64; the left hand starts at \f.
		const v = vels(String.raw`\time 4/4 \staff "1" \clef "treble" c''4 d e\p f \\
\staff "2" \clef "bass" c4\f d e f`);
		eq(v, [64, 96, 64, 96, 49, 96, 49, 96], 'velocities');
	});

	test('absolute dynamics set the level until the next one', () => {
		eq(vels(caseFile('dynamics-velocity-levels')), [33, 49, 64, 80, 96, 112, 126, 49, 49], 'velocities');
	});

	test('crescendo interpolates to its target dynamic; diminuendo without one drops a step', () => {
		// p (49) < … g1\f (96): onsets at beats 0,1,2,3 of a 4-beat span reach 96 at g.
		// Then f (96) > … c\! with no target: falls one step (16) to 80, which holds.
		eq(vels(caseFile('dynamics-velocity-hairpins')), [49, 61, 73, 84, 96, 96, 91, 85, 80, 80], 'velocities');
	});

	test('target-less hairpins stay within a step of the written dynamic', () => {
		// pp 33: each diminuendo would drop 16; bounded at 33 - 16 = 17, never to silence.
		// A crescendo from there rises one step (17 → 33) and holds.
		eq(vels(String.raw`\clef "treble" c'4\pp\> d e f\! | g4\> a b c\! | d2\< e2\! | f1 |`),
			[33, 28, 22, 17, 17, 17, 17, 17, 17, 33, 33], 'velocities');
	});

	test('accents, sforzando and fortepiano', () => {
		// mf 80; > +16; ^ +24; sfz ≥112 on one note; fp attacks 96 then holds p 49.
		eq(vels(caseFile('dynamics-velocity-accents')), [80, 96, 104, 80, 112, 80, 96, 49, 65, 49, 49, 49], 'velocities');
	});

	test('a dynamic on either staff sets the whole part (grand staff)', () => {
		// Only one voice carries dynamics, so it sets the whole part.
		// Each onset has one note per staff: right hand first (higher pitch).
		const v = vels(caseFile('dynamics-velocity-grand-staff'));
		eq(v, [49, 49, 49, 49, 49, 49, 49, 49, 96, 96, 96, 96, 96, 96, 96, 96], 'velocities');
	});

	test('multi-staff part: dynamics in both staves stay independent', () => {
		// Right hand p (49), left hand f (96): note-ons alternate high pitch then low.
		const v = vels(String.raw`\time 4/4 \staff "1" \clef "treble" c''4\p d e f \\
\staff "2" \clef "bass" c4\f d e f`);
		eq(v, [49, 96, 49, 96, 49, 96, 49, 96], 'velocities');
	});

	test('multi-staff part: voices on the same staff share its dynamics', () => {
		// Two right-hand voices (both p) and one left-hand voice (f).
		// Each onset: upper RH, lower RH, LH.
		const v = vels(String.raw`\time 4/4 \staff "1" \clef "treble" c''4\p d e f \\
\staff "1" \clef "treble" e'4 f g a \\
\staff "2" \clef "bass" c4\f d e f`);
		eq(v, [49, 49, 96, 49, 49, 96, 49, 49, 96, 49, 49, 96], 'velocities');
	});

	test('chord members and tuplet members carry the velocity', () => {
		eq(vels(String.raw`\clef "treble" <c' e g>4\f \tuplet 3/2 { c8\p d e } f2`), [96, 96, 96, 49, 49, 49, 49], 'velocities');
	});

	test('a tied continuation is not re-attacked', () => {
		eq(vels(String.raw`\clef "treble" c'2\p~ c4 d\f`), [49, 96], 'velocities');
	});

	test('a dynamic on a rest applies to the notes after it', () => {
		eq(vels(String.raw`\clef "treble" r4\pp c'4 d e`), [33, 33, 33], 'velocities');
	});

	test('a grace note takes the level of its onset', () => {
		eq(vels(String.raw`\clef "treble" c'4\p \grace d8 e4\f f`), [49, 96, 96, 96], 'velocities');
	});

	test('GM programs do not alter the velocity (soundfont balance lives in the player)', () => {
		// velocity.ts is soundfont-neutral: Strings/Cello play \f at 96, same as Piano.
		const code = String.raw`[staves "pr,upper,lower"]
[instrument-pr "Piano" "Pno."]
[instrument-upper "Strings" "Str."]
[instrument-lower "Cello" "Vc."]
\clef "treble" c'4\f \\\ \clef "treble" c''4\f \\\ \clef "bass" c4\f`;
		eq(vels(code), [96, 96, 96], 'velocities');
	});

	test('unmapped instruments keep the written level', () => {
		const code = '[instrument-1 "Flute" "Fl."]\n\n\\clef "treble" c\'4\\f';
		eq(vels(code), [96], 'velocities');
	});

	test('separate parts keep separate levels', () => {
		const v = midi(String.raw`\clef "treble" c''4\ff d e f \\\ \clef "bass" c4 d e f`);
		eq(v.filter(n => n.pitch >= 72).map(n => n.vel), [112, 112, 112, 112], 'upper part');
		eq(v.filter(n => n.pitch < 72).map(n => n.vel), [64, 64, 64, 64], 'lower part');
	});

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
};

main();
