"""Offline declaration view only. No package manager, scripts or runtime files."""

import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import sys
import tarfile


MAX_ARCHIVE = 64 * 1024 * 1024
MAX_EXPANDED = 256 * 1024 * 1024
MAX_DECLARATION = 2 * 1024 * 1024


def verified_archive(cache, digest):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    # Anchor each lookup to the opened directory, including the digest shards.
    directory = os.open(cache, flags | os.O_DIRECTORY)
    try:
        for part in ('.npm', '_cacache', 'content-v2', 'sha512', digest[:2], digest[2:4]):
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(digest[4:], flags, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_ARCHIVE:
            raise ValueError('Invalid fixture cache file')
        data = source.read(info.st_size + 1)
        if len(data) != info.st_size or hashlib.sha512(data).hexdigest() != digest:
            raise ValueError('Fixture cache integrity mismatch')
    return data


class BoundedGzip(gzip.GzipFile):
    # Streaming tar mode only requests forward reads, including skipped files.
    remaining = MAX_EXPANDED

    def read(self, size):
        data = super().read(min(size, self.remaining + 1))
        self.remaining -= len(data)
        if self.remaining < 0:
            raise ValueError('Fixture archive expansion limit exceeded')
        return data


def declarations(lock, destination):
    destination.mkdir()
    for key, entry in json.loads(lock.read_text())['packages'].items():
        if not key or entry.get('optional') or key == 'node_modules/typescript':
            continue
        package = Path(key).relative_to('node_modules')
        algorithm, encoded = entry['integrity'].split('-', 1)
        digest = base64.b64decode(encoded, validate=True).hex()
        if '..' in package.parts or algorithm != 'sha512' or len(digest) != 128:
            raise ValueError('Invalid fixture dependency')
        data = verified_archive(Path.home(), digest)
        with BoundedGzip(fileobj=io.BytesIO(data), mode='rb') as stream, \
                tarfile.open(fileobj=stream, mode='r|') as archive:
            for member in archive:
                path = Path(member.name)
                if not member.isfile() or not (path.name == 'package.json' or
                        path.name.endswith(('.d.ts', '.d.mts', '.d.cts'))):
                    continue
                if path.is_absolute() or '..' in path.parts or len(path.parts) < 2:
                    raise ValueError('Invalid declaration path')
                # npm archives have a single wrapper, not always named package.
                target = destination / package / Path(*path.parts[1:])
                target.parent.mkdir(parents=True, exist_ok=True)
                if not 0 <= member.size <= MAX_DECLARATION:
                    raise ValueError('Fixture declaration size limit exceeded')
                with archive.extractfile(member) as source, target.open('xb') as output:
                    output.write(source.read(member.size))


if __name__ == '__main__':
    declarations(Path(sys.argv[1]), Path(sys.argv[2]))
