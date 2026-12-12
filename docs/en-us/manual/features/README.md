# Features & Task Queue

MaaPetit organizes automation into independent tasks grouped inside preset tabs. You can run an entire tab from top to bottom, trigger a single row on demand, or schedule unattended daily runs.

## Built-in Presets

New installations open with four preset tabs on the top bar:

| Preset Tab | Default Tasks Included | Typical Use |
| --- | --- | --- |
| **Daily Claims** | `Claim Mailbox`, `Event Center Check-In & Rewards`, `Claim Loomi Footprints`, `Claim Encyclopedia`, plus `Close Game` (unchecked by default) | One-click daily check-ins after the `06:00` server reset |
| **Spot Auto-Fishing** | `Spot Auto-Fishing` | Fixed-spot fishing at freshwater rivers, ponds, or Galactic Bazaar pools |
| **Coastal Patrol Fishing** | `Coastal Patrol Auto-Fishing` | Hands-free shoreline patrol along home-planet or island beaches |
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

## Adding Tasks & Special Actions

Click **Add Task** on the bottom bar to append tasks from three feature groups (**Daily Claims**, **Game Control**, and **Fishing & Cooking**), **Pre-tasks**, or **Special Tasks**:

![Add Task panel](../../../images/add-task.png)

Built-in **Special Tasks** let you chain custom workflow steps between game tasks:

- **Countdown** and **Wait Until**: Pause for a fixed number of seconds, or wait until a target wall-clock time (within 24 hours) before running subsequent rows.
- **Custom Program** and **Kill Process**: Launch external scripts or helper tools (with optional `Wait for Exit`, `Skip if Running`, and `Launch via cmd`), or terminate a specified process or MaaPetit itself on completion.
- **System Notification** and **Webhook**: Post a desktop notification or fire an HTTP request mid-queue.
- **Power Action**: Trigger system `Sleep`, `Turn Off Screen`, `Mute` / `Unmute`, `Restart`, or `Shutdown` after an overnight run finishes.

## Auto Launch & Auto Close

Add these from **Add Task -> Game Control** (or **Pre-tasks**) for end-to-end unattended daily claims:

- **Launch Game** (`start_game`, Pre-task): Runs before regular queue items. Leave **Official Launcher Path** empty to auto-detect `launcher.exe` (or browse to it manually). Handles launcher updates, game restarts, and main-screen entry within **Launch Timeout (seconds)** (`30` to `900`, default `900`). The timeout clock pauses automatically whenever the game window loses focus.
- **Close Game** (`close_game`): Place at the bottom of your queue. **Close Method** defaults to `Graceful close, force kill on timeout (Recommended)` (or `Graceful close only`). Force-termination targets only the specific *Petit Planet* process ID attached to the current session and never kills unrelated windows by name.

## Schedules & Run Result Webhooks

- **Scheduled Tasks**: Click **Schedule** on the bottom bar to add one or more policies by **Repeat Days** and **Start Time** (evaluated in your PC's local timezone). Keep MaaPetit open or enable **Settings -> General -> Minimize to tray on close**. To run tasks automatically after Windows boots, configure **Launch at startup** and **Auto-execute on startup** under **Settings -> General**.
- **Run Result Webhook**: Enter an HTTPS/HTTP endpoint under **Settings -> General -> Run Result Webhook** to receive an HTTP `GET` request whenever a task run finishes (skipped if you stop tasks manually). Use `{title}` and `{content}` placeholders in the URL, for example `https://api.day.app/YOUR_KEY/{title}/{content}` for Bark notifications.

## Feature Guides

- [Daily Claims & Auto-Navigation](daily.md): Mailbox, Event Center, Loomi Footprints, Encyclopedia, Galactic Bazaar social claims, gift codes, and 3D beacon navigation.
- [Auto-Fishing](fishing.md): Coastal Patrol, Bazaar Bridge, and Spot fishing modes, golden-rim filters, radiant catch tracking, and safe auto-eat.
- [Auto-Cooking](cooking.md): Batch stovetop cooking with configurable ingredient quality ranges and confirmation handling.
- [Auto Tree Chopping](tree-chopping.md): Chops trees along a white-line route; route layout and options.
- [Resident Assist (11 Items)](resident-assist.md): Lightweight helpers for manual exploration, global hotkeys, dialogue menu protection, and pickup filters.
- [Planning Workbenches](workbenches.md): Offline calculators and trackers for crops & N-P-K compost, flower hybridizing, and all 165 cooking recipes.
