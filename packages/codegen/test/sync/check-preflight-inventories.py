"""Compare clean main and candidate builds without packing or opening archives.

Usage: python3 check-preflight-inventories.py MAIN_ROOT CANDIDATE_ROOT
Build Core, CLI, Codegen and OpenAPI (including trusted assets) in both first.
"""

import argparse
import hashlib
import json
from pathlib import Path
import runpy


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("main_root", type=Path)
    parser.add_argument("candidate_root", type=Path)
    args = parser.parse_args()
    base = args.main_root.resolve(strict=True)
    candidate = args.candidate_root.resolve(strict=True)
    if base.samefile(candidate):
        parser.error("Expected two separate clean builds")
    script = "scripts/installed-producer/package.py"
    if (base / script).read_bytes() != (candidate / script).read_bytes():
        parser.error("Producer script differs from main")
    # Use the actual inventory selectors, including their in-memory rewrites.
    reference = runpy.run_path(str(base / script))["own_files"]
    current = runpy.run_path(str(candidate / script))["own_files"]
    failures = []
    for name, options in [("producer", {}), ("pilot", {"pilot": True}),
                          ("standalone", {"standalone": True})]:
        expected, actual = reference(**options), current(**options)
        changed = sorted(path for path in expected.keys() | actual.keys()
                         if expected.get(path) != actual.get(path))
        if changed:
            failures.append(f"{name}: {', '.join(changed)}")
            continue
        rows = [(path, hashlib.sha256(data).hexdigest()) for path, data in sorted(actual.items())]
        digest = hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()
        print(f"{name}: {len(rows)} identical files; inventory sha256:{digest}")
    if failures:
        raise SystemExit("Carrier inventory drift:\n" + "\n".join(failures))


if __name__ == "__main__":
    main()
