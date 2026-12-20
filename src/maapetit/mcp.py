"""MaaPetit MCP server: lets a user's own AI tool help with first-time setup.

Speaks MCP over stdio with the standard library only, so the bundled Python runs it.
Reading is always available. Writing needs --allow-write and the app to be closed,
because the app keeps its config in memory and would overwrite the change on save.
Nothing here starts tasks, controls the game or contacts the network.
"""
from datetime import datetime
import argparse
import errno
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from uuid import uuid4

from maapetit.agent.runtime_paths import data_directory
from maapetit.paths import app_root

ROOT = app_root()
DATA_DIR = data_directory(ROOT)
CONFIG = DATA_DIR / "config" / "mxu-MaaPetit.json"
BACKUPS = DATA_DIR / "config" / "ai-backups"
MANUAL = ROOT / "docs" / "manual.md"
_DEFAULT_MANUAL = MANUAL
PROTOCOL_VERSION = "2025-06-18"
MAX_BACKUPS = 20
# Not safe to turn on for users: they exist for development and need manual setup.
HIDDEN_GROUPS = {"developer", "developer_zhaoxi", "developer_xinghai"}
ROUTE_TEST_ENTRY = "MaaPetit_RouteTest"
LINUX_APP_NAMES = {"maapetit", "mxu"}


class ToolError(Exception):
    """A problem the AI can explain to the user or correct."""


class InvalidParamsError(Exception):
    """The request parameters cannot be passed to an MCP method."""


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def load_interface():
    data = read_json(ROOT / "interface.json")
    translations = {}
    languages = data.get("languages") or {}
    for lang_key in ("zh_cn", "en_us"):
        rel = languages.get(lang_key)
        if rel and (ROOT / rel).is_file():
            translations = read_json(ROOT / rel)
            break

    def resolve(value):
        if isinstance(value, str) and value.startswith("$"):
            return translations.get(value[1:], value[1:])
        if isinstance(value, list):
            return [resolve(item) for item in value]
        if isinstance(value, dict):
            return {k: (resolve(v) if k in ("label", "description", "pattern_msg", "min_filled_msg") else v) for k, v in value.items()}
        return value

    def resolve_tree(obj):
        if isinstance(obj, list):
            return [resolve_tree(item) for item in obj]
        if isinstance(obj, dict):
            return {
                k: (resolve(v) if k in ("label", "description", "pattern_msg", "min_filled_msg") else resolve_tree(v))
                for k, v in obj.items()
            }
        return obj

    tasks, options, presets, pretasks, global_options = (
        list(data.get("task", [])), dict(data.get("option", {})), list(data.get("preset", [])),
        list(data.get("pretask", [])), list(data.get("global_option", [])))
    for name in data.get("import", []):
        part = read_json(ROOT / name)
        tasks += part.get("task", [])
        options.update(part.get("option", {}))
        presets += part.get("preset", [])
        pretasks += part.get("pretask", [])
        global_options += part.get("global_option", [])
    return {
        "version": data.get("version"),
        "tasks": resolve_tree(tasks),
        "options": resolve_tree(options),
        "presets": resolve_tree(presets),
        "pretasks": resolve_tree(pretasks),
        "global_options": global_options,
    }


def visible(task):
    if task.get("developer_only") is True or task.get("entry") == ROUTE_TEST_ENTRY:
        return False
    return not HIDDEN_GROUPS.intersection(task.get("group", []))


LEGACY_START_GAME_NAMES = frozenset({"__MXU_PRETASK__start_game", "__MXU_PRETASK__start_game_macos"})


def canonical_task_name(name):
    if isinstance(name, str) and name in LEGACY_START_GAME_NAMES:
        return "start_game"
    return name


def task_definitions(interface):
    definitions = {task["name"]: task for task in interface["tasks"]}
    for item in interface["pretasks"]:
        definitions[f"__MXU_PRETASK__{item.get('name') or item.get('exec')}"] = {**item, "name": f"__MXU_PRETASK__{item.get('name') or item.get('exec')}"}
    return definitions


def option_keys(option_key, options, found=None):
    """An option and every option nested under its cases."""
    found = [] if found is None else found
    if option_key in found or option_key not in options:
        return found
    found.append(option_key)
    for case in options[option_key].get("cases", []):
        for nested in case.get("option", []):
            option_keys(nested, options, found)
    return found


def _password_field_names(definition):
    if not isinstance(definition, dict) or definition.get("type") != "input":
        return set()
    return {
        item["name"]
        for item in definition.get("inputs", [])
        if isinstance(item, dict) and item.get("password") is True and isinstance(item.get("name"), str)
    }


_YES_CASE_NAMES = frozenset({"Yes", "yes", "Y", "y"})
_NO_CASE_NAMES = frozenset({"No", "no", "N", "n"})


def _is_visible_entry(entry, definitions):
    if not isinstance(entry, dict):
        return False
    defn = definitions.get(canonical_task_name(entry.get("taskName")))
    return defn is None or visible(defn)


def _visible_task_entries(page, definitions):
    return [
        (raw_idx, entry)
        for raw_idx, entry in enumerate(page.get("tasks", []))
        if _is_visible_entry(entry, definitions)
    ]


def _summarize_page_tasks(page, definitions):
    return [
        {
            "index": vis_idx,
            "id": entry.get("id"),
            "task": canonical_task_name(entry.get("taskName")),
            "enabled": bool(entry.get("enabled", False)),
        }
        for vis_idx, (_, entry) in enumerate(_visible_task_entries(page, definitions))
    ]


def _find_duplicates(items):
    seen = set()
    dups = []
    for item in items:
        if item in seen and item not in dups:
            dups.append(item)
        seen.add(item)
    return dups


def _new_task_id(used_ids):
    while True:
        candidate = uuid4().hex[:7]
        if candidate not in used_ids:
            used_ids.add(candidate)
            return candidate


def _resolve_preset_task_def(raw_name, definitions):
    if not isinstance(raw_name, str) or not raw_name:
        return None, None
    canonical = canonical_task_name(raw_name)
    task_def = (
        definitions.get(canonical)
        or definitions.get(raw_name)
        or definitions.get(f"__MXU_PRETASK__{raw_name}")
    )
    if not task_def or not visible(task_def):
        return None, None
    return canonical_task_name(task_def["name"]), task_def


def _find_switch_case(cases, is_checked):
    target = _YES_CASE_NAMES if is_checked else _NO_CASE_NAMES
    for case in cases or []:
        if isinstance(case, dict) and case.get("name") in target:
            return case
    return None


def _default_option_value(definition):
    kind = definition.get("type", "select")
    if kind == "input":
        return {
            "type": "input",
            "values": {
                item["name"]: item.get("default") or ""
                for item in definition.get("inputs", [])
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            },
        }
    if kind == "hotkey":
        return {
            "type": "hotkey",
            "values": {
                item["name"]: item.get("default") or ""
                for item in definition.get("hotkeys", [])
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            },
        }
    if kind == "switch":
        cases = definition.get("cases", [])
        default_case = definition.get("default_case") or (cases[0]["name"] if cases else "Yes")
        return {"type": "switch", "value": default_case in _YES_CASE_NAMES}
    if kind == "checkbox":
        default_cases = definition.get("default_case") or []
        return {"type": "checkbox", "caseNames": list(default_cases)}
    cases = definition.get("cases", [])
    default_case = definition.get("default_case") or (cases[0]["name"] if cases else "")
    return {"type": "select", "caseName": default_case}


def _initialize_option_values(keys, all_options, result=None, visited=None):
    result = {} if result is None else result
    visited = set() if visited is None else visited
    for key in keys or []:
        opt_def = all_options.get(key)
        if not isinstance(opt_def, dict) or key in visited:
            continue
        visited.add(key)
        current = result.setdefault(key, _default_option_value(opt_def))
        kind = opt_def.get("type", "select")
        cases = opt_def.get("cases")
        if kind in ("switch", "select") and isinstance(cases, list):
            if kind == "switch":
                selected_case = _find_switch_case(
                    cases,
                    isinstance(current, dict) and current.get("type") == "switch" and bool(current.get("value")),
                )
            else:
                case_name = (
                    current.get("caseName")
                    if isinstance(current, dict) and current.get("type") == "select"
                    else (cases[0]["name"] if cases else None)
                )
                selected_case = next((c for c in cases if isinstance(c, dict) and c.get("name") == case_name), None)
            nested = selected_case.get("option") if isinstance(selected_case, dict) else None
            if nested:
                _initialize_option_values(nested, all_options, result, visited)
    return result


def _convert_preset_option_value(option_key, preset_value, all_options):
    """Convert an interface.json preset option override to stored OptionValue, never writing password fields."""
    opt_def = all_options.get(option_key)
    if not isinstance(opt_def, dict):
        return None
    kind = opt_def.get("type", "select")
    if kind == "switch":
        if isinstance(preset_value, bool):
            return {"type": "switch", "value": preset_value}
        if isinstance(preset_value, str):
            return {"type": "switch", "value": preset_value in _YES_CASE_NAMES}
        return None
    if kind == "checkbox" and isinstance(preset_value, list):
        valid_names = {c["name"] for c in opt_def.get("cases", []) if isinstance(c, dict) and "name" in c}
        return {
            "type": "checkbox",
            "caseNames": [name for name in preset_value if isinstance(name, str) and name in valid_names],
        }
    if kind == "input" and isinstance(preset_value, dict):
        password_fields = _password_field_names(opt_def)
        merged = {}
        for item in opt_def.get("inputs", []):
            if not isinstance(item, dict) or not isinstance(item.get("name"), str):
                continue
            name = item["name"]
            if name in password_fields:
                merged[name] = item.get("default") or ""
            elif isinstance(preset_value.get(name), str):
                merged[name] = preset_value[name]
            else:
                merged[name] = item.get("default") or ""
        return {"type": "input", "values": merged}
    if kind == "hotkey" and isinstance(preset_value, dict):
        merged = {}
        for item in opt_def.get("hotkeys", []):
            if not isinstance(item, dict) or not isinstance(item.get("name"), str):
                continue
            name = item["name"]
            if isinstance(preset_value.get(name), str):
                merged[name] = preset_value[name]
            else:
                merged[name] = item.get("default") or ""
        return {"type": "hotkey", "values": merged}
    if kind == "select" and isinstance(preset_value, str):
        valid_names = {c["name"] for c in opt_def.get("cases", []) if isinstance(c, dict) and "name" in c}
        if preset_value in valid_names:
            return {"type": "select", "caseName": preset_value}
        return None
    return None


def _preserve_task_secrets(option_values, existing_tasks, all_options):
    """Carry over existing encryptedValues / password field values onto rebuilt preset tasks."""
    for existing_task in existing_tasks:
        existing_opts = existing_task.get("optionValues")
        if not isinstance(existing_opts, dict):
            continue
        for opt_key, existing_val in existing_opts.items():
            if not isinstance(existing_val, dict) or existing_val.get("type") != "input":
                continue
            opt_def = all_options.get(opt_key)
            password_fields = _password_field_names(opt_def)
            raw_enc = existing_val.get("encryptedValues")
            existing_enc = (
                {k: v for k, v in raw_enc.items() if isinstance(k, str) and isinstance(v, str) and v}
                if isinstance(raw_enc, dict)
                else {}
            )
            raw_vals = existing_val.get("values")
            existing_vals = raw_vals if isinstance(raw_vals, dict) else {}
            secret_fields = password_fields | set(existing_enc.keys())
            if not secret_fields:
                continue
            has_secret = bool(existing_enc) or any(
                isinstance(existing_vals.get(name), str) and existing_vals[name].strip()
                for name in secret_fields
            )
            if not has_secret:
                continue
            target = option_values.get(opt_key)
            if not isinstance(target, dict) or target.get("type") != "input":
                target = _default_option_value(opt_def) if isinstance(opt_def, dict) else {"type": "input", "values": {}}
                option_values[opt_key] = target
            raw_target_vals = target.get("values")
            if isinstance(raw_target_vals, dict):
                target_vals = raw_target_vals
            else:
                target_vals = {}
                target["values"] = target_vals
            target_enc = target.get("encryptedValues")
            if not isinstance(target_enc, dict):
                target_enc = {}
            for name in secret_fields:
                if name in existing_enc and name not in target_enc:
                    target_enc[name] = existing_enc[name]
                    target_vals[name] = ""
                if (
                    name not in target_enc
                    and isinstance(existing_vals.get(name), str)
                    and not str(target_vals.get(name) or "").strip()
                ):
                    target_vals[name] = existing_vals[name]
            if target_enc:
                target["encryptedValues"] = target_enc


def _redact_preset_option_value(definition, raw_value):
    """Redact password fields and strip encryptedValues in preset summaries returned by list_presets."""
    if isinstance(raw_value, list):
        return list(raw_value)
    if not isinstance(raw_value, dict):
        return raw_value
    if "values" in raw_value or "encryptedValues" in raw_value:
        return _redact_option_value(definition, raw_value)
    password_fields = _password_field_names(definition)
    if not password_fields:
        return dict(raw_value)
    return {
        key: ("[REDACTED]" if str(val or "").strip() else "") if key in password_fields else val
        for key, val in raw_value.items()
    }


def _visible_presets(interface, definitions):
    options_defs = interface.get("options", {})
    result = []
    for preset in interface.get("presets", []):
        if not isinstance(preset, dict) or not isinstance(preset.get("name"), str) or not preset["name"]:
            continue
        visible_tasks = []
        for item in preset.get("task", []):
            if not isinstance(item, dict):
                continue
            task_name, task_def = _resolve_preset_task_def(item.get("name"), definitions)
            if not task_name or not task_def:
                continue
            raw_opts = item.get("option")
            safe_opts = {}
            if isinstance(raw_opts, dict):
                for opt_key, opt_val in raw_opts.items():
                    safe_opts[opt_key] = _redact_preset_option_value(options_defs.get(opt_key), opt_val)
            visible_tasks.append({
                "task": task_name,
                "label": task_def.get("label"),
                "enabled": item.get("enabled", True) is not False,
                "task_def": task_def,
                "raw_options": raw_opts if isinstance(raw_opts, dict) else {},
                "redacted_options": safe_opts,
            })
        if not visible_tasks:
            continue
        result.append({
            "name": preset["name"],
            "label": preset.get("label") or preset["name"],
            "description": preset.get("description"),
            "tasks": visible_tasks,
        })
    return result


def _redact_option_value(definition, stored):
    """Strip encryptedValues and mask password fields before returning option values via MCP."""
    if not isinstance(stored, dict):
        return stored
    password_fields = _password_field_names(definition)
    raw_encrypted = stored.get("encryptedValues")
    has_encrypted_field = "encryptedValues" in stored
    encrypted_map = raw_encrypted if isinstance(raw_encrypted, dict) else {}
    secret_fields = password_fields | {k for k in encrypted_map if isinstance(k, str)}
    if not secret_fields and not has_encrypted_field:
        return stored

    redacted = {k: v for k, v in stored.items() if k not in ("values", "encryptedValues")}
    raw_values = stored.get("values")
    values_map = raw_values if isinstance(raw_values, dict) else {}
    safe_values = {}
    for name, val in values_map.items():
        if name in secret_fields:
            is_set = bool(str(val or "").strip() or str(encrypted_map.get(name) or "").strip())
            safe_values[name] = "[REDACTED]" if is_set else ""
        else:
            safe_values[name] = val

    configured = {}
    ordered_secrets = [
        item["name"]
        for item in (definition.get("inputs", []) if isinstance(definition, dict) else [])
        if isinstance(item, dict) and item.get("name") in secret_fields
    ]
    for name in sorted(secret_fields):
        if name not in ordered_secrets:
            ordered_secrets.append(name)
    for name in ordered_secrets:
        is_set = bool(str(values_map.get(name) or "").strip() or str(encrypted_map.get(name) or "").strip())
        configured[name] = is_set
        if name not in safe_values and is_set:
            safe_values[name] = "[REDACTED]"

    if isinstance(raw_values, dict) or safe_values:
        redacted["values"] = safe_values
    if configured:
        redacted["configuredSecrets"] = configured
    return redacted


def describe_option(key, definition):
    kind = definition.get("type", "select")
    result = {"key": key, "type": kind, "label": definition.get("label"),
              "description": definition.get("description")}
    if kind in ("select", "checkbox"):
        result["cases"] = [{"name": case["name"], "label": case.get("label")} for case in definition.get("cases", [])]
        result["default"] = definition.get("default_case")
    elif kind == "switch":
        result["default"] = definition.get("default_case")
    elif kind in ("input", "hotkey"):
        entries = definition.get("inputs" if kind == "input" else "hotkeys", [])
        result["fields"] = [
            {
                "name": item["name"],
                "label": item.get("label"),
                "default": item.get("default"),
                "format": item.get("pattern_msg"),
                **({"password": True} if kind == "input" and item.get("password") is True else {}),
            }
            for item in entries
        ]
        if definition.get("min_filled"):
            result["min_filled"] = definition["min_filled"]
        if definition.get("min_filled_msg"):
            result["min_filled_msg"] = definition["min_filled_msg"]
    return result


def _linux_running(proc_root=Path("/proc")):
    """Inspect /proc on Linux for MaaPetit/mxu processes. Fail-closed on error."""
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return True
    self_pid = str(os.getpid())
    for entry in entries:
        if not entry.name.isdigit() or entry.name == self_pid:
            continue
        identified = False
        exited = False
        try:
            comm = (entry / "comm").read_text(encoding="utf-8", errors="ignore").strip().lower()
            identified = True
            if comm in LINUX_APP_NAMES:
                return True
        except (FileNotFoundError, ProcessLookupError):
            exited = True
        except OSError as err:
            if err.errno in (errno.ENOENT, errno.ESRCH):
                exited = True
        if not exited:
            try:
                raw_cmd = (entry / "cmdline").read_bytes()
                identified = True
                if raw_cmd:
                    argv0 = raw_cmd.split(b"\0", 1)[0].decode("utf-8", errors="ignore")
                    if Path(argv0).name.lower() in LINUX_APP_NAMES:
                        return True
            except (FileNotFoundError, ProcessLookupError):
                exited = True
            except OSError as err:
                if err.errno in (errno.ENOENT, errno.ESRCH):
                    exited = True
        if not identified and not exited:
            return True
    return False


def _macos_running():
    """Detect whether the MaaPetit desktop client is running on macOS."""
    try:
        res = subprocess.run(
            ["/bin/ps", "-axo", "comm="],
            capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return True
    if res.returncode != 0:
        return True
    for line in res.stdout.splitlines():
        name = Path(line.strip()).name.lower()
        if name in LINUX_APP_NAMES:
            return True
    return False


def running():
    """Whether the app holds the config. Unknown counts as running, so writes stay safe."""
    if os.name == "nt":
        try:
            # tasklist can use the Windows code page even in Python's UTF-8 mode.
            # Only the ASCII image name is needed, so keep the output as bytes.
            res = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq MaaPetit.exe", "/NH"],
                capture_output=True, timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except (OSError, subprocess.SubprocessError):
            return True
        if res.returncode != 0 or not res.stdout:
            return True
        return b"maapetit.exe" in res.stdout.lower()
    if sys.platform.startswith("linux"):
        return _linux_running()
    if sys.platform == "darwin":
        return _macos_running()
    return True


def load_config():
    if not CONFIG.is_file():
        return None
    return read_json(CONFIG)


def page_of(config, page):
    if config is None:
        raise ToolError("还没有配置文件。请先打开一次 MaaPetit，完成首次设置后关闭，再继续。")
    instances = config.get("instances", [])
    matches = [item for item in instances if item.get("name") == page or item.get("id") == page]
    if len(matches) != 1:
        raise ToolError(f"找不到配置页「{page}」。现有配置页：{[item.get('name') for item in instances]}")
    return matches[0]


def task_of(page, task_name):
    target = canonical_task_name(task_name)
    tasks = [task for task in page.get("tasks", []) if canonical_task_name(task.get("taskName")) == target]
    if not tasks:
        raise ToolError(f"配置页「{page.get('name')}」没有任务 {target}，可以用 add_task 添加。")
    return tasks[0]


def checked_value(key, definition, value, existing=None):
    """Convert a plain JSON value to the app's stored form, or explain what is wrong."""
    kind = definition.get("type", "select")
    if kind == "switch":
        if not isinstance(value, bool):
            raise ToolError(f"选项 {key} 需要 true 或 false。")
        return {"type": "switch", "value": value}
    names = [case["name"] for case in definition.get("cases", [])]
    if kind == "select":
        if value not in names:
            raise ToolError(f"选项 {key} 只能选择 {names}。")
        return {"type": "select", "caseName": value}
    if kind == "checkbox":
        if not isinstance(value, list) or any(item not in names for item in value):
            raise ToolError(f"选项 {key} 需要从 {names} 中选择的数组。")
        return {"type": "checkbox", "caseNames": value}
    if kind in ("input", "hotkey"):
        entries = definition.get("inputs" if kind == "input" else "hotkeys", [])
        password_fields = _password_field_names(definition) if kind == "input" else set()
        if not isinstance(value, dict) or any(not isinstance(item, str) for item in value.values()):
            raise ToolError(f"选项 {key} 需要字段名到字符串的对象：{[item['name'] for item in entries]}")
        allowed = {item["name"]: item for item in entries}
        min_filled = int(definition.get("min_filled") or 0)
        normalized = {}
        for name, text in value.items():
            if name not in allowed:
                raise ToolError(f"选项 {key} 没有字段 {name}。")
            if name in password_fields:
                raise ToolError(f"选项 {key}.{name} 是加密敏感字段，不能通过 MCP 修改；请在 MaaPetit 桌面客户端内手动设置。")
            cleaned = text.strip()
            pattern = allowed[name].get("verify")
            if pattern and (cleaned or min_filled <= 0) and not re.search(pattern, cleaned):
                raise ToolError(f"{key}.{name} 的值不符合要求：{allowed[name].get('pattern_msg') or pattern}")
            normalized[name] = cleaned
        if password_fields and entries and all(item["name"] in password_fields for item in entries):
            raise ToolError(f"选项 {key} 仅包含加密敏感字段，不能通过 MCP 修改；请在 MaaPetit 桌面客户端内手动设置。")

        existing_values = {}
        preserved_encrypted = {}
        if isinstance(existing, dict) and existing.get("type") == kind:
            if isinstance(existing.get("values"), dict):
                existing_values = existing["values"]
            if kind == "input" and isinstance(existing.get("encryptedValues"), dict):
                preserved_encrypted = {
                    k: v for k, v in existing["encryptedValues"].items()
                    if isinstance(k, str) and isinstance(v, str)
                }

        merged = {}
        for item in entries:
            field_name = item["name"]
            if field_name in password_fields:
                merged[field_name] = (
                    existing_values[field_name]
                    if isinstance(existing_values.get(field_name), str)
                    else item.get("default", "")
                )
            elif field_name in normalized:
                merged[field_name] = normalized[field_name]
            else:
                merged[field_name] = item.get("default", "")

        if min_filled > 0:
            filled = sum(
                1 for item in entries
                if str(merged.get(item["name"], "")).strip()
                or str(preserved_encrypted.get(item["name"], "")).strip()
            )
            if filled < min_filled:
                raise ToolError(definition.get("min_filled_msg") or f"选项 {key} 至少需要填写 {min_filled} 项。")
        stored = {"type": kind, "values": merged}
        if preserved_encrypted:
            stored["encryptedValues"] = preserved_encrypted
        return stored
    raise ToolError(f"选项 {key} 的类型 {kind} 暂不支持修改。")


_BACKUP_SECRETS = {"cdk", "cdkEncrypted", "githubPat", "githubPatEncrypted"}
_BACKUP_METADATA = {"cdkLast4", "cdkConfigured", "githubPatLast4", "githubPatConfigured"}


def _remove_legacy_webhooks(config):
    settings = config.get("settings")
    if not isinstance(settings, dict):
        return
    had_url = "runResultWebhook" in settings
    settings.pop("runResultWebhook", None)
    notification = settings.get("externalNotification")
    if not isinstance(notification, dict) or not isinstance(notification.get("configs"), list):
        return
    channels = notification["configs"]
    kept = [c for c in channels if not isinstance(c, dict) or c.get("type") != "legacyWebhook"]
    notification["configs"] = kept
    if not kept and (channels or had_url) and isinstance(notification.get("delivery"), dict):
        notification["delivery"]["enable"] = False


def _prepare_backup(value, parent=""):
    """Keep local v2 envelopes for rollback, never copy legacy secrets."""
    if isinstance(value, list):
        for item in value:
            _prepare_backup(item, parent)
    elif isinstance(value, dict):
        for key, child in list(value.items()):
            sensitive = (
                parent == "encryptedValues"
                or key in {"runResultWebhook", "appSecret", "headers", "body", "args"}
                or (key == "url" and (parent != "proxy" or "@" in str(child)))
            )
            sealed = isinstance(child, str) and child.startswith("enc:v2:")
            secret = key in _BACKUP_SECRETS
            if child and (secret or (sensitive and not sealed)):
                raise ToolError("旧配置含无法完整备份的敏感字段，请先在桌面端保存配置并关闭软件，再重试。")
            if secret or key in _BACKUP_METADATA:
                del value[key]
            else:
                _prepare_backup(child, key)


def _display_backup_path(backup: Path) -> str:
    """Format backup path safely even when DATA_DIR lives outside ROOT (e.g. MAAPETIT_DATA_DIR / macOS .app)."""
    for base in (ROOT, DATA_DIR):
        try:
            return str(backup.relative_to(base))
        except ValueError:
            pass
        try:
            return str(backup.resolve().relative_to(base.resolve()))
        except (OSError, ValueError):
            continue
    return str(backup)


def save_config(config):
    """Back up, then replace in one step, so a failure leaves the old file intact."""
    BACKUPS.mkdir(parents=True, exist_ok=True)
    backup = BACKUPS / f"mxu-MaaPetit-{datetime.now():%Y%m%d-%H%M%S}-{uuid4().hex[:6]}.json"
    previous = read_json(CONFIG)
    _remove_legacy_webhooks(previous)
    _prepare_backup(previous)
    backup.write_text(json.dumps(previous, ensure_ascii=False, indent=2), encoding="utf-8")
    for old in sorted(BACKUPS.glob("mxu-MaaPetit-*.json"))[:-MAX_BACKUPS]:
        old.unlink(missing_ok=True)
    handle, temp = tempfile.mkstemp(dir=CONFIG.parent, prefix=".mxu-ai-", suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            _remove_legacy_webhooks(config)
            json.dump(config, stream, ensure_ascii=False, indent=2)
        os.replace(temp, CONFIG)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise
    return _display_backup_path(backup)


# ---------- Reading ----------

def get_setup_status(_):
    interface = load_interface()
    definitions = task_definitions(interface)
    config = load_config()
    is_running = running()
    status = {
        "version": interface["version"], "app_running": is_running, "config_exists": config is not None,
        "can_write": ALLOW_WRITE and not is_running and config is not None, "write_enabled": ALLOW_WRITE,
        "first_run_notice_confirmed": False, "pages": [],
        "requirements": ["游戏画面为 16:9 窗口模式（推荐 1920×1080 或 1280×720）、16:10 全屏或 21:9 超宽屏；画面配置会按窗口分辨率自动识别",
                         "若游戏以管理员权限运行，请同样以管理员权限启动 MaaPetit",
                         "核对「设置 → 运行与快捷键 → 游戏键位与对话辅助」符合当前操作习惯",
                         "所选任务涉及的界面或地图功能（如星空街市、足迹手册）已在游戏内解锁"],
    }
    if config:
        status["first_run_notice_confirmed"] = bool(config.get("settings", {}).get("setupVersion"))
        status["pages"] = [{"name": page.get("name"), "tasks": [
            {"task": canonical_task_name(task.get("taskName")), "enabled": task.get("enabled", False)}
            for task in page.get("tasks", [])
            if (defn := definitions.get(canonical_task_name(task.get("taskName")))) is None or visible(defn)
        ]} for page in config.get("instances", [])]
    return status


def list_tasks(_):
    interface = load_interface()
    definitions = task_definitions(interface)
    return [{"name": name, "label": task.get("label"), "description": task.get("description"),
             "group": task.get("group", []), "default_enabled": task.get("default_check", False),
             "options": task.get("option", [])}
            for name, task in definitions.items() if visible(task)]


def list_presets(_):
    interface = load_interface()
    definitions = task_definitions(interface)
    return [
        {
            "name": preset["name"],
            "label": preset["label"],
            "description": preset["description"],
            "tasks": [
                {
                    "task": item["task"],
                    "label": item["label"],
                    "enabled": item["enabled"],
                    "options": item["redacted_options"],
                }
                for item in preset["tasks"]
            ],
        }
        for preset in _visible_presets(interface, definitions)
    ]


def get_task_options(args):
    interface = load_interface()
    task_name = canonical_task_name(args["task"])
    task = task_definitions(interface).get(task_name)
    if not task or not visible(task):
        raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
    keys = []
    for key in task.get("option", []):
        option_keys(key, interface["options"], keys)
    result = {"options": [describe_option(key, interface["options"][key]) for key in keys]}
    page = args.get("page")
    if page:
        saved = task_of(page_of(load_config(), page), task_name).get("optionValues", {})
        result["current"] = {
            key: _redact_option_value(interface["options"][key], saved[key])
            for key in keys if key in saved
        }
    return result


_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")


def _parse_markdown_headings(text):
    """提取首个一级标题与所有二级标题分节，跳过 fenced code block 内的井号注释。"""
    lines = text.splitlines(keepends=True)
    fence_char = ""
    fence_len = 0
    h1 = ""
    h2_starts = []
    for idx, line in enumerate(lines):
        fence = _FENCE_RE.match(line)
        if fence:
            marker = fence.group(1)
            if not fence_char:
                fence_char, fence_len = marker[0], len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and line[fence.end():].strip() == "":
                fence_char, fence_len = "", 0
            continue
        if fence_char:
            continue
        if not h1 and line.startswith("# ") and not line.startswith("## "):
            h1 = line[2:].strip()
        elif line.startswith("## ") and not line.startswith("### "):
            h2_starts.append((idx, line[3:].strip()))
    sections = []
    for pos, (start, heading) in enumerate(h2_starts):
        end = h2_starts[pos + 1][0] if pos + 1 < len(h2_starts) else len(lines)
        sections.append((heading, "".join(lines[start:end])))
    return h1, sections


def _iter_nav_items(items):
    for item in items or []:
        yield item
        yield from _iter_nav_items(item.get("children"))


def _slug_from_manual_path(path, docs_zh):
    rel = path.relative_to(docs_zh).as_posix()
    if rel.endswith("/README.md"):
        return rel[: -len("/README.md")]
    if rel == "README.md":
        return ""
    return rel[:-3] if rel.endswith(".md") else rel


def _load_structured_manual_pages():
    docs_zh = ROOT / "docs" / "zh-cn"
    manual_dir = docs_zh / "manual"
    if not manual_dir.is_dir():
        return []
    ordered = []
    seen = set()
    nav_path = ROOT / "docs" / "nav.json"
    if nav_path.is_file():
        nav = read_json(nav_path)
        for group in nav.get("sections", []):
            if group.get("id") != "manual":
                continue
            for item in _iter_nav_items(group.get("items")):
                rel_file = item.get("file")
                if not rel_file:
                    continue
                target = (docs_zh / rel_file).resolve()
                if not target.is_file() or not target.is_relative_to(docs_zh.resolve()):
                    continue
                seen.add(target)
                title_map = item.get("title")
                title = title_map.get("zh-cn") if isinstance(title_map, dict) else None
                ordered.append((target, item.get("slug") or _slug_from_manual_path(target, docs_zh), title))
    # README.md 固定排在同目录最前，避免 Windows 大小写不敏感与 POSIX 字典序差异
    remaining = sorted(
        manual_dir.rglob("*.md"),
        key=lambda p: (p.relative_to(manual_dir).parent.as_posix().casefold(),
                       0 if p.name.casefold() == "readme.md" else 1,
                       p.name.casefold()),
    )
    for path in remaining:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        ordered.append((resolved, _slug_from_manual_path(path, docs_zh), None))
    pages = []
    root_resolved = ROOT.resolve()
    for path, slug, nav_title in ordered:
        text = path.read_text(encoding="utf-8-sig")
        h1, h2_sections = _parse_markdown_headings(text)
        stem = path.parent.name if path.name.lower() == "readme.md" else path.stem
        rel_source = path.relative_to(root_resolved).as_posix()
        rel_doc = path.relative_to(docs_zh.resolve()).as_posix().removesuffix(".md")
        pages.append({
            "slug": slug,
            "rel_doc": rel_doc,
            "stem": stem,
            "source": rel_source,
            "title": nav_title or h1 or slug,
            "h1": h1,
            "content": text,
            "h2_sections": h2_sections,
        })
    return pages


def _match_text(candidates, key, *, prefix):
    for candidate in candidates:
        if not candidate:
            continue
        folded = candidate.casefold()
        if (folded.startswith(key) if prefix else folded == key):
            return True
    return False


def _read_legacy_manual(wanted):
    # 同时兼容单测只 patch ROOT 或只 patch MANUAL 两种方式
    manual_path = MANUAL if MANUAL != _DEFAULT_MANUAL else ROOT / "docs" / "manual.md"
    if not manual_path.is_file():
        raise ToolError(f"未找到用户手册文件：{manual_path}")
    text = manual_path.read_text(encoding="utf-8-sig")
    _, sections = _parse_markdown_headings(text)
    titles = [heading for heading, _ in sections]
    if not wanted:
        return {"sections": titles}
    key = wanted.casefold()
    for prefix in (False, True):
        for heading, body in sections:
            folded = heading.casefold()
            if (folded.startswith(key) if prefix else folded == key):
                return {"content": body, "source": "docs/manual.md"}
    raise ToolError(f"手册没有章节「{wanted}」。现有章节：{titles}")


def read_manual(args):
    raw_wanted = args.get("section")
    if raw_wanted is not None and not isinstance(raw_wanted, str):
        raise ToolError("section 需要是字符串。")
    wanted = (raw_wanted or "").strip()
    pages = _load_structured_manual_pages()
    if not pages:
        return _read_legacy_manual(wanted)

    flat_sections = []
    seen_labels = set()
    page_index = []
    for page in pages:
        h2_titles = [heading for heading, _ in page["h2_sections"]]
        page_index.append({"slug": page["slug"], "title": page["title"], "sections": h2_titles})
        for label in (page["title"], *h2_titles):
            if label and label not in seen_labels:
                seen_labels.add(label)
                flat_sections.append(label)

    if not wanted:
        return {"sections": flat_sections, "pages": page_index}

    slug_key = wanted.strip("/").removesuffix(".md").casefold()
    raw_key = wanted.casefold()
    # 按 slug/文件名 -> 页面标题/一级标题 -> 二级标题三级顺序，每级均先精确后前缀匹配
    if slug_key:
        for prefix in (False, True):
            for page in pages:
                short_slug = page["slug"].removeprefix("manual/")
                candidates = (page["slug"], short_slug, page["rel_doc"], page["stem"])
                if _match_text(candidates, slug_key, prefix=prefix):
                    return {
                        "slug": page["slug"],
                        "title": page["title"],
                        "source": page["source"],
                        "content": page["content"],
                    }
    for prefix in (False, True):
        for page in pages:
            if _match_text((page["title"], page["h1"]), raw_key, prefix=prefix):
                return {
                    "slug": page["slug"],
                    "title": page["title"],
                    "source": page["source"],
                    "content": page["content"],
                }
    for prefix in (False, True):
        for page in pages:
            for heading, body in page["h2_sections"]:
                if _match_text((heading,), raw_key, prefix=prefix):
                    return {
                        "slug": page["slug"],
                        "title": page["title"],
                        "section": heading,
                        "source": page["source"],
                        "content": body,
                    }
    raise ToolError(f"手册没有章节「{wanted}」。可用章节：{flat_sections}")


# ---------- Writing ----------

def writable_config():
    if not ALLOW_WRITE:
        raise ToolError("当前是只读模式。请让用户在「设置 → 远程与外部接入 → AI 助手」开启写入，并用新命令重新添加 MCP。")
    if running():
        raise ToolError("MaaPetit 正在运行，它保存时会覆盖修改。请让用户先关闭软件，然后重试。")
    config = load_config()
    if config is None:
        raise ToolError("还没有配置文件。请先打开一次 MaaPetit，完成首次设置后关闭，再继续。")
    return config


def set_task_enabled(args):
    config = writable_config()
    page = page_of(config, args["page"])
    interface = load_interface()
    task_name = canonical_task_name(args["task"])
    definition = task_definitions(interface).get(task_name)
    if not definition or not visible(definition):
        raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
    task = task_of(page, task_name)
    if not isinstance(args["enabled"], bool):
        raise ToolError("enabled 需要 true 或 false。")
    task["enabled"] = args["enabled"]
    return {"task": task_name, "enabled": args["enabled"], "backup": save_config(config)}


def add_task(args):
    config = writable_config()
    page = page_of(config, args["page"])
    interface = load_interface()
    task_name = canonical_task_name(args["task"])
    definition = task_definitions(interface).get(task_name)
    if not definition or not visible(definition):
        raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
    if any(canonical_task_name(task.get("taskName")) == task_name for task in page.get("tasks", [])):
        raise ToolError(f"配置页已经有任务 {task_name}。")
    used_ids = {
        task.get("id")
        for task in page.get("tasks", [])
        if isinstance(task, dict) and isinstance(task.get("id"), str)
    }
    page.setdefault("tasks", []).append({"id": _new_task_id(used_ids), "taskName": task_name, "enabled": True,
                                         "optionValues": {}, "expanded": False})
    return {"task": task_name, "backup": save_config(config)}


def remove_task(args):
    config = writable_config()
    page = page_of(config, args["page"])
    interface = load_interface()
    definitions = task_definitions(interface)

    raw_task = args.get("task")
    raw_task_id = args.get("task_id")
    raw_index = args.get("index")
    if raw_task is None and raw_task_id is None and raw_index is None:
        raise ToolError("请至少提供 task、task_id 或 index 之一以定位要移除的任务。")

    if raw_task is not None:
        if not isinstance(raw_task, str) or not raw_task.strip():
            raise ToolError("task 需要是非空字符串。")
        target_name = canonical_task_name(raw_task)
        definition = definitions.get(target_name)
        if definition is not None and not visible(definition):
            raise ToolError(f"没有任务 {raw_task}，可以先调用 list_tasks。")
    else:
        target_name = None

    if raw_task_id is not None and (not isinstance(raw_task_id, str) or not raw_task_id.strip()):
        raise ToolError("task_id 需要是非空字符串。")

    if raw_index is not None and (isinstance(raw_index, bool) or not isinstance(raw_index, int)):
        raise ToolError("index 需要是整数。")

    raw_tasks = page.setdefault("tasks", [])
    visible_entries = _visible_task_entries(page, definitions)
    if not visible_entries:
        raise ToolError(f"配置页「{page.get('name')}」当前没有可移除的任务。")

    if raw_index is not None and (raw_index < 0 or raw_index >= len(visible_entries)):
        raise ToolError(
            f"index {raw_index} 越界，配置页「{page.get('name')}」共有 {len(visible_entries)} 个可见任务"
            f"（合法范围 0..{len(visible_entries) - 1}）。"
        )

    candidates = list(enumerate(visible_entries))
    if raw_index is not None:
        candidates = [item for item in candidates if item[0] == raw_index]
    if raw_task_id is not None:
        candidates = [item for item in candidates if item[1][1].get("id") == raw_task_id]
    if target_name is not None:
        candidates = [
            item for item in candidates
            if canonical_task_name(item[1][1].get("taskName")) == target_name
        ]

    if not candidates:
        raise ToolError(
            f"在配置页「{page.get('name')}」中找不到匹配条件的任务；请核对当前任务队列后再重试。"
        )
    if len(candidates) > 1:
        matched = [
            {"index": vis_idx, "id": entry.get("id"), "task": canonical_task_name(entry.get("taskName"))}
            for vis_idx, (_, entry) in candidates
        ]
        raise ToolError(
            f"配置页「{page.get('name')}」存在多个同名任务 {target_name}，请改用 task_id 或 index 精确定位：{matched}"
        )

    vis_idx, (raw_idx, _) = candidates[0]
    removed = raw_tasks.pop(raw_idx)
    return {
        "page": page.get("name"),
        "removed": {
            "index": vis_idx,
            "id": removed.get("id"),
            "task": canonical_task_name(removed.get("taskName")),
            "enabled": bool(removed.get("enabled", False)),
        },
        "tasks": _summarize_page_tasks(page, definitions),
        "backup": save_config(config),
    }


def reorder_tasks(args):
    config = writable_config()
    page = page_of(config, args["page"])
    interface = load_interface()
    definitions = task_definitions(interface)

    raw_order = args.get("order")
    from_index = args.get("from_index")
    to_index = args.get("to_index")
    has_order = raw_order is not None
    has_move = from_index is not None or to_index is not None

    if has_order and has_move:
        raise ToolError("order 与 from_index/to_index 不能同时传入，请二选一。")
    if not has_order and not has_move:
        raise ToolError("请传入 order（完整新顺序数组），或同时传入 from_index 与 to_index。")

    raw_tasks = page.setdefault("tasks", [])
    visible_entries = _visible_task_entries(page, definitions)
    count = len(visible_entries)
    if count == 0:
        raise ToolError(f"配置页「{page.get('name')}」当前没有可排序的任务。")

    if has_move:
        if from_index is None or to_index is None:
            raise ToolError("from_index 和 to_index 必须同时传入。")
        if isinstance(from_index, bool) or not isinstance(from_index, int):
            raise ToolError("from_index 需要是整数。")
        if isinstance(to_index, bool) or not isinstance(to_index, int):
            raise ToolError("to_index 需要是整数。")
        if from_index < 0 or from_index >= count or to_index < 0 or to_index >= count:
            raise ToolError(
                f"from_index/to_index 越界，配置页「{page.get('name')}」共有 {count} 个可见任务"
                f"（合法范围 0..{count - 1}）。"
            )
        reordered = [entry for _, entry in visible_entries]
        moved = reordered.pop(from_index)
        reordered.insert(to_index, moved)
    else:
        if not isinstance(raw_order, list):
            raise ToolError("order 需要是数组。")
        if not raw_order:
            raise ToolError(f"order 不能为空；当前配置页共有 {count} 个可见任务，必须与现有队列一一对应。")

        all_ints = all(isinstance(item, int) and not isinstance(item, bool) for item in raw_order)
        all_strs = all(isinstance(item, str) for item in raw_order)
        if not all_ints and not all_strs:
            raise ToolError("order 元素必须全部为 0-based 整数索引，或全部为任务 ID / 任务名字符串。")

        if all_ints:
            out_of_range = [item for item in raw_order if item < 0 or item >= count]
            if out_of_range:
                raise ToolError(f"order 包含越界索引 {out_of_range}，合法范围为 0..{count - 1}。")
            dups = _find_duplicates(raw_order)
            if dups:
                raise ToolError(f"order 包含重复索引 {dups}，不能重复指定同一任务。")
            if len(raw_order) != count:
                missing = [idx for idx in range(count) if idx not in set(raw_order)]
                raise ToolError(
                    f"order 长度不匹配（传入 {len(raw_order)} 项，当前队列共 {count} 项），缺少索引 {missing}。"
                )
            reordered = [visible_entries[idx][1] for idx in raw_order]
        else:
            current_ids = [entry.get("id") for _, entry in visible_entries]
            has_unique_ids = (
                all(isinstance(tid, str) and tid for tid in current_ids)
                and len(set(current_ids)) == count
            )
            id_set = set(current_ids) if has_unique_ids else set()
            current_names = [canonical_task_name(entry.get("taskName")) for _, entry in visible_entries]
            name_set = set(current_names)

            use_ids = has_unique_ids and (
                all(item in id_set for item in raw_order)
                or any(item in id_set and canonical_task_name(item) not in name_set for item in raw_order)
            )
            if use_ids:
                unknown = [item for item in raw_order if item not in id_set]
                if unknown:
                    raise ToolError(f"order 包含不属于当前配置页的任务 ID：{unknown}。")
                dups = _find_duplicates(raw_order)
                if dups:
                    raise ToolError(f"order 包含重复任务 ID：{dups}。")
                if len(raw_order) != count:
                    missing = [tid for tid in current_ids if tid not in set(raw_order)]
                    raise ToolError(f"order 缺少以下任务 ID：{missing}，必须与当前队列一一对应。")
                by_id = {entry["id"]: entry for _, entry in visible_entries}
                reordered = [by_id[tid] for tid in raw_order]
            else:
                if len(name_set) != count:
                    raise ToolError(
                        f"配置页「{page.get('name')}」存在重复任务名，无法仅按任务名重排；"
                        "请改用 0-based 索引数组、任务 ID 数组或 from_index/to_index。"
                    )
                normalized_order = [canonical_task_name(item) for item in raw_order]
                unknown = [item for item in normalized_order if item not in name_set]
                if unknown:
                    raise ToolError(f"order 包含当前配置页不存在的任务：{unknown}。")
                dups = _find_duplicates(normalized_order)
                if dups:
                    raise ToolError(f"order 包含重复任务：{dups}。")
                if len(normalized_order) != count:
                    missing = [name for name in current_names if name not in set(normalized_order)]
                    raise ToolError(f"order 缺少当前配置页中的任务：{missing}，不能遗漏任务。")
                by_name = {canonical_task_name(entry.get("taskName")): entry for _, entry in visible_entries}
                reordered = [by_name[name] for name in normalized_order]

    for (raw_idx, _), entry in zip(visible_entries, reordered):
        raw_tasks[raw_idx] = entry

    return {
        "page": page.get("name"),
        "tasks": _summarize_page_tasks(page, definitions),
        "backup": save_config(config),
    }


def apply_preset(args):
    config = writable_config()
    page = page_of(config, args["page"])
    preset_name = args["preset"]
    if not isinstance(preset_name, str) or not preset_name.strip():
        raise ToolError("preset 需要是非空字符串。")
    mode = args.get("mode")
    if mode is None:
        mode = "replace"
    if mode not in ("replace", "append"):
        raise ToolError("mode 只能是 'replace' 或 'append'。")

    interface = load_interface()
    definitions = task_definitions(interface)
    options_defs = interface.get("options", {})
    presets = _visible_presets(interface, definitions)
    chosen = next((item for item in presets if item["name"] == preset_name), None)
    if chosen is None:
        raise ToolError(
            f"没有预设「{preset_name}」，可以先调用 list_presets。可用预设：{[item['name'] for item in presets]}"
        )

    existing_tasks = list(page.get("tasks", []))
    used_ids = {
        task.get("id")
        for task in existing_tasks
        if isinstance(task, dict) and isinstance(task.get("id"), str)
    }
    existing_by_name = {}
    for task in existing_tasks:
        if isinstance(task, dict):
            existing_by_name.setdefault(canonical_task_name(task.get("taskName")), []).append(task)

    def build_preset_task(item):
        task_def = item["task_def"]
        option_values = _initialize_option_values(task_def.get("option", []), options_defs)
        for opt_key, preset_val in item["raw_options"].items():
            converted = _convert_preset_option_value(opt_key, preset_val, options_defs)
            if converted is not None:
                option_values[opt_key] = converted
        _initialize_option_values(task_def.get("option", []), options_defs, option_values)
        _preserve_task_secrets(option_values, existing_by_name.get(item["task"], []), options_defs)
        return {
            "id": _new_task_id(used_ids),
            "taskName": item["task"],
            "enabled": item["enabled"],
            "optionValues": option_values,
            "expanded": False,
        }

    added_names = []
    skipped_names = []
    if mode == "replace":
        new_tasks = []
        for item in chosen["tasks"]:
            new_tasks.append(build_preset_task(item))
            added_names.append(item["task"])
        page["tasks"] = new_tasks
    else:
        existing_names = {
            canonical_task_name(task.get("taskName"))
            for task in existing_tasks
            if isinstance(task, dict)
        }
        target_list = page.setdefault("tasks", [])
        for item in chosen["tasks"]:
            if item["task"] in existing_names:
                skipped_names.append(item["task"])
                continue
            target_list.append(build_preset_task(item))
            existing_names.add(item["task"])
            added_names.append(item["task"])

    return {
        "page": page.get("name"),
        "preset": chosen["name"],
        "label": chosen["label"],
        "mode": mode,
        "added": added_names,
        "skipped": skipped_names,
        "tasks": _summarize_page_tasks(page, definitions),
        "backup": save_config(config),
    }


def set_task_option(args):
    config = writable_config()
    page = page_of(config, args["page"])
    interface = load_interface()
    task_name = canonical_task_name(args["task"])
    definition = task_definitions(interface).get(task_name)
    if not definition or not visible(definition):
        raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
    allowed = []
    for key in definition.get("option", []):
        option_keys(key, interface["options"], allowed)
    if args["option"] not in allowed:
        raise ToolError(f"任务 {task_name} 没有选项 {args['option']}。可用选项：{allowed}")
    task = task_of(page, task_name)
    option_def = interface["options"][args["option"]]
    existing = task.get("optionValues", {}).get(args["option"])
    value = checked_value(args["option"], option_def, args["value"], existing=existing)
    task.setdefault("optionValues", {})[args["option"]] = value
    return {
        "option": args["option"],
        "stored": _redact_option_value(option_def, value),
        "backup": save_config(config),
    }


def set_game_keys(args):
    config = writable_config()
    interface = load_interface()
    allowed_keys = [key for key in interface["global_options"] if key.startswith("GameKey")]
    if args["option"] not in allowed_keys:
        raise ToolError(f"按键选项只能是 {allowed_keys}。")
    raw_value = args["value"] if "value" in args else args["values"]
    option_def = interface["options"][args["option"]]
    existing = config.get("globalOptionValues", {}).get(args["option"])
    value = checked_value(args["option"], option_def, raw_value, existing=existing)
    config.setdefault("globalOptionValues", {})[args["option"]] = value
    return {
        "option": args["option"],
        "stored": _redact_option_value(option_def, value),
        "backup": save_config(config),
    }


PAGE = {"type": "string", "description": "配置页名称，来自 get_setup_status"}
TASK = {"type": "string", "description": "任务名，来自 list_tasks"}
READ_TOOLS = {
    "get_setup_status": (get_setup_status, "首先调用。返回版本、软件是否运行、能否写入、现有配置页和任务，以及开始前要向用户确认的事项。", {}, []),
    "list_tasks": (list_tasks, "列出面向用户的全部任务及其说明和选项。", {}, []),
    "list_presets": (list_presets, "列出 interface.json 中面向用户的全部任务预设（名称、显示名、简介及包含的任务概要，加密敏感字段自动脱敏）。", {}, []),
    "get_task_options": (get_task_options, "返回任务的选项、可选值和默认值；提供 page 时同时返回当前值。", {"task": TASK, "page": PAGE}, ["task"]),
    "read_manual": (
        read_manual,
        "读取中文用户手册（优先读取 docs/zh-cn/manual/ 分页目录，不存在时回退 docs/manual.md）。不带 section 时返回章节列表与页面索引；带 section 时依次按页面 slug/文件名、页面标题或二级标题（精确或前缀）返回正文。",
        {"section": {"type": "string", "description": "可选。页面 slug（如 manual/features/fishing 或 fishing）、页面标题（如 自动钓鱼）或二级标题。"}},
        [],
    ),
}
WRITE_TOOLS = {
    "set_task_enabled": (set_task_enabled, "勾选或取消勾选任务。需要先取得用户同意。", {"page": PAGE, "task": TASK, "enabled": {"type": "boolean"}}, ["page", "task", "enabled"]),
    "add_task": (add_task, "把任务添加到配置页末尾。需要先取得用户同意。", {"page": PAGE, "task": TASK}, ["page", "task"]),
    "remove_task": (
        remove_task,
        "从配置页移除一个任务。可通过 task（任务名）、task_id（任务唯一 ID）或 index（0 开始的队列位置）定位；若存在多个同名任务，需用 task_id 或 index 精确定位。需要先取得用户同意。",
        {
            "page": PAGE,
            "task": {"type": "string", "description": "可选。任务名，来自 list_tasks 或 get_setup_status。"},
            "task_id": {"type": "string", "description": "可选。任务唯一 ID，用于在存在同名任务时精确定位。"},
            "index": {"type": "integer", "minimum": 0, "description": "可选。任务在当前可见队列中的 0-based 位置索引。"},
        },
        ["page"],
    ),
    "reorder_tasks": (
        reorder_tasks,
        "调整配置页任务队列顺序。支持两种方式二选一：① 传 order 指定完整新顺序（0-based 索引数组、任务 ID 数组或无重名时的任务名数组，必须与当前队列一一对应且无重复/遗漏）；② 传 from_index 与 to_index 将单个任务移动到目标位置。需要先取得用户同意。",
        {
            "page": PAGE,
            "order": {
                "type": "array",
                "items": {"oneOf": [{"type": "integer", "minimum": 0}, {"type": "string"}]},
                "description": "可选。完整的新队列顺序：0-based 索引数组、任务 ID 数组或（无重名时）任务名数组。与 from_index/to_index 二选一。",
            },
            "from_index": {"type": "integer", "minimum": 0, "description": "可选。要移动任务的当前 0-based 位置索引，需与 to_index 配合使用。"},
            "to_index": {"type": "integer", "minimum": 0, "description": "可选。目标 0-based 位置索引，需与 from_index 配合使用。"},
        },
        ["page"],
    ),
    "apply_preset": (
        apply_preset,
        "将任务预设应用到指定配置页。默认 mode='replace'（与桌面端一致，替换任务队列并保留同名任务的已加密敏感字段）；传 mode='append' 仅追加当前配置页尚未包含的预设任务。需要先取得用户同意。",
        {
            "page": PAGE,
            "preset": {"type": "string", "description": "预设名称（name），来自 list_presets。"},
            "mode": {
                "type": "string",
                "enum": ["replace", "append"],
                "description": "可选，默认 replace。replace 替换当前配置页的任务队列；append 保留现有任务并追加预设中尚未存在的任务。",
            },
        },
        ["page", "preset"],
    ),
    "set_task_option": (set_task_option, "修改任务选项。switch 传布尔值，select 传 case 名，checkbox 传 case 名数组，input 传字段对象（加密敏感字段不能通过 MCP 修改，修改同组普通字段时会自动保留原有密文）。需要先取得用户同意。",
                        {"page": PAGE, "task": TASK, "option": {"type": "string"}, "value": {}}, ["page", "task", "option", "value"]),
    "set_game_keys": (set_game_keys, "修改全局游戏键位选项（如 GameKey_Skip）。select 传 case 名到 value，input/hotkey 传字段对象到 value 或 values。需要先取得用户同意。",
                      {"option": {"type": "string"}, "value": {}, "values": {"type": "object"}}, ["option"]),
}
ALLOW_WRITE = False


def tools():
    return {**READ_TOOLS, **(WRITE_TOOLS if ALLOW_WRITE else {})}


def schema(name, entry):
    _, description, properties, required = entry
    return {"name": name, "description": description, "inputSchema": {
        "type": "object", "properties": properties, "required": required, "additionalProperties": False}}


def handle(message):
    method = message.get("method")
    params = message.get("params")
    if params is None:
        params = {}
    elif not isinstance(params, dict):
        raise InvalidParamsError("params must be an object")
    if method == "initialize":
        return {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}},
                "serverInfo": {"name": "maapetit", "version": load_interface()["version"]},
                "instructions": "帮助用户完成 MaaPetit 的首次配置。先调用 get_setup_status。修改配置前先说明要改什么并取得同意。这里不能启动任务或操作游戏。"}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [schema(name, entry) for name, entry in tools().items()]}
    if method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str):
            return text_result("工具名 name 需要是字符串。", True)
        entry = tools().get(name)
        if not entry:
            return text_result(f"没有工具 {name}。", True)
        arguments = params.get("arguments")
        if arguments is None:
            arguments = {}
        elif not isinstance(arguments, dict):
            return text_result("工具参数 arguments 需要是 JSON 对象。", True)
        handler, _, properties, required = entry
        for key, value in arguments.items():
            if value is None and key not in required:
                continue  # Optional arguments accept null as their default.
            expected_type = properties.get(key, {}).get("type")
            if expected_type == "string" and not isinstance(value, str):
                return text_result(f"{key} 需要是字符串。", True)
            if expected_type == "integer" and (isinstance(value, bool) or not isinstance(value, int)):
                return text_result(f"{key} 需要是整数。", True)
            if expected_type == "boolean" and not isinstance(value, bool):
                return text_result(f"{key} 需要 true 或 false。", True)
            if expected_type == "array" and not isinstance(value, list):
                return text_result(f"{key} 需要是数组。", True)
        try:
            return text_result(json.dumps(handler(arguments), ensure_ascii=False, indent=2))
        except ToolError as error:
            return text_result(str(error), True)
        except KeyError as error:
            return text_result(f"缺少参数 {error}。", True)
        except (OSError, ValueError) as error:
            return text_result(f"读取或写入失败：{error}", True)
    raise LookupError(method)


def text_result(text, is_error=False):
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def main():
    global ALLOW_WRITE
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-write", action="store_true", help="允许修改配置；默认只读")
    ALLOW_WRITE = parser.parse_args().allow_write
    # Keep Chinese text and line endings intact on a Windows console pipe.
    if isinstance(sys.stdin, io.TextIOWrapper):
        sys.stdin.reconfigure(encoding="utf-8")
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict) or "id" not in message:
            continue  # Ignore non-object frames and notifications.
        reply = {"jsonrpc": "2.0", "id": message["id"]}
        try:
            reply["result"] = handle(message)
        except InvalidParamsError as error:
            reply["error"] = {"code": -32602, "message": str(error)}
        except LookupError:
            reply["error"] = {"code": -32601, "message": f"Method not found: {message.get('method')}"}
        print(json.dumps(reply, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
