# Features & Task Queue

MaaPetit organizes automation into independent tasks grouped inside preset tabs. You can run an entire tab from top to bottom, trigger a single row on demand, or schedule unattended daily runs.

## Save an island picture

In **Island Map Init / Rebuild**, set **Map Source** to **Image only · HD sweep** to drag the map, or **Image only · Flat grid** to enable the area load grid and pan with the movement keys. The game client, capture and visible content must each be exactly 16:9. For example, a 1600×900 game window can use a 1280×720 capture. Keep the game in the foreground until the task finishes.

Each successful scan creates a folder under `cache/islands/_stitches/` in the data directory. It contains `map.png` and a `manifest.json` recording the resolutions, alignment quality and image checksum. Both modes ignore import and cache paths and leave saved maps intact. Interrupted scans, unconfirmed zoom and unreliable overlaps produce no picture.

On the desktop, open **Local Album → Island panorama** and rescan. Double-click an image to preview it. Select `1:1` to inspect it at its original size and drag to pan. Batch export gives each PNG a unique name and leaves the manifest in its original folder.

Stitching excludes known UID regions. Flat grid also excludes the map tabs along the southern edge. Pixels that no other tile can supply are transparent in the PNG. The manifest records their count in `quality.transparent_pixels`. Check nicknames and labels before sharing. The layout and text on a map may still identify a player.

**Share stitching quality statistics** is off by default and also requires **Anonymous Usage & Performance Telemetry**. See the [privacy policy](../privacy-policy.md). Sharing an automation tab does not pass on this preference.

## Built-in Presets

Click `+` on the top bar to create a tab from a built-in preset:

| Preset Tab | Default Tasks Included | Typical Use |
| --- | --- | --- |
| **Daily Claims** | `Claim Mailbox`, `Event Center Check-In & Rewards`, `Claim Loomix Footprints`, `Claim Omnidex Rewards`, plus `Close Game` (unchecked by default) | One-click daily check-ins after the `06:00` server reset |
| **Pond Auto-Fishing** | `Pond Auto-Fishing` | Follow a [white line along the pond bank](pond-fishing.md) and cast at fish shadows |
| **Auto-Cooking** | `Auto-Cooking` | Cook common ingredients in batches at a stove |
| **Coastal Patrol Fishing** | `Coastal Patrol Auto-Fishing` | Hands-free shoreline patrol along home-planet or island beaches |
| **Auto Tree Chopping** | `Auto Tree Chopping`, plus `Pick Up Tree Drops` and `Close Game` (both unchecked by default) | Follow a [white-line route](tree-chopping.md) and chop trees at marked spots; with pickup checked, walk back for the drops afterwards |
| **Bazaar Bridge Fishing** | `Galactic Bazaar Bridge Auto-Fishing` | Four-corner H-route patrol on the Galactic Bazaar canal arch bridge |

Click `+` (**New Tab**) on the tab bar to create additional tabs for separate routines. Right-click any tab to rename, duplicate, reorder, or share it via **Export Config** and **Import Config** (clipboard text or `.txt` file).

## Running & Managing Tasks

Check the tasks you want in the active tab and click **Start Tasks** (default hotkey `F10`) to run them sequentially from top to bottom. Press **Stop Tasks** (`F11`) to stop cleanly after the current action step yields.

Each task row offers inline controls on the right and additional actions in its right-click context menu:

| Control / Menu Action | What It Does |
| --- | --- |
| **Expand / Collapse Options** (`>`) | Opens or hides configurable parameters for that task |
| **Run This Task Only** (single play icon) | Runs only this row immediately without altering checkboxes on other tasks |
| **Run From Here** (double-down chevron) | Starts at this row and executes all enabled tasks below it in order |
| **Run Once** (right-click menu) | Includes an unchecked task in the next run only, then clears it afterward |
| **Drag Handle** (left edge) | Reorders tasks within the queue |

## Loops and flow editing

For `A → (B, C) × 3 → D`, add A and create a loop from the task picker. Drag B and C into the indented area or add them from inside the loop. Type 3 for the total rounds, then put D outside the loop. The execution order is `A → B → C → B → C → B → C → D`. Starting from C runs `C → B → C → B → C → D`.

- **Edit a loop.** Type the total or use the plus and minus buttons. The total includes the first round. Each group permits up to 200 additional task entries. Drag the header to move the group. Ungrouping retains the tasks. Empty loops are temporary drafts. If a new round cannot retain a protected password or path, the web client cannot save the edit. Ungroup the tasks or edit on the host with the original account.
- **Undo and redo.** Use the arrows above the queue, `Ctrl+Z` to undo, and `Ctrl+Shift+Z` or `Ctrl+Y` to redo. The editor keeps up to 50 changes. Text fields keep native shortcuts. Changing the flow, controller or resource, starting a run or leaving the page clears the history.
- **Share a flow.** Export a TXT file from the queue toolbar. Importing it creates a new flow with the task order, loop groups and total rounds intact. Schedules are omitted. The sharing rules filter sensitive fields such as passwords and local paths. Review the parameters before running an imported flow.

## Auto-Recovery

By default, the task visits a friend. If the visitors tab stays active after the task clicks the friends tab, it retries the switch up to twice. Once the list loads, the task scrolls to the top, skips the close friends notice if present, and starts with the first friend. It verifies each selection before requesting a visit.

After an explicit rejection, it waits for the message to clear and moves to the next friend, scrolling as needed. Each recovery attempts up to 30 friends. Unconfirmed selections, uncertain scroll positions and visit timeouts stop the task without resending the request.

On macOS, save any images, files or rich text on the clipboard and copy plain text first. On Windows and macOS, enable **Use a Star Code for Auto-Recovery**, enter eight letters or digits including at least one letter, and keep the game in the foreground. Keep the region prefix on international servers (e.g. `USA-ABCD2345`). Windows types and verifies the code without using the clipboard. The task returns home after confirming arrival. Invalid codes, failed visits and timeouts stop the task without trying friends. This setting does not affect coastal patrol recovery.

Select **Add Task → Experimental Tasks → Auto-Recovery** and expand the task to configure a movement list. Click **Add step** to append a row. Drag the left handle to reorder steps, edit durations in place, or use the buttons to duplicate or remove a step. Each step can move forward, backward, left or right, or wait in place for 0.01 to 30 seconds with up to three decimal places. Enter 1–149 whole cells to calculate a read-only duration for straight movement from rest. Clear the cell count to edit seconds. Turn off Custom Actions After Returning Home to stay at the landing point while keeping the steps.

Once the main HUD is stable after returning home, the default route moves backward for 2 seconds, right for 0.7 seconds, backward for 2.5 seconds and right for 2 seconds. Camera angle and obstacles can affect the final position.

## Custom Actions

Choose **Add Task → Experimental Tasks → Custom Actions**. For your first test, turn off Resident Assist and keep the game in the foreground. Run one action on its own before putting it in a loop. Press `F11` to stop.

### Edit and share steps

Add a step and choose an action. Drag its left handle to reorder it or use the buttons on the right to move, duplicate or delete it. On narrow screens, select a task in the queue and switch to its configuration. The default sequence moves backward for 0.7 seconds, then right for 1 second. An empty sequence finishes immediately.

**Export steps** saves the current action list as JSON. **Import steps** checks the entire file before you append the steps or replace the current list. Invalid files leave the current steps intact. This example equips the rod, fishes ahead and returns to empty hands.

```json
[["switch_tool", "rod"], ["fish_forward", "0"], ["switch_tool", "hand"]]
```

### Movement, pickup and chairs

- For forward, backward, left and right, enter 1–149 whole cells. The read-only time estimates straight movement from rest. Clear the cell count to edit seconds. Movement and wait times range from 0.01 to 30 seconds with up to three decimal places. Obstacles and terrain changes can affect the result.
- Tap or hold pickup and the left mouse button. Holding the left button defaults to 2.5 seconds, roughly the time for three axe swings. Hits depend on positioning.
- Stand beside the chair with the sit prompt visible. Sitting and standing tap Interact (F by default). Turning left or right while seated taps the corresponding movement key (A or D by default). Each action waits two seconds. Arrange these steps in the order you need.

### Switch tools and fish ahead

Place the desired tool on the wheel. **Switch tool** taps the wheel shortcut (Tab by default), identifies the icon, moves the pointer to it and clicks. If the wheel does not appear after a tap, it tries holding the shortcut and releasing it over the icon. Both modes wait 0.5 seconds after selection. Choose empty hands, fishing rod, bug net, beach tongs, pickaxe, shovel, watering can or paint roller. An unconfirmed icon stops the task.

**Fish ahead** equips the rod automatically. Stand on the bank facing the water. The character stays in place and fishes within reach. The sequence advances after three consecutive scans with water in the forward casting area and no reachable target. Finding a target resets the count. If water appears only behind the character or at the top of the screen, move closer to the bank and face the water. The task stops if the camera adjustment fails, three consecutive scans cannot confirm water ahead, or fishing fails repeatedly. This action does not patrol or eat automatically.

### Turns and camera alignment

Regular turns use the saved camera sensitivity when available. For multiples of 90°, matching white markings or paving before and after the turn allow a correction that preserves the initial offset. Without a reference, the turn uses sensitivity alone and the log marks the angle as unverified.

White-line, paving and character alignment first move the mouse down by 2,500 pixels to raise the camera and show more ground. The camera stays at this overhead angle after alignment.

Choose Fast, Standard or Fine separately for each alignment. White stripes require three consecutive frames within ±0.10°, ±0.05° or ±0.03°, respectively. Paving tolerances are ±4°, ±2.5° or ±1°. Character alignment searches in steps of 4°, 2° or 1°. Actual accuracy depends on pose and clothing. Existing steps use Standard. If the camera overshoots repeatedly, reduce in-game sensitivity or choose Fast.

Choose **Align camera to paving** to turn horizontally to the nearest grid axis using straight edges of fan or square paving. Face roughly the intended direction and keep the edge visible. White-line alignment accepts a single horizontal or vertical white stripe on dark ground. Use a long stripe with both ends visible. Keep vertical stripes near the centerline to reduce perspective bias. A white T in any orientation also works. The bar aligns to the nearest horizontal or vertical axis. Straight stripes, T shapes and branched markings can appear together. Horizontal and vertical markings are compared relative to their nearest axes. Conflicting readings are logged and stop movement. If the center T is hidden, marks on either side of the same row can be used to estimate the center angle. Neither action requires a duration. Failure stops this movement.

Align camera with character compares the symmetry of the back across a small horizontal arc. Start within about 18° of a rear view, with the character still and unobstructed. This cannot distinguish front from back. Asymmetric outfits may cause an offset or stop the sequence.

### Buildings and neighbor rooms

Walk up to the door until the enter or leave prompt appears. The phone key (Esc by default) opens the phone. The task scrolls down the app list to find Home Decor, waits one second after opening it and checks portraits on the left for the first or a named neighbor. It verifies the name at the top left and only clicks the bottom-right Visit Neighbor button. If that button is missing it exits the app and stops. Movement stops if the target or scene change cannot be confirmed.

Position via Home Decor continues after the visit. It holds Backward (S by default) until the exit prompt appears, releases the key, rechecks the prompt and interacts (F by default). Once outdoors, the action waits 4 seconds, turns right about 180° and aligns to white markings or paving. Use markings parallel or perpendicular to the doorway. Keep the character and mouse still. The action stops if alignment cannot be verified. Only developer mode saves masked images of the latest turn in `debug/vision/` (`exit_turn_origin.png`, `exit_turn_landing.png` and `exit_turn_final.png`). The sequence stops if no exit is found within ten seconds or loading cannot be confirmed. Use the original room visit action to stay inside.

Keep the game window size and aspect ratio stable during a run. Tool and phone selections depend on their on-screen positions. Test icon and text recognition on their own when using an ultrawide screen, display scaling or HDR. Home Decor currently relies on Chinese UI text.

## Adding Tasks & Special Actions

Click **Add Task** on the bottom bar to append tasks from four feature groups (**Daily Claims**, **Game Control**, **Fishing, Cooking & Chopping**, and **Experimental Tasks**) or **Special Tasks**:

![Add Task panel](../../../images/add-task-en.png)

Built-in **Special Tasks** let you chain custom workflow steps between game tasks:

- **Countdown** and **Wait Until**: Pause for a fixed number of seconds, or wait until a target wall-clock time (within 24 hours) before running subsequent rows.
- **Custom Program** and **Kill Process**: Launch external scripts or helper tools (with optional `Wait for Exit`, `Skip if Running`, and `Launch via cmd`), or terminate a specified process or MaaPetit itself on completion.
- **System Notification** and **Webhook**: Post a desktop notification or fire an HTTP request mid-queue.
- **Power Action**: Trigger system `Sleep`, `Turn Off Screen`, `Mute` / `Unmute`, `Restart`, or `Shutdown` after an overnight run finishes.

## Auto Launch & Auto Close

Add these from **Add Task -> Game Control** and reorder them freely for unattended runs or mid-queue game restarts:

- **Launch Game** (`start_game`): Runs as a regular queue task in list order—place it at the top to launch before other tasks, or place it after **Close Game** to relaunch the client, reconnect to the new window, and continue remaining tasks. Leave **Official Launcher Path** empty to auto-detect `launcher.exe` (or browse to it manually). Handles launcher updates, game restarts, and main-screen entry within **Launch Timeout (seconds)** (`30` to `900`, default `900`). The timeout clock pauses automatically whenever the game window loses focus.
- **Close Game** (`close_game`): Place at the bottom of your queue or before **Launch Game** to restart mid-queue. **Close Method** defaults to `Graceful close, force kill on timeout (Recommended)` (or `Graceful close only`). Force-termination targets only the specific *Petit Planet* process ID attached to the current session and never kills unrelated windows by name.

## Schedules & Run Result Notifications

- **Scheduled Tasks**: Click **Schedule** on the bottom bar to add one or more policies by **Repeat Days** and **Start Time** (evaluated in your PC's local timezone). Keep MaaPetit open or enable **Settings → Startup & General -> Minimize to tray on close**. To run tasks automatically after Windows boots, configure **Launch at startup** and **Auto-execute on startup** under **Settings → Startup & General**.
- **Scheduled stop** — Choose **Add end time** below a start time. For example, a daily run starting at 00:00 can stop at 03:50. At the cutoff, that run stops its active body task and skips any remaining intermediate tasks; if **Close Game** is placed at the end of the queue, it still runs to close the game cleanly (and is not interrupted if already running), while the client stays open. Without a trailing **Close Game**, the game also stays open. Clicking **Stop** manually still aborts everything immediately, including **Close Game**. If the run finishes early, later manual or scheduled runs continue independently. Each start time has its own optional end time. An earlier end time falls on the next day, so select only Monday for Monday 23:00 to Tuesday 01:00. Start and end times must differ. The cutoff is fixed at launch. Editing, disabling or deleting the policy affects future runs. If the computer sleeps past the cutoff, the host requests a stop as soon as it wakes if that run is still active.
- Run reports, progress updates and subscriptions share the five targets in [Notifications](../notifications.md). Choose QQ, WeChat, ServerChan Max, a custom webhook or the Windows desktop. System notifications and Webhook GET actions in the task queue run independently at their queue positions.
- **[Auto tree chopping interval notifications](tree-chopping.md)** are off by default. Enable automatic notifications and configure a channel, then set the interval in each task’s advanced options (default 30 minutes). Use **Open task** beside the numbered entry in notification settings to edit tasks with the same name. Reports show elapsed time and the task’s cumulative progress independently of fishing statistics.


## Feature Guides

- [Daily Claims & Auto-Navigation](daily.md): Mailbox, Event Center, Loomix Footprints, Omnidex, Galactic Bazaar social claims, gift codes, and 3D beacon navigation.
- [Auto-Fishing](fishing.md): Coastal Patrol, Pond Auto-Fishing, and Bazaar Bridge fishing modes, golden-rim filters, radiant catch tracking, and safe auto-eat.
- [Pond Auto-Fishing](pond-fishing.md): Pondside white-line patrol track layout, closed-loop best practices, options, and troubleshooting.
- [Auto-Cooking](cooking.md): Batch stovetop cooking with configurable ingredient quality ranges and confirmation handling.
- [Auto Tree Chopping](tree-chopping.md): Chops trees along a white-line route; route layout and options.
- [Resident Assist (11 Items)](resident-assist.md): Lightweight helpers for manual exploration, global hotkeys, dialogue menu protection, and pickup filters.
- [Planning Workbenches](workbenches.md): Offline calculators and trackers for crops & N-P-K compost, flower hybridizing, and all 165 cooking recipes.
- [Market Share Picture Import](market-image-import.md): Drop or paste a Star Friends Market share picture into the publish dialog; on-device OCR fills the form and the image never leaves your machine.
