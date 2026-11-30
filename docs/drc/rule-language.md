# The DRC rule language

A DRC deck says which layers a foundry has and which rules a layout must meet. In this format, each rule is one short
sentence, such as `space(IND, MET) >= 5`. Each sentence stands for one of the checks the app runs. People can write a
deck by hand, and programs can write one as plain strings. The companion file [template-deck.json](template-deck.json)
has a few rules of the common kinds, lists how every check is written, and is the starting point for a new deck.

All numbers in this document and in the template are examples. None of them is a foundry value. For a deck written
from a real process's public rules, see [examples/](examples/README.md): the app ships gdsfactory's QPDK as its
built-in rule set (`backend/drc_decks/`).

## The parts of a deck

A deck is a JSON file. `version` is 2 for a deck in this language. `name` is the deck's name, as the pages show it.
`checks` lists how every check is written. The app writes it each time the deck is opened in Edit rules, so it always
matches the installed version, and editing it changes nothing. `layers` names each layer once. `rules` holds the rules,
keyed by their rule codes. `classes` optionally says which parts of a rule code give a rule class (see Rules). A deck
with air-bridge rules also has `span_bins`, and a deck that checks Design-tab layouts has `design_map`. `library` is
optional and holds what the GDS 4 Fab page shows besides the layers: a `summary`, numbered `notes` that layers refer to,
the `purposes` (GDS datatypes) with `purposes_note`, and the `chip_corner` for the corner cut-out tool.

```json
{
  "name": "Example foundry",
  "layers": {
    "M1_DRAW": {"gds": "1/0 + 1/4", "description": "First base metal", "color": "#FFFF00", "group": "base_metal", "tier": "Chip"},
    "M2_DRAW": {"gds": "2/0 + 2/4", "description": "Second base metal", "color": "#D2B48C", "group": "base_metal", "tier": "Chip"},
    "MET": "M1_DRAW + M2_DRAW"
  },
  "rules": {
    "MET.W.1": "width(M1_DRAW) >= 2",
    "MET.S.1": {"check": "space(MET) >= 3", "note": "Base metal minimum spacing"}
  }
}
```

## Layers

Each layer is defined in exactly one place, the `layers` table, which both the checks and the GDS 4 Fab page read.
An entry is one of two things. A real layer of the foundry is an object. Its `gds` gives its GDS layers, and its other
fields are what the GDS 4 Fab layer table shows. These are `description`, `color`, `group` (`base_metal`,
`fabricated` or `auxiliary`, which decides the purposes the page offers), `tier` (the heading it is listed under),
`notes` (numbers of `library.notes`) and `waiver` (true when using the layer needs the foundry's waiver). A
combination of layers is just an expression, such as `"MET": "M1_DRAW + M2_DRAW"`, and the page does not list it.

An expression is built from GDS keys such as `1/0` and from names. The `+` sign joins layers into one (their shapes
taken together), and `-` takes one layer away from another (the parts of the first that the second does not cover).
An expression may use names defined anywhere in the table, as long as no name refers back to itself.

```json
"layers": {
  "M1_DRAW": {"gds": "1/0 + 1/4", "description": "First base metal", "color": "#FFFF00", "group": "base_metal", "tier": "Chip"},
  "M2_DRAW": {"gds": "2/0 + 2/4", "description": "Second base metal", "color": "#D2B48C", "group": "base_metal", "tier": "Chip"},
  "JJ_AREA": {"gds": "20/0", "description": "Junction metal", "color": "#FFC0CB", "group": "fabricated", "tier": "Chip"},
  "JJ_DEVICE": {"gds": "12/0", "description": "Polygon around each device", "color": "#FF69B4", "group": "auxiliary", "tier": "Chip"},
  "MET": "M1_DRAW + M2_DRAW",
  "JJ_ROUTE": "JJ_AREA - JJ_DEVICE"
}
```

On the GDS 4 Fab page a layer is listed under its first GDS key, so M1_DRAW appears as layer 1, and its purpose (drawing,
fill or pad) is picked there.

A rule may also use an expression directly, as in `width(JJ_AREA - JJ_DEVICE) <= 5`, and a GDS key without a name, as in
`rectangle(1/7)`. A name is letters, digits and underscores, starting with a letter. Only one `-` is allowed in an
expression, with any number of `+` on either side of it, which is what the checker supports.

## Rules

The key of a rule is its code, such as `MET.W.1`. Codes must be unique, which a JSON object enforces by itself. The
code also gives the rule its class. The deck's `classes` table names the code parts that mark a class, each with a
class letter, a name and a severity:

```json
"classes": {
  "DFM": {"letter": "D", "name": "recommendation", "severity": "warning"},
  "REV": {"letter": "R", "name": "reviewed by the process owner", "severity": "warning"}
}
```

A code with such a part has that class (`MET.W.2.DFM` is class D, and a code with two such parts has both, as `D,R`).
Any other dotted code is a requirement, class M (mandatory), and is an error. A deck without a `classes` table knows only the
`.DFM` part, a recommendation that is a warning.

A rule is either the check sentence alone or an object with the sentence in `check` and any of these fields.
`note` says in words what the rule means. `class` and `severity` override what the code gives (`"class": null` for no
class). `if_absent` set to `"skip"` skips the rule while one of its layers has no shapes, instead of reporting it.
`requires` names a layer that must have shapes for the rule to run at all. `exclude` is an exception: the area of the
layers it names does not count for the rule (see below). `enabled` set to `false` keeps the rule in the deck but does
not run it. `pending` set to `true` marks a rule that is not ready: it is listed in the results but not checked, even if
its number is entered. A rule without its number is pending by itself, and the app writes `pending` for the rules it
holds back, such as a weighted-area rule with a divisor of 0 or a bridge rule whose `span_bins` are still to come.

```json
"rules": {
  "MET.W.1": "width(M1_DRAW) >= 2",
  "MET.EDGE.1": {"check": "enclosure(MET, Edge) >= 0", "if_absent": "skip", "note": "Metal stays on the chip"},
  "SPC.JJ.S.1": {"check": "space(IND, JJ_AREA) >= 10", "severity": "warning"}
}
```

### Exceptions: `exclude` and `requires`

Some rules leave certain features out. A rule that keeps metal away from spacer posts, for example, may not count
alignment marks drawn in the same metal, and only means something on a chip that has spacers. Such a rule is written
with the check as usual, plus `exclude` for what does not count and `requires` for what must be there:

```json
"layers": {"M1_DRAW": {"gds": "1/0 + 1/4", "group": "base_metal", "tier": "Chip"}, "M1_MARK": "1/9", "IND": "30/0", ...},
"rules": {
  "SPC.S.2": {"check": "space(M1_DRAW, IND) >= 20", "exclude": "M1_MARK", "requires": "IND",
              "note": "Metal stays 20 um from the spacers; alignment marks do not count"}
}
```

`exclude` takes layers joined with `+` (names, GDS keys, or `opposite(...)` in a tiered deck) and takes their area
out of the rule's checked layer (its first) before the check. The rule's other layer is not touched. It works by area,
not by whole shapes, because a layer's shapes are merged: a mark and a line that touches it are one polygon, and
leaving the whole polygon out would hide the line too. So only the part under the marking is left out, and the rest of
the line is checked. The same thing can be written as an expression, `space(M1_DRAW - M1_MARK, IND)`, but `exclude`
keeps the check sentence as the foundry words it, and leaves an expression's one `-` free.

`requires` skips the whole rule, with "only checked when there are shapes on ..." in the results, when the layer has
no shapes.

The Design tab's check marks wirebond pads itself when the deck's `design_map` says how to find them, as in
`"pad_marking": {"square_um": 80, "reach_um": 600}`, and the deck's `library.purposes` has a purpose named `Pad`. Over
the part of a component's metal where a square of `square_um` fits, within `reach_um` of its chip's edge and facing it
(nothing but ground between), it writes a shape on that layer's pad purpose, and the metal stays on its drawing
purpose. Without `pad_marking` no pads are marked. A line along
the edge, a big pad in the middle of the chip and a component with a Josephson junction are not pads. A `design_map`
layer entry can name the pad layer itself, as in `"layers": {"1": {"shapes": "1/0", "pads": "1/7"}}`. The result says
how many pads were marked (`pads_marked`). In GDS 4 Fab, draw the pad purpose over your bondpads yourself.

A number that is not known yet is written as `?`, as in `space(IND, MET) >= ?`. The rule is listed in the results
but not checked until the number is filled in.

A 0 where only a number above 0 means anything is read the same way, so a deck whose numbers are entered later (after
it is encrypted, say) can be written with 0 in their place. `width(IND) >= 0`, `size(IND) == 0 x 0`,
`vertices(BUMP) between 0 and 0` and `enclosure(IND, IND_KO) == 0` are all listed and not checked, and so are
the bridge rules of a deck whose `span_bins` are all 0. An enclosure of at least 0 is a real rule, though:
`enclosure(MET, Edge) >= 0` means MET lies inside Edge, and it is checked. A negative number is still an error.

## How a check reads

A check names what is measured, on which layers, and how the result is compared. A comparison is one of `>=` (at
least), `<=` (at most) and `==` (exactly), followed by a number in micrometers, or square micrometers for an area.
Numbers that set up a check rather than being compared with something, such as a grid step or a corner box, are
written inside the parentheses. A check that only passes or fails has no comparison at all.

When a check takes two layers, the first is the one being checked and the second is the one it is checked against.
For example, `enclosure(IND, IND_KO)` checks that IND lies inside IND_KO.

### Sizes of shapes

| Check | Compares | Ops |
|---|---|---|
| `width(L) >= 2` | the width of the shapes of L everywhere; `==` means exactly this wide everywhere | `>=` `<=` `==` |
| `width(L, waive(D, 2)) >= 2` | the same, leaving out what lies within 2 um of a junction of the device layer D (the distance is the deck's) | `>=` `<=` `==` |
| `length(L) >= 30` | the longer side of each shape's bounding box | `>=` `<=` `==` |
| `area(L) >= 4` | the area of each shape of one layer (um2) | `>=` `<=` `==` |
| `hole_area(L) >= 1` | the area of each hole that L encloses (um2) | `>=` `<=` `==` |
| `x_width(L) == 0.25` | the extent along x of each shape (its bounding box), such as a Dolan junction gap | `>=` `<=` `==` |
| `size(L) == 20 x 10` | each shape as a rectangle of exactly 20 by 10, either way round; with `>=` or `<=` the sides of its bounding box, the shorter against the smaller number | `==` `>=` `<=` |
| `diameter(L) == 15` | each shape as a circle (or a polygon approximating one): the distance between its two farthest corners | `==` `>=` `<=` |
| `vertices(L) between 16 and 32` | the number of corners of each shape; also `vertices(L) == 4`, `>=` and `<=` | `between` `>=` `<=` `==` |
| `angle(L) >= 90` | every corner measured inside the material; 90 means no acute angles | `>=` |

### Distances

| Check | Compares | Ops |
|---|---|---|
| `space(L) >= 3` | the distance between shapes of L, and across a notch in one shape ("space and notch") | `>=` |
| `space(L, no_notch) >= 3` | the distance between shapes of L only (an air bridge's two feet face each other across its crossover, which is no space) | `>=` |
| `space(L, waive(D, 2)) >= 3` | space and notch, leaving out what lies within 2 um of a junction of the device layer D | `>=` |
| `space(A, B) >= 5` | the distance from shapes of A to shapes of B | `>=` |
| `space_unconnected(A, B) >= 5` | the distance from each shape of A to the shapes of B it does not touch or overlap (touching counts as connected) | `>=` |
| `boundary_clearance(A, B) >= 10` | how close shapes of A come to the boundary of B, inside or outside it | `>=` |

### Enclosure and overlap

| Check | Compares | Ops |
|---|---|---|
| `enclosure(A, B) >= 1` | how far B extends beyond A all around (0: A just inside B); with `==`, A grown by the number must be covered by B and no whole side of B may lie further out, while other shapes joined to B beyond the margin are allowed (a bridge's crossover between its two feet) | `>=` `==` |
| `enclosure(A, B, interacting) >= 0` | the same, for only the shapes of A that touch or overlap B | `>=` `==` |
| `overlap_width(A, B) >= 2` | the width of the overlap of A and B | `>=` |
| `overlap_area(A, B) >= 4` | the area of each overlap of A and B (um2) | `>=` `<=` `==` |
| `overlap_length(A, B) == 2.5` | each overlap's bounding box: one of its sides must be this long | `==` |
| `overlap_depth(A, B) >= 1` | how far each shape of A that overlaps B reaches into B from its edge | `>=` |
| `weighted_area(A / 2 + B / 3) <= 10` | the whole cell's area of A divided by its weight plus its area of B divided by its weight (um2), a limit that counts two layers differently | `<=` |
| `total_area(L) <= 5000` | the whole cell's area of L (um2), such as a density limit on how much of a layer is drawn | `<=` `>=` |
| `overlap_vertices(A, B) >= 4` | the number of corners of each overlap of A and B | `>=` `<=` `==` |

### Pass or fail

| Check | Passes when |
|---|---|
| `rectangle(L)` | every shape is a rectangle with its edges along x and y |
| `rectangle(L, rotated)` | every shape is a rectangle at any angle (four corners, opposite sides and the diagonals equal) |
| `centered(L)` | the bounding box of L is centered on the origin |
| `no_overlap(A, B)` | A and B do not overlap anywhere |
| `not_inside(A, B)` | no shape of A lies completely inside B |
| `grid(L, 0.001)` | every corner of L lies on a 0.001 um (1 nm) grid |
| `corner_keepout(Edge, MET, 300 x 150, lower-right)` | no shape of MET lies in the 300 by 150 um lower-right corner of Edge's bounding box; the corner is `upper-left`, `upper-right`, `lower-left`, `lower-right` or `all`, and `all` when left out |
| `reaches(A, B, 300)` | every shape of A touches or overlaps B shrunk by 300 um |
| `empty(L)` | nothing is drawn on L, such as a layer reserved for something else |
| `manual()` | never run: a rule the DRC cannot judge (a symmetry, a version line, a step in another tool), listed in the results with its note as checked by hand |

### Junctions and air bridges

These checks first recognize a structure and then measure one of its parts, so the measure follows the check after a
dot. A measure without a comparison passes or fails on its own.

| Check | Measures |
|---|---|
| `dolan_finger(JJ_DEVICE, JJ_AREA).finger_width >= 0.1` | a finger-style Dolan junction, with the finger on either side of the gap: `orientation` (fails only where the finger and the base cannot be told apart) and `recognized` (pass or fail; `recognized` fails where the device polygon is not exactly on the finger and taper, so the device off the junction metal is more than the gap), `base_extension`, `taper_extension`, `finger_width`, `finger_length`, `total_length` |
| `dolan_array(JJ_DEVICE, JJ_AREA).window_width >= 0.2` | an array-style Dolan junction: `aligned` (pass or fail), `window_width`, `window_length` |
| `bridge(AB_DRAW, AB_VIA).landing_length[2] == 20` | an air bridge on the bridge layer AB_DRAW, landing on the metal below where the landing layer AB_VIA marks it, drawn as two rectangular feet joined by a narrower crossover: `symmetric`, `rectangular`, `structure` and `landing_valid` (pass or fail), `short_edges` (`== 2`: exactly four boundary edges that long), `pitch` (center to center, to the nearest parallel bridge; a bridge with no parallel one is not measured), `crossover_width`, `landing_width_extra`, `landing_length`; `[n]` picks the crossover length bin n of `span_bins` for `crossover_width` and `landing_length` |

All three take `>=`, `<=` and `==`.

### How distances are measured

Widths, spaces and enclosures are measured between edges of the merged shapes of a layer, along any direction. Shapes
drawn only along x and y are measured exactly. Curved and rotated outlines only approximate what is meant: a circle
drawn as a polygon of n corners has flats that lie inside the circle by R(1 - cos(pi/n)), and every corner is snapped to
the manufacturing grid. So a distance measured on an edge of a shape that has angled edges, and short of the limit by
less than one grid step, passes. The grid step is the coarsest grid the design is written on: 1 nm, unless the design's
GDS grid (set in the Design tab) says otherwise: a finer single unit, or the coarse step of a two-step snap. The same step is the rounding allowed for a rotated shape in an
exact enclosure and for the bridge pitch.

`waive(D, d)` writes a zone around each junction where a rule is waived. Around each shape of D (the device polygon of a
finger junction, or a gap of an array junction), the zone reaches d um beyond the shape's ends and d um above and below
its end on the gap side (the finger, or the gap's own height). A width or space violation that lies wholly inside a zone
is left out. The distance d is part of the rule, so it is the deck's value; written as a rule object instead of a
sentence, the fields are `"waive"` (the layer) and `"waive_um"` (the distance).

## Submission

A deck may also check the cell structure of a GDS file rather than the geometry on a layer. It states these optional
checks in `submission`, and they run on the cell that GDS 4 Fab checks and on a GDS checked by the DRC service. Every
part is optional, and its code and name pattern are the deck's:

```json
"submission": {
  "top_level": {"code": "SUB.TOP", "note": "No shapes beside the placed cells"},
  "chip_name": {"code": "SUB.CHIP", "pattern": "^CHIP[0-9]+$"},
  "cell_name": {"code": "SUB.CELL", "pattern": "^[A-Za-z][A-Za-z0-9_]*$"}
}
```

A checked cell that places other cells is the submission's top. Every shape drawn directly in it is reported under
`top_level`, and each cell it places is a chip whose name must match `chip_name`. A checked cell that places no other
cell is a single chip, so only its own name is checked against `chip_name`. Every cell from the checked one down must
match `cell_name`. Each part may also set `severity` and `class`, like a rule. The results join the rule list.

A deck with a `submission` section also changes how the top is checked: each chip is checked on its own. The layer rules
run on each chip that the top places, in the chip's own frame, so the chip edge is centered at 0,0 there, junctions keep
the orientation they are drawn with, and one chip's shapes are never measured against another's. Rules that read layers
of both tiers (`opposite()`, or a layer of each tier by its full name) need the two chips of a flip-chip stack together,
so they run on each group of placed chips that overlap, in the top's frame. A chip with no partner is a group of its
own. Shapes drawn in the top itself are left to `top_level`. Markers are shown where each chip is placed. Without a
`submission` section, a cell is checked as one piece with everything below it.

## Tiers

The two chips of a flip-chip stack often use layers that are the same apart from a prefix (TM1 and BM1, TEdge and
BEdge), and most rules are written once for both. A deck says so with `tiers`, each tier's prefix and the prefix
of the tier opposite it:

```json
"tiers": {"T": "B", "B": "T"},
"layers": {
  "TM1": {"gds": "1/0 + 1/4", "tier": "Top Tier"},
  "BM1": {"gds": "51/0 + 51/4", "tier": "Bottom Tier"},
  "MET": "M1_DRAW + M2_DRAW"
},
"rules": {
  "EDGE.1": "rectangle(Edge)",
  "SPC.JJ.S.2": "space(IND, opposite(JJ_AREA)) >= 10",
  "AB.TB.S.1": "space(TAB, BAB) >= 10"
}
```

In a rule, a layer named without its tier (`Edge`, `IND`) is each tier's own layer, and `opposite(JJ_AREA)` is the layer
of the tier opposite. A combination such as `MET` is read on each tier the same way, so it is TM1 + TM2 on the top tier.
Such a rule is checked once per tier, and its code is led by the tier's prefix: `EDGE.1` becomes `TEDGE.1` and
`BEDGE.1`. A rule whose layers read the same on every tier, because it names them with their prefixes as `AB.TB.S.1`
does, is checked once under its own code. A name only one tier has (`IND_KO` when only TIND_KO is a layer) gives
that tier's rule alone, and a name no tier has is an error. The class comes from the code as written, so `BMET.W.1.DFM`
is still class D (with `DFM` among the deck's classes). A rule that reads layers of both tiers is marked `stack` when
the deck is read, which is what the chip-by-chip check above uses.

A Design-tab stack is checked one chip at a time: Run DRC checks the chip shown, alone and centered on its own outline.
The `design_map` is written for a single chip. Where a deck puts the chip under a flipped chip on the other tier of
its layers, the `design_map` says `"under_flip_chip": "opposite_tier"`, and that chip is then written on the opposite
tier's layers: each layer of the map moves to the layer of the same name on the other tier (TM1 to BM1, TEdge to
BEdge), which the deck's `tiers` already define. Without it every chip is written on the map's own layers. Rules
between the two tiers need both chips together, so they are checked in GDS 4 Fab on the submission, not here.

## What a deck checker says

`python -m backend.services.drc_deck check deck.json` reads a deck without running it on a layout. A problem is
reported with its rule code, for example `Rule SPC.MET.S.1: unknown layer METL`, and the command exits with 1.
Otherwise it prints each rule in plain words, such as "MET.W.1: shapes of M1_DRAW [1/0, 1/4] at least 2 um wide everywhere
(error, class M)", so whoever wrote the deck can see that each rule means what they intended. `python -m
backend.services.drc_deck convert old.json` writes a deck in the list format (version 1) in this language.

## Writing a deck from a program

Because a rule is a string, any language can write one, for example `f"width({layer}) >= {value}"` in Python. Python
also gets a helper that builds the sentences and cannot produce a malformed one:

```python
from backend.services.drc_deck import Deck, width, space, size, rectangle

deck = Deck('Example foundry')
deck.layer('M1_DRAW', '1/0 + 1/4', description='First base metal', color='#FFFF00', group='base_metal', tier='Chip')
deck.layer('M2_DRAW', '2/0 + 2/4', description='Second base metal', color='#D2B48C', group='base_metal', tier='Chip')
deck.layer('MET', 'M1_DRAW + M2_DRAW')
deck.layer('IND', '30/0', description='Indium bumps', group='fabricated', tier='Chip')
deck.rule('MET.W.1', width('M1_DRAW') >= 2, note='First metal minimum width')
deck.rule('MET.S.1', space('MET') >= 3)
deck.rule('SPC.WL.1', size('IND') == (20, 10))
deck.rule('SPC.1', rectangle('IND'))
deck.write('example.json')
```

Each rule is read back as it is added, so a mistake such as an unknown layer fails on that line. Every check has a
builder of the same name. A check that compares takes `>=`, `<=` or `==` (or `.between(a, b)` for vertices), and the
junction and bridge builders take the measure as an argument, as in `dolan_finger('DEV', 'JJ_AREA', 'finger_width') >= 0.1`.
