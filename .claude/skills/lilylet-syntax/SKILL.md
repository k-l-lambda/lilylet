---
name: lilylet-syntax
description: Read, write, and debug Lilylet (.lyl) scores, including relative pitch, multi-part layout, markings, and MIDI playback.
metadata:
  tags: lilylet, lyl, music, notation, syntax, midi
---

## File layout

Write an optional header, then the music **one measure at a time**, not one part at a time.
This is a flute and a two-staff piano playing two measures together:

```lyl
[title "Duet"]
[composer "A. Composer"]
[staves "fl,{pr-pl}"]
[instrument-fl "Flute" "Fl."]
[instrument-pr-pl "Piano" "Pno."]

\key c \major \time 4/4 \tempo 4=96 \clef treble c'4\p d e f \\\
\staff "1" \clef treble <c e g>2\mp <d f a> \\
\staff "2" \clef bass c,2 d | % 1

g'2\< e4 f\!\mf \\\
\staff "1" <e g c>2 <f a c> \\
\staff "2" e,2 f | % 2
```

- `|` separates measures. `%` starts a comment to end of line. End the last line of each
  measure with `| % 1`, `| % 2`, etc. (`%1` also occurs). The number is not parsed.
- `\\\` (three literal backslashes) separates simultaneous **parts** in a measure.
  Keep their order stable; give silent parts rests rather than dropping their slots.
- `\\` (two) separates simultaneous **voices** within a part, even on the same staff.
  Each starts at beat one. Fill each voice to the meter; use `s` for silent alignment.
- Start each grand-staff voice with `\staff "1"` or `\staff "2"` (1-based **within the
  part**, default 1). These are numbers, not header IDs. Use the same number for polyphony.
- For cross-staff notes, change staff **inside** the voice: `\staff "1" c8[ \staff "2" g \staff "1" e' d]`.
  The timeline and relative pitch continue. No voice separator is needed for the switch.

## Headers and instruments

- Use `[field "value"]`, not assignments. Text fields: `title`, `subtitle`, `composer`,
  `arranger`, `lyricist`, `opus`, `genre`, `instrument`. Escape quotes as `\"` and newlines as `\n`.
- `[staves "fl,{pr-pl}"]` lists **staves**, top to bottom, not voices. `{}` braces a grand
  staff, `<>` brackets, `[]` gives a square bracket. Between staves `,` leaves barlines
  separate, `-` joins them, `.` joins with a dashed line. `"{-}"` is an anonymous pair.
- `[instrument-<key> "Name" "Short"]`: replace `<key>` with a staff ID or a group's
  first-last IDs (`fl`, `pr-pl`, or `1-2` for the anonymous pair). Short name is optional.
- The full name selects a zero-based GM program via `source/lilylet/gmInstruments.ts`:
  Piano 0, Violin 40, Flute 73. It handles aliases, plurals and numbers like `Violin II`.
  Unknown names leave the player default. Use keyed headers, not just `[instrument "..."]`.
- `[auto-beam "auto"]` also accepts `"on"` or `"off"`. `[measures "1..4, 1..4"]` specifies
  performance order by written bar index, independent of `%` comments and drawn barlines.

## Pitch and rhythm

- Use `c d e f g a b`. Each voice starts relative to **middle C (C4)**, regardless of clef.
  Choose the nearest letter to the **previous pitch** (at most a diatonic fourth away),
  then shift up one octave per `'` or down one per `,`. These are **not absolute** octaves.
  From C4, `c g` gives C4 G3, `c g'` gives C4 G4; `c c' c'` gives C4 C5 C6.
- A **newline resets** the pitch reference to C4; `|` alone does not. On the same line
  each part/voice index retains its reference across bars. Recheck octaves after reflowing.
- Spell the sounding accidental every time: `cs` sharp, `df` flat, `fss` double sharp,
  `bff` double flat. Use `s`/`f`, **not** LilyPond `is`/`es`. In `\key g \major`, `f` is
  F natural and `fs` is F sharp. `fs'!4` forces a courtesy accidental.
- `<c e g>4` is one chord. Resolve members successively, but the **first** member is
  the reference for the next event. Put the shared duration and markings after `>`.
- Durations: `1` whole, `2` half, `4` quarter, `8` eighth, `16` sixteenth; dots as in
  LilyPond (`4.`, `8..`). Omission repeats the last duration, dots included (initially `4`).
  Duration can carry across separators and newlines; write it explicitly at each voice start.
- `r4` rest, `s4` invisible spacer, `R1` full-bar rest in 4/4, `R1*3` multi-bar rest.
  `b'4\rest` positions a rest by pitch and updates the pitch reference.
- Tie `c4~ c`, slur `c4( d e f)`, beam `c8[ d e f]`. Attach opening marks **after** the first note.
- `\tuplet n/d { ... }` fits n in the time of d. `\tuplet 3/2 { c8 d e }` takes one
  quarter; `\times 2/3 { c8 d e }` uses the reciprocal notation for the same timing.
- `\grace { d16 e } f4` adds no metrical time. Restate the main note's duration.
- `\repeat tremolo 4 { c16 e16 }` repeats the pair four times (half note total).
  `\repeat tremolo 4 c16` or `c4:16` gives a quarter of single-note tremolo.

## Context and display

- `\key df \major`, `\key a \minor`, `\time 6/8`, `\partial 8` (eighth-note pickup).
  Put `\numericTimeSignature` before `\time 4/4` or `\time 2/2` for digits instead of symbols;
  `\defaultTimeSignature` restores the default. Match every pickup voice to `\partial`.
- `\tempo "Andante" 4=80`, `\tempo 4.=60` or text alone. `\clef "treble"` and `\clef bass`
  both work. For percussion try `\clef percussion \staffLineCount #1` (positive odd counts only).
- `\ottava #1` / `\ottava #-1` start octave indications; cancel with `\ottava #0`.
  `\stemUp`, `\stemDown`, `\stemNeutral` control stem direction.
- `\xNote c4` crosses one note; `\xNotesOn ... \xNotesOff` temporarily uses cross heads.
  `\improvisationOn ... \improvisationOff` uses slash heads. Persistent styles follow the
  voice across bars; `\xNotesOff` restores the prior style, including slash heads.
- `\bar "||"` double, `\bar "|."` final, `\bar ".|:"` / `\bar ":|."` repeat signs.
  These style the barline; keep the structural `|`, e.g. `c1 \bar "|." |`.

## Markings, text and lyrics

- Append marks to notes: `c4\p`, `d\mf`, `e\f`, `f\ff`, `g\pp`, `a\sfz`. Hairpins:
  `c4\p\< d e f\!\f` crescendos; `g4\> f e d\!` diminishes. `\!` ends the hairpin.
- `^` places a mark above, `_` below. Use `^.` staccato, `^-` tenuto, `^>` accent,
  `^^` marcato, `^-!` staccatissimo, `^_` portato. **Not** `^!` (invalid) or `^~` (tie).
  Named forms include `\tenuto`, `\staccatissimo`, `\portato`.
- Ornaments and pauses: `\trill`, `\turn`, `\mordent`, `\prall`, `\arpeggio`, `\fermata`,
  `\shortfermata`, `\breathe`, `\caesura`. Start a slide with `c4\glissando g'`.
- Fingering: `c4-1 d-2`, `<c e g>4-1-3-5`. Pedal: `c2\sustainOn g\sustainOff`.
- `c4^\markup "dolce"` attaches text; `\markup "Intro"` can stand alone.
  `c4 \chords "Cmaj7"` labels the preceding note with a chord symbol, not sounding pitches.
- Append lanes **after this voice's music and before its separator** for each measure:
  `c4 d e f \addlyrics { Hel -- lo __ _ world }`. `--` hyphenates, `__` extends the
  preceding syllable, `_` skips a slot. Repeat `\addlyrics` for another verse.
- Figured bass: `c2 g \figures { <6 4>4 <5 3> s2 }`. Durations repeat independently;
  `s` skips time. Default is below; use `^\figures` for above.

## MIDI velocity

`source/lilylet/velocity.ts` applies levels by onset to the **whole part**, including
other voices and the other piano hand. Unmarked playback defaults to 90. Levels persist:
`ppp` 16, `pp` 33, `p` 49, `mp` 64, `mf` 80, `f` 96, `ff` 112, `fff` 126.
Hairpins interpolate linearly to a matching dynamic at the end or next onset. Without
one, the change stays within one step (16) of the last written level. `\sfz` boosts just
its note (at least 112 and at least +16); `\fp` attacks at 96 then sets 49. Accent adds
16, marcato 24; boosts take the maximum rather than stacking. Velocity is clamped to 1–127.

## References

- Grammar: `/home/camus/work/lilylet/source/lilylet/lilylet.jison`; event types:
  `/home/camus/work/lilylet/source/lilylet/types.ts`. See `parser.ts` beside them for pitch resolution.
- `/home/camus/work/lilylet/tests/assets/unit-cases/`: small `.lyl` files named by feature.
- Full scores under `/home/camus/work/quill/source/lilylet/`: `tymyd-time.lyl` and
  `allie-reminiscence.lyl` (ensembles), `clair-de-lune.lyl` (cross-staff voices),
  `chopin-op27-2.lyl` (fingering, slurs), `glimmering-corner.lyl` (piano pedal).
