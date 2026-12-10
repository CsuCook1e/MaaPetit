from __future__ import annotations

import html
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock
from urllib.parse import unquote

import mcp_server

ROOT = Path(__file__).resolve().parents[1]

LOCALES = ("zh-cn", "en-us")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
REF_DEF_RE = re.compile(r"^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\r\n]+)>|(\S+))")
SKIP_SCHEME_RE = re.compile(r"^(?:https?|mailto|tel|data):", re.IGNORECASE)
HTML_BLOCK_TAGS = (
    "address", "article", "aside", "audio", "blockquote", "br", "center", "dd",
    "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure",
    "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup",
    "hr", "iframe", "img", "li", "main", "nav", "noscript", "ol", "p", "picture",
    "pre", "script", "section", "source", "style", "summary", "svg", "table",
    "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "video",
)
RAW_HTML_TAG_RE = re.compile(
    rf"</?(?:{'|'.join(HTML_BLOCK_TAGS)})(?=[\s/>]|$)",
    re.IGNORECASE,
)


def _iter_nav_items(items):
    for item in items:
        yield item
        children = item.get("children")
        if children:
            yield from _iter_nav_items(children)


def _iter_non_fenced_lines(text: str):
    """逐行产出 (1-based line_no, line)，跳过 fenced code block 内容。"""
    fence_char = ""
    fence_len = 0
    for line_no, line in enumerate(text.splitlines(), start=1):
        match = FENCE_RE.match(line)
        if match:
            marker = match.group(1)
            if not fence_char:
                fence_char, fence_len = marker[0], len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and line[match.end():].strip() == "":
                fence_char, fence_len = "", 0
            continue
        if not fence_char:
            yield line_no, line


def _strip_inline_code(line: str) -> str:
    """移除行内反引号代码 span，避免把示例代码误判为链接或原始 HTML。"""
    out = []
    idx = 0
    length = len(line)
    while idx < length:
        if line[idx] == "`":
            end_ticks = idx
            while end_ticks < length and line[end_ticks] == "`":
                end_ticks += 1
            ticks = line[idx:end_ticks]
            close = line.find(ticks, end_ticks)
            if close != -1:
                idx = close + len(ticks)
                out.append(" ")
                continue
        out.append(line[idx])
        idx += 1
    return "".join(out)


def _strip_markdown_inline(heading: str) -> str:
    """剥离标题中的常见行内 Markdown 语法，保留渲染后的纯文本用于 slug 计算。"""
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"(\*\*|__|~~)(.*?)\1", r"\2", text)
    text = re.sub(r"(?<!\w)(\*|_)(.*?)\1(?!\w)", r"\2", text)
    text = re.sub(r"\\([\\`*_{}\[\]()#+\-.!~|&<>])", r"\1", text)
    return html.unescape(text)


def _github_slug(heading: str, used: dict[str, int]) -> str:
    plain = _strip_markdown_inline(heading).lower()
    # 与 GitHub 及官网 build.mjs 一致：保留 Unicode 字母/数字/CJK/下划线/连字符/空白，空白逐字符转 `-`
    cleaned = re.sub(r"[^\w\-\s]", "", plain, flags=re.UNICODE).strip()
    base = re.sub(r"\s", "-", cleaned) or "section"
    count = used.get(base, 0)
    used[base] = count + 1
    return f"{base}-{count}" if count else base


def _collect_heading_anchors(path: Path, cache: dict[Path, set[str]]) -> set[str]:
    resolved = path.resolve()
    if resolved in cache:
        return cache[resolved]
    used: dict[str, int] = {}
    anchors: set[str] = set()
    text = resolved.read_text(encoding="utf-8-sig")
    for _, line in _iter_non_fenced_lines(text):
        match = HEADING_RE.match(line)
        if match:
            anchors.add(_github_slug(match.group(2), used))
    cache[resolved] = anchors
    return anchors


def _extract_inline_targets(line: str) -> list[str]:
    """解析行内 Markdown 链接/图片目标，支持尖括号目标、一层嵌套括号及可选标题。"""
    targets: list[str] = []
    cleaned = _strip_inline_code(line)
    idx = 0
    length = len(cleaned)
    while idx < length:
        if cleaned[idx] == "\\" and idx + 1 < length:
            idx += 2
            continue
        if cleaned[idx] == "[":
            # 寻找配对的 `]`（允许图片嵌套 `[![alt](img)](url)`）
            bracket_depth = 1
            pos = idx + 1
            while pos < length and bracket_depth > 0:
                if cleaned[pos] == "\\" and pos + 1 < length:
                    pos += 2
                    continue
                if cleaned[pos] == "[":
                    bracket_depth += 1
                elif cleaned[pos] == "]":
                    bracket_depth -= 1
                pos += 1
            if bracket_depth == 0 and pos < length and cleaned[pos] == "(":
                pos += 1
                while pos < length and cleaned[pos] in " \t":
                    pos += 1
                if pos < length and cleaned[pos] == "<":
                    close_angle = cleaned.find(">", pos + 1)
                    if close_angle != -1:
                        targets.append(cleaned[pos + 1:close_angle].strip())
                        idx = idx + 1
                        continue
                paren_depth = 0
                start = pos
                while pos < length:
                    ch = cleaned[pos]
                    if ch == "\\" and pos + 1 < length:
                        pos += 2
                        continue
                    if ch == "(":
                        paren_depth += 1
                    elif ch == ")":
                        if paren_depth == 0:
                            break
                        paren_depth -= 1
                    elif ch in " \t" and paren_depth == 0:
                        break
                    pos += 1
                raw_target = cleaned[start:pos].strip()
                if raw_target:
                    targets.append(raw_target)
        idx += 1
    ref_match = REF_DEF_RE.match(cleaned)
    if ref_match:
        target = (ref_match.group(1) or ref_match.group(2) or "").strip()
        if target:
            targets.append(target)
    return targets


class DocsStructureTests(unittest.TestCase):
    def test_nav_json_schema_and_bilingual_mirror(self):
        nav_path = ROOT / "docs" / "nav.json"
        self.assertTrue(nav_path.is_file(), "Missing docs/nav.json")
        nav = json.loads(nav_path.read_text(encoding="utf-8"))

        self.assertEqual(nav.get("schemaVersion"), 1)
        self.assertEqual(nav.get("defaultLocale"), "zh-cn")
        locales = nav.get("locales")
        self.assertIsInstance(locales, dict)
        for loc in LOCALES:
            self.assertIn(loc, locales)
            self.assertTrue(locales[loc].get("urlPrefix"))
            self.assertTrue(locales[loc].get("label"))

        sections = nav.get("sections")
        self.assertIsInstance(sections, list)
        self.assertTrue(sections, "nav.json sections must not be empty")

        seen_slugs: set[str] = set()
        seen_files: set[str] = set()
        for group in sections:
            self.assertTrue(group.get("id"), f"Missing section id: {group}")
            self.assertIsInstance(group.get("title"), dict)
            for loc in LOCALES:
                self.assertTrue(group["title"].get(loc), f"Missing title[{loc}] in section {group['id']}")
            for item in _iter_nav_items(group.get("items", [])):
                slug = item.get("slug")
                rel_file = item.get("file")
                self.assertTrue(isinstance(slug, str) and slug, f"Invalid slug: {item}")
                self.assertTrue(isinstance(rel_file, str) and rel_file.endswith(".md"), f"Invalid file: {item}")
                self.assertNotIn(slug, seen_slugs, f"Duplicate slug in nav.json: {slug}")
                self.assertNotIn(rel_file, seen_files, f"Duplicate file in nav.json: {rel_file}")
                seen_slugs.add(slug)
                seen_files.add(rel_file)
                for field in ("title", "description"):
                    localized = item.get(field)
                    self.assertIsInstance(localized, dict, f"Missing {field} dict for {slug}")
                    for loc in LOCALES:
                        self.assertTrue(localized.get(loc), f"Missing {field}[{loc}] for {slug}")
                for loc in LOCALES:
                    target = ROOT / "docs" / loc / rel_file
                    self.assertTrue(target.is_file(), f"Missing doc declared in nav.json: docs/{loc}/{rel_file}")

        legacy = nav.get("legacyManualAnchors") or {}
        for loc, mapping in legacy.items():
            self.assertIn(loc, LOCALES)
            for anchor, target_slug in mapping.items():
                self.assertIn(
                    target_slug,
                    seen_slugs,
                    f"legacyManualAnchors[{loc}][{anchor!r}] points to unknown slug {target_slug!r}",
                )

        # 总览 README.md 与 nav.json 声明文件共同构成完整集合，双语目录必须完全镜像且无孤儿页
        expected_files = seen_files | {"README.md"}
        actual_by_locale = {}
        for loc in LOCALES:
            loc_dir = ROOT / "docs" / loc
            self.assertTrue(loc_dir.is_dir(), f"Missing locale directory: docs/{loc}")
            self.assertTrue((loc_dir / "README.md").is_file(), f"Missing locale index: docs/{loc}/README.md")
            actual = {p.relative_to(loc_dir).as_posix() for p in loc_dir.rglob("*.md")}
            actual_by_locale[loc] = actual
            orphans = sorted(actual - expected_files)
            self.assertEqual(orphans, [], f"Orphan markdown files in docs/{loc}: {orphans}")

        self.assertEqual(
            actual_by_locale["zh-cn"],
            actual_by_locale["en-us"],
            "docs/zh-cn and docs/en-us markdown trees must be exact mirrors",
        )

    def test_markdown_relative_links_images_and_anchors(self):
        scan_files: list[Path] = []
        for top in ("README.md", "README.en.md", "ai/README.md"):
            path = ROOT / top
            if path.is_file():
                scan_files.append(path)
        scan_files.extend(sorted((ROOT / "docs").rglob("*.md")))

        root_resolved = ROOT.resolve()
        anchor_cache: dict[Path, set[str]] = {}
        errors: list[str] = []

        for md_file in scan_files:
            rel_src = md_file.relative_to(ROOT).as_posix()
            text = md_file.read_text(encoding="utf-8-sig")
            for line_no, line in _iter_non_fenced_lines(text):
                for raw_target in _extract_inline_targets(line):
                    if not raw_target or SKIP_SCHEME_RE.match(raw_target):
                        continue
                    path_part, has_hash, raw_anchor = raw_target.partition("#")
                    path_part = unquote(path_part.split("?", 1)[0]).strip()
                    anchor = unquote(raw_anchor).strip().lower() if has_hash else ""

                    if not path_part:
                        target_path = md_file.resolve()
                    elif path_part.startswith("/"):
                        target_path = (ROOT / path_part.lstrip("/")).resolve()
                    else:
                        target_path = (md_file.parent / path_part).resolve()

                    if not target_path.is_relative_to(root_resolved):
                        errors.append(f"{rel_src}:{line_no}: escapes repo root -> {raw_target}")
                        continue
                    if not target_path.exists():
                        errors.append(f"{rel_src}:{line_no}: broken target -> {raw_target}")
                        continue
                    if target_path.is_dir():
                        readme = target_path / "README.md"
                        if has_hash and anchor and readme.is_file():
                            target_path = readme
                        else:
                            continue
                    if has_hash and anchor and target_path.suffix.lower() == ".md":
                        anchors = _collect_heading_anchors(target_path, anchor_cache)
                        if anchor not in anchors:
                            rel_dst = target_path.relative_to(root_resolved).as_posix()
                            errors.append(
                                f"{rel_src}:{line_no}: missing anchor #{raw_anchor} in {rel_dst}"
                            )

        self.assertEqual(errors, [], "Broken markdown links/anchors:\n" + "\n".join(errors))

    def test_locale_docs_utf8_no_bom_and_no_raw_html_blocks(self):
        bom_files: list[str] = []
        decode_errors: list[str] = []
        html_hits: list[str] = []

        doc_files: list[Path] = []
        for loc in LOCALES:
            loc_dir = ROOT / "docs" / loc
            self.assertTrue(loc_dir.is_dir(), f"Missing locale directory: docs/{loc}")
            doc_files.extend(sorted(loc_dir.rglob("*.md")))
        self.assertTrue(doc_files, "No markdown files found under docs/{zh-cn,en-us}")

        for md_file in doc_files:
            rel_src = md_file.relative_to(ROOT).as_posix()
            raw = md_file.read_bytes()
            if raw.startswith(b"\xef\xbb\xbf"):
                bom_files.append(rel_src)
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as err:
                decode_errors.append(f"{rel_src}: {err}")
                continue
            for line_no, line in _iter_non_fenced_lines(text):
                cleaned = _strip_inline_code(line)
                match = RAW_HTML_TAG_RE.search(cleaned)
                if match:
                    html_hits.append(f"{rel_src}:{line_no}: raw HTML tag {match.group(0)!r}")

        self.assertEqual(bom_files, [], f"UTF-8 BOM found in docs: {bom_files}")
        self.assertEqual(decode_errors, [], f"Invalid UTF-8 docs: {decode_errors}")
        self.assertEqual(html_hits, [], "Raw HTML block tags found in docs:\n" + "\n".join(html_hits))


class McpReadManualTests(unittest.TestCase):
    def test_structured_manual_index_and_queries(self):
        listing = mcp_server.read_manual({})
        self.assertIn("sections", listing)
        self.assertIn("pages", listing)
        self.assertIsInstance(listing["sections"], list)
        self.assertTrue(listing["sections"])
        self.assertIsInstance(listing["pages"], list)
        self.assertTrue(listing["pages"])
        for page in listing["pages"]:
            self.assertIn("slug", page)
            self.assertIn("title", page)
            self.assertIn("sections", page)

        quick = mcp_server.read_manual({"section": "快速开始"})
        self.assertEqual(quick["slug"], "manual/quick-start")
        self.assertEqual(quick["source"], "docs/zh-cn/manual/quick-start.md")
        self.assertTrue(quick["content"].strip())

        fishing = mcp_server.read_manual({"section": "自动钓鱼"})
        self.assertEqual(fishing["slug"], "manual/features/fishing")
        self.assertEqual(fishing["source"], "docs/zh-cn/manual/features/fishing.md")
        self.assertTrue(fishing["content"].strip())

        by_slug = mcp_server.read_manual({"section": "manual/features/fishing"})
        self.assertEqual(by_slug["source"], "docs/zh-cn/manual/features/fishing.md")
        by_stem = mcp_server.read_manual({"section": "fishing"})
        self.assertEqual(by_stem["source"], "docs/zh-cn/manual/features/fishing.md")

        # 选取任一不会先命中页面 slug/标题的二级标题，验证按 ## 二级标题查询返回分节正文与 source
        page_keys = [
            key.casefold()
            for p in listing["pages"]
            for key in (p["slug"], p["slug"].removeprefix("manual/"), p["title"])
            if key
        ]
        h2_candidate = next(
            (
                (p["slug"], sec)
                for p in listing["pages"]
                for sec in p["sections"]
                if not any(pk.startswith(sec.casefold()) for pk in page_keys)
            ),
            None,
        )
        if h2_candidate is not None:
            _, h2_title = h2_candidate
            h2_res = mcp_server.read_manual({"section": h2_title})
            self.assertEqual(h2_res.get("section"), h2_title)
            self.assertTrue(h2_res["content"].startswith(f"## {h2_title}"))
            self.assertTrue(h2_res["source"].startswith("docs/zh-cn/manual/"))

        # 确认移除带 .md 的 name 后，README.md 不会在前缀匹配轮误吞 "re" / "read"
        re_hit = mcp_server.read_manual({"section": "re"})
        self.assertEqual(re_hit["slug"], "manual/features/resident-assist")
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": "read"})
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": "__nonexistent_section_xyz__"})
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": 123})

    def test_fallback_to_single_manual_md(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            legacy_file = fake_root / "docs" / "manual.md"
            legacy_file.parent.mkdir(parents=True, exist_ok=True)
            legacy_file.write_text(
                "# 用户手册\n\n"
                "## 快速开始\n"
                "解压后运行。\n\n"
                "```bash\n"
                "## 代码块里的注释不应成为章节\n"
                "echo ok\n"
                "```\n\n"
                "## 自动钓鱼\n"
                "支持三种模式。\n",
                encoding="utf-8",
            )
            with mock.patch.object(mcp_server, "ROOT", fake_root):
                listing = mcp_server.read_manual({})
                self.assertEqual(listing, {"sections": ["快速开始", "自动钓鱼"]})

                res = mcp_server.read_manual({"section": "快速"})
                self.assertIn("解压后运行", res["content"])
                self.assertEqual(res["source"], "docs/manual.md")

                with self.assertRaises(mcp_server.ToolError):
                    mcp_server.read_manual({"section": "不存在的章节"})

    def test_structured_manual_without_nav_json_falls_back_to_sorted(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            manual_dir = fake_root / "docs" / "zh-cn" / "manual"
            (manual_dir / "features").mkdir(parents=True, exist_ok=True)
            (manual_dir / "README.md").write_text("# 导览\n\n## 总览\n内容 A\n", encoding="utf-8")
            (manual_dir / "features" / "fishing.md").write_text(
                "# 自动钓鱼\n\n## 海岸巡逻\n沿深水线巡航。\n",
                encoding="utf-8",
            )
            with mock.patch.object(mcp_server, "ROOT", fake_root):
                listing = mcp_server.read_manual({})
                slugs = [page["slug"] for page in listing["pages"]]
                self.assertEqual(slugs, ["manual", "manual/features/fishing"])
                sec = mcp_server.read_manual({"section": "海岸巡逻"})
                self.assertEqual(sec["source"], "docs/zh-cn/manual/features/fishing.md")
                self.assertIn("沿深水线巡航", sec["content"])
                with self.assertRaises(mcp_server.ToolError):
                    mcp_server.read_manual({"section": "re"})


if __name__ == "__main__":
    unittest.main()
