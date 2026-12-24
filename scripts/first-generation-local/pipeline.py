"""Run the private standalone acceptance through a real pnpm-installed bin."""

import argparse
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
import sys
import time

REPO = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("run", type=Path)
parser.add_argument("registry_archives", type=Path)
parser.add_argument("--sha256", required=True)
parser.add_argument("--next", action="store_true")
args = parser.parse_args()
RUN = args.run.resolve(strict=True)
TOOLS = RUN / "tools"
TOOLS.mkdir()
(TOOLS / "package.json").write_text(json.dumps({
    "name": "frontspan-local-tools", "private": True, "packageManager": "pnpm@11.29.0",
    "dependencies": {"@frontspan/core": "file:../frontspan-core-0.0.0.tgz",
                     "@frontspan/cli": "file:../frontspan-cli-local-0.0.0.tgz"},
}))
(TOOLS / "pnpm-workspace.yaml").write_text('nodeLinker: hoisted\noverrides:\n  "@frontspan/core": "file:../frontspan-core-0.0.0.tgz"\n')
subprocess.run(["pnpm", "install", "--offline", "--ignore-scripts"], cwd=TOOLS, check=True, timeout=60)
subprocess.run([
    sys.executable, str(REPO / "scripts/installed-producer/package.py"), "verify", "--standalone",
    str(args.registry_archives.resolve(strict=True)), str(RUN / "frontspan-cli-local-0.0.0.tgz"),
    str(RUN / "frontspan-core-0.0.0.tgz"), "--producer-sha256", args.sha256, "--consumer", str(TOOLS),
], check=True, timeout=30, stdout=subprocess.DEVNULL)
subprocess.run([sys.executable, str(REPO / "scripts/first-generation-local/stage.py"), str(RUN),
                "app-a", "app-b", "app-cleanup", "app-rollback", "app-divergent",
                "app-ambiguous", "app-committed"], check=True, timeout=30)
HOME = RUN / "home"
HOME.mkdir(mode=0o700)
RECOVERY_HOMES = {name: RUN / f"{name}-home" for name in ("app-divergent", "app-ambiguous")}
for home in RECOVERY_HOMES.values():
    home.mkdir(mode=0o700)
ENV = {**os.environ, "NEXT_TELEMETRY_DISABLED": "1"}
ENV.pop("FRONTSPAN_ENV", None)
BIN = ["pnpm", "exec", "env", f"HOME={HOME}", "frontspan"]
ENDPOINT = "widgets.read"
A, B, C = RUN / "app-a", RUN / "app-b", RUN / "app-cleanup"
LOCK = "frontspan/frontspan.lock.json"
WRITER_STORE = ".cache/frontspan-transactions"
WRITER_LOCK = f"{WRITER_STORE}/project.lock"
BARRIER_SECONDS = 5
CUSTODY_NAME = ".frontspan-first-generation-v1"
IGNORE = f"{WRITER_STORE}/.gitignore"
RAW = "frontspan/contracts/widgets.swagger.json"
ENDPOINT_DOC = "frontspan/endpoints/widgets/read.json"
FILES = ("src/generated/index.ts", "src/generated/widgets/index.ts", "src/generated/widgets/types.ts", LOCK)


def tree(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def file_state(root):
    return {
        p.relative_to(root).as_posix(): (st.st_dev, st.st_ino, st.st_mode, st.st_mtime_ns, p.read_bytes())
        for p in root.rglob("*") if p.is_file() for st in [p.stat()]
    }


def home_for(root):
    return RECOVERY_HOMES.get(root.name, HOME)


def argv(root, *args, endpoint=ENDPOINT):
    return [*BIN[:-2], f"HOME={home_for(root)}", BIN[-1], "generate", "--cwd", str(root),
            "--endpoint", endpoint, *args]


def run(args, code=0, contains=None):
    result = subprocess.run(args, cwd=TOOLS, env=ENV, input=b"yes\n", stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=35)
    combined = result.stdout + result.stderr
    assert result.returncode == code and (contains is None or contains in combined), (args, combined)
    return result


def stage(root):
    before = tree(root)
    home = home_for(root)
    home_before = sorted(home.iterdir()), file_state(home)
    exported = run(argv(root, "--snapshot"))
    assert tree(root) == before and (sorted(home.iterdir()), file_state(home)) == home_before
    digest = hashlib.sha256(exported.stdout).hexdigest()
    path = root / f"frontspan/contracts/.snapshots/widgets/{digest}.json"
    assert exported.stderr.strip().endswith(str(path.relative_to(root)).encode())
    path.parent.mkdir(parents=True)
    with path.open("xb") as file:
        file.write(exported.stdout)
    return path


def terminal(root, mode, answer=b"yes\n", before_answer=lambda: None, code=0, fault=None,
             checkpoint=None, on_checkpoint=lambda deadline: None, expect_prompt=True, deadline=None):
    master, slave = pty.openpty()
    command = argv(root, mode)
    if fault:
        # Test-only Node preload; the packed executable has no fault hook.
        command.insert(len(BIN) - 1, f"NODE_OPTIONS=--import={fault.as_uri()}")
    process = subprocess.Popen(command, cwd=TOOLS, env=ENV, start_new_session=True,
                               stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    output = bytearray()
    deadline = deadline if deadline is not None else time.monotonic() + 30
    answered = False
    try:
        while time.monotonic() < deadline:
            if checkpoint is not None and checkpoint.exists():
                assert answered and process.poll() is None
                barrier_deadline = time.monotonic() + BARRIER_SECONDS
                on_checkpoint(barrier_deadline)
                assert time.monotonic() < barrier_deadline and process.poll() is None
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=BARRIER_SECONDS)
                return bytes(output)
            wait = min(.02 if checkpoint is not None else .1, deadline - time.monotonic())
            if not select.select([master], [], [], max(0, wait))[0]:
                continue
            try:
                chunk = os.read(master, 8192)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            output.extend(chunk)
            if not answered and b"Type yes to continue:" in output:
                assert expect_prompt, bytes(output)
                before_answer()
                os.write(master, answer)
                answered = True
        assert checkpoint is None and answered == expect_prompt, bytes(output)
        assert process.wait(timeout=max(0, deadline - time.monotonic())) == code, bytes(output)
        return bytes(output)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        os.close(master)


def recovery_fault(name, method, match, *, after=True, fail=False):
    # Patch only the disposable Node process, after install byte verification.
    fault = RUN / f"{name}.mjs"
    checkpoint = RUN / f"{name}.reached"
    fault.write_text(f'''import fs from "node:fs/promises";
import {{ constants, writeFileSync }} from "node:fs";
import {{ syncBuiltinESMExports }} from "node:module";
const original = fs.{method};
fs.{method} = async (path, ...args) => {{
  if (typeof path !== "string" || !({match})) return original(path, ...args);
  const after = {json.dumps(after)};
  const result = after ? await original(path, ...args) : undefined;
  writeFileSync({json.dumps(str(checkpoint))}, "reached", {{ flag: "wx" }});
  if ({json.dumps(fail)}) throw new Error("disposable cleanup fault");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, {BARRIER_SECONDS * 1000});
  process.exit(86); // The controller missed the checkpoint; never continue the write.
}};
syncBuiltinESMExports();
''')
    return fault, checkpoint


def cut_apply(root, name, method, match, *, after=True, on_checkpoint=lambda deadline: None):
    fault, checkpoint = recovery_fault(name, method, match, after=after)
    terminal(root, "--apply", fault=fault, checkpoint=checkpoint, on_checkpoint=on_checkpoint)


run([*BIN, "validate", "--cwd", str(A)], contains=b"Configuration is valid")
run(argv(A, "--apply"), 2, b"interactive-terminal-required")
run(argv(A, "--apply", "--approve", "sha256:" + "0" * 64), 2, b"CLI_USAGE")
run(argv(A, "--apply", "--check"), 2, b"CLI_USAGE")
run(argv(A, "--endpoint", ENDPOINT), 2, b"CLI_USAGE")
run([*BIN, "generate", "--cwd", str(A)], 2, b"CLI_USAGE")
run(argv(A, endpoint="widgets.other"), 2, b"authored-types-only-selection-required")
run(argv(A), 2, b"snapshot-not-readable")
sa, sb, sc = stage(A), stage(B), stage(C)
assert sa.read_bytes() == sb.read_bytes() == sc.read_bytes()
pre = tree(A)
preview = run(argv(A), contains=b"Local types-only plan").stdout
assert tree(A) == pre and not list(HOME.iterdir())
assert b"not-approved" in terminal(A, "--apply", answer=b"no\n", code=2)
assert tree(A) == pre and not list(HOME.iterdir())

raw = A / RAW
original = raw.read_bytes()
assert b"refused" in terminal(A, "--apply", before_answer=lambda: raw.write_bytes(original + b"\n"), code=2)
assert all(not (A / f).exists() for f in FILES) and not list(HOME.iterdir())
raw.write_bytes(original)
assert tree(A) == pre

original_snapshot = sa.read_bytes()
sa.write_bytes(original_snapshot + b"\n")
run(argv(A), 2, b"snapshot-pin-mismatch")
sa.write_bytes(original_snapshot)
occupied = A / FILES[0]
occupied.write_text("// user-owned\n")
occupied_tree = tree(A)
run(argv(A), 2)
assert tree(A) == occupied_tree
occupied.unlink()
occupied.symlink_to(raw)
run(argv(A), 2)
assert occupied.is_symlink()
occupied.unlink()

endpoint = A / ENDPOINT_DOC
original_endpoint = endpoint.read_bytes()
selection = json.loads(original_endpoint)
endpoint.with_name("other.json").write_text(json.dumps({**selection, "id": "widgets.other", "name": "other"}))
run(argv(A), 2)
endpoint.with_name("other.json").unlink()
selection["source"]["path"] = "/not-present"
endpoint.write_text(json.dumps(selection))
run(argv(A, "--snapshot"), 2)
endpoint.write_bytes(original_endpoint)
document = json.loads(original)
document["swagger"] = "3.0.0"
raw.write_text(json.dumps(document))
run(argv(A, "--snapshot"), 2)
raw.write_bytes(original)
assert tree(A) == pre

custody = HOME / CUSTODY_NAME
custody.symlink_to(A, target_is_directory=True)
assert b"private-recovery-custody-unavailable" in terminal(A, "--apply", code=2)
assert tree(A) == pre
custody.unlink()

worker = TOOLS / "node_modules/@frontspan/cli/dist/resolve/swagger-worker.mjs"
missing = worker.with_suffix(".missing")
worker.rename(missing)
try:
    run(argv(A), 2, b"OAS_VALIDATOR_UNAVAILABLE")
    assert tree(A) == pre
finally:
    missing.rename(worker)

# Hold a foreign lock from receipt retention through the initial idle guard.
# The separate Core test exercises this with a live config transaction.
foreign_lock = RUN / "foreign-lock.mjs"
foreign_lock.write_text(f'''import fs from "node:fs/promises";
import {{ constants }} from "node:fs";
import {{ dirname }} from "node:path";
import {{ syncBuiltinESMExports }} from "node:module";
const open = fs.open;
fs.open = async (path, flags, ...args) => {{
  if (typeof path === "string" && path.endsWith(".receipt") && (flags & constants.O_EXCL)) {{
    const lock = {json.dumps(str(A / WRITER_LOCK))};
    await fs.mkdir(dirname(lock), {{ recursive: true, mode: 0o700 }});
    await fs.writeFile(lock, "foreign writer", {{ flag: "wx", mode: 0o600 }});
  }}
  return open(path, flags, ...args);
}};
syncBuiltinESMExports();
''')
busy = terminal(A, "--apply", fault=foreign_lock, code=2)
assert b"TX_BUSY" in busy and b"private custody cleared" in busy
assert (A / WRITER_LOCK).read_bytes() == b"foreign writer"
assert tree(A) == {**pre, WRITER_LOCK: b"foreign writer"} and not list(custody.iterdir())
(A / WRITER_LOCK).unlink()

locked_drift = RUN / "locked-drift.mjs"
locked_drift.write_text(f'''import fs from "node:fs/promises";
import {{ constants }} from "node:fs";
import {{ syncBuiltinESMExports }} from "node:module";
const open = fs.open;
fs.open = async (path, flags, ...args) => {{
  if (typeof path === "string" && path.endsWith(".claim") && (flags & constants.O_EXCL)) {{
    await fs.appendFile({json.dumps(str(A / RAW))}, "\\n");
  }}
  return open(path, flags, ...args);
}};
syncBuiltinESMExports();
''')
assert b"private custody cleared" in terminal(A, "--apply", fault=locked_drift, code=2)
assert raw.read_bytes() == original + b"\n"
assert all(not (A / f).exists() for f in (*FILES, WRITER_LOCK))
assert not list(custody.iterdir())
raw.write_bytes(original)

approved = terminal(A, "--apply")
assert preview.splitlines()[0] in approved and b"Local generation applied." in approved
assert sorted(set(tree(A)) - set(pre)) == sorted(FILES + (".cache/frontspan-transactions/.gitignore",))
assert not list((HOME / ".frontspan-first-generation-v1").iterdir())
assert b"ReadWidgetInput" in (A / FILES[2]).read_bytes()
installed_cli = TOOLS / "node_modules/@frontspan/cli"
installed_version = lambda root: json.loads((root / "package.json").read_text())["version"]
assert json.loads((A / LOCK).read_text())["toolchain"] == {
    "frontspan": installed_version(installed_cli),
    "parser": installed_version(installed_cli / "node_modules/jsonschema"),
    # Built-in implementations; the carrier ships no external formatter.
    "emitter": "0.0.0",
    "formatter": "0.0.0",
}
assert not (installed_cli / "node_modules/prettier").exists()
assert all(b"unrelated" not in (A / f).read_bytes().lower() for f in FILES)
run(argv(A, "--check"), contains=b"clean (not organizational acceptance)")
post = tree(A)
worker.rename(missing)
try:
    run(argv(A, "--check"), contains=b"clean (not organizational acceptance)")
finally:
    missing.rename(worker)
run(argv(A), 2)
assert tree(A) == post
raw.write_bytes(original + b"\n")
run(argv(A, "--check"), 2, b"local-source-drift")
raw.write_bytes(original)
(A / FILES[2]).write_bytes(post[FILES[2]] + b"\n")
run(argv(A, "--check"), 2, b"ownership-conflict")
(A / FILES[2]).write_bytes(post[FILES[2]])
sa.write_bytes(original_snapshot + b"\n")
run(argv(A, "--check"), 2, b"local-snapshot-drift")
sa.write_bytes(original_snapshot)
extra = A / "src/generated/handwritten.ts"
extra.write_text("// not owned\n")
run(argv(A, "--check"), 2)
assert extra.read_text() == "// not owned\n"
extra.unlink()
assert tree(A) == post

# The writer has acquired its mutex but has not entered staging.
cut_apply(B, "before-staging", "open", 'path.endsWith(".claim") && (args[0] & constants.O_EXCL)',
          after=False)
assert (B / WRITER_LOCK).is_file()
assert all(not (B / f).exists() for f in FILES)
assert len(list((HOME / ".frontspan-first-generation-v1").glob("*.receipt"))) == 1
run(argv(B, "--check"), 2)
run(argv(B, "--recover"), 2, b"interactive-terminal-required")
assert b"not-approved" in terminal(B, "--recover", answer=b"no\n", code=2)
assert (B / WRITER_LOCK).exists()
assert b"Local recovery completed: discard." in terminal(B, "--recover")
assert not (B / WRITER_LOCK).exists()
assert not list((HOME / ".frontspan-first-generation-v1").iterdir())
assert b"Local generation applied." in terminal(B, "--apply")
run(argv(B, "--check"), contains=b"clean (not organizational acceptance)")
for f in FILES:
    assert (A / f).read_bytes() == (B / f).read_bytes()
    print(f"sha256:{hashlib.sha256((A / f).read_bytes()).hexdigest()} {f}")

def start_recovery_case(name):
    root = RUN / f"app-{name}"
    assert stage(root).read_bytes() == original_snapshot
    (root / "app/local-note.ts").write_text("// Handwritten; not part of the write set.\n")
    return root, file_state(root)


def assert_custody(root, receipts=1, claims=1):
    assert sorted(p.suffix for p in (home_for(root) / CUSTODY_NAME).iterdir()) == sorted(
        [".receipt"] * receipts + [".claim"] * claims
    )


def assert_settled(root, expected):
    assert sorted(p.name for p in (root / WRITER_STORE).iterdir()) == [".gitignore"]
    state = file_state(root)
    assert state.pop(IGNORE)[-1] == b"*\n"
    assert state == expected
    assert_custody(root, receipts=0, claims=0)


def assert_partial(root, before):
    current = file_state(root)
    assert all(current.get(path) == state for path, state in before.items())
    assert [path for path in FILES if path in current] == [FILES[0]]
    assert current[FILES[0]][-1] == post[FILES[0]]
    assert WRITER_LOCK in current
    assert_custody(root)


def recover_refuses(root, reason):
    custody = home_for(root) / CUSTODY_NAME
    pending = file_state(root), file_state(custody)
    output = terminal(root, "--recover", code=2, expect_prompt=False)
    assert reason in output and b"Local recovery completed" not in output, output
    assert (file_state(root), file_state(custody)) == pending


rollback, before_rollback = start_recovery_case("rollback")


def competing_apply(deadline):
    assert_partial(rollback, before_rollback)
    pending = file_state(rollback), file_state(custody)
    output = terminal(rollback, "--apply", code=2, expect_prompt=False, deadline=deadline)
    assert b"Local generation refused: local-state-unavailable." in output, output
    assert (file_state(rollback), file_state(custody)) == pending


# The first target has its final name and sole link; other creates have not run.
cut_apply(rollback, "partial-create", "unlink", 'path.endsWith("/0.next")',
          on_checkpoint=competing_apply)
assert_partial(rollback, before_rollback)
run(argv(rollback, "--check"), 2, b"local-state-unavailable")
receipt, = custody.glob("*.receipt")
retained = RUN / "held-rollback.receipt"
receipt.rename(retained)
try:
    recover_refuses(rollback, b"no-matching-local-receipt")
finally:
    retained.rename(receipt)
assert b"Local recovery completed: rollback." in terminal(rollback, "--recover")
assert_settled(rollback, before_rollback)
print("Verified: partial create, live competing apply, missing receipt refusal, rollback and unrelated preservation.")

committed, before_commit = start_recovery_case("committed")
fault, checkpoint = recovery_fault(
    "postcommit-cleanup", "rmdir",
    f'path.startsWith({json.dumps(str(committed / WRITER_STORE) + "/")}) && path.endsWith(".first-generation")',
    after=False, fail=True,
)
output = terminal(committed, "--apply", fault=fault, code=2)
assert checkpoint.is_file() and b"Local generation committed; cleanup required." in output, output
assert b"Local generation applied." not in output
assert (committed / WRITER_LOCK).is_file()
assert_custody(committed)
run(argv(committed, "--check"), 2, b"local-state-unavailable")
completed = file_state(committed)
expected = {**before_commit, **{path: completed[path] for path in FILES}}
assert all(completed[path][-1] == post[path] for path in FILES)
assert b"Local recovery completed: cleanup." in terminal(committed, "--recover")
assert_settled(committed, expected)
run(argv(committed, "--check"), contains=b"clean (not organizational acceptance)")
print("Verified: postcommit Core cleanup without rewriting output or unrelated files.")

divergent, before_divergent = start_recovery_case("divergent")
cut_apply(divergent, "divergent-create", "unlink", 'path.endsWith("/0.next")')
assert_partial(divergent, before_divergent)
(divergent / FILES[0]).write_bytes(b"// Local edit after interruption.\n")
recover_refuses(divergent, b"TX_CONFLICT")
assert_custody(divergent)

ambiguous, before_ambiguous = start_recovery_case("ambiguous")
cut_apply(ambiguous, "unpublished-decision", "rename", 'path.endsWith(".decision-stage")', after=False)
assert (ambiguous / WRITER_LOCK).is_file()
assert len(list((ambiguous / WRITER_STORE).glob("*.decision-stage"))) == 1
pending = file_state(ambiguous)
assert all(pending.get(path) == state for path, state in before_ambiguous.items())
assert all(pending[path][-1] == post[path] for path in FILES)
assert_custody(ambiguous)
run(argv(ambiguous, "--check"), 2, b"local-state-unavailable")
recover_refuses(ambiguous, b"TX_MANUAL")
print("Verified: externally edited target and ambiguous unpublished decision both preserved on refusal.")

# Replace custody with byte-identical data on a different inode once staging
# starts. The project commit succeeds; the foreign receipt must survive.
cleanup_fault = RUN / "cleanup-fault.mjs"
cleanup_fault.write_text(f'''import fs from "node:fs/promises";
import {{ syncBuiltinESMExports }} from "node:module";
const open = fs.open;
let injected = false;
fs.open = async (path, ...args) => {{
  if (!injected && typeof path === "string" && path.endsWith(".next")) {{
    injected = true;
    const dir = {json.dumps(str(custody))};
    const [name] = (await fs.readdir(dir)).filter((name) => name.endsWith(".receipt"));
    const file = `${{dir}}/${{name}}`;
    await fs.writeFile(`${{file}}.swap`, await fs.readFile(file), {{ flag: "wx", mode: 0o600 }});
    await fs.rename(`${{file}}.swap`, file);
  }}
  return open(path, ...args);
}};
syncBuiltinESMExports();
''')
cleanup = terminal(C, "--apply", fault=cleanup_fault, code=2)
assert b"Local generation committed; private recovery custody cleanup incomplete." in cleanup
assert b"Local generation applied." not in cleanup
assert len(list(custody.glob("*.receipt"))) == len(list(custody.glob("*.claim"))) == 1
assert not (C / WRITER_LOCK).exists()
run(argv(C, "--check"), contains=b"clean (not organizational acceptance)")
if args.next:
    (A / "app/widget-input.ts").write_text('import type { ReadWidgetInput } from "../src/generated/widgets/index.js";\n\nexport function widgetInput(id: string): ReadWidgetInput {\n  return { path: { id } };\n}\n')
    page = A / "app/page.tsx"
    original_page = page.read_text()
    assert "key={sku}" in original_page
    page.write_text('import { widgetInput } from "./widget-input";\n' + original_page.replace("key={sku}", "key={widgetInput(sku).path.id}"))
    for command in [
        ["npm", "ci", "--offline", "--ignore-scripts", "--engine-strict", "--strict-peer-deps", "--no-audit", "--no-fund"],
        ["npm", "run", "typecheck"],
        ["npm", "run", "build"],
    ]:
        subprocess.run(command, cwd=A, env={**os.environ, "NEXT_TELEMETRY_DISABLED": "1"}, check=True, timeout=150)
    assert (A / "app/inventory.ts").read_bytes() == (REPO / "fixtures/projects/existing-next/app/inventory.ts").read_bytes()
    run(argv(A, "--check"), contains=b"clean (not organizational acceptance)")
print("Standalone installed pipeline passed.")
