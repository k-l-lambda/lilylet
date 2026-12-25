/**
 * MIDI velocity from dynamics, hairpins and accents.
 *
 * Verovio's MIDI export ignores <dynam>, <hairpin> and <artic>: the only loudness it
 * reads is a note's own @vel, falling back to a constant 90. So the MEI encoder writes
 * @vel itself, from the values this pass computes.
 *
 * Scope:
 * - Single-staff parts follow MuseScore's default: the dynamic applies to the whole
 *   part, in every voice.
 * - Multi-staff parts (e.g. a piano grand staff): dynamics are grouped by staff
 *   (left/right hand). If only one staff carries dynamics or hairpins, they control
 *   the whole part (the usual piano notation where \p is written on one hand only).
 *   If two or more staffs carry their own dynamics, each staff is computed
 *   independently, so the right and left hands can have separate levels. Multiple
 *   voices on the same staff share that staff's dynamics.
 *
 * In shared scope, events are ordered on one absolute timeline per part, so a \p in
 * the right hand at beat 3 reaches a left-hand note at beat 3 even though the two
 * voices are encoded separately.
 *
 *   - Absolute dynamics (pp, p, mf, f, …) set the level until the next one.
 *   - Sforzando-type dynamics (sf, sfz, fz, rf, …) accent one note; the level stays.
 *   - Combined dynamics (fp, sfp, mfp, …) attack loud on their note, then drop.
 *   - A hairpin interpolates linearly from the level at its start to its target: the
 *     dynamic that ends it (written on its end note or the very next onset), or one
 *     dynamic step up/down when it has none (or the next dynamic goes the other way).
 *     Target-less hairpins stay within one step of the last written dynamic, so a run
 *     of them (common in MusicXML exports: every phrase swells or tapers) cannot ratchet
 *     a pp passage down to silence.
 *   - Accent (>) and marcato (^) add to the current level.
 *
 * Notes with no dynamic in force on a piano part (including staves with no explicit
 * instrument, which Verovio sounds as piano) default to mp 64 and get an explicit
 * @vel. Other instruments keep Verovio's default 90 for unmarked notes.
 */

import {
	ArticulationType, HairpinType,
	LilyletDoc, Mark, NoteEvent, RestEvent, TremoloEvent, TupletEvent,
} from "./types";
import { tremoloTotalWhole } from "./tremolo";
import { gmProgramOf, isPercussionInstrument } from "./gmInstruments";
import { parseStaffLayout } from "./staffLayout";


/** Verovio's MIDI default, used as the base level before the first dynamic. */
export const DEFAULT_VELOCITY = 90;

/** Piano notes with no dynamic in force default to mp, matching MuseScore's mp level. */
export const PIANO_DEFAULT_VELOCITY = 64;

/** Whether an instrument name is rendered by the piano GM program (unspecified = Verovio's piano default). */
const isPianoInstrument = (name: string | undefined): boolean => {
	if (!name) return true;
	if (isPercussionInstrument(name)) return false;
	return (gmProgramOf(name) ?? 0) === 0;
};

/**
 * Resolve which global staves (1-based) use the piano default velocity. Mirrors
 * the encoder's instrument mapping: [staves] leaf/group keys first, then the
 * part-staff numbering fallback; unnamed staves keep Verovio's default piano.
 */
const resolvePianoStaffs = (doc: LilyletDoc, staffCounts: number[]): Set<number> => {
	const totalStaves = staffCounts.reduce((sum, n) => sum + n, 0);
	const piano = new Set<number>();
	if (!totalStaves) return piano;
	const metadata = doc.metadata;
	const instruments = metadata?.instruments || {};
	const names: (string | undefined)[] = new Array(totalStaves).fill(metadata?.instrument);

	if (Object.keys(instruments).length > 0) {
		const layout = metadata?.staves ? parseStaffLayout(metadata.staves) : null;
		if (layout && layout.stavesCount === totalStaves) {
			for (let i = 0; i < totalStaves; i++) {
				let best: { span: number; name: string } | undefined;
				for (const trait of layout.groups) {
					const [first, last] = trait.range;
					if (i < first || i > last) continue;
					const instr = instruments[trait.key];
					if (!instr) continue;
					const span = last - first;
					if (!best || span < best.span) best = { span, name: instr.name };
				}
				if (best) names[i] = best.name;
			}
		} else {
			let offset = 0;
			for (const count of staffCounts) {
				if (count > 1) {
					const groupName = instruments[`${offset + 1}-${offset + count}`]?.name;
					for (let ls = 1; ls <= count; ls++) {
						names[offset + ls - 1] = instruments[`${offset + ls}`]?.name ?? groupName ?? names[offset + ls - 1];
					}
				} else {
					names[offset] = instruments[`${offset + 1}`]?.name ?? names[offset];
				}
				offset += count;
			}
		}
	}
	for (let i = 0; i < totalStaves; i++) if (isPianoInstrument(names[i])) piano.add(i + 1);
	return piano;
};

// MuseScore 4's dynamic velocities. The live editor and blog players synthesize with
// MuseScore_General, whose velocity layers are tuned for these values.
const LEVELS: Record<string, number> = {
	ppppp: 5, pppp: 10, ppp: 16, pp: 33, p: 49, mp: 64, mf: 80, f: 96, ff: 112, fff: 126, ffff: 127, fffff: 127,
	sp: 49, spp: 33,		// subito piano / pianissimo: a plain level change
	pf: 88,					// poco forte
	n: 1,					// niente: the bottom of a diminuendo al niente
};

// Combined dynamics: [attack on the marked note, level afterwards].
const COMBINED: Record<string, [number, number]> = {
	fp: [96, 49], fpp: [96, 33], mfp: [80, 49],
	sfp: [112, 49], sfpp: [112, 33], sfzp: [112, 49],
};

// Sforzando-type dynamics: an accent on one note. The value is a floor; a note
// already louder than it is still raised by one step.
const SFORZANDO: Record<string, number> = { sf: 112, sfz: 112, fz: 112, sff: 127, sffz: 127, rf: 0, rfz: 0 };

const STEP = 16;	// roughly one dynamic level (p→mp, mf→f)

const ACCENT_BOOST: Partial<Record<ArticulationType, number>> = {
	[ArticulationType.accent]: STEP,
	[ArticulationType.marcato]: STEP + 8,
};

const clamp = (v: number): number => Math.max(1, Math.min(127, Math.round(v)));

/** The level a dynamic name sets for following notes, or undefined for an accent-only one. */
const levelAfter = (name: string): number | undefined =>
	LEVELS[name] ?? COMBINED[name]?.[1];

/** The level a dynamic stands for as a hairpin target. */
const targetLevel = (name: string): number | undefined =>
	LEVELS[name] ?? COMBINED[name]?.[0];


// One thing that happens at a point on a part's timeline. `rank` orders items at the
// same tick: dynamics, then hairpin starts, then notes (so `c\p\<` starts the hairpin
// from p and plays c at p).
type Item =
	| { kind: 'dyn'; tick: number; seq: number; name: string }
	| { kind: 'hpStart'; tick: number; seq: number; form: 'cres' | 'dim' }
	| { kind: 'hpEnd'; tick: number; seq: number }
	| { kind: 'note'; tick: number; seq: number; key: object; marks: Mark[] };

const RANK: Record<Item['kind'], number> = { dyn: 0, hpEnd: 1, hpStart: 2, note: 3 };

const WHOLE = 1920;
const durTicks = (d: { division: number; dots?: number; tuplet?: { numerator: number; denominator: number } }): number => {
	let t = WHOLE / d.division;
	let dot = t / 2;
	for (let i = 0; i < (d.dots || 0); i++) { t += dot; dot /= 2; }
	if (d.tuplet) t = (t * d.tuplet.numerator) / d.tuplet.denominator;
	return t;
};

const marksOf = (marks: Mark[] | undefined, tick: number, items: Item[], next: () => number): void => {
	for (const mark of marks || []) {
		if (mark.markType === 'dynamic') items.push({ kind: 'dyn', tick, seq: next(), name: mark.type });
		else if (mark.markType === 'hairpin') {
			if (mark.type === HairpinType.crescendoStart) items.push({ kind: 'hpStart', tick, seq: next(), form: 'cres' });
			else if (mark.type === HairpinType.diminuendoStart) items.push({ kind: 'hpStart', tick, seq: next(), form: 'dim' });
			else items.push({ kind: 'hpEnd', tick, seq: next() });
		}
	}
};

// Walk one voice's events from `start`, pushing timeline items. Tuplets scale their
// members; grace notes sound at the onset of the note they precede.
const walk = (events: any[], start: number, scale: number, items: Item[], next: () => number): number => {
	let cursor = start;
	for (const ev of events) {
		switch (ev.type) {
			case 'note': {
				const note = ev as NoteEvent;
				marksOf(note.marks, cursor, items, next);
				items.push({ kind: 'note', tick: cursor, seq: next(), key: note, marks: note.marks || [] });
				if (!note.grace) cursor += durTicks(note.duration) * scale;
			}
				break;
			case 'rest': {
				const rest = ev as RestEvent;
				marksOf(rest.marks, cursor, items, next);
				cursor += durTicks(rest.duration) * scale;
			}
				break;
			case 'dynamic':
				items.push({ kind: 'dyn', tick: cursor, seq: next(), name: ev.dynamicType });
				break;
			case 'tuplet':
			case 'times': {
				const t = ev as TupletEvent;
				cursor = walk(t.events, cursor, scale * t.ratio.numerator / t.ratio.denominator, items, next);
			}
				break;
			case 'tremolo': {
				const tr = ev as TremoloEvent;
				marksOf(tr.marksA, cursor, items, next);
				items.push({ kind: 'note', tick: cursor, seq: next(), key: tr, marks: [...(tr.marksA || []), ...(tr.marksB || [])] });
				cursor += WHOLE * tremoloTotalWhole(tr) * scale;
			}
				break;
		}
	}
	return cursor;
};


const isDynamicItem = (it: Item): boolean =>
	it.kind === 'dyn' || it.kind === 'hpStart' || it.kind === 'hpEnd';


interface Span { t0: number; l0: number; tT: number; l1: number }

const velocitiesOfPart = (
	items: Item[],
	out: WeakMap<object, number>,
	defaultVelocity: number,
	emitDefault: boolean,
): void => {
	items.sort((a, b) => a.tick - b.tick || RANK[a.kind] - RANK[b.kind] || a.seq - b.seq);
	const onsets = [...new Set(items.filter(i => i.kind === 'note').map(i => i.tick))];

	// The end tick and target level of the hairpin starting at items[i] (level l0);
	// `marked` is the last written dynamic's level.
	const resolveSpan = (i: number, form: 'cres' | 'dim', l0: number, marked: number): Span => {
		const t0 = items[i].tick;
		let tEnd: number | undefined;
		let target: { tick: number; level: number } | undefined;
		for (let j = i + 1; j < items.length; j++) {
			const it = items[j];
			if (it.tick <= t0 && it.kind !== 'hpEnd') continue;
			if (it.kind === 'hpEnd') {
				tEnd = it.tick;
				// The target dynamic sits on the end note itself or on the next onset.
				const nextOnset = onsets.find(t => t > tEnd!) ?? tEnd;
				const dyn = items.find(d => d.kind === 'dyn' && d.tick >= tEnd! && d.tick <= nextOnset && targetLevel(d.name) !== undefined);
				if (dyn && dyn.kind === 'dyn') target = { tick: dyn.tick, level: targetLevel(dyn.name)! };
				break;
			}
			if (it.kind === 'dyn' && levelAfter(it.name) !== undefined) {
				tEnd = it.tick;
				target = { tick: it.tick, level: targetLevel(it.name)! };
				break;
			}
			if (it.kind === 'hpStart') { tEnd = it.tick; break; }
		}
		if (tEnd === undefined) tEnd = onsets[onsets.length - 1] ?? t0;
		// A target going the other way is a subito change after the hairpin, not its goal.
		const valid = target && (form === 'cres' ? target.level > l0 : target.level < l0);
		if (valid) return { t0, l0, tT: target!.tick, l1: target!.level };
		const l1 = form === 'cres'
			? Math.min(l0 + STEP, Math.max(l0, marked + STEP))
			: Math.max(l0 - STEP, Math.min(l0, marked - STEP));
		return { t0, l0, tT: tEnd, l1: clamp(l1) };
	};

	let level: number | undefined;
	let marked = defaultVelocity;
	let span: Span | null = null;
	const levelAt = (tick: number): number | undefined => {
		if (!span || tick <= span.t0) return level;
		if (span.tT <= span.t0) return span.l1;
		return span.l0 + (span.l1 - span.l0) * Math.min(1, (tick - span.t0) / (span.tT - span.t0));
	};

	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		// Past the hairpin's goal: its final level holds until the next dynamic.
		if (span && it.tick > span.tT) { level = span.l1; span = null; }

		switch (it.kind) {
			case 'dyn': {
				const after = levelAfter(it.name);
				if (after === undefined) break;		// sforzando: handled on its note
				// A level change after a hairpin's start ends that hairpin.
				if (span && it.tick > span.t0) span = null;
				level = marked = after;
			}
				break;
			case 'hpStart': {
				const l0 = levelAt(it.tick) ?? defaultVelocity;
				span = resolveSpan(i, it.form, l0, marked);
				level = l0;
			}
				break;
			case 'hpEnd':
				break;
			case 'note': {
				const base = levelAt(it.tick);
				const b = base ?? defaultVelocity;
				let vel: number | undefined = base;
				for (const mark of it.marks) {
					if (mark.markType === 'dynamic') {
						const name: string = mark.type;
						if (COMBINED[name]) vel = Math.max(vel ?? 0, COMBINED[name][0]);
						else if (name in SFORZANDO) vel = Math.max(vel ?? 0, SFORZANDO[name], b + STEP);
					}
					else if (mark.markType === 'articulation') {
						const boost = ACCENT_BOOST[mark.type];
						if (boost) vel = Math.max(vel ?? 0, b + boost);
					}
				}
				if (vel !== undefined) out.set(it.key, clamp(vel));
				else if (emitDefault) out.set(it.key, clamp(defaultVelocity));
			}
				break;
		}
	}
};


/**
 * Velocity per note, keyed by the doc's NoteEvent / TremoloEvent objects. Notes with
 * nothing affecting their loudness are absent (they keep Verovio's default).
 */
export const computeVelocities = (doc: LilyletDoc): WeakMap<object, number> => {
	const out = new WeakMap<object, number>();
	// Per part: one timeline per staff. Grouping by staff (not by the per-measure
	// voice index) stays stable when a measure has a different number/order of
	// voices; multiple voices on one staff intentionally share its timeline.
	const partStaffs: Map<number, Item[]>[] = [];
	let seq = 0;
	const next = () => seq++;
	let measureStart = 0;
	let measureLength = WHOLE;

	for (const measure of doc.measures || []) {
		if (measure.timeSig) measureLength = WHOLE * measure.timeSig.numerator / measure.timeSig.denominator;
		let longest = 0;
		measure.parts.forEach((part, pi) => {
			const staffs = partStaffs[pi] || (partStaffs[pi] = new Map());
			for (const voice of part.voices) {
				let items = staffs.get(voice.staff);
				if (!items) staffs.set(voice.staff, items = []);
				const end = walk(voice.events, measureStart, 1, items, next);
				longest = Math.max(longest, end - measureStart);
			}
		});
		// A pickup or short bar is only as long as its longest voice.
		measureStart += longest > 0 ? longest : measureLength;
	}

	const staffCounts = partStaffs.map(staffs => {
		if (!staffs || staffs.size === 0) return 1;
		return Math.max(...staffs.keys());
	});
	const pianoStaffs = resolvePianoStaffs(doc, staffCounts);
	let staffOffset = 0;
	partStaffs.forEach((staffs, pi) => {
		const offset = staffOffset;
		staffOffset += staffCounts[pi];
		if (!staffs || staffs.size === 0) return;
		const staffItems = [...staffs.values()];
		const multiStaff = staffs.size > 1;
		const dynamicStaffs = multiStaff ? staffItems.filter(items => items.some(isDynamicItem)) : [];
		// Single-staff parts keep part-wide scope. Multi-staff parts use part-wide
		// scope only when exactly one staff supplies the dynamics; otherwise each
		// staff gets its own timeline.
		if (!multiStaff || dynamicStaffs.length === 1) {
			const piano = [...staffs.keys()].some(staff => pianoStaffs.has(offset + staff));
			velocitiesOfPart(staffItems.flat(), out, piano ? PIANO_DEFAULT_VELOCITY : DEFAULT_VELOCITY, piano);
		} else {
			for (const [staff, items] of staffs) {
				const piano = pianoStaffs.has(offset + staff);
				velocitiesOfPart(items, out, piano ? PIANO_DEFAULT_VELOCITY : DEFAULT_VELOCITY, piano);
			}
		}
	});
	return out;
};
