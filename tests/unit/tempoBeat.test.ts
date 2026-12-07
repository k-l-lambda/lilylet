/**
 * `\tempo` with a dotted (or non-quarter) beat, e.g. `\tempo 4.=50` in 6/8.
 *
 * The beat keeps its dots everywhere it is written (lyl, LilyPond, MusicXML
 * <beat-unit-dot/>, MEI mm.dots). Where a format stores a playback speed — MEI
 * `midi.bpm`, MusicXML `<sound tempo>` — that is quarter notes per minute, so
 * dotted-quarter = 50 is 75. Verovio plays from `midi.bpm`.
 *
 * Usage: npx tsx tests/unit/tempoBeat.test.ts
 */

// @ts-ignore
import createVerovioModule from 'verovio/wasm';
// @ts-ignore
import { VerovioToolkit } from 'verovio/esm';
import {
	parseCode, meiEncoder, serializeLilyletDoc, musicXmlEncoder, musicXmlDecoder,
	lilypondEncoder, lilypondDecoder,
} from '../../source/lilylet/index.js';

let passed = 0;
let failed = 0;

const test = async (name: string, fn: () => void | Promise<void>) => {
	try { await fn(); console.log(`  ✓ ${name}`); passed++; }
	catch (e: any) { console.log(`  ✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`); failed++; }
};
const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };

const tempoOf = (doc: any) => doc.measures[0].parts[0].voices[0].events.find((e: any) => e.tempo)?.tempo;
const meiTempo = (code: string) => (meiEncoder.encode(parseCode(code)).match(/<tempo\b[^>]*>[^<]*/) || [''])[0];

const DOTTED = String.raw`\time 6/8 \tempo "Lento sostenuto" 4.=50 c'2. | %1`;

const main = async () => {
	console.log('\nDotted tempo beat\n' + '─'.repeat(40));

	await test('parser keeps the dots on the beat', () => {
		const t = tempoOf(parseCode(DOTTED));
		assert(t?.beat?.division === 4 && t.beat.dots === 1 && t.bpm === 50 && t.text === 'Lento sostenuto', JSON.stringify(t));
		const t2 = tempoOf(parseCode(String.raw`\tempo 8..=50 c'2. | %1`));
		assert(t2?.beat?.division === 8 && t2.beat.dots === 2, JSON.stringify(t2));
	});

	await test('lyl serializer writes 4.=50 and it re-parses identically', () => {
		const lyl = serializeLilyletDoc(parseCode(DOTTED));
		assert(/\\tempo "Lento sostenuto" 4\.=50/.test(lyl), lyl.trim());
		assert(tempoOf(parseCode(lyl))?.beat?.dots === 1, 'dot lost on re-parse');
	});

	await test('MEI: mm.dots, dotted glyph, midi.bpm in quarters', () => {
		const t = meiTempo(DOTTED);
		assert(/mm="50" mm\.unit="4" mm\.dots="1"/.test(t), t);
		assert(/midi\.bpm="75"/.test(t), t);
		assert(/♩\. = 50/.test(t), t);
	});

	await test('MEI: midi.bpm is converted for non-quarter beats too', () => {
		assert(/midi\.bpm="120"/.test(meiTempo(String.raw`\tempo 2=60 c'1 | %1`)), 'half = 60');
		assert(/midi\.bpm="60"/.test(meiTempo(String.raw`\tempo 4=60 c'1 | %1`)), 'quarter = 60');
		assert(/midi\.bpm="43\.75"/.test(meiTempo(String.raw`\tempo 8..=50 c'1 | %1`)), 'double-dotted eighth = 50');
	});

	await test('Verovio: dotted-quarter = 50 plays a 6/8 bar in 2.4 s', async () => {
		const tk: any = new VerovioToolkit(await createVerovioModule());
		tk.loadData(meiEncoder.encode(parseCode(String.raw`\time 6/8 \tempo 4.=50 c'2. | %1
c'2. | %2`)));
		const raw = tk.renderToTimemap();
		const tm = typeof raw === 'string' ? JSON.parse(raw) : raw;
		const ms = tm.filter((e: any) => e.on?.length).map((e: any) => e.tstamp);
		assert(Math.abs(ms[1] - 2400) < 1, `bar 2 at ${ms[1]} ms`);
	});

	await test('MusicXML: beat-unit-dot, sound tempo in quarters, round trip', () => {
		const xml = musicXmlEncoder.encode(parseCode(String.raw`\tempo 8..=50 c'1 | %1`));
		assert((xml.match(/<beat-unit-dot\/>/g) || []).length === 2, 'two beat-unit-dots');
		assert(/<sound tempo="43\.75"\/>/.test(xml), (xml.match(/<sound[^>]*>/) || [''])[0]);
		const t = tempoOf(musicXmlDecoder.decode(xml));
		assert(t?.beat?.division === 8 && t.beat.dots === 2 && t.bpm === 50, JSON.stringify(t));
		const t1 = tempoOf(musicXmlDecoder.decode(musicXmlEncoder.encode(parseCode(DOTTED))));
		assert(t1?.beat?.dots === 1 && t1.bpm === 50 && t1.text === 'Lento sostenuto', JSON.stringify(t1));
	});

	await test('LilyPond: encode 4. = 50 and decode it back', () => {
		const ly = lilypondEncoder.encode(parseCode(DOTTED));
		assert(/\\tempo "Lento sostenuto" 4\. = 50/.test(ly), (ly.match(/\\tempo[^\n]*/) || [''])[0]);
		const t = tempoOf(lilypondDecoder.decode(ly));
		assert(t?.beat?.division === 4 && t.beat.dots === 1 && t.bpm === 50, JSON.stringify(t));
	});

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
};

main();
