# Market Share Picture Import

The aggregator's "Publish Glenn's Goods Items" and "Report Today's Crop Prices" dialogs support three data sources: manual input, reading from the game (OCR), and market share picture import. With the third option you share the "Today's Market" or "Glenn's Store" board as a picture on the official Star Friends Market page, then drop it onto the input area or paste it with Ctrl+V in the dialog; MaaPetit recognizes it on your machine and fills the form automatically — no browser script to install and no game client to open.

## Workflow

1. Log in and open the Star Friends Market page in your own browser (via the Starsea Archive entry).
2. Click Share on the "Today's Market" or "Glenn's Store" board and save the generated picture (a screenshot works too).
3. Back in MaaPetit, open the matching publish dialog and click "Read from Star Friends Market" to open the market page in your browser; then drag the share picture onto the input area or press Ctrl+V to paste it (this import is unavailable in the LAN web client).
4. The client runs on-device text recognition and structured parsing, filling item names or crop prices automatically; blank star code, nickname, and UID fields are completed for you. Review the result and publish through the existing flow.

Recognition works in two passes — "locate slots on the full picture, then re-recognize each slot region": the whole picture is OCR'd to find each slot, then every slot is cropped and re-recognized to recover small glyphs and wrapped line tails.

## Type Gate

"Today's Market" pictures can only be imported in the "Report Today's Crop Prices" dialog, and "Glenn's Store" pictures only in the "Publish Glenn's Goods Items" dialog. A mismatched picture triggers "Picture type does not match this dialog" and nothing is filled; an image matching neither template is rejected as "Not a Star Friends Market share picture".

## How It Works and Privacy Boundary

MaaPetit receives nothing but the picture pixels: recognition uses the client's built-in offline OCR engine running on this computer. The image is never uploaded, never saved, and never sent to any third party, so this feature adds zero new network recipients. The QR code in the picture is not decoded or visited — it is skipped as noise. Recognized item names, prices, and public in-game identity (nickname / UID / star code) go through exactly the same aggregator publish flow as manual input: review first, publish after, with unchanged authorization boundaries.

## Limits

- China-server only (the share pictures use the Chinese template); international servers are out of scope.
- PNG / JPEG supported, at most 16 MiB per picture, with a pixel-count guard.
- Crop prices cover only the 17 crops in the official price-range table; out-of-range prices and unknown crops are rejected without blocking the rest.
- At most 50 entries per category; extras are truncated with a hint. Item names longer than 15 characters are rejected.
- Each share picture carries a deadline; an expired picture shows "The share picture has expired" and its import is blocked — generate a fresh share picture.
- Recognition is not assumed 100% correct: item names run through the existing catalog check that flags invalid entries in red, and prices are rejected when out of range. The form review step is the final authority.

## Troubleshooting

- "Picture type does not match this dialog": Today's Market and Glenn's Store share pictures are not interchangeable — switch dialogs or use the right picture.
- "Not a Star Friends Market share picture": the image is not a full official share template (e.g. a partial crop or an unrelated screenshot). Share the board again and retry.
- "Recognition failed": the image is too large, too blurry, or malformed; retry with a sharper share picture.
- "No importable data recognized": make sure the picture shows the full item list or price rows, not just the header.
- A wrapped item name split into two fragments and joined imperfectly: simply complete it in the form — the name field has catalog checking and suggestions to help.
