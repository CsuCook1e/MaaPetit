"""Read-only cooking catalog: materials, recipes, slot candidates and unlocks by id.

Built from the bundled data files under ``resource/data``. It never touches the
game window, input or account data, so any task can read it. New cooking code
reads the data through here instead of opening the files itself.

- ``material_prices.json``: materials by id (name, category, quality, prices, tags)
- ``cuisine_recipes.json``: recipes and their slot definitions
- ``cuisine_slot_items.json``: the materials each slot accepts, by name
- ``cuisine_unlocks.json``: how each recipe is unlocked

Recipes have no numeric id in the data yet, so they are keyed by name; the name
is also the recipe's id in ``cuisine_recipes.json`` and in the account record.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from functools import cache
import json
from pathlib import Path
import re
from types import MappingProxyType
from typing import Any, Literal

from maapetit.paths import app_root

type SlotQuality = Literal["normal", "purple", "gold"]
type UnlockKind = Literal["level", "free_cooking", "neighbor_or_quest"]

_LEVEL = re.compile(r"烹饪等级 (\d+)")
_FREE_COOKING = "通过自由烹饪探索"
_NEIGHBOR_OR_QUEST = "邻友或任务食谱"
_FISH_COOKING_TAGS = frozenset({"any_fish", "freshwater_fish", "sea_fish"})


@dataclass(frozen=True, slots=True)
class Material:
    id: int
    name: str
    category: str
    quality: int
    sell_prices: tuple[int, ...]
    cooking_tags: tuple[str, ...]
    buy_price: int | None


@dataclass(frozen=True, slots=True)
class Slot:
    label: str
    accepts: tuple[str, ...]
    quality: SlotQuality
    # Candidate names as the data file lists them, without repeats. None when the
    # data has no list for this recipe (奇迹盛宴, 神秘料理 and a few 秘制 dishes).
    names: tuple[str, ...] | None
    # The same candidates by material id, in that order; names the material table
    # does not know yet are left out here and listed in ``unknown``.
    candidates: tuple[int, ...] | None
    unknown: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Unlock:
    kind: UnlockKind
    level: int | None
    source: str | None
    text: str


@dataclass(frozen=True, slots=True)
class Recipe:
    name: str
    category: str
    appliance: str
    quality: str
    stamina: int
    tags: tuple[str, ...]
    slots: tuple[Slot, ...]
    unlock: Unlock | None


class CuisineCatalog:
    """Materials by id and recipes by name. Immutable once built."""

    def __init__(self, materials: Mapping[int, Material], recipes: Mapping[str, Recipe]):
        self.materials: Mapping[int, Material] = MappingProxyType(dict(materials))
        self.recipes: Mapping[str, Recipe] = MappingProxyType(dict(recipes))
        by_name: dict[str, list[int]] = {}
        for material in self.materials.values():
            by_name.setdefault(material.name, []).append(material.id)
        self._by_name = {name: tuple(ids) for name, ids in by_name.items()}
        using: dict[int, list[Recipe]] = {}
        for recipe in self.recipes.values():
            seen = set()
            for slot in recipe.slots:
                for material_id in slot.candidates or ():
                    if material_id not in seen:
                        seen.add(material_id)
                        using.setdefault(material_id, []).append(recipe)
        self._using = {material_id: tuple(found) for material_id, found in using.items()}

    def material_ids(self, name: str) -> tuple[int, ...]:
        """All ids with this name. A few names repeat across categories."""
        return self._by_name.get(name, ())

    def recipes_using(self, material_id: int) -> tuple[Recipe, ...]:
        """Recipes with a slot that lists this material, in data order."""
        return self._using.get(material_id, ())


def parse_unlock(text: str) -> Unlock:
    if match := _LEVEL.fullmatch(text):
        return Unlock("level", int(match.group(1)), None, text)
    if text == _FREE_COOKING:
        return Unlock("free_cooking", None, None, text)
    head, _, source = text.partition(" · ")
    if head == _NEIGHBOR_OR_QUEST:
        return Unlock("neighbor_or_quest", None, source or None, text)
    raise ValueError(f"Unknown recipe unlock text: {text!r}")


def _material(item: Mapping[str, Any]) -> Material:
    return Material(
        id=int(item["id"]),
        name=str(item["name"]),
        category=str(item["category"]),
        quality=int(item["quality"]),
        sell_prices=tuple(int(price) for price in item["sellPrices"]),
        cooking_tags=tuple(item.get("cookingTags") or ()),
        buy_price=item.get("buyPrice"),
    )


def is_material_allowed_for_appliance(material: Material, appliance: str) -> bool:
    """Fish (aquatic creatures / fish cooking tags) cannot enter a juicer; shellfish and other tools are allowed."""
    if appliance == "juicer":
        if material.category == "aquatic":
            return False
        if any(tag in _FISH_COOKING_TAGS for tag in material.cooking_tags):
            return False
    return True


def _resolve(name: str, by_name: Mapping[str, list[Material]]) -> int | None:
    """The one material a candidate name stands for; None when the table lacks it."""
    found = by_name.get(name, [])
    if len(found) > 1:
        # Candidate lists name materials, so a repeated name (竹子) cannot be told apart.
        raise ValueError(f"Slot candidate {name!r} names {len(found)} materials")
    return found[0].id if found else None


def parse_catalog(
    material_prices: Mapping[str, Any],
    recipes: list[Mapping[str, Any]],
    slot_items: Mapping[str, list[list[str]]],
    unlocks: Mapping[str, str],
) -> CuisineCatalog:
    """Build the catalog from the decoded data files. Raises ValueError on bad data."""
    materials: dict[int, Material] = {}
    by_name: dict[str, list[Material]] = {}
    for item in material_prices["items"]:
        material = _material(item)
        if material.id in materials:
            raise ValueError(f"Duplicate material id: {material.id}")
        materials[material.id] = material
        by_name.setdefault(material.name, []).append(material)

    built: dict[str, Recipe] = {}
    for entry in recipes:
        name = str(entry["name"])
        if name in built:
            raise ValueError(f"Duplicate recipe: {name!r}")
        if str(entry.get("id", name)) != name:
            raise ValueError(f"Recipe {name!r} has id {entry['id']!r}; the catalog keys recipes by name")
        appliance = str(entry["appliance"])
        lists = slot_items.get(name)
        definitions = entry["ingredients"]
        if lists is not None and len(lists) != len(definitions):
            raise ValueError(f"Recipe {name!r} has {len(definitions)} slots but {len(lists)} candidate lists")
        slots = []
        for index, definition in enumerate(definitions):
            names: tuple[str, ...] | None = None
            candidates: tuple[int, ...] | None = None
            unknown: list[str] = []
            if lists is not None:
                raw_names = tuple(dict.fromkeys(str(candidate) for candidate in lists[index]))
                kept_names: list[str] = []
                ids: list[int] = []
                for candidate in raw_names:
                    material_id = _resolve(candidate, by_name)
                    if material_id is None:
                        kept_names.append(candidate)
                        unknown.append(candidate)
                    elif is_material_allowed_for_appliance(materials[material_id], appliance):
                        kept_names.append(candidate)
                        if material_id not in ids:
                            ids.append(material_id)
                names = tuple(kept_names)
                candidates = tuple(ids)
            slots.append(Slot(
                label=str(definition["label"]),
                accepts=tuple(definition["accepts"]),
                quality=definition["quality"],
                names=names,
                candidates=candidates,
                unknown=tuple(unknown),
            ))
        text = unlocks.get(name)
        built[name] = Recipe(
            name=name,
            category=str(entry["category"]),
            appliance=appliance,
            quality=str(entry["quality"]),
            stamina=int(entry["stamina"]),
            tags=tuple(entry["tags"]),
            slots=tuple(slots),
            unlock=parse_unlock(text) if text is not None else None,
        )
    strays = sorted(set(slot_items).union(unlocks).difference(built))
    if strays:
        raise ValueError(f"Candidate or unlock data for unknown recipes: {strays}")
    return CuisineCatalog(materials, built)


@cache
def _load(data_dir: Path) -> CuisineCatalog:
    def read(name: str, default: Any = None) -> Any:
        path = data_dir / name
        if default is not None and not path.is_file():
            return default
        return json.loads(path.read_text(encoding="utf-8-sig"))

    # Candidate lists and unlocks are optional: without them the slots and
    # unlocks are simply unknown, and the rest of the catalog still loads.
    return parse_catalog(
        read("material_prices.json"),
        read("cuisine_recipes.json"),
        read("cuisine_slot_items.json", {}),
        read("cuisine_unlocks.json", {}),
    )


def load_catalog(data_dir: Path | None = None) -> CuisineCatalog:
    """The bundled catalog, read once per directory."""
    return _load((data_dir or app_root() / "resource" / "data").resolve())
