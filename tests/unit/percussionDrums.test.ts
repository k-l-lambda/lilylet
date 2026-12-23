/**
 * Named percussion instruments map to GM Standard drum-kit keys via note @pnum
 * (Verovio uses @pnum as the MIDI note while keeping @pname/@oct for layout).
 * Covers the six named percussion parts of a 1-line percussion score:
 * Kick Drum, Low Tom, High Tom, Snare Drum, Hi-Hat / Shaker, Crash Cymbal.
 *
 * Usage: npx tsx tests/unit/percussionDrums.test.ts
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

const noteOns = (buf: Buffer): { ch: number; pitch: number }[] => {
	const out: { ch: number; pitch: number }[] = [];
	let pos = 8 + buf.readUInt32BE(4);
	const readVar = () => { let v = 0; for (;;) { const b = buf[pos++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) return v; } };
	while (pos < buf.length) {
		pos += 4; const end = pos + 4 + buf.readUInt32BE(pos); pos += 4;
		let status = 0;
		while (pos < end) {
			readVar();
			if (buf[pos] & 0x80) status = buf[pos++];
			const hi = status & 0xf0;
			if (hi === 0x90) { const pitch = buf[pos++], vel = buf[pos++]; if (vel > 0) out.push({ ch: status & 15, pitch }); }
			else if (hi === 0x80) pos += 2;
			else if (hi === 0xc0 || hi === 0xd0) pos += 1;
			else if (hi === 0xa0 || hi === 0xb0 || hi === 0xe0) pos += 2;
			else if (status === 0xff) { pos++; const len = readVar(); pos += len; }
			else if (status === 0xf0 || status === 0xf7) { const len = readVar(); pos += len; }
		}
	}
	return out;
};

const main = async () => {
	const vrv = new VerovioToolkit(await createVerovioModule());
	const midi = (code: string) => {
		const mei = meiEncoder.encode(parseCode(code));
		assert(vrv.loadData(mei), 'verovio failed to load the MEI');
		return { mei, notes: noteOns(Buffer.from(vrv.renderToMIDI(), 'base64')) };
	};

	// Personal layout of six named percussion staves; each part has an opening
	// named-percussion note written at c' (the written pitch the score uses).
	const score = (names: string[]) => {
		const ids = ['kick', 'lowtom', 'hightom', 'snare', 'hat', 'crash'];
		const header = `[staves "<kick,lowtom,hightom,snare,hat,crash>"]\n` +
			names.map((n, i) => `[instrument-${ids[i]} "${n}" "P${i}"]`).join('\n');
		const lines = names.map((_, i) =>
			`\\clef "percussion" \\staffLineCount #1 c1 ${i === names.length - 1 ? '|' : '\\\\\\'}`);
		return header + '\n' + lines.join('\n') + '\n';
	};


	console.log('\nPercussion drum mapping\n' + '─'.repeat(40));

	test('the six named percussion parts map to GM Standard drum keys on channel 9', () => {
		const names = ['Kick Drum', 'Low Tom', 'High Tom', 'Snare Drum', 'Hi-Hat / Shaker', 'Crash Cymbal'];
		const { mei, notes } = midi(score(names));
		for (const m of mei.matchAll(/midi\.instrnum="0" midi\.channel="9"/g)) void m;
		for (const m of mei.matchAll(/midi\.channel="(\d+)"/g)) eq(m[1], '9', 'all drum staves should share channel 9');
		eq(notes.map(n => n.ch).every(c => c === 9), true, 'all drum notes on channel 9');
		eq(notes.map(n => n.pitch), [36, 45, 50, 38, 42, 49], 'drum keys (pitch order)');
	});

	test('written pitch is kept for layout: @pname/@oct unchanged, @pnum added', () => {
		const { mei } = midi(score(['Kick Drum', 'Low Tom', 'High Tom', 'Snare Drum', 'Hi-Hat / Shaker', 'Crash Cymbal']));
		const pnums = [...mei.matchAll(/ pnum="(\d+)"/g)].map(m => Number(m[1]));
		eq(pnums, [36, 45, 50, 38, 42, 49], '@pnum values');
		assert(/pname="c" oct="4"[^>]* pnum="36"/.test(mei), 'note keeps its written pname/oct');
	});

	test('unknown percussion names still use channel 9 without @pnum', () => {
		const { notes } = midi(score(['Percussion', 'Percussion', 'Percussion', 'Percussion', 'Percussion', 'Percussion']));
		eq(notes.map(n => n.ch).every(c => c === 9), true, 'all on channel 9');
		eq(notes.map(n => n.pitch), [60, 60, 60, 60, 60, 60], 'no drum remap without a named drum');
	});

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
};

main();
