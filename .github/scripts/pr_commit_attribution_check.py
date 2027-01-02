"""Verify that pull requests do not include disallowed Claude/Anthropic commit attribution.

Uses only the Python standard library so it runs directly inside GitHub Actions
preflight with minimal permissions (contents: read, pull-requests: read).
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

FENCED_CODE_BLOCK_RE = re.compile(r"(?m)^[ \t]*(`{3,}|~{3,})[^\n]*\n.*?^[ \t]*\1[ \t]*$", re.DOTALL)
HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
COAUTHOR_LINE_RE = re.compile(r"(?im)^[ \t]*co-authored-by[ \t]*:[ \t]*(?P<value>[^\r\n]+)$")
CLAUDE_NAME_RE = re.compile(r"(?i)^claude(?:\b|[\s_-]|$)")
CLAUDE_WORD_RE = re.compile(r"(?i)(?:^|\s)claude(?:\b|[\s_-]|$)")
ANTHROPIC_EMAIL_RE = re.compile(r"(?i)@anthropic\.com\b")
EMAIL_BRACKET_RE = re.compile(r"<([^>]+)>")


@dataclass(frozen=True)
class AttributionFinding:
    location: str
    field: str
    detail: str


@dataclass(frozen=True)
class CheckResult:
    passed: bool
    checked_commits: int
    findings: tuple[AttributionFinding, ...]


def normalize_newlines(text: str) -> str:
    """Normalize CRLF and CR line endings to LF before multiline regex matching."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def strip_markdown_non_rendered_blocks(text: str) -> str:
    """Remove HTML comments and fenced code blocks before scanning PR body text."""
    cleaned = normalize_newlines(text)
    cleaned = HTML_COMMENT_RE.sub("", cleaned)
    cleaned = FENCED_CODE_BLOCK_RE.sub("", cleaned)
    return cleaned


def is_disallowed_identity(name: str, email: str) -> bool:
    """Return True when a commit author/committer identity belongs to Claude/Anthropic."""
    normalized_name = name.strip()
    normalized_email = email.strip().lower()
    if normalized_email.endswith("@anthropic.com"):
        return True
    if CLAUDE_NAME_RE.match(normalized_name):
        return True
    return False


def is_disallowed_coauthor_value(value: str) -> bool:
    """Return True when a Co-Authored-By value attributes work to Claude/Anthropic."""
    stripped = value.strip()
    if ANTHROPIC_EMAIL_RE.search(stripped):
        return True
    email_match = EMAIL_BRACKET_RE.search(stripped)
    email = email_match.group(1).strip() if email_match else ""
    name = stripped[: email_match.start()].strip() if email_match else stripped
    if is_disallowed_identity(name, email):
        return True
    return bool(CLAUDE_WORD_RE.search(name))


def find_disallowed_coauthor_lines(text: str, *, strip_markdown: bool = False) -> list[str]:
    """Extract every disallowed Co-Authored-By line found in text."""
    source = strip_markdown_non_rendered_blocks(text) if strip_markdown else normalize_newlines(text)
    matches: list[str] = []
    for match in COAUTHOR_LINE_RE.finditer(source):
        value = match.group("value").strip()
        if is_disallowed_coauthor_value(value):
            matches.append(match.group(0).strip())
    return matches


def evaluate_pr(commits: list[dict[str, Any]], pr_body: str = "") -> CheckResult:
    """Evaluate all PR commits and PR description for disallowed Claude/Anthropic attribution."""
    findings: list[AttributionFinding] = []

    for item in commits:
        sha = str(item.get("sha", "")).strip()
        short_sha = sha[:9] if sha else "<unknown>"
        location = f"commit `{short_sha}`"
        raw_commit = item.get("commit")
        commit_obj: dict[str, Any] = raw_commit if isinstance(raw_commit, dict) else {}

        for role in ("author", "committer"):
            raw_identity = commit_obj.get(role)
            identity: dict[str, Any] = raw_identity if isinstance(raw_identity, dict) else {}
            name = str(identity.get("name", "")).strip()
            email = str(identity.get("email", "")).strip()
            if is_disallowed_identity(name, email):
                findings.append(
                    AttributionFinding(
                        location=location,
                        field=role,
                        detail=f"{name} <{email}>".strip(),
                    )
                )

        raw_message = commit_obj.get("message")
        message = raw_message if isinstance(raw_message, str) else ""
        for line in find_disallowed_coauthor_lines(message, strip_markdown=False):
            findings.append(
                AttributionFinding(
                    location=location,
                    field="Co-Authored-By",
                    detail=line,
                )
            )

    if pr_body:
        for line in find_disallowed_coauthor_lines(pr_body, strip_markdown=True):
            findings.append(
                AttributionFinding(
                    location="PR description",
                    field="Co-Authored-By",
                    detail=line,
                )
            )

    return CheckResult(
        passed=not findings,
        checked_commits=len(commits),
        findings=tuple(findings),
    )


def fetch_pr_commits(
    owner: str,
    repo: str,
    pr_number: int,
    token: str,
    api_url: str = "https://api.github.com",
) -> list[dict[str, Any]]:
    """Fetch all commits in a pull request via the GitHub REST API."""
    commits: list[dict[str, Any]] = []
    base_url = api_url.rstrip("/")
    page = 1

    while True:
        query = urllib.parse.urlencode({"per_page": 100, "page": page})
        url = f"{base_url}/repos/{owner}/{repo}/pulls/{pr_number}/commits?{query}"
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "MaaPetit-PR-Commit-Attribution-Check",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(
                f"GitHub API HTTP {exc.code} while listing commits for PR #{pr_number}: {detail}"
            ) from exc

        if not isinstance(payload, list) or not payload:
            break

        for entry in payload:
            if isinstance(entry, dict):
                commits.append(entry)

        if len(payload) < 100:
            break
        page += 1

    return commits


def format_markdown_report(result: CheckResult) -> str:
    """Format a concise Markdown report for logs and GITHUB_STEP_SUMMARY."""
    lines = ["## PR Commit Attribution Check", ""]
    if result.passed:
        lines.append(
            f"Passed: inspected {result.checked_commits} commit(s) and PR description; "
            "no disallowed Claude/Anthropic attribution found."
        )
        lines.append("")
        return "\n".join(lines)

    lines.append(
        "Failed: disallowed Claude/Anthropic attribution was detected in this pull request. "
        "Please remove it before merging."
    )
    lines.append("")
    lines.append("Detected entries:")
    for finding in result.findings:
        lines.append(f"- {finding.location} ({finding.field}): `{finding.detail}`")
    lines.extend(
        [
            "",
            "How to fix:",
            "1. Disable automatic co-author trailers in Claude Code (`~/.claude/settings.json`): "
            '`{"includeCoAuthoredBy": false}`.',
            "2. Remove the `Co-Authored-By` line(s) from your branch commits "
            "(for example with `git commit --amend` or `git rebase -i origin/main`) and force-push your PR branch.",
            "",
        ]
    )
    return "\n".join(lines)


def write_step_summary(markdown: str, summary_path: str | None = None) -> None:
    target = summary_path if summary_path is not None else os.environ.get("GITHUB_STEP_SUMMARY")
    if not target:
        return
    with Path(target).open("a", encoding="utf-8") as handle:
        handle.write(markdown)


def main() -> int:
    event_path_str = os.environ.get("GITHUB_EVENT_PATH")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GITHUB_TOKEN", "")
    api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com")

    if not event_path_str:
        print("::error::GITHUB_EVENT_PATH is not set.", file=sys.stderr)
        return 1

    event: Any = json.loads(Path(event_path_str).read_text(encoding="utf-8"))
    pr = event.get("pull_request") if isinstance(event, dict) else None
    if not isinstance(pr, dict):
        print("Not a pull_request event; skipping.")
        return 0

    if "/" not in repository:
        print("::error::GITHUB_REPOSITORY must be in 'owner/repo' format.", file=sys.stderr)
        return 1
    if not token:
        print("::error::GITHUB_TOKEN is required to inspect PR commits.", file=sys.stderr)
        return 1

    pr_number = int(pr["number"])
    raw_body = pr.get("body")
    body = raw_body if isinstance(raw_body, str) else ""
    owner, repo = repository.split("/", 1)
    commits = fetch_pr_commits(owner, repo, pr_number, token, api_url=api_url)
    result = evaluate_pr(commits=commits, pr_body=body)

    report = format_markdown_report(result)
    print(report)
    write_step_summary(report)

    if not result.passed:
        print(
            "::error::Disallowed Claude/Anthropic commit attribution detected. "
            "Remove the Co-Authored-By trailer or author/committer entry and push again.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
