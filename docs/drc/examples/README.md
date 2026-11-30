# The built-in DRC deck: QPDK

The app ships the design rules of QPDK, the open superconducting quantum process design kit of gdsfactory, as one
deck, [backend/drc_decks/qpdk.json](../../../backend/drc_decks/qpdk.json). It is public and stays a plain, readable
JSON file: it is never encrypted, never needs the DRC service and is not kept in the DRC vault. Run DRC lists and
checks it in-process on a fresh install, whatever state the service is in, and `qpdk` is the rule set a check uses when
none is chosen. It is written in the rule language ([../rule-language.md](../rule-language.md)) and shows how a real
process reads in it, so it is also the example to start from when you write a deck of your own.

A deck in the DRC vault with the same id replaces the built-in one, so a group that has its own QPDK numbers can
override it by putting `qpdk.json` in the vault. A vault deck of any other id is an additional rule set. The built-in
deck is the only one the repository carries; a foundry's own decks stay in the vault.

The rules are QPDK's [docs/design_rules.md](https://github.com/gdsfactory/quantum-rf-pdk/blob/ad1c9824c3/docs/design_rules.md)
at commit ad1c9824c3 (2026-11-18), with its layer numbers from `qpdk/layers.yaml`. QPDK says its numbers are what its
cells draw, not an independent process specification, so confirm them with your fab before a tapeout.

QPDK is a subtractive process on two chips. Each metal face has a blanket film, an etch mask that removes it and a
draw mask that adds metal back. The deck names the two things QPDK's rules measure on each face. `M1_FILM` is the
film that stays (`SUBSTRATE - M1_ETCH`), and widths and enclosures are measured on it. `M1_SLOT` is the etched slot
(`M1_ETCH - M1_DRAW`), and its width is the metal spacing. The same holds for M2 on the top chip, and for the
backsides MB and MB2.

## Layouts the app draws

The rule set `qpdk` has a `design_map` so the Design tab can check a layout it draws and the GDS it
exports. The Design tab writes metal as positive shapes, not as QPDK's film, etch mask and drawn-back metal, so this
deck names the metal it writes `M1_METAL` (1/0, the drawn shapes and the ground plane) and puts the chip rectangle on
`SUBSTRATE` (95/0). The film QPDK measures is then that metal, and the slot is the chip minus it, which is what QPDK's
width and spacing rules measure. A Qiskit Metal junction is a placeholder line, not a layout, so it is not written. On
a single-chip layout the junction, air-bridge, bump, via and second-chip rules find no shapes and are listed as
skipped.

A line narrower than 2 um on 1/0 breaks MET.W.1, and a slot narrower than 2 um between metal breaks MET.S.1. In a
Design-tab layout a CPW with a center conductor or a gap under 2 um does both.

## What the deck cannot say yet

Some of QPDK's rules cannot be written in the language yet, so the deck lists them as `manual()` rules, checked by
hand, or say what they do instead:

- QPDK skips the optical minimums within 2 um of e-beam layers (JJ_AREA, NbTiN and the gatemon layers). The language
  has no "near" region, so that geometry is reported by MET.W.1 and MET.S.1 here.
- JJ.O.1 measures the junction patch's overlap along the long axis of the intersection. The language has no such
  measure, so it is checked by hand.
- AB.O.1 (a landing pad touches its bridge) and ALN.E.1 (both alignment marks are present) need checks the language
  does not have yet, so they are checked by hand. RF.C.2 (a coupling corridor covers a real gap) is too.
- AB.E.1 measures the landing pad's enclosure by the film, without the metal drawn back inside etched windows, so a pad
  on such metal is reported.
- RF.C.1 is off. QPDK runs it only in its design profile, and it waives crosstalk inside COUPLING corridors, which the
  language cannot do.

backend/tests/unit/test_drc_example_decks.py checks that `qpdk.json` reads and reports exactly what a small layout made
to break it breaks, and that it passes a 2 um line and reports a 1 um line with 1 um slots.

## The foundry profile

The foundry profile QPDK (`backend/builtin_foundries/qpdk.json`) is built in too, next to "No foundry", and names the
rule set `qpdk` (`"drc_ruleset": "qpdk"`). QPDK's design rules give no standard chip size or stack, so a new design
keeps the app's free chip, and QPDK's layer numbers live in the deck. "No foundry" stays the default for a new design.

## License of the QPDK rules

The rules and layer numbers come from QPDK, which is distributed under the MIT License. The same notice is in
[backend/drc_decks/LICENSE-QPDK.txt](../../../backend/drc_decks/LICENSE-QPDK.txt), next to the deck.

> The MIT License (MIT)
>
> Copyright (c) 2024 gdsfactory
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
> permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of
> the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
> THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
> TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.
