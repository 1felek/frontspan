"""Explicitly stage reviewed standalone --snapshot stdout without applying."""

import argparse
from contextlib import ExitStack
from hashlib import sha256
import os
from pathlib import Path
import re

MAX_BYTES = 256 * 1024  # Standalone export limit.


def stage(root, resource, source):
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("Use the physical project path (pwd -P)")
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", resource):
        raise ValueError("Use the authored resource ID")
    with source.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("Snapshot is empty or exceeds the standalone export limit")

    parent = Path("frontspan/contracts/.snapshots") / resource
    name = sha256(data).hexdigest() + ".json"
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as cleanup:
        def directory(path, parent_fd=None):
            fd = os.open(path, flags, dir_fd=parent_fd)
            cleanup.callback(os.close, fd)
            return fd

        fd = directory(root)
        for part in Path("frontspan/contracts").parts:
            fd = directory(part, fd)
        for part in (".snapshots", resource):
            try:
                os.mkdir(part, mode=0o700, dir_fd=fd)
            except FileExistsError:
                pass
            fd = directory(part, fd)
        with os.fdopen(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                               mode=0o600, dir_fd=fd), "wb") as stream:
            stream.write(data)
    return parent / name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("resource")
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    try:
        print(stage(args.project, args.resource, args.snapshot))
    except (OSError, ValueError) as error:
        parser.exit(2, f"Snapshot staging refused: {error}\n")


if __name__ == "__main__":
    main()
