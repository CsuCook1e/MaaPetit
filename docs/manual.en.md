# MaaPetit User Manual

[简体中文](manual.md) · **English**

[Back to Home](../README.en.md) · [Changelog](../CHANGELOG.md) · [Report an Issue](https://github.com/architect9331/MaaPetit/issues)

Welcome to MaaPetit! Daily reward claims, 3D auto-navigation, multi-scenario auto-fishing, resident exploration assist, and three built-in offline planning workbenches (Crop & Compost, Flower Hybrid, and Cooking Recipes) are all gathered here—mix and match them to fit your playstyle.

![MaaPetit main interface](images/overview-light.png)

## Table of Contents

- [Quick Start](#quick-start)
- [Main Interface](#main-interface)
- [Daily Claims & Rewards](#daily-claims--rewards)
- [3D Auto-Navigation](#3d-auto-navigation)
- [Auto-Fishing](#auto-fishing)
- [Resident Assist](#resident-assist)
- [Built-in Planning Workbenches](#built-in-planning-workbenches)
- [Settings & Personalization](#settings--personalization)
- [Updates, Logs & Diagnostics](#updates-logs--diagnostics)
- [FAQ](#faq)

---

## Quick Start

### System Requirements

- **OS**: Windows 10 / 11 (x64)
- **Game Client**: *Petit Planet* (《星布谷地》) PC client (supports CN and global window detection; note that default OCR templates currently target the Simplified Chinese game UI)
- **Display Settings**: Use **16:9 Windowed** (default, `1920×1080` or `1280×720` recommended) or **16:10 Fullscreen** (for example, `2560×1600`). Disable HDR, GPU filters, and overlays to keep fish shadows, red dots, and HUD icons recognizable.
- **Permissions**: If the game runs as Administrator, launch `MaaPetit.exe` as Administrator as well.

### First-Time Setup

1. Go to [Releases](https://github.com/architect9331/MaaPetit/releases) (or [MirrorChyan](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme)) and download the latest Windows x64 **full package** (`MaaPetit-v*-win-x86_64.zip`, not an incremental `.patch.zip`).
2. Extract the entire archive into a dedicated folder (do not double-click inside the zip viewer or place it under a protected system directory), then run `MaaPetit.exe`.
3. Read and confirm the first-run notice to enter the main window.
4. To switch the UI language, open **Settings → Appearance → Language** in the top-right corner.
5. Select the profile that matches your game under **Settings → Task Settings → Runtime Behavior → Game Display Profile**. Match any customized in-game shortcuts under **Game Keybinds & Dialogue Assist**.
6. Check the tasks you want to run, make sure the game is on an interactive screen, and click **Start Tasks** in the bottom-right corner.

![First-run notice dialog](images/first-run-notice.png)

> MaaPetit is an unofficial open-source project. It interacts with the game strictly via screenshots and simulated keyboard/mouse input—it never modifies game files or reads/writes game memory. Because third-party automation tools may still conflict with a game's terms of service, please evaluate any risks before use.

---

## Main Interface

The main window uses a two-column layout:

- **Left Column**: Multi-profile preset tabs on top (four built-in presets: *Daily Claims*, *Spot Auto-Fishing*, *Coastal Patrol Fishing*, and *Bazaar Bridge Fishing*), the current tab's task queue in the middle, and the action bar at the bottom (*Select All / Expand All / Add Task / Schedule / Start Tasks*).
- **Right Column**: **Petit Planet · Quick Assist** status dashboard at the top (in-game date, 06:00 daily reset countdown, Glenn's Market morning/midday/evening refresh countdown, shortcuts to the three planning workbenches, and the Resident Assist master toggle), followed by **Connection Settings** and live **Runtime Logs**.
- **Top-Right**: One-click Light/Dark theme switch and **Settings**.

### Running a Single Task or Queue

Check the tasks you want and click **Start Tasks** to execute them sequentially from top to bottom. Each task row has three quick controls on the right:

| Button | Action |
| --- | --- |
| `>` | Expand or collapse the task's options |
| `▷` | Run only this single task |
| `⌄⌄` | Run from this task downward through the list |

### Adding Tasks & Custom Presets

Click **Add Task** at the bottom-left to append tasks by category (*Daily Claims*, *Game Control*, *Auto-Fishing*, etc.) or insert special actions such as custom delays and reminders. Drag the handle on the left of any task row to reorder execution. Click `+` on the top tab bar to create additional preset tabs for separate routines.

![Add Task panel](images/add-task.png)

### Auto Launch/Close & Focus Behavior

- **Launch Game**: Add from **Add Task → Game Control** and place at the top. Auto-detects or accepts a manual path to the official `launcher.exe`, handles launcher updates, and enters the main screen (configurable wait limit, default `900s`).
- **Close Game**: Recommended at the bottom of a queue. Sends a graceful close request first and optionally terminates only the currently attached *Petit Planet* process on timeout (never kills unrelated windows by name).
- **When Game Loses Focus**: Configure under **Settings → Task Settings → Runtime Behavior → When Game Loses Focus**:
  - **Auto-Pause (Default)**: Automatically pauses when you switch away and resumes when the game returns to focus.
  - **Refocus Game**: Periodically brings the game window back to the foreground to continue.
  - **Background Mode**: Supported only for UI-only claim tasks (e.g., Mailbox, Event Center); briefly borrows and restores the cursor on clicks. Foreground tasks such as auto-navigation and auto-fishing are skipped automatically.
- **Schedule & Notifications**: Click **Schedule** at the bottom-right to auto-start the current tab on selected weekdays and times (keep MaaPetit open). Configure a Webhook under **Settings → General** to receive completion notifications.

---

## Daily Claims & Rewards

The **Daily Claims** preset breaks daily check-ins and claims into independent tasks that you can toggle freely. Daily game cycles reset at **06:00**.

| Task | What It Does | Key Options & Notes |
| --- | --- | --- |
| **Claim Mailbox** | Opens Mailbox from the phone dock, switches between Daily Mail and System Mail, and claims all attachments | Choose *Keep read mail (Recommended)* or *Delete read mail after claiming* |
| **Event Center Check-In & Rewards** | Opens Event Center, completes the *7-Day Tea* check-in, and safely claims rewards on other red-dot event pages | Built-in safety filters prevent accidental purchase or store-redirect clicks |
| **Claim Loomi Footprints** | Opens Loomi Footprints and claims all completed *Permanent* rewards; also claims *Daily* planet-lap rewards once unlocked | Enters via shortcut (`L`) or phone dock automatically |
| **Claim Encyclopedia** | Opens Encyclopedia, detects categories, sub-tabs, bottom milestones, and collection points marked with orange gift badges, and claims them one by one | Claims completed items only |
| **Galactic Bazaar · Daily Social** | If on your home planet, auto-navigates to Elsasani to travel to the Galactic Bazaar, then opens the Bazaar Guide to claim all *Daily Social* Bazaar Jelly rewards | Uses 3D auto-navigation when departing from home; keep the game focused |
| **Redeem Gift Codes** | Navigates to *Phone → Settings → Account → Redeem* and batch-redeems codes | Built-in launch codes enabled by default (claimed/expired codes are logged and skipped); supports adding custom codes separated by spaces or commas |

---

## 3D Auto-Navigation

Add **Auto-Navigate (Galactic Bazaar / Neighbors)** from **Add Task → Daily Claims**. The agent opens the map to track a beacon, then automatically steers, sprints, hops over low obstacles, and climbs pier stairs:

- **Go to Galactic Bazaar (via Elsasani)**: Tracks Elsasani, runs to the seaside pier, and talks to travel to the Galactic Bazaar.
- **Navigate to Elsasani only**: Stops beside Elsasani without teleporting.
- **Navigate to custom Neighbor**: Enter any Neighbor's name (e.g., Yunguo, Mobai, Glenn, Rebella) to auto-run to their location.

---

## Auto-Fishing

MaaPetit provides three dedicated auto-fishing modes, each pre-configured as its own top preset tab.

![Coastal Patrol Auto-Fishing preset and options](images/fishing-coastal.png)

### Choosing the Right Mode

| Mode | Best For | Starting Position & Prep | Key Capabilities |
| --- | --- | --- | --- |
| **Coastal Patrol Auto-Fishing** | AFK sea-fishing on **home planet or island beaches / shallows** | Stand on the beach or shallow shore; zoom camera out and disable HDR / GPU filters | Auto-equips the rod, tilts top-down along the deep-water shoreline, pauses to verify fish shadows from multiple angles, aims for solid landing reticle lock, reels safely, and turns around at reefs or piers; continuously adapts to dusk and night lighting |
| **Galactic Bazaar Bridge Auto-Fishing** | Canal fishing at the **Galactic Bazaar arch bridge** | Start near the arch bridge entrance or any bridge corner | Auto-equips the rod and loops all four bridge corners in an H-shaped route with canal-tuned fish detection, **Avoid Stealing Fish** (yields immediately if another player casts into the same spot), and real-time bobber-drift retraction |
| **Spot Auto-Fishing** | **Freshwater rivers, ponds, or fixed spots** | Stand facing water with a rod equipped (or cast manually first) | Auto-aims at visible fish shadows before casting (or switches to fixed hold duration); auto-switches to canal fish detection at royal-blue Galactic Bazaar pools |

### Shared Protections & Options

- **Fish Shadow Priority**: Choose *All fish shadows (Default)* or *Prioritize golden-rim fish shadows*. Coastal Patrol also supports **Golden-rim fish shadows only**, skipping normal shadows and tallying golden-rim catches separately.
- **Bite Detection & Red-Line Anti-Snap**: High-speed multi-scale bite-icon detection immediately sets the hook and holds to reel; when red line tension appears, releases and pulse-taps to bleed tension safely, then auto-dismisses single- or multi-page new-entry popups.
- **Auto-Eat Food at 0 Stamina**: Checks the bottom-right stamina indicator before each cast and presses `Z` when stamina reaches 0 and quick-slot food is equipped. Stops safely if no food is slotted or supplies run out.
- **Target Catch / Cast Count**: Coastal Patrol and Bazaar Bridge default to **Unlimited**, fishing until your backpack is full or food runs out; you can also choose fixed limits (20 / 50 / 100).
- **Catch Recognition & Statistics**: Captures fish names as catches are lifted from the water and logs Spot, Coastal Patrol, Bazaar Bridge, and Resident Auto-Reel sessions into the **Statistics & Fishing Report** page (top-right bar chart icon), with 06:00 game-day calendars, trend charts, species rankings, and per-mode efficiency breakdowns.

---

## Resident Assist

When exploring manually without running a task queue, switch on **Resident Assist** on the right panel for lightweight background helpers.

![Expanded Resident Assist configuration panel](images/resident-assist.png)

- **Instant Toggle**: Click the master switch on the card or press the global hotkey (default **`F9`**; rebindable to any key, combo, or Mouse Side 1 / Side 2 / Middle). Automatically pauses while a task queue runs and resumes afterward.
- **Pick Only What You Want**: Click **Configure** to expand 9 independent switches (changes save immediately):

| Assist Feature | Description |
| --- | --- |
| **Auto-Dialogue** | Auto-presses the advance key when dialogue appears. Choice handling is configured under *Settings → Task Settings → Game Keybinds & Dialogue Assist*, with **Avoid Neighbor & Function Menus** on by default (pauses on Starsea Voyage, Galactic Bazaar, Chat, Gift, Outfits, Move House, Shop, Buy, Goodbye, etc.) plus custom blacklist keywords |
| **Auto-Pickup** | Presses the interact key when passing weeds, fruit, or drops showing *Pick up / Gather / Harvest* prompts—never accidentally talks to NPCs. Blocks *Pick up Snowball* by default; supports custom allow/block lists under *Auto-Pickup Filter* |
| **Auto-Reel Fishing** | After you cast manually, monitors the bite icon and handles reeling + red-line protection automatically, releasing once landed |
| **Auto-Eat Food** | Presses `Z` automatically when bottom-right stamina hits 0 (skips when the quick slot is empty) |
| **Auto-Jump** | Presses `Space` automatically when the yellow jump indicator pops up near low obstacles or bushes |
| **Auto-Clamming** | Auto left-clicks when the yellow clamming capture prompt appears |
| **Auto-Bug Catching** | Auto left-clicks when the yellow butterfly capture prompt appears |
| **Auto-Rhythm Challenge** | Visually reads host poses during the Galactic Bazaar *Alai Stage Rhythm Challenge* and replays `A / W / D` on beat (supports rapid bursts & same-key repeats) without relying on game audio |
| **Cooking Assist** | Presses `Esc` during cooking to skip cutscenes and close the *Item Obtained* summary without moving your mouse |

---

## Built-in Planning Workbenches

The **Petit Planet · Quick Assist** panel includes three offline planning workbenches. All collection progress is stored locally and preserved across updates.

### 🌱 Crop & Compost Workbench

Open **Crop & Compost Workbench** (or click the **Glenn's Market** price bar to jump straight to the market tab). Includes four tabs:

![Crop Workbench: Radiant King mutation lookup and pity tracker](images/crop-workbench.png)

- **Layouts & Radiant Kings**: Covers all **17 crops** and **68 Radiant King mutations** (including 17 rare materials), showing required 3×3 surrounding color counts, mutation weights, and the Dreamy King pity tracker (stepped rates after 0–4 normal kings; guaranteed Radiant on the 5th). Click any flower mutator to jump straight to its breeding path in the Flower Hybrid Workbench.
- **Compost N-P-K**: Built-in calculator for hidden Nitrogen / Phosphorus / Potassium (N-P-K) compost ratios and quantity points. Pick your Planting Level (Lv. 1–12), target fertilizer, and yield tier, apply one-click zero-overflow presets, and inspect fermentation time & overflow waste.

![Compost N-P-K calculator and zero-overflow presets](images/crop-fertilizer.png)

- **Glenn's Market Profit**: Aligned with the 12:00 / 20:00 price refreshes. Enter inventory, units sold today (daily cap `200`), and home vs. friend/bazaar price multipliers to compute optimal dispatch splits, bonus profit, and off-season half-price warnings.
- **Catalog & Lv. 1–12 Roadmap**: Tracks all **153 crop fruits** (including 68 Radiant Kings) plus Planting Lv. 1–12 requirements and unlocks.

### 🌸 Flower Hybrid Workbench

Open **Flower Hybrid Workbench** for standard, Starsea, and seasonal flower families:

![Flower Hybrid Workbench: dual-constraint space and count layout solver](images/flower-workbench.png)

- **Recipes & Reverse Lookup**: Pick a target species and color to view its full multi-generation breeding tree, single-step parent pairs, byproduct colors, and watering bonus multipliers—or reverse-search the easiest next colors from what you already own.
- **Dual-Constraint Layout Solver**: Supports *Unlimited Space (count-based)* and *Fixed Terrain* (`5×5 / 7×7 / 9×9` with paintable obstacles and open-grass vs. walled boundaries). Tune parent counts or auto-solve optimal ratios, enable strict anti-cross-contamination, and estimate next-day expected yields and probability distributions.
- **Collection Progress**: Locally tracks unlocked colors across all flower families.

### 🍳 Cooking Recipe Workbench

Open **Cooking Recipe Workbench** for all **165** *Petit Planet* dishes (44 Simple, 43 Signature, 32 Banquet, 9 Free Cook, 25 Secret, 8 Miracle Feast, and 4 Mystery):

![Cooking Recipe Workbench: multi-dimensional lookup for all 165 dishes](images/cooking-workbench.png)

- **Recipes & Buffs**: Search by dish name, ingredient, buff, tag, Neighbor, or quest source. Filter by category (with per-category counts), appliance, quality, and 8 buff groups (*Fishing Power, Light Stealth, Mighty Chop, Mighty Sow, Swift Tilling, Spreading Joy, Mysterious Flavor*, etc.), toggle *Normal Ingredients Only* or *Unowned Only*, and sort by stamina, efficiency (stamina/item), or base Dough price. Each card displays exact buff trigger chance (e.g., `40%` or `100%`) and base price.
- **Pantry Matcher**: Wide two-column layout (pick ingredients on the left, live results on the right). Automatically infers parent categories (e.g., *Sea Fish* satisfies *Fish* & *Savory*; *Blueberry* satisfies *Blue Fruit*, *Fruit* & *Veggie*), provides four quick presets (*Fishing Loop*, *Beachcombing Loop*, *Fish + Common Crops*, *Basic Farm Crops*), and highlights **Missing Just 1 Ingredient** dishes.

![Pantry Matcher: wide two-column real-time recipe matching](images/cooking-pantry.png)

- **Collection**: Tracks completion by appliance and category, with one-click *Select All Basic Recipes* and *Unowned Only* filtering saved locally.

---

## Settings & Personalization

Click the gear icon in the top-right corner to open **Settings**:

![Appearance settings: languages, themes, and 8 built-in accent colors](images/settings-appearance.png)

- **Appearance**: Switch between Simplified Chinese, Traditional Chinese, English, Japanese, and Korean; choose System / Light / Dark mode, **8 built-in accent colors** (*Quece Sky, Petit Planet, Lemi Starlight, Blossom Rose, Mailbox Coral, Wisteria Violet, Starry Indigo, Berry Crimson*), or define custom accents and background images.
- **Task Settings**: Configure game keybinds (dialogue advance, phone, map, backpack, interact, tool ring), auto-dialogue choice strategy & exclusion blacklist, auto-pickup snowball filter & allow/block lists, and focus-lost behavior.
- **Hotkeys**: Customize Start Tasks (default `F10`), Stop Tasks (default `F11`), and Resident Assist toggle (default `F9` / mouse side buttons), with optional global hotkeys.
- **Web Service**: Optionally monitor and control the client from a browser over your local network.

---

## Updates, Logs & Diagnostics

- **Online Incremental Updates**: Under **Settings → Update**, check and apply incremental updates via **MirrorChyan** (enter a CDK for high-speed CDN delivery) or **GitHub** (supports auto speed-test and custom mirror URL prefixes).
- **Log Export & Cleanup**: Export packaged runtime logs in one click for troubleshooting; configure log retention days and auto-cleanup on startup under **Settings → General**.
- **Diagnostics & Vision Sampling**: When anonymous crash diagnostics and coastal-fishing vision sampling are enabled, only sanitized logs and UID-masked snapshots are uploaded on errors or sample triggers to help improve lighting/weather detection accuracy. You can turn this off anytime in Settings.

---

## FAQ

**Q: Starting a task says "Window not found" or captures a black screen.**
- Make sure the game is running and **not minimized** to the taskbar. If the game runs as Administrator, restart `MaaPetit.exe` as Administrator.
- **Multi-monitor or dual-GPU laptops**: Try moving the game window to your primary display or toggling window mode and reconnecting.

**Q: Image recognition works, but keys and clicks do nothing inside the game.**
- Windows blocks simulated input to elevated windows—run `MaaPetit.exe` as **Administrator**.
- If you rebound in-game keys (especially Interact, Phone, or Tool Ring), sync them under **Settings → Task Settings → Game Keybinds & Dialogue Assist**.

**Q: Coastal Patrol Fishing walks past fish shadows without casting, or casts into empty water frequently.**
- Match the current game display in **Task Settings → Runtime Behavior → Game Display Profile**. Disable HDR, GPU filters (such as NVIDIA Game Filter), and overlays, then zoom the camera out slightly.
- Use **Spot Auto-Fishing** for freshwater rivers/ponds and **Bazaar Bridge Fishing** for the Galactic Bazaar canal instead of Coastal Patrol.

**Q: Auto-fishing says food ran out or doesn't eat at 0 stamina.**
- Equip food in the in-game **quick food slot (`Z`)** beforehand; if empty or depleted, MaaPetit stops safely by design. Try **Cooking Recipe Workbench → Pantry Matcher → Fishing Loop** to find easy normal-ingredient stamina dishes.

**Q: Antivirus software flags or quarantines the extracted files.**
- MaaPetit is open source with public code and build workflows on GitHub. Some antivirus engines trigger false positives on unsigned binaries or input-simulation helpers—download only from official GitHub Releases or MirrorChyan and add the extracted folder to exclusions.

**Q: How do I report a bug or recognition issue?**
- Join **User QQ Groups: 1131051992 (Group 1) / 1139251633 (Group 2)** or open a [GitHub Issue](https://github.com/architect9331/MaaPetit/issues). Attaching the exported log archive along with your game resolution and scene details helps us diagnose and fix it much faster.
