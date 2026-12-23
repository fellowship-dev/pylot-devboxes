#!/usr/bin/env python3
"""Check local wiki links and exercise OpenWiki's read-only retrieval in CI."""

import argparse
import json
import re
import subprocess
from functools import cache
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
REPO_URL = "https://github.com/fellowship-dev/pylot-devboxes/"
LINK = re.compile(r"\]\((<[^>]+>|[^\s)]+)")
HEADING = re.compile(r"^ {0,3}#{1,6} (.+?)(?: +#+)?$", re.M)
ANCHOR = re.compile(r'<a\s+(?:name|id)="([^"]+)"')


@cache
def markdown(path):
    """Read Markdown outside fenced examples."""
    lines = []
    fence = ""
    for line in path.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if match:
            marker, suffix = match.groups()
            if not fence:
                fence = marker
                continue
            if marker.startswith(fence) and not suffix.strip():
                fence = ""
                continue
        if not fence:
            lines.append(line)
    return "\n".join(lines)


@cache
def anchors(path):
    body = markdown(path)
    result = set(ANCHOR.findall(body))
    seen = set()
    for heading in HEADING.findall(body):
        heading = re.sub(r"\[([^\]]+)\]\(.*?\)", r"\1", heading)
        base = re.sub(r"[^\w -]", "", heading.lower()).replace(" ", "-")
        slug = base
        suffix = 0
        while slug in seen:
            suffix += 1
            slug = f"{base}-{suffix}"
        seen.add(slug)
    return result | seen


def check_links():
    wiki = ROOT / "openwiki"
    pages = sorted(wiki.rglob("*.md"))
    pointers = [ROOT / "README.md", ROOT / "CONTRIBUTING.md", ROOT / "llms-install.md"]
    pointers.extend((ROOT / "docs").rglob("*.md"))
    pointers.extend((ROOT / "packages").rglob("README.md"))
    errors = []
    for page in pages + pointers:
        body = markdown(page)
        resources = re.findall(r"^\s*- resource: (repo://\S+)", body, re.M)
        links = LINK.findall(body) + resources
        for link in links:
            url = link.strip("<>")
            for prefix in (REPO_URL + "blob/main/", REPO_URL + "tree/main/", "repo://"):
                if url.startswith(prefix):
                    url = "/" + url.removeprefix(prefix)
                    break
            parsed = urlsplit(url)
            if parsed.scheme or parsed.netloc:
                continue
            path = unquote(parsed.path)
            target = page
            if path:
                target = ((ROOT / path[1:]) if path.startswith("/") else (page.parent / path)).resolve()
            fragment = unquote(parsed.fragment)
            if not target.is_relative_to(ROOT) or not target.exists():
                errors.append(f"{page.relative_to(ROOT)}: missing target {link}")
            elif target.is_file() and target.suffix == ".md" and fragment:
                is_line = re.fullmatch(r"L\d+(?:-L\d+)?", fragment)
                if not is_line and fragment not in anchors(target):
                    errors.append(f"{page.relative_to(ROOT)}: missing heading {link}")
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Checked links in {len(pages)} wiki files and {len(pointers)} entry points.")


def rpc(server, method, params=None, request_id=None):
    request = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        request["params"] = params
    if request_id is not None:
        request["id"] = request_id
    server.stdin.write(json.dumps(request) + "\n")
    server.stdin.flush()
    if request_id is None:
        return None
    for line in server.stdout:
        reply = json.loads(line)
        if reply.get("id") == request_id:
            if "error" in reply:
                raise RuntimeError(f"{method}: {reply['error']}")
            return reply["result"]
    raise RuntimeError(f"OpenWiki stopped during {method}")


def check_retrieval():
    probes = (
        ("Cloudflare recipes credentials CLAUDE_DEVBOX_OAUTH profile",
         "handbook/cloudflare.md", "recipes-and-credentials", "`claude`"),
        ("AWS package source build broker API namespaced workload-secret tarball checksum",
         "reference/providers.md", "aws-package-and-source-builds", "namespaced workload-secret"),
        ("Cloudflare preview release verified Pony two Claude Containers termination",
         "handbook/cloudflare.md", "what-the-preview-release-verified", "own"),
    )
    with subprocess.Popen(
        ["openwiki", "mcp", "--host", "codex"], cwd=ROOT, text=True,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as server:
        try:
            rpc(server, "initialize", {
                "protocolVersion": "2025-03-26", "capabilities": {},
                "clientInfo": {"name": "pylot-wiki-check", "version": "1"},
            }, 1)
            rpc(server, "notifications/initialized")
            calls = (
                (query, f"openwiki/{page}", section, expected)
                for query, page, section, expected in probes
            )
            for index, (query, page, section, expected) in enumerate(calls, start=1):
                root = str(ROOT)
                search = rpc(server, "tools/call", {
                    "name": "openwiki_search", "arguments": {"root": root, "query": query, "limit": 20},
                }, index * 2)
                ref = f"{page}#{section}"
                hits = search.get("structuredContent", {}).get("results", [])
                if not any(ref in hit["ref"] for hit in hits):
                    raise RuntimeError(f"OpenWiki search missed {ref}: {search}")
                read = rpc(server, "tools/call", {
                    "name": "openwiki_read",
                    "arguments": {"root": root, "page": page, "sections": [section]},
                }, index * 2 + 1)
                sections = read.get("structuredContent", {}).get("sections", [])
                if len(sections) != 1 or expected not in sections[0]["content"]:
                    raise RuntimeError(f"OpenWiki did not return the expected text in {ref}: {read}")
                print(f"Found and read {ref}.")
        finally:
            server.terminate()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mcp", action="store_true", help="also verify OpenWiki search and read")
    args = parser.parse_args()
    check_links()
    if args.mcp:
        check_retrieval()
