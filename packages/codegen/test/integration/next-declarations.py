"""Offline declaration view only. No package manager, scripts or runtime files."""

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile


def declarations(lock, destination):
    destination.mkdir()
    cache = Path.home() / '.npm/_cacache/content-v2/sha512'
    for key, entry in json.loads(lock.read_text())['packages'].items():
        if not key or entry.get('optional') or key == 'node_modules/typescript':
            continue
        package = Path(key).relative_to('node_modules')
        algorithm, encoded = entry['integrity'].split('-', 1)
        digest = base64.b64decode(encoded, validate=True).hex()
        if '..' in package.parts or algorithm != 'sha512' or len(digest) != 128:
            raise ValueError('Invalid fixture dependency')
        data = (cache / digest[:2] / digest[2:4] / digest[4:]).read_bytes()
        if hashlib.sha512(data).hexdigest() != digest:
            raise ValueError('Fixture cache integrity mismatch')
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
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
                with target.open('xb') as output:
                    output.write(archive.extractfile(member).read())


if __name__ == '__main__':
    declarations(Path(sys.argv[1]), Path(sys.argv[2]))
