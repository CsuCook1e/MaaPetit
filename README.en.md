<div align="center">

<img src="resource/icon.png" alt="MaaPetit" width="220" height="220" />

# MaaPetit

[简体中文](README.md) · **English**

✨ An automation & companion assistant for *Petit Planet* (《星布谷地》) ✨

[![Release](https://img.shields.io/github/v/release/architect9331/MaaPetit?include_prereleases&label=release&color=2f7d57)](https://github.com/architect9331/MaaPetit/releases)
[![Stars](https://img.shields.io/github/stars/architect9331/MaaPetit?color=d6a24a)](https://github.com/architect9331/MaaPetit/stargazers)
[![Downloads](https://img.shields.io/github/downloads/architect9331/MaaPetit/total?color=4a9f76)](https://github.com/architect9331/MaaPetit/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-237483)](https://github.com/architect9331/MaaPetit/releases)
[![QQ Group](https://img.shields.io/badge/QQ%20Group-1131051992%20%7C%201139251633-4c8bf5)](#community--feedback)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-54665e)](LICENSE)

Built with image recognition and MaaFramework, covering *Petit Planet* daily reward claims, 3D auto-navigation, multi-scenario auto-fishing, resident exploration assist, and three built-in offline planning workbenches for crops & compost, flower hybridizing, and cooking recipes.

Powered by [MaaFramework](https://github.com/MaaXYZ/MaaFramework) & [MXU](https://github.com/MistEO/MXU)

[Download Latest](https://github.com/architect9331/MaaPetit/releases) · [User Manual](docs/manual.en.md) · [Changelog](CHANGELOG.md) · [Build Guide](BUILDING.md)

</div>

## Download & Installation

Go to [Releases](https://github.com/architect9331/MaaPetit/releases) and download the **Windows x64 full package** (`MaaPetit-v*-win-x86_64.zip`). Extract the entire archive into a standalone folder without restricted system permissions, then launch `MaaPetit.exe`.

> **Note:** Do **not** extract an incremental `.patch.zip` package directly as a fresh install—always download `MaaPetit-v*-win-x86_64.zip` for first-time setup. To switch the desktop client UI to English, open **Settings (gear icon, top-right) → Appearance → Language → English** (full English UI shipped in `v0.1.11`+; recognition templates currently target the Simplified Chinese game UI).

[Already have a MirrorChyan CDK? Fast download via MirrorChyan →](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme)

For first-time setup, see [Quick Start](docs/manual.en.md#quick-start) to select a display profile (16:9 Windowed or 16:10 Fullscreen) and verify keybinds and task presets. The client supports online incremental updates via MirrorChyan and GitHub (including custom mirrors).

## Features at a Glance

- 📅 **Daily Claims & Rewards**: One-click claiming for Mailbox, Event Center check-ins & rewards, Loomi Footprints, Encyclopedia, Galactic Bazaar daily social rewards, and gift codes. Supports automatic game launch/close; UI-only claim tasks can run in background mode.
- 🗺️ **3D Auto-Navigation**: Tracks map beacons to automatically run, jump over low obstacles, and climb pier stairs—one-click travel to Elsasani for the Galactic Bazaar, or auto-navigate to any specified Neighbor.
- 🎣 **Multi-Scenario Auto-Fishing**:
  - **Coastal Patrol Fishing**: Uses built-in offline AI to detect ocean, wooden piers, and ordinary/golden-rim fish across all lighting; patrols along the shoreline, smoothly glides around coastal piers, filters by *All / Golden-Rim Priority / Golden-Rim Only*, casts with closed-loop reticle aiming, and turns around automatically at dead ends.
  - **Bazaar Bridge Fishing**: Patrols all four corners of the Galactic Bazaar arch bridge along an H-shaped route with canal-specific fish detection, **Avoid Stealing Fish** (yields spots when another player casts), and real-time bobber drift retraction.
  - **Spot Auto-Fishing**: Auto-aims at fish shadows, reels on bite with red-line anti-snap protection, dismisses new-entry popups, auto-eats at 0 stamina, and logs a haul summary.
- 🧭 **Resident Assist**: Toggle anytime with a global hotkey (default `F9`) or mouse side buttons. Includes 9 exploration & QoL toggles: Auto-Dialogue (protects Neighbor/function menus & custom blacklists), Auto-Pickup (default snowball filter + allow/block lists), Auto-Reel Fishing, Auto-Eat Food, Auto-Jump, Auto-Clamming, Auto-Bug Catching, Alai Stage Auto-Rhythm Challenge, and Cooking Assist.
- 🌱 **Crop & Compost Workbench**: Covers all 17 crops and 68 Radiant King mutations (including 17 rare materials) with 3×3 color-mutation layouts & pity tracker, a hidden N-P-K zero-overflow compost calculator, Glenn's Market 12:00 / 20:00 price & co-op visit profit planner, plus a 153-fruit catalog and Lv. 1–12 upgrade tracker.
- 🌸 **Flower Hybrid Workbench**: Covers standard, Starsea, and seasonal flower families with multi-generation recipe lookup, a dual-constraint (space + parent count) layout solver (paintable terrain obstacles, anti-cross-contamination, next-day expected yield distribution), and local collection tracking.
- 🍳 **Cooking Recipe Workbench**: Includes all 165 dishes (Simple, Signature, Banquet, Free Cook, Secret, Miracle Feast, and Mystery) with multi-dimensional filters (category, appliance, quality, stamina, base Dough price, and Buff trigger rate), a wide two-column Pantry Matcher, and local collection tracking.
- ⏱️ **Status Dashboard & Themes**: Full Chinese/English UI, 06:00 daily reset and Glenn's Market refresh countdowns, Light/Dark modes with 8 built-in accent palettes, scheduled runs, and webhook notifications.

![MaaPetit main interface: daily tasks, quick workbenches, resident assist, and live logs](docs/images/overview-light.png)

<details>
<summary>🎣 Preview Auto-Fishing & Resident Assist</summary>

![Coastal Patrol Auto-Fishing: fish shadow strategy, auto-eat, and haul statistics](docs/images/fishing-coastal.png)

![Resident Assist: 9 exploration and life-sim assist switches with global hotkey toggle](docs/images/resident-assist.png)

</details>

<details>
<summary>🌱 Preview Crop & Compost Workbench</summary>

![Crop Workbench: 17 crops and 68 Radiant King 3x3 mutation lookup and pity counter](docs/images/crop-workbench.png)

![Compost N-P-K Calculator: hidden ratios and one-click zero-overflow recipes](docs/images/crop-fertilizer.png)

</details>

<details>
<summary>🌸 Preview Flower Hybrid Workbench</summary>

![Flower Hybrid Workbench: dual-constraint space and count layout solver](docs/images/flower-workbench.png)

</details>

<details>
<summary>🍳 Preview Cooking Recipe Workbench (All 165 Dishes)</summary>

![Cooking Recipe Workbench: all 165 dishes with category counts, buff chance, and base Dough prices](docs/images/cooking-workbench.png)

![Pantry Matcher: wide two-column ingredient picker showing cookable and 1-short dishes live](docs/images/cooking-pantry.png)

</details>

<details>
<summary>🌙 Preview Dark Theme & Accent Palettes</summary>

![Dark theme main interface](docs/images/overview-dark.png)

![Appearance settings: languages, light/dark modes, and 8 built-in accent colors](docs/images/settings-appearance.png)

</details>

## Documentation

Complete setup steps, task guides, workbench manuals, and troubleshooting live in the [User Manual](docs/manual.en.md):

[Quick Start](docs/manual.en.md#quick-start) · [Main Interface](docs/manual.en.md#main-interface) · [Daily Claims & Rewards](docs/manual.en.md#daily-claims--rewards) · [Auto-Fishing](docs/manual.en.md#auto-fishing) · [Resident Assist](docs/manual.en.md#resident-assist) · [Built-in Planning Workbenches](docs/manual.en.md#built-in-planning-workbenches) · [FAQ](docs/manual.en.md#faq)

## Contributing

Pull requests, real in-game screenshots, and feedback are always welcome. See [BUILDING.md](BUILDING.md) for dev environment & packaging setup, and [docs/architecture.md](docs/architecture.md) for module architecture and directory layout.

## Community & Feedback

- 💬 **User QQ Groups**: **1131051992** (Group 1) / **1139251633** (Group 2)  
  For usage questions, feature requests, in-game screenshots, and casual chatting (join either group).
- 👨‍💻 **Developer QQ Group**: **1136899996**  
  Dedicated to development discussion and code contributions. (For general usage questions, please go to the user groups above.)

You can also open a [GitHub Issue](https://github.com/architect9331/MaaPetit/issues) for bug reports or suggestions.

If MaaPetit saves you time, please consider giving it a [⭐ Star](https://github.com/architect9331/MaaPetit)!

## Acknowledgements

- [MaaFramework](https://github.com/MaaXYZ/MaaFramework): Automation framework.
- [MXU](https://github.com/MistEO/MXU): Desktop client foundation.
- [MirrorChyan](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme): High-speed download and update distribution.
- [XXB](https://github.com/mywen35-beep/XXB): Reference inspiration for fishing bite-icon and red-line tension detection.
- [MaaCommonAssets](https://github.com/MaaXYZ/MaaCommonAssets) / [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR): OCR models.

Thanks to everyone who contributed code, reported issues, and shared in-game samples!

<a href="https://github.com/architect9331/MaaPetit/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=architect9331/MaaPetit" alt="Contributors" />
</a>

## Star History

<a href="https://www.star-history.com/#architect9331/MaaPetit&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date" />
 </picture>
</a>

## License

This project's source code is licensed under **[AGPL-3.0-only](LICENSE)**. Third-party component licenses and attributions are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [licenses/](licenses/).
