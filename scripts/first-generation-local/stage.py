"""Stage disposable standalone Next.js inputs, without importing Git history."""

from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
FIXTURE = HERE / "fixture"


def stage(output, *names):
    for name in names:
        app = output / name
        shutil.copytree(REPO / "fixtures/projects/existing-next", app)
        for source in sorted(FIXTURE.rglob("*.json")):
            target = app / source.relative_to(FIXTURE)
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as stream:
                stream.write(source.read_bytes())
        (app / "src/generated/widgets").mkdir(parents=True)


if __name__ == "__main__":
    stage(Path(sys.argv[1]).resolve(strict=True), *(sys.argv[2:] or ["app-a", "app-b"]))
