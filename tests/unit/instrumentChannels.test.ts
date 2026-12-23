/**
 * MIDI channel allocation for instruments:
 *  - percussion names map to GM channel 9 (drum kit program 0);
 *  - unmapped names get a pinned channel with program 0 (piano) instead of
 *    inheriting the previous part's channel/program.
 *
 * Usage: npx tsx tests/unit/instrumentChannels.test.ts
 */

// @ts-ignore
import createVerovioModule from 'verovio/wasm';
// @ts-ignore
import { VerovioToolkit } from 'verovio/esm';
import { parseCode, meiEncoder } from '../../source/lilylet/index.js';

let passed = 0, failed = 0;
const test = (name: string, fn: () => void) => {
	try { fn(); console.log(`  ✓ ${name}`); passed++; }
	catch (e: any) { console.log(`  ✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`); failed++; }
};
const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };
const eq = (actual: any, expected: any, what: string) =>
	assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

// Per-channel program changes and note channels from a standard MIDI file.
const midiChannels = (buf: Buffer) => {
	const programs: Record<number, number> = {};
	const notes: Record<number, number[]> = {};
	let pos = 8 + buf.readUInt32BE(4);
	const readVar = () => { let v = 0; for (;;) { const b = buf[pos++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) return v; } };
	while (pos < buf.length) {
		pos += 4; const end = pos + 4 + buf.readUInt32BE(pos); pos += 4;
		let status = 0;
		while (pos < end) {
			readVar();
			if (buf[pos] & 0x80) status = buf[pos++];
			const hi = status & 0xf0, ch = status & 0x0f;
			if (hi === 0x90) {
				const pitch = buf[pos++], vel = buf[pos++];
				if (vel > 0) (notes[ch] ||= []).push(pitch);
			}
			else if (hi === 0x80) pos += 2;
			else if (hi === 0xc0) { programs[ch] = buf[pos++]; }
			else if (hi === 0xd0) pos += 1;
			else if (hi === 0xa0 || hi === 0xb0 || hi === 0xe0) pos += 2;
			else if (status === 0xff) { pos++; const len = readVar(); pos += len; }
			else if (status === 0xf0 || status === 0xf7) { const len = readVar(); pos += len; }
		}
	}
	return { programs, notes };
};

const main = async () => {
	const vrv = new VerovioToolkit(await createVerovioModule());
	const encode = (code: string) => meiEncoder.encode(parseCode(code));
	const midi = (code: string) => {
		assert(vrv.loadData(encode(code)), 'verovio failed to load the MEI');
		return midiChannels(Buffer.from(vrv.renderToMIDI(), 'base64'));
	};

	console.log('\nInstrument channels\n' + '─'.repeat(40));

	test('Percussion maps to GM channel 9 with drum-kit program 0', () => {
		const code = String.raw`[staves "pr,drums"]
[instrument-pr "Piano" "Pno."]
[instrument-drums "Percussion" "Perc."]
\clef "treble" c'4 \\\ \clef "percussion" c4`;
		const mei = encode(code);
		assert(/midi\.instrnum="0" midi\.channel="9"/.test(mei), 'missing percussion instrDef on channel 9');
		const m = midi(code);
		eq(m.notes[9], [60], 'percussion notes on channel 9');
		eq(m.notes[0], [72], 'piano notes on channel 0');
		eq(m.programs[9], 0, 'percussion program');
	});

	test('unmapped instruments get a pinned channel, not the previous part channel', () => {
		const code = String.raw`[staves "vc,foo"]
[instrument-vc "Cello" "Vc."]
[instrument-foo "Theremin" "Th."]
\clef "bass" c2 \\\ \clef "treble" c'4`;
		const mei = encode(code);
		assert(/<instrDef[^>]*midi\.instrnum="0" midi\.channel="1"/.test(mei), 'unmapped instrument should get program 0 on its own channel');
		const m = midi(code);
		eq(m.programs[0], 42, 'cello program');
		eq(m.programs[1], 0, 'unmapped program');
		eq(m.notes[1], [72], 'unmapped note stays on its own channel');
		eq(m.notes[0], [60], 'cello note stays on its channel');
	});

	test('Banjo/Mandolin map to GM 105; Cymbal and display-drums map to percussion channel 9', () => {
		const code = String.raw`[staves "bj,md,cy,dr"]
[instrument-bj "Banjo" "Bj."]
[instrument-md "Mandolin" "Md."]
[instrument-cy "Cymbal" "Cy."]
[instrument-dr "Drums (display pitches)" "Dr."]
\clef "treble" c'4 \\\ \clef "treble" d'4 \\\ \clef "percussion" c4 \\\ \clef "percussion" d4`;
		const mei = encode(code);
		assert(/midi\.instrnum="105" midi\.channel="0"/.test(mei), 'Banjo/Mandolin should map to program 105');
		assert(/midi\.instrnum="0" midi\.channel="9"/.test(mei), 'Cymbal/Drums should use percussion channel 9');
		assert(/pnum="49"/.test(mei), 'Cymbal should map to crash-cymbal key 49');
		const m = midi(code);
		eq(m.programs[0], 105, 'Banjo/Mandolin program');
		eq(m.notes[9]?.length, 2, 'Cymbal and display-drums notes on channel 9');
	});

	test('multiple percussion names share channel 9', () => {
		const code = String.raw`[staves "d1,d2"]
[instrument-d1 "Drums" "Dr."]
[instrument-d2 "Drum Kit" "Kit"]
\clef "percussion" c4 \\\ \clef "percussion" d4`;
		const m = midi(code);
		eq(m.notes[9]?.length, 2, 'both drum parts on channel 9');
	});

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
};

main();
