/**
 * A bare lowercase `r` is an ordinary rest whose duration is inherited, exactly
 * like a note with an omitted duration. Only uppercase `R` is a full-measure
 * rest. In particular, `c8 d e f g r` in 6/8 ends with an eighth rest, not an
 * <mRest> laid over the whole bar.
 *
 * Usage: npx tsx tests/unit/restDefaultDuration.test.ts
 */

import { readFileSync } from 'fs';
import {
	parseCode, serializeLilyletDoc, meiEncoder, lilypondEncoder,
	musicXmlEncoder, musicXmlDecoder, measureOnsets,
} from '../../source/lilylet/index.js';

let passed = 0;
let failed = 0;

const test = (name: string, fn: () => void) => {
	try { fn(); console.log(`  ✓ ${name}`); passed++; }
	catch (e: any) { console.log(`  ✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`); failed++; }
};
const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };
const voiceEvents = (doc: any, measure = 0) => doc.measures[measure].parts[0].voices[0].events;
const lastRest = (doc: any, measure = 0) => {
	const rests = voiceEvents(doc, measure).filter((e: any) => e.type === 'rest');
	return rests[rests.length - 1];
};
const load = (name: string) => readFileSync(new URL(`../assets/unit-cases/${name}`, import.meta.url), 'utf8');

console.log('\nBare-rest default duration\n' + '─'.repeat(40));

test('rest-default-duration.lyl: r is the sixth eighth of the 6/8 bar', () => {
	const doc: any = parseCode(load('rest-default-duration.lyl'));
	const events = voiceEvents(doc).filter((e: any) => e.type === 'note' || e.type === 'rest');
	assert(events.length === 6, `expected 6 events, got ${events.length}`);
	assert(events.every((e: any) => e.duration.division === 8 && !e.duration.dots), JSON.stringify(events.map((e: any) => e.duration)));
	const rest = events[5];
	assert(rest.type === 'rest' && !rest.fullMeasure, JSON.stringify(rest));
	const onsets = measureOnsets(doc)[0];
	assert(onsets.notes.length === 5 && Math.abs(onsets.notes[4].onsetNorm - 4 / 6) < 1e-9,
		`the last note must start on beat 5, leaving beat 6 for the rest: ${JSON.stringify(onsets.notes)}`);
});

test('a bare r at the start of input defaults to a quarter rest', () => {
	const rest = lastRest(parseCode('r | %1'));
	assert(rest?.duration.division === 4 && rest.duration.dots === 0 && !rest.fullMeasure, JSON.stringify(rest));
});

test('a bare r inherits dots and crosses a bar line', () => {
	const doc: any = parseCode("c'16. | %1\nr | %2");
	const rest = lastRest(doc, 1);
	assert(rest?.duration.division === 16 && rest.duration.dots === 1 && !rest.fullMeasure, JSON.stringify(rest));
});

test('a bare uppercase R keeps the full-measure convention', () => {
	const rest = lastRest(parseCode("c'8 R | %1"));
	assert(rest?.duration.division === 8 && rest.fullMeasure === true, JSON.stringify(rest));
});

test('lyl serialization keeps lowercase r and round-trips its duration', () => {
	const doc: any = parseCode(load('rest-default-duration.lyl'));
	const lyl = serializeLilyletDoc(doc);
	assert(/c8 d e f g r\b/.test(lyl) && !/g R\b/.test(lyl), lyl);
	const rest = lastRest(parseCode(lyl));
	assert(rest?.duration.division === 8 && !rest.fullMeasure, JSON.stringify(rest));
});

test('MEI writes an eighth rest, not mRest', () => {
	const mei = meiEncoder.encode(parseCode(load('rest-default-duration.lyl')));
	assert(/<rest\b[^>]*\bdur="8"/.test(mei), mei.match(/<(?:rest|mRest)\b[^>]*>/)?.[0] || 'no rest');
	assert(!/<mRest\b/.test(mei), 'unexpected full-measure rest');
});

test('LilyPond writes lowercase r for the final eighth', () => {
	const ly = lilypondEncoder.encode(parseCode(load('rest-default-duration.lyl')));
	const body = (ly.match(/\\relative[^\n]*/g) || []).join('\n');
	assert(/g\s+r\b/.test(body) && !/g\s+R\b/.test(body), body);
});

test('MusicXML writes and reads back an ordinary eighth rest', () => {
	const xml = musicXmlEncoder.encode(parseCode(load('rest-default-duration.lyl')));
	const lastNote = (xml.match(/<note>[\s\S]*?<\/note>/g) || []).slice(-1)[0];
	assert(lastNote.includes('<rest/>') && !lastNote.includes('measure="yes"'), lastNote);
	assert(lastNote.includes('<type>eighth</type>'), lastNote);
	const rest = lastRest(musicXmlDecoder.decode(xml));
	assert(rest?.duration.division === 8 && !rest.fullMeasure, JSON.stringify(rest));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
