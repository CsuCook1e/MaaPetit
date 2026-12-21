"""自动做菜（重构版）的「解锁」目标: cook a dish the game has not learned yet once in free cooking.

A dish to unlock is first looked up in the recipe list, as the plan does for cooking:

- shown with 开始烹饪 or 食材不足: the game knows it already. It is recorded as unlocked and
  nothing is cooked for it.
- shown with 探索菜肴: one cook in free cooking (``FreeCookMacros.unlock``) with the cheapest
  ingredients in range. It is recorded as unlocked only when a result page names it or, when
  the pages were missed, when the recipe list shows 开始烹饪 for it afterwards.
- not in the list (locked by level, or a secret recipe not obtained yet): skipped. Like the
  stable 菜谱探索, a recipe the list does not show is never tried, so nothing is spent on it.

Slot data (tool, per-slot quality, label and candidates) come from the game catalog
(``cuisine_catalog``), as the plan's do. Rivals follow ``recipe_inventory.alternative_recipes``
at a58ae498: specific dishes outrank mixed ones, and among them a dish of the same or a higher
quality tier claims a set it also fits.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from maapetit.agent.cuisine_catalog import CuisineCatalog, Recipe, load_catalog
from maapetit.agent.next.l3 import (
    FreeCookMacros,
    FreeDish,
    FreeSlot,
    RecipeCatalogMacros,
    Reserve,
    Rival,
    SlotChoice,
    Stack,
    StoveMacros,
)
from maapetit.agent.task_control import TaskStopped

APPLIANCE_KEYS = ("pot", "oven", "juicer")
QUALITY_RANK = {"white": 0, "blue": 1, "purple": 2, "gold": 3}
SLOT_QUALITY = ("normal", "blue", "purple", "gold")
SLOT_QUALITY_NAMES = {"blue": "蓝色", "purple": "紫色", "gold": "金色"}
FREE_SLOT_LIMIT = 3
# What the selected card's action area says about a dish the game has learned.
LEARNED = ("cookable", "daily_full", "no_ingredients")
NOT_LISTED = "菜谱列表里没有找到，没有尝试解锁（按等级解锁的菜要先到等级，秘制菜要先拿到食谱）"


def slot_ranks(requirement: str, limit: int) -> tuple[int, ...]:
    """Background ranks a slot accepts within the quality range (``recipe_inventory.slot_ranks``):
    a plain slot takes any up to ``limit``, a coloured one exactly its colour."""
    if requirement == "normal":
        return tuple(range(limit + 1))
    if requirement in SLOT_QUALITY:
        rank = SLOT_QUALITY.index(requirement)
        if rank <= limit:
            return (rank,)
    return ()


def _mixed(recipe: Recipe) -> bool:
    return any("veg_dish" in slot.accepts for slot in recipe.slots)


def _requirements(recipe: Recipe) -> list[str]:
    return [str(slot.quality) for slot in recipe.slots]


def _groups(recipe: Recipe) -> list[tuple[str, ...]]:
    """The candidates of each slot; empty when the catalog lists none for the dish."""
    if all(slot.names is None for slot in recipe.slots):
        return []
    return [slot.names or () for slot in recipe.slots]


class UnlockData:
    """Tool, per-slot quality and slot candidates of every recipe, by recipe id (the catalog's
    ``Recipe``)."""

    def __init__(self, recipes: Mapping[str, Recipe]):
        self.recipes = recipes

    @classmethod
    def load(cls, catalog: CuisineCatalog | None = None) -> "UnlockData":
        """From the game catalog (the bundled one by default)."""
        return cls((catalog or load_catalog()).recipes)

    def rivals(self, name: str) -> tuple[Rival, ...]:
        dish = self.recipes[name]
        own = _groups(dish)
        tier = max((SLOT_QUALITY.index(q) for q in _requirements(dish) if q in SLOT_QUALITY), default=0)
        mixed = _mixed(dish)
        found = []
        for other, recipe in self.recipes.items():
            groups = _groups(recipe)
            if other == name or not groups or len(groups) != len(own):
                continue
            if recipe.appliance != dish.appliance:
                continue
            other_mixed = _mixed(recipe)
            if not mixed and other_mixed:
                continue  # a specific dish outranks a mixed one
            requirements = _requirements(recipe)
            if len(requirements) != len(groups) or not all(q in SLOT_QUALITY for q in requirements):
                continue
            if (mixed and not other_mixed) or max(SLOT_QUALITY.index(q) for q in requirements) >= tier:
                found.append(Rival(other, tuple((frozenset(group), slot_ranks(q, 3))
                                                for group, q in zip(groups, requirements))))
        return tuple(found)

    def dish(self, name: str, tab: Callable[[str], int], max_rank: int, choices: Sequence[SlotChoice] = (),
             keep: Mapping[str, Reserve] | None = None) -> tuple[FreeDish | None, str]:
        """What free cooking needs to make ``name``, or None and why it cannot. A slot with an
        ingredient chosen in the plan takes only that one; ``keep`` is the reserve by name (per
        star level, with a star range of its own), honoured by every slot here, since the task
        picks every ingredient in free cooking."""
        recipe = self.recipes.get(name)
        groups = _groups(recipe) if recipe is not None else []
        if recipe is None or not groups:
            return None, "缺少这道菜的槽位资料"
        if recipe.appliance not in APPLIANCE_KEYS:
            return None, "缺少这道菜的厨具资料"
        if len(groups) > FREE_SLOT_LIMIT:
            return None, (f"自由烹饪最多放 {FREE_SLOT_LIMIT} 份食材，这道菜要 {len(groups)} 格；"
                          "请在菜谱列表里点「探索菜肴」手动解锁")
        chosen = {choice.index: choice.name for choice in choices}
        free_slots = []
        for index, (slot, group) in enumerate(zip(recipe.slots, groups)):
            requirement = str(slot.quality)
            ranks = slot_ranks(requirement, max_rank)
            if not ranks:
                color = SLOT_QUALITY_NAMES.get(requirement, requirement)
                return None, f"第 {index + 1} 格要{color}食材，超出「食材品质范围」"
            candidates = (chosen[index],) if index in chosen else tuple(dict.fromkeys(group))
            free_slots.append(FreeSlot(slot.label or f"第 {index + 1} 格", candidates, ranks))
        names = sorted({candidate for slot in free_slots for candidate in slot.candidates})
        reserve = {name: kept for name, kept in (keep or {}).items() if not kept.empty}  # an empty one would hide a choice's
        for choice in choices:
            reserve.setdefault(choice.name, choice.reserve)
        return FreeDish(name, recipe.appliance, tuple(free_slots), tuple((n, tab(n)) for n in names),
                        self.rivals(name),
                        tuple((n, reserve[n]) for n in names if n in reserve and not reserve[n].empty)), ""


@dataclass(frozen=True)
class UnlockOutcome:
    """``unlocked``: learned by this cook. ``already``: the game knew it. ``skipped``: not
    unlocked (said why). ``stop``: the plan cannot go on. ``used`` holds the ingredients a
    free-cooking attempt actually spent (empty when nothing was cooked)."""

    status: Literal["unlocked", "already", "skipped", "stop"]
    text: str
    stop_reason: str = ""
    used: tuple[Stack, ...] = ()


class Unlocker:
    """The 解锁 step of one plan entry, over the plan's recipe list and stove macros."""

    def __init__(self, catalog: RecipeCatalogMacros, free: FreeCookMacros, stove: StoveMacros,
                 data: UnlockData, record: Callable[[str], None]):
        self._catalog = catalog
        self._free = free
        self._stove = stove
        self._data = data
        self._record = record

    def _mark(self, name: str) -> str:
        """Write the unlock into the account record; the note to add when that failed."""
        try:
            self._record(name)
        except TaskStopped:
            raise
        except (OSError, RuntimeError, ValueError) as error:  # a lost record must not end the plan
            self._stove.log(f"「{name}」已解锁，但写入料理记录失败（{type(error).__name__}）。")
            return "，写入料理记录失败"
        return ""

    def run(self, name: str, category: str, names: Collection[str], *,
            tab: Callable[[str], int], max_quality: str, max_stars: int,
            choices: Sequence[SlotChoice] = (), keep: Mapping[str, Reserve] | None = None) -> UnlockOutcome:
        catalog, stove = self._catalog, self._stove
        catalog.enter_catalog()
        if not catalog.select_dish(name, category, names):
            return UnlockOutcome("skipped", NOT_LISTED)
        status = stove.dish_status()
        if status is None:
            return UnlockOutcome("stop", "烹饪界面已关闭", "cooking_ui_closed")
        if status in LEARNED:
            return UnlockOutcome("already", "已经学会，记为已解锁" + self._mark(name))
        if status != "unlearned":
            return UnlockOutcome("skipped", "菜谱卡片的状态没看清，没有尝试解锁")
        max_rank = QUALITY_RANK.get(max_quality, 1)
        dish, why = self._data.dish(name, tab, max_rank, choices, keep)
        if dish is None:
            return UnlockOutcome("skipped", f"没有解锁：{why}")
        stove.log(f"「{name}」还没学会，到自由烹饪做一份来解锁。")
        self._free.enter()
        result = self._free.unlock(dish, max_stars=max_stars, allow_hq=max_rank >= 2)
        used = "、".join(unit.describe() for unit in result.used)
        if result.outcome == "unlocked":
            return UnlockOutcome("unlocked", f"已解锁（自由烹饪用了{used}）" + self._mark(name), used=result.used)
        if result.outcome == "skipped":
            return UnlockOutcome("skipped", f"没有解锁：{result.reason}")
        # One cook went through without a page naming the dish: the recipe list has the last word.
        catalog.enter_catalog()
        if catalog.select_dish(name, category, names) and stove.dish_status() in LEARNED:
            return UnlockOutcome("unlocked", f"已解锁（{result.reason}，菜谱列表里已经能做）" + self._mark(name),
                                 used=result.used)
        return UnlockOutcome("skipped", f"用{used}做了一次自由烹饪，但没有确认解锁：{result.reason}", used=result.used)
