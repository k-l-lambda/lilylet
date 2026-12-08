/**
 * A clef change at the start of a measure applies to every voice on the staff.
 *
 * Before the fix the MEI encoder wrote a measure-start \clef as an inline <clef>
 * inside the layer of the voice that declared it. Verovio scopes a layer <clef>
 * to that layer, so a sibling voice on the same staff kept the previous clef and
 * was drawn at the wrong staff position (in octaves-clef-and-voice2.lyl, voice 2's
 * D♭2 was drawn a 13th low under the carried-in treble clef). MIDI was unaffected.
 * A measure-start clef change is now a between-measure <scoreDef>/<staffDef>.
 *
 * Checked against what Verovio draws: noteheads are compared, relative to their
 * staff's top line, with a reference that has the same clef from the first measure.
 *
 * Usage: npx tsx tests/unit/clefSharedStaff.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseCode, meiEncoder } from '../../source/lilylet';

const CASES_DIR = path.join(import.meta.dirname, '../assets/unit-cases');
const readCase = (name: string): string => fs.readFileSync(path.join(CASES_DIR, name), 'utf-8');

let passed = 0;
let failed = 0;
function assert (condition: boolean, message: string): void {
	if (condition) { console.log(`  ✓ ${message}`); passed++; }
	else { console.error(`  ✗ FAIL: ${message}`); failed++; }
}

const main = async (): Promise<void> => {
	// @ts-ignore
	const { default: createVerovioModule } = await import('verovio/wasm');
	// @ts-ignore
	const { VerovioToolkit } = await import('verovio/esm');
	const vrv = new VerovioToolkit(await createVerovioModule());
	vrv.setOptions({ svgViewBox: false, breaks: 'none' });

	// Notehead y offsets from the top line of their staff, staff by staff in order.
	const heads = (code: string): number[][] => {
		vrv.loadData(meiEncoder.encode(parseCode(code)));
		const svg: string = vrv.renderToSVG(1);
		const out: number[][] = [];
		for (const s of svg.split(/<g [^>]*class="staff"[^>]*>/).slice(1)) {
			const top = +(s.match(/<path d="M\d+ (\d+) L/)?.[1] ?? 0);
			out.push([...s.matchAll(/class="notehead">\s*<use[^>]*translate\(\d+, (\d+)\)/g)].map(m => +m[1] - top));
		}
		return out;
	};

	console.log('\n1. octaves-clef-and-voice2.lyl: voice 2 follows voice 1\'s measure-start bass clef');
	{
		const src = readCase('octaves-clef-and-voice2.lyl');
		const mei = meiEncoder.encode(parseCode(src));
		assert(!/<clef\b/.test(mei), 'no inline <clef> (the change is a measure-start one)');
		const staffDefs = [...mei.matchAll(/<staffDef\b[^>]*>/g)].map(m => m[0]);
		assert(staffDefs.length === 2 && /clef\.shape="F" clef\.line="4"/.test(staffDefs[1]),
			`bass clef re-declared in a between-measure staffDef (got ${staffDefs.length} staffDefs)`);

		// Reference: the same measure 2 with the bass clef from the start.
		const ref = heads('\\clef "bass" c1 \\\\\n\\clef "bass" df,,1 |\n')[0];
		const got = heads(src);
		// staff segments: measure 1, then measure 2 (voice 1 c, voice 2 df,,)
		const m2 = got.flat().slice(1);
		assert(m2.length === 2, `measure 2 draws 2 noteheads (got ${m2.length})`);
		assert(m2[0] === ref[0], `voice 1 C4 on the bass-clef position (got ${m2[0]}, want ${ref[0]})`);
		assert(m2[1] === ref[1], `voice 2 D♭2 on the bass-clef position (got ${m2[1]}, want ${ref[1]})`);
	}

	console.log('\n2. clefs-multivoice-shared-staff-change.lyl: clef-less sibling voice follows the treble change');
	{
		const got = heads(readCase('clefs-multivoice-shared-staff-change.lyl'));
		// staves in order: m1 s1, m1 s2, m2 s1, m2 s2 (voice 1 c'4 c', voice 2 c4 c)
		const m2s2 = got[3] || [];
		const ref = heads('\\clef "treble" \\stemUp c\'4 c\' \\\\\n\\clef "treble" \\stemDown c4 c |\n')[0];
		assert(m2s2.length === 4 && ref.length === 4, `4 noteheads on staff 2 of measure 2 (got ${m2s2.length})`);
		// Voice order within a staff may differ, so compare as sorted sets.
		const sorted = (a: number[]) => [...a].sort((x, y) => x - y).join(',');
		assert(sorted(m2s2) === sorted(ref), `both voices drawn under treble (got ${sorted(m2s2)}, want ${sorted(ref)})`);
	}

	console.log(`\nResults: ${passed} passed, ${failed} failed`);
	process.exit(failed > 0 ? 1 : 0);
};

main();
