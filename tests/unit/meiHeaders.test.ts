/**
 * MEI header metadata rendering:
 *  - Verovio's automatic pgHead only renders title/subtitle/composer and ignores
 *    arranger/lyricist;
 *  - the encoder must emit an explicit pgHead when arranger/lyricist is present;
 *  - without arranger/lyricist it should leave Verovio's automatic header alone.
 *
 * Usage: npx tsx tests/unit/meiHeaders.test.ts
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

const main = async () => {
	const vrv = new VerovioToolkit(await createVerovioModule());
	const encode = (code: string) => meiEncoder.encode(parseCode(code));
	const svgText = (code: string) => {
		const mei = encode(code);
		assert(vrv.loadData(mei), 'verovio failed to load the MEI');
		return {mei, svg: vrv.renderToSVG(1)};
	};

	console.log('\nMEI header rendering\n' + '─'.repeat(40));

	test('arranger and lyricist are included in an explicit pgHead', () => {
		const {mei, svg} = svgText(`[title "T"]\n[subtitle "S"]\n[composer "C"]\n[arranger "A"]\n[lyricist "L"]\n\\time 4/4 c4 d e f |`);
		assert(mei.includes('<pgHead func="first">'), 'missing explicit pgHead');
		assert(/<rend halign="right" valign="top">A<\/rend>/.test(mei), 'missing right-aligned arranger');
		assert(/<rend halign="left" valign="top">L<\/rend>/.test(mei), 'missing left-aligned lyricist');
		for (const text of ['T', 'S', 'C', 'A', 'L']) assert(svg.includes(`>${text}<`), `SVG missing ${text}`);
	});

	test('no explicit pgHead when arranger and lyricist are absent', () => {
		const {mei, svg} = svgText(`[title "T"]\n[composer "C"]\n\\time 4/4 c4 d e f |`);
		assert(!mei.includes('<pgHead'), 'unexpected explicit pgHead');
		assert(svg.includes('>T<') && svg.includes('>C<'), 'auto header missing title/composer');
	});

	test('arranger-only header still renders', () => {
		const {mei, svg} = svgText(`[title "T"]\n[arranger "A"]\n\\time 4/4 c4 d e f |`);
		assert(mei.includes('<pgHead func="first">'), 'missing explicit pgHead');
		assert(svg.includes('>A<'), 'SVG missing arranger');
		assert(!svg.includes('>C<'), 'unexpected composer');
	});

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
};

main();
