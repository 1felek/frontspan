"""Stage two disposable inputs from the exact synthetic design; never issues authority."""

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

repo = Path(__file__).resolve().parents[2]
output = Path(sys.argv[1]).resolve(strict=True)
design = subprocess.check_output(
    ["git", "--no-pager", "show", "5fc1d939dbae4a773999ac12acb6923e087cde2b:docs/planning/S6-107-FIRST-GENERATION-DESIGN.md"],
    cwd=repo, text=True,
)
paths = ["frontspan.config.json", "frontspan/resources/widgets.json",
         "frontspan/endpoints/widgets/read.json", "frontspan/contracts/widgets.swagger.json"]
blocks = re.findall(r"^```json\n(.*?)^```", design, re.M | re.S)
if len(blocks) != len(paths):
    raise ValueError("Unexpected synthetic design blocks")
# Change only authored configuration. Keep the pinned synthetic Swagger bytes exact.
resource = json.loads(blocks[1])
del resource["upstream"], resource["direct"]
endpoint = json.loads(blocks[2])
endpoint["execution"] = {"mode": "types-only"}
blocks[1:3] = [json.dumps(value, indent=2) + "\n" for value in (resource, endpoint)]
for name in ["app-a", "app-b"]:
    app = output / name
    shutil.copytree(repo / "fixtures/projects/existing-next", app)
    for file, content in zip(paths, blocks):
        target = app / file
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as out:
            out.write(content.encode())
    (app / "src/generated/widgets").mkdir(parents=True)
