# Foundry profiles

QuDeS ships one profile, QPDK, which only names the open QPDK rule set. Everything else a foundry fixes about a design (its standard chip, the chip stacks it offers and
the bump rules of a flip-chip stack) comes from a profile that you add. A design
names its foundry in the Design tab, next to Run DRC. "No foundry" is the default: any chip, any stack and no bump rules. The exported GDS is
on the design's own GDS grid, set in the Design tab and not by a foundry: one 1 nm unit by default (or the finer unit of
an imported file), or a two-step snap such as 5 nm then 1 nm.

A profile is one JSON file per foundry in the foundry folder, `user_data/foundries/<id>.json` in the app folder (or the
folder named by the `QUDES_FOUNDRIES` environment variable). The app reads the folder again whenever a file changes. A
file that cannot be read is listed with the reason, and the app goes on without it. `user_data` is not under version
control, so a profile you add stays on your computer.

[example.json](example.json) is a profile with made-up numbers. Copy it into the foundry folder and change it.
The built-in QPDK profile (`backend/builtin_foundries/qpdk.json`) names the built-in QPDK rule set ([../drc/examples/](../drc/examples/README.md)). A profile of the id `qpdk` in your foundry folder replaces it.

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | no | The foundry's id (starts with a lower-case letter, then letters, digits or `_`, up to 32 characters; not `none`). The file name without `.json` when not given. |
| `label` | no | The name shown in the Design tab. The id when not given. |
| `chip` | no | `{"size_x", "size_y"}` in mm: the chip of a new, empty design. Without it, the free 5 by 3 mm chip of no foundry. |
| `presets` | no | The stacks a design starts from: `single` (one chip) and `flip` (two chips, the bottom one first), each chip `{"size_x", "size_y", "thickness"}` in mm. Without presets the stack can have any number of chips. |
| `bump_rules` | no | `{"min_gap_um", "corner_zone_um"}`: the least space between two bumps (edge to edge) and the side of the square in each chip corner that no bump may reach into. 0 or missing: not checked. |
| `drc_ruleset` | no | The rule set Run DRC uses for this foundry: a deck's file name in the DRC vault or the built-in decks without `.json`, such as `acme3_1`. Without it, the rule set named like the foundry, else its newest versioned deck (the foundry's id followed by a digit or `_`, newest by number: `acme3_1` before `acme3` before `acme2_9`). A design made for such a versioned id keeps the foundry's profile. |

Design rule checks are separate. The DRC rule decks are the built-in QPDK deck and those in the DRC vault (see
[the rule language](../drc/rule-language.md)). The layer numbers of your bump, hardstop, air bridge and junction
components are set in those components' own files under `custom_components/`, so give them your foundry's layer map
there.
