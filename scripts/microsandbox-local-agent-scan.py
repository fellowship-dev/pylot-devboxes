"""Search only the test's disposable metadata, logs and archived image."""
import gzip
import os
import re
import stat
import sys
import tarfile
from pathlib import Path


def contains(stream, marker):
    tail = b""
    while block := stream.read(1024 * 1024):
        block = tail + block
        if marker in block:
            return True
        tail = block[-len(marker) + 1 :]
    return False


def inspect_archive(path, marker):
    with tarfile.open(path, "r:*") as archive:
        for member in archive:
            if not member.isfile():
                continue
            with archive.extractfile(member) as blob:
                magic = blob.peek(4)[:4]
                if magic[:2] == b"\x1f\x8b":
                    with gzip.GzipFile(fileobj=blob) as decoded:
                        if contains(decoded, marker):
                            return True
                elif magic == b"\x28\xb5\x2f\xfd":
                    raise SystemExit("Uninspected compressed image layer (zstd)")
                elif contains(blob, marker):
                    return True
    return False


def scan_error(error):
    raise error


def inspect(paths, marker):
    for name in paths:
        path = Path(name)
        if not path.exists():
            raise SystemExit(f"Missing scan input: {path}")
        for current, _, files in os.walk(path, followlinks=False, onerror=scan_error):
            for filename in files:
                entry = Path(current) / filename
                if not stat.S_ISREG(entry.lstat().st_mode):
                    continue
                if entry.name == "image.tar" and inspect_archive(entry, marker):
                    print(f"Synthetic marker matched an image layer in {entry.name}")
                    return True
                with entry.open("rb") as stream:
                    if contains(stream, marker):
                        print(f"Synthetic marker matched {entry.name}")
                        return True
    return False


marker = sys.stdin.buffer.read()
if not re.fullmatch(rb"(?:(?:sk-ant-oat01-pylot-invalid|pylot-codex-invalid)-[a-f0-9]{32}|[a-f0-9]{64})", marker):
    raise SystemExit("Expected a synthetic local-agent marker on stdin")
found = inspect(sys.argv[2:], marker)
if found != (sys.argv[1] == "present"):
    raise SystemExit("Synthetic marker search gave the wrong result")
print("Synthetic marker found (positive control)" if found else "Synthetic marker absent from scanned inputs")
