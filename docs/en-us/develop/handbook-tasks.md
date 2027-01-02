# Handbook Tasks

The tasks that start from the pages of the handbooks, the neighbors and the furniture each look at another place of the game, so each has a package of its own: `agent/album/`, `agent/backpack/`, `agent/crafting/` and `agent/neighbors/`, all built on the [Agent Layered Framework](layered-framework.md). Below is what Scan Backpack, Sync Album and furniture Auto-Craft put in each layer, and when a name or a result counts as certain.

## Scan Backpack

**Scan Backpack** uses the same layers and follows the [same constraints](layered-framework.md#constraints):

| Layer | What the backpack scan keeps in it |
| --- | --- |
| Assembly entry | `backpack/wiring/backpack_scan.py`: puts together the item lists of the six tabs and one L1 adapter |
| L4 | `backpack/l4/backpack_scan.py`: which tabs to scan, the format of the report, and keeping the pictures of the cells it selected for the next scan |
| L3 | `backpack/l3/backpack.py`: goes through one tab, settles the name, number, and stars of every cell, and goes back to select the ones it is not sure of |
| L2 | `backpack/l2/backpack.py`: what a cell says besides what the panel tells (quality, stars, the version for neighbors), and keeping pictures of the cells that could not be named |
| Beside the layers | `backpack/names.py` names the cells, with some of the shared ones below |
| Shared, in `agent/shared/` | The backpack panel, which also shows where 格连商店 buys from the player: `shared/l2/backpack_panel.py` opens the backpack and its tabs, turns the pages, and selects an item to read its card; `shared/backpack_grid.py` finds the cells on a picture and puts the pictures of one cell together. `shared/item_matching.py` goes by the icons, for furniture and clothing also by their order, `shared/seen_cells.py` finds cells that look like one selected before, and `shared/item_names.py` finds what was read in the item lists; `shared/item_cell.py` reads the number and the stars of a cell; `shared/item_pictures.py` takes the pictures to compare out of cells and icons; `shared/item_lists.py` reads the item lists (`living_items.json`, `bag_items.json`) and the icons; `shared/kept_pictures.py` reads and writes the pictures kept on this computer, those that Sync Album left included |

A name counts only when it is certain. When the icons and an earlier picture disagree, the cell is selected and its card decides. Items with the same icon (marked `shared` in `bag_items.json`) are never named by a picture. Each tab is only compared with the items it can show (`item_lists.TAB_OF_GROUP`), and a closer likeness is required while many of their icons are missing. With goods other than furniture and clothing, every small spot of the cell has to fit the icon. When a cell looks like several items, it is compared only where their icons differ. A name on a card that is not in the list is recorded as it was read, without an item `id`, when three enlargements read the same. When it differs from a listed name in one character, it counts as misread. For the number, everything at the lower right that has the shape and the colors of a digit is found first. Clear digits where the game draws them are the number, and a cell without any holds one item. In all other cases OCR looks twice and has to fit the digits that were found. When that is not certain either, the number is recorded as not read.

## Sync Album

**Sync Album** uses the same layers. It only looks, scrolls, and turns pages, and changes nothing in the game:

| Layer | What Sync Album keeps in it |
| --- | --- |
| Assembly entry | `album/wiring/album_scan.py`: registers the task and builds its one L1 adapter |
| L4 | `album/l4/album_scan.py`: which sections and tabs to read, what needs no reading, and the format of the report |
| L3 | `album/l3/album.py`: enters a section, opens a tab, reads its list from top to bottom, and checks it against the count in the title |
| L2 | `album/l2/album.py`: what one picture shows: which section is open, the counts in the title, what is collected and its name |
| Beside the layers | `album/catalog.py` supplies names by tab and `album/pictures.py` crops and encodes individual cells |

L2 reads the MAX badge and name from the same cell. L3 keeps each cell at the original name index. L4 selects previews by tab and bounds the report size. The client's `records/album` decides which marks may follow from remembered, manually confirmed and automatically matched names. Remembered corrections never establish that a tab is complete. A MAX cell can reuse a correction without review only if the destination account is confirmed and already had both marks for that species before sync. On removal, the client checks the original account and scan start again. The host enforces `unmark_before` and Radiant protection under the write lock.

There are two kinds of lists. Creatures, plants, and dishes come in groups, where something not collected shows only question marks or a grey icon, and its name is not read. Furniture and clothing are one grid, where something not collected has its name as well and a question mark at the lower right of its icon. A tab counts as read in full only when as many were read as the title says. When the numbers differ, the report says so, and the client does not conclude that the rest is not collected. Pictures of furniture and clothing are kept on this computer: the cells of the backpack show no names, and the backpack scan recognizes them by these pictures.

## Permanent footprints scan

`agent/footprints/` reads the permanent tab. L2 binds titles, counters, stamps, claim buttons and rewards on one frame. Clipped rows anchor the join. L3 uses `ListReader` and `Coverage` for both ends and adjacent pages. L4 uses `KeptReport`. Keys in `resource/data/footprints.json` are stable regardless of display order. Never reuse a key.

`maapetit-account/src/footprints.rs` merges stages independently of counters. A claim button does not imply an exact counter. Partial scans preserve earlier cards. `records/footprints/` ranks current readings only and lists claimable rewards separately.

## Auto-Craft

Furniture **Auto-Craft** uses the same layers, too:

| Layer | What furniture crafting keeps in it |
| --- | --- |
| Assembly entry | `crafting/wiring/craft_queue.py`: puts together the lists of furniture and materials and one L1 adapter |
| L4 | `crafting/l4/craft_queue.py`: works the queue from the top, decides when to skip and when to stop, and sets the format of the report |
| L3 | `crafting/l3/crafting.py`: finds a piece in the list and remembers which row every name it saw is in and which cards were marked as crafted before or in the backpack; makes a piece once and checks the result |
| L2 | `crafting/l2/crafting.py`: reads the text of a whole page once and tells the list, the detail, and the result apart; tells the check (crafted before) and the small bag (in the backpack) on a card by their shapes, where a mark not seen means nothing; single actions such as opening a card, setting the count with minus and plus, confirming, and scrolling |

Confirming uses up materials. The button is therefore pressed only when two looks in a row show the detail of this very piece with the same count, and the count is no more than the one to make. Only `quantity` in L2 says what the count is: the number on the quantity bar, or one when the materials are enough for only one piece and the detail has no bar. When the page is not recognized, or is no longer the detail of this piece, not seeing a bar means nothing, and the run stops without pressing. When the count cannot be set that high, as many are made as it allows. The button is never pressed again afterwards, whatever happens. Without a result page that names the same piece and the same count, the outcome is recorded as unclear and the run stops.

Each confirmed batch reports its furniture ID, quantity and time interval. Each material includes its name, cost per piece and the pre-batch total from two matching detail reads. The agent tells the host of each confirmed batch (`DoneReport.did`), which settles it at once, or when the task ends if no UID has been read. The host verifies products and recipes in `backpack/craft.rs`. The shared inventory library’s `Changes::apply` settles new batches. Materials, products and progress are saved together per account, even on stop. For a single balance the library subtracts the batch cost from the observed total. Later edits and rescans prevail. A later gift invalidates the reading but the cost still applies once. Starred ingredients are charged only when the level is unambiguous. The client derives the remaining need from stock and preserves targets.
