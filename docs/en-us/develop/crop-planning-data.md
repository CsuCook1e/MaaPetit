# Crop Planning Data and Open Questions

This reference covers a single crop planning calculation. The modules live under `client/src/utils/`. For the existing catalog and Radiant tools, see [Workbenches](../manual/features/workbenches.md).

## Data shared with the community and player inputs

The project shares its crop catalog, harvest counts, Radiant weights and pity rules with the community through the handbook and Radiant tool. The planner reuses these data. Players enter their stock and current pity count. Each base rate for Plump, Strange and King formation is labeled as an estimate or an observation when available.

| Source | What the planner reads | Scope |
| --- | --- | --- |
| `CROP_CATALOG` in `cropPlantingData.ts` | 17 crops, 153 fruits, 68 Radiant variants, single-day flag, harvest count and prices | Join crops by `seedId` and specific variants by `fruitId`. Prices do not affect King probability |
| `client/src/data/handbook/cropDetails.json` | Fruit IDs for stunted, normal, Strange, Plump and Dreamcrown forms | Use `odd` for Strange and `bountiful` for Plump. The per-harvest fruit cap `maxFruits` cannot establish how many plants can be transplanted |
| `RADIANT_PITY_TABLE`, `mutants` and `cropRadiant.ts` | Ordinary King streak, base weights, induction colors, thresholds and bonuses | These apply after King formation. The Radiant tool and planner use the same function |
| `pityCount` in `useCropProgress` | A player-entered ordinary King streak from 0 to 4 | Use this as the initial streak. A collection mark only shows that the item was obtained at least once |
| `petitServerDayKey` and `shiftDay` | The game date at the selected server's 06:00 reset, plus whole calendar days | A one-day crop matures at the next 06:00. Sowing at 05:59 and at 06:00 falls on different game days |

## Added planning data

### Maturity, regrowth and King retries

`cropPlannerData.ts` separates time to first harvest from harvest count. It uses the existing single-day flag and a checked list of two-day crops, including melon and corn. Check new crops individually before assigning a duration. The growth stage count `stages` alone cannot establish it.

| Crops | Resets to first harvest | Maximum harvests | Resets after each picking | Resets before a King retry |
| --- | --- | --- | --- | --- |
| Wheat, rice, chili, garlic, dragon fruit | 1 | 1 | None | 1 |
| Tomato, passion fruit, melon, potato, pineapple, cabbage, corn, strawberry, cucumber, carrot, eggplant, blueberry | 2 | 3 | 2 | 2 |

Static config and player verification confirm that each harvest round and King retry takes one natural growth cycle (all three rounds of a 2-day crop take 2 days naturally), measured in 06:00 resets on the selected server. The table and examples assume natural growth without Fast-Grow Fertilizer. Although Fast-Grow shortens a 2-day crop round to 1 day, only one fertilizer can be applied per cycle, so it prevents stacking Superior Fertilizer and locks quality score at `2000`—**halving the King rate from 8% to 4%** and disrupting staggered 2-day rotations. Do not use Fast-Grow for King runs.

- `cropHarvestDay` counts from sowing for the first harvest and from the **actual previous picking date** thereafter. Tomatoes sown on March 1 mature on March 3. Picking them on March 4 moves the second harvest to March 6.
- `cropKingRetryDay` counts from the game day of a failed check. Leave the unit in place for another check at the next maturity. After a failure on March 3, wheat retries on March 4 and tomatoes on March 5. Failure consumes no plants (parents only lock for that settlement day) and uses no harvest.

### Snapshot and plots

`cropPlannerInput.ts` captures one calculation. All groups share a total of 1–90 available plots. Goals can specify Plump, Strange, any King, any Radiant King or a specific Radiant variant. Any King includes Radiant variants. Subtract harvests already credited to each goal from the requested count, down to zero.

The caller allocates each existing harvest to a single goal before setting `owned`. For example, a player needs one King of any kind and one specific variant. Crediting their only matching fruit to the variant leaves the first goal one short. The snapshot stores counts, so it cannot detect duplicate credits. Only calculation fields from goals and rates pass to the worker.

Planting level and unlocks from `PLANTING_LEVELS` are for display only. The snapshot omits levels. They have no effect on goals, rates, plots or duration.

For each seed ID, enter seed count, mature transplantable Plump and Strange plants, and amounts to reserve. Plant totals include reserves. All goals for the same crop share the remaining stock after reserves are subtracted once. Missing stock contributes no available units. The snapshot neither imports previous plans nor changes inventory or collection records.

Static config and 2,350 controlled samples confirm that while a formed Dream King occupies a 2×2 (4-tile) footprint, an independent `2+1` unit requires only **3 tilled plots** (1 mature Plump + 1 mature Strange + 1 maturing normal seedling). **The 4th tile must remain empty or be paved with a true non-plantable hard road**: placing a flower there blocked every attempt (`0/48` Kings), and four plantable "fake-hard" roads must be avoided (Courtyard Gravel, Park Flagstone, Simple Flowerbed, and Floral Path). On any given settlement day, one parent pair locks to at most 1 maturing seedling and does not unlock on failure (`p = 0.000126`), so parents must not be shared among seedlings maturing on the same day. Success consumes the 3 plants and occupies all 4 tiles; failure consumes none. With 90 tilled plots, up to **30** independent `2+1` units fit simultaneously for 1-day crops (or **22** daily units across 88 plots for 2-day crops using staggered alternating-day rotation at 4 tilled plots/unit). Limited stock can reduce this capacity.

`kingSetsFromStock` counts complete `2+1` sets of materials for one crop (1 Plump + 1 Strange + 1 seed). `maxKingSquares` also limits concurrent units by tilled-plot area (3 plots per `2+1` unit). With 3 plots and 5 sets, a player can start 1 unit and reuse those plots for the remaining 4 sets after successive Kings.

### Verified King baseline, Purple rates and community calibration

Verified against static table `BCropRankCfg` and 2,350 controlled samples (`n = 1,871` general crops + `479` king-plot trials) under daily watering and 0% pests:

- **King rate (`king`)**: **4%** unfertilized (`KING_BASE_RATE_PCT = 4`, also applies to friend-watered, Prolific, or 2-day Fast-Grow plots); **Superior Fertilizer** is the only way to double King rate to **8%** (`KING_SUPERIOR_RATE_PCT = 8`). Friend watering does not raise King rate, and triggering pests (`+3` insect score per same-crop neighbor per stage; reaching `15` triggers 10% pests at `-50` score: `same ≥ 5` for 1-day, `same ≥ 3` for 2-day) halves Superior Fertilizer's King rate back to **4%**.
- **Purple rate (Plump + Strange combined, excluding King)**: `4/96 ≈ 4.17%` self-watered unfertilized (or Prolific), `12/96 = 12.50%` friend-watered unfertilized, and `15/92 ≈ 16.30%` with Superior Fertilizer. Within Purple, 8-neighbor per-stage weights split Plump vs. Strange: monoculture (`0` diff) is 100% Plump; alternating rows (`6` diff, `2` same) yield 73%–79% Strange; 4-crop 2×2 tiling (`8` diff, `0` same) yields 95%–99% Strange with 0% pests; **2-crop checkerboards are debunked** (`4` diagonal same-crop neighbors skew ~60.8% Plump).

`PROVISIONAL_CROP_RATES` in `cropPlannerRates.ts` defaults `king` to the verified **4%** unfertilized baseline (pass `KING_SUPERIOR_RATE_PCT = 8` for Superior Fertilizer). Until watering, fertilizer and layout parameters are wired into the planner, `giant` and `alien` keep **10%** provisional placeholders and can be overridden independently. Each event has a different denominator, so adding the rates would be misleading.

| Event to calibrate | Denominator | Numerator |
| --- | --- | --- |
| Plump (`giant`) | Plants reaching maturity next to the same crop | Plants that became Plump |
| Strange (`alien`) | Plants reaching maturity next to another crop | Plants that became Strange |
| King (`king`) | Eligible independent `2+1` checks not locked out by same-day parent sharing | Kings formed, including Radiant variants |

Override each rate by seed ID and event. The snapshot saves rates and sources only for target crops. In mixed plantings, a companion crop can provide adjacency without a yield estimate. Include that crop as a target to count its harvest.

- An omitted rate or an empty sample keeps the default baseline/provisional estimate. An `assumption` supplies a percentage. An explicit `null` marks the rate as unknown and disables the default estimate.
- An `observation` records successes and attempts. For distinct records of the same crop and event under matching conditions, `poolCropObservations` adds successes and attempts separately. For example, 1/5 and 1/20 give 2/25, or 8%. An explicit 0% and a sample with zero successes such as 0/12 both give zero.

Record the crop, 8-neighbor layout, watering, fertilizer, pests, date and whether the check was a retry. Group records by condition, remove duplicates, and exclude seedlings locked out by same-day parent sharing before pooling.

### Radiant pity and probability per unit

The planner and Radiant tool share the five pity levels in `RADIANT_PITY_TABLE`. Ordinary King streaks of 0, 1, 2, 3 and 4 give Radiant chances of 10%, 20%, 50%, 60% and 100% **given the next successful King formation** (averaging 1 Radiant per 3.124 Kings). Failed checks do not increase the streak. The workbench stores a single manual value. Whether different crops share a streak in the game remains unknown.

To include induction bonuses, pass the number of neighboring living plants with each color tag explicitly in the `colors` argument to `cropAttemptChance` (only flowers, mature crops, trees and bushes count; furniture, immature seedlings, the 9 pure-white base flowers and Mist Velvet Violet carry no tag). Omitting it applies no bonus. A plant can carry multiple tags (such as the 5 dual-tag flowers), so tag counts alone cannot establish whether a layout fits.

Multiply King formation probability by the conditional Radiant probability and the variant's share of the Radiant pool. With the default 4% unfertilized King rate and a 30% share, a streak of 0 gives a 3% chance of that variant given a King and a **0.12%** chance per unit, rising to **1.2%** at a streak of 4 (or **0.24%** and **2.4%** with Superior Fertilizer at 8%). If the King rate is unknown, the conditional figure remains available. If the streak is unknown, the chance of any King is still available.

## Open questions affecting the solver

| Question | How to verify | Impact |
| --- | --- | --- |
| Do different crops share pity, and how are simultaneous checks ordered? | Alternate crops and record streaks before and after each King along with the order of same-day results | Multi-goal priorities may change. Individual chances cannot simply be added |
| Do first checks and post-failure retries share identical King odds? | Separate first-maturity checks from retry checks under matched watering, fertilizer and 0% pests | Both currently reuse the same King baseline |
| Could Stage-1 seedlings pre-lock parents in staggered 2-day rotations? | Track daily King rates over 1–2 weeks in a 16-tile staggered 2-day rotation | Same-day independent `2+1` carries zero lock risk; staggered 2-day rotation assumes locking occurs at maturity settlement |

These uncertainties can change which allocation finishes sooner. Report known capacity and conditional chances when the inputs needed for an estimate are missing. Identify assumptions alongside any projected duration.
