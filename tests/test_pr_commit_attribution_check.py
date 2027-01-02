from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parents[1] / ".github" / "scripts" / "pr_commit_attribution_check.py"
_SPEC = importlib.util.spec_from_file_location("pr_commit_attribution_check", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
mod = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = mod
_SPEC.loader.exec_module(mod)


def _make_commit(
    sha: str,
    message: str,
    *,
    author_name: str = "Developer",
    author_email: str = "dev@example.com",
    committer_name: str = "Developer",
    committer_email: str = "dev@example.com",
) -> dict[str, object]:
    return {
        "sha": sha,
        "commit": {
            "message": message,
            "author": {"name": author_name, "email": author_email},
            "committer": {"name": committer_name, "email": committer_email},
        },
    }


class EvaluatePrAttributionTests(unittest.TestCase):
    def test_passes_normal_commits_even_when_discussing_claude(self) -> None:
        commits = [
            _make_commit(
                "111111111abcdef",
                "docs(mcp): update Claude Desktop setup instructions\n\n"
                "Co-authored-by: Alice <alice@example.com>\n",
            ),
            _make_commit(
                "222222222abcdef",
                "fix(ci): mention Claude Code settings in contributing guide",
                author_name="Jean-Claude",
                author_email="jc@example.com",
            ),
        ]
        pr_body = (
            "## Summary\n\n"
            "Block Claude co-author trailers.\n\n"
            "```text\n"
            "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>\n"
            "```\n"
            "<!-- Co-authored-by: Claude <noreply@anthropic.com> -->\n"
        )
        result = mod.evaluate_pr(commits=commits, pr_body=pr_body)
        self.assertTrue(result.passed)
        self.assertEqual(result.checked_commits, 2)
        self.assertEqual(result.findings, ())

    def test_rejects_claude_coauthor_trailer_variants_in_commit_message(self) -> None:
        commits = [
            _make_commit(
                "aaaaaaaaabbbbb",
                "feat(fishing): tweak line angle\n\n"
                "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>\n",
            ),
            _make_commit(
                "cccccccccdddddd",
                "fix(hdr): guard empty frame\n\n"
                "  co-authored-by: Claude Code <claude@example.com>\n",
            ),
        ]
        result = mod.evaluate_pr(commits=commits)
        self.assertFalse(result.passed)
        self.assertEqual(len(result.findings), 2)
        self.assertEqual(result.findings[0].location, "commit `aaaaaaaaa`")
        self.assertEqual(result.findings[0].field, "Co-Authored-By")
        self.assertEqual(result.findings[1].location, "commit `ccccccccc`")
        self.assertEqual(result.findings[1].field, "Co-Authored-By")

    def test_rejects_claude_or_anthropic_author_and_committer(self) -> None:
        commits = [
            _make_commit(
                "1234567890abcdef",
                "chore: automated commit",
                author_name="Claude Code",
                author_email="bot@example.com",
                committer_name="Maintainer",
                committer_email="noreply@anthropic.com",
            ),
        ]
        result = mod.evaluate_pr(commits=commits)
        self.assertFalse(result.passed)
        self.assertEqual(len(result.findings), 2)
        self.assertEqual({f.field for f in result.findings}, {"author", "committer"})

    def test_rejects_unquoted_claude_coauthor_in_pr_body(self) -> None:
        commits = [_make_commit("999999999abcdef", "fix(ui): align icon")]
        pr_body = "Fixes #100\n\nCo-authored-by: Claude Sonnet 5.5 <noreply@anthropic.com>\n"
        result = mod.evaluate_pr(commits=commits, pr_body=pr_body)
        self.assertFalse(result.passed)
        self.assertEqual(len(result.findings), 1)
        self.assertEqual(result.findings[0].location, "PR description")

    def test_rejects_crlf_and_cr_coauthor_lines_in_pr_body_and_commit_message(self) -> None:
        commits = [
            _make_commit(
                "ababababab1234",
                "fix(ci): handle windows line endings\r\n\r\n"
                "Co-Authored-By: Claude Sonnet <noreply@anthropic.com>\r\n",
            ),
            _make_commit(
                "cdcdcdcdcd5678",
                "fix(ci): handle legacy cr line endings\r\r"
                "Co-Authored-By: Anthropic Claude <bot@example.com>\r",
            ),
        ]
        pr_body = (
            "## Summary\r\n\r\n"
            "Submitted from GitHub web UI.\r\n\r\n"
            "Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>\r\n"
        )
        result = mod.evaluate_pr(commits=commits, pr_body=pr_body)
        self.assertFalse(result.passed)
        self.assertEqual(len(result.findings), 3)
        self.assertEqual(
            [f.location for f in result.findings],
            ["commit `ababababa`", "commit `cdcdcdcdc`", "PR description"],
        )

    def test_ignores_crlf_and_mixed_newline_fenced_code_blocks_in_pr_body(self) -> None:
        commits = [_make_commit("eeeeeeeee12345", "docs(ci): explain attribution rule")]
        pr_body = (
            "## Example\r\n\r\n"
            "```text\r\n"
            "Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>\r\n"
            "```\r\n\r\n"
            "~~~text\r\n"
            "Co-Authored-By: Claude Sonnet <noreply@anthropic.com>\n"
            "~~~\r\n"
        )
        result = mod.evaluate_pr(commits=commits, pr_body=pr_body)
        self.assertTrue(result.passed)
        self.assertEqual(result.findings, ())

    def test_hyphenated_name_allowed_in_coauthor_while_anthropic_claude_rejected(self) -> None:
        allowed_commits = [
            _make_commit(
                "121212121abcdef",
                "feat(ui): tweak layout\n\n"
                "Co-Authored-By: Jean-Claude <jc@example.com>\n",
            )
        ]
        allowed_result = mod.evaluate_pr(commits=allowed_commits)
        self.assertTrue(allowed_result.passed)
        self.assertEqual(allowed_result.findings, ())

        rejected_commits = [
            _make_commit(
                "343434343abcdef",
                "feat(ui): tweak layout\n\n"
                "Co-Authored-By: Anthropic Claude <bot@example.com>\n",
            )
        ]
        rejected_result = mod.evaluate_pr(commits=rejected_commits)
        self.assertFalse(rejected_result.passed)
        self.assertEqual(len(rejected_result.findings), 1)
        self.assertEqual(rejected_result.findings[0].location, "commit `343434343`")


class MainAndApiTests(unittest.TestCase):
    def test_fetch_pr_commits_paginates(self) -> None:
        page1 = [_make_commit(f"{i:040x}", f"commit {i}") for i in range(100)]
        page2 = [_make_commit("f" * 40, "commit 100")]
        responses = [
            io.BytesIO(json.dumps(page1).encode("utf-8")),
            io.BytesIO(json.dumps(page2).encode("utf-8")),
        ]

        class _Resp:
            def __init__(self, stream: io.BytesIO) -> None:
                self._stream = stream

            def __enter__(self) -> io.BytesIO:
                return self._stream

            def __exit__(self, *args: object) -> None:
                return None

        with mock.patch.object(mod.urllib.request, "urlopen", side_effect=[_Resp(r) for r in responses]) as patched:
            commits = mod.fetch_pr_commits("owner", "repo", 42, "tok")

        self.assertEqual(len(commits), 101)
        self.assertEqual(patched.call_count, 2)

    def test_main_returns_nonzero_and_writes_summary_on_violation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            event_path = Path(tmp) / "event.json"
            summary_path = Path(tmp) / "summary.md"
            event_path.write_text(
                json.dumps({"pull_request": {"number": 7, "body": "clean body"}}),
                encoding="utf-8",
            )
            bad_commits = [
                _make_commit(
                    "deadbeef123456",
                    "feat: demo\n\nCo-authored-by: Claude <noreply@anthropic.com>\n",
                )
            ]
            env = {
                "GITHUB_EVENT_PATH": str(event_path),
                "GITHUB_REPOSITORY": "architect9331/MaaPetit",
                "GITHUB_TOKEN": "token",
                "GITHUB_STEP_SUMMARY": str(summary_path),
            }
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(mod, "fetch_pr_commits", return_value=bad_commits),
            ):
                exit_code = mod.main()

            self.assertEqual(exit_code, 1)
            summary = summary_path.read_text(encoding="utf-8")
            self.assertIn("deadbeef1", summary)
            self.assertIn("includeCoAuthoredBy", summary)

    def test_main_skips_non_pr_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            event_path = Path(tmp) / "event.json"
            event_path.write_text(json.dumps({"ref": "refs/heads/main"}), encoding="utf-8")
            with mock.patch.dict(os.environ, {"GITHUB_EVENT_PATH": str(event_path)}, clear=False):
                self.assertEqual(mod.main(), 0)


if __name__ == "__main__":
    unittest.main()
