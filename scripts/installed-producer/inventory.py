"""Offline R3 Packages comparison. Inputs are evidence, never approval.

Run with --help from the corresponding clean producer build. Supply the original
bundled tarballs in registry_archives and other app tarballs as <sha256 hex>.tgz
in a dedicated directory. Revisions come from the caller's independent checkout
bindings. Only the pinned npm toolchain supplies semver; no consumer code, lifecycle
scripts, installs or network access are needed.

For installed npm graphs, nearest package-directory lookup must agree with
Arborist and the physical filesystem inside the app. This is not JS entry-point
or exports resolution. Case variants never rename evidence or alias a runtime.
Explicit SEE LICENSE IN references require one exact nonempty archive file;
conventional attribution is additive. Shared sibling commands bind only the
installed winner (not npm's scheduling order); frontspan remains fixed.
"""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import unicodedata
from pathlib import Path, PurePosixPath

from package import (LOCAL_BIN, LOCAL_DEPS, LOCAL_NAME, PINS, REPO, dependencies,
                     lock_integrity, parse_object, physical_bytes, read_tar, require,
                     sha256, verify, verify_http)

CLI = f"node_modules/{LOCAL_NAME}"
CORE = "node_modules/@frontspan/core"
HTTP = "node_modules/@frontspan/http"
ZOD = "node_modules/zod"
BUNDLES = {f"{CLI}/node_modules/{name}": version for name, version in (PINS | LOCAL_DEPS).items()}
TOOLS = {"24.22.3": "11.19.1", "26.13.1": "11.20.0"}
NAME = r"(?:@[\w.-]+/)?[\w-][\w.-]*"
LOCAL_FILES = {
    CLI: "file:../frontspan-cli-local-0.0.0.tgz",
    CORE: "file:../frontspan-core-0.0.0.tgz",
    HTTP: "file:../frontspan-http-0.0.0.tgz",
}


def digest(data):
    return "sha256:" + sha256(data)


def canonical(value):
    # Match canonicalJson's UTF-16 key ordering, including non-BMP member names.
    def ordered(item):
        if isinstance(item, dict):
            return {k: ordered(item[k]) for k in sorted(item, key=lambda s: s.encode("utf-16-be"))}
        return item
    return json.dumps(ordered(value), ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def toolchain():
    node = subprocess.check_output(["node", "--version"], cwd=REPO, text=True).strip().removeprefix("v")
    npm = subprocess.check_output(["npm", "--version"], cwd=REPO, text=True).strip()
    require(TOOLS.get(node) == npm, "Unexpected Node/npm pair")
    return node, npm


def check_versions(checks):
    # Use only the pinned npm installation, never the consumer's module search path.
    npm = Path(shutil.which("npm")).resolve(strict=True).parents[1]
    semver = npm / "node_modules/semver"
    require(parse_object(physical_bytes(semver / "package.json"))["version"] == "7.8.5",
            "Unsupported npm semver")
    script = """
        const semver = require(process.argv[1]);
        const checks = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        const invalid = checks.findIndex(([range, version]) =>
            !semver.validRange(range) || (version !== null &&
            (!semver.valid(version) || !semver.satisfies(version, range))));
        process.stdout.write(String(invalid));
    """
    index = int(subprocess.check_output(
        ["node", "--no-global-search-paths", "-e", script, str(semver)], cwd=npm,
        input=json.dumps(checks).encode(), timeout=15))
    if index != -1:
        raise ValueError(f"Unsupported or incompatible dependency: {checks[index][2]}")


def required_dependencies(manifest):
    # npm omits overridden names from the lock's dependencies, not the original manifest.
    declared = manifest.get("dependencies", {})
    optional = manifest.get("optionalDependencies", {})
    require(isinstance(declared, dict) and isinstance(optional, dict), "Invalid dependency maps")
    return {name: spec for name, spec in declared.items() if name not in optional}


def npm_key(name):
    # Pinned Arborist children and edgesOut use NFKD + lowercase, not casefold.
    return unicodedata.normalize("NFKD", name).lower()


def installed_index(paths):
    index = {npm_key(path): path for path in paths}
    require(len(index) == len(paths), "Ambiguous installed packages")
    return index


def nearest(search, name, index, root):
    for directory in search:
        key = str(directory / name)
        target = index.get(npm_key(key))
        if root is not None:
            # Probe even on index misses: no unrecorded nearer shadow or fallback
            # past a differently cased package on a case-sensitive volume.
            probe = root / key
            try:
                physical = probe.lstat()
            except FileNotFoundError:
                require(target is None, f"Physical resolution mismatch: {key}")
            else:
                require(target and probe.is_dir() and os.path.samestat(physical, (root / target).stat()),
                        f"Physical resolution mismatch: {key}")
        if target:
            return target
    return None


def edges(path, manifest, paths, locked, checks, root=None):
    # Lock-only controls supply a set; installed verification shares one index.
    index = installed_index(paths) if root is None else paths
    manifest = {**manifest, "dependencies": required_dependencies(manifest)}
    # Arborist loads these in order, replacing earlier edges by name. Only the
    # app loads dev dependencies. Shadowed declarations still bind the lock.
    fields = ["peerDependencies", "dependencies", "optionalDependencies"]
    if not path:
        fields.append("devDependencies")
    for field in (*fields, "peerDependenciesMeta"):
        value = manifest.get(field, {})
        require(isinstance(value, dict) and canonical(value) == canonical(locked[path].get(field, {})),
                f"Dependency declaration mismatch: {path or 'app'} {field}")
    parent = PurePosixPath(path)
    search = [p / "node_modules" for p in (parent, *parent.parents) if p.name != "node_modules"]
    result = {}
    roles = {name: field for field in fields for name in manifest.get(field, {})}
    require(len({npm_key(name) for name in roles}) == len(roles), "Ambiguous dependency declarations")
    for name, field in roles.items():
        spec = manifest[field][name]
        require(re.fullmatch(NAME, name) and isinstance(spec, str) and spec.strip(),
                "Invalid dependency declaration")
        optional = field == "optionalDependencies" or (
            field == "peerDependencies" and manifest.get("peerDependenciesMeta", {}).get(name, {}).get("optional") is True)
        # A closer incompatible copy must not fall through to a compatible ancestor.
        target = nearest(search, name, index, root)
        require(target or optional, f"Missing dependency: {path} -> {name}")
        if target:
            if path and field == "peerDependencies":
                require(target.rpartition("/node_modules/")[0] != path, f"PEER LOCAL: {path} -> {name}")
            require(isinstance(locked[target].get("version"), str), f"Missing resolved version: {target}")
            result[name] = target
        if not path and LOCAL_FILES.get(target) == spec:
            require(locked[target].get("resolved") == spec, "Local archive resolution mismatch")
        else:
            checks.append((spec, locked[target]["version"] if target else None, f"{path or 'app'} -> {name}"))
    return result


def check_runtime(manifest, locked, candidate, root, index):
    runtime = {"@frontspan/http": HTTP, "zod": ZOD}
    for path, entry in locked.items():
        if not path:
            continue
        for name in (path.rsplit("node_modules/", 1)[-1], entry.get("name")):
            if name is not None and npm_key(name) in runtime:
                require(candidate and runtime.get(name) == path, "Wrong runtime graph")
    # Probe even where no edge requests the canonical spelling. A filesystem
    # alias not captured by npm's normalization must not evade the role check.
    containers = {PurePosixPath(path.rsplit("node_modules/", 1)[0]) / "node_modules"
                  for path in index.values()}
    for directory in containers:
        for name in runtime:
            nearest([directory], name, index, root)
    if candidate:
        required = required_dependencies(manifest)
        for name, path in runtime.items():
            require(name in required and path in locked
                    and name not in manifest.get("devDependencies", {})
                    and not any(locked[path].get(flag) for flag in ("dev", "optional", "devOptional", "peer")),
                    "Wrong runtime graph: required production dependency missing")


def check_layout(root, files, links, entries):
    modules = root / "node_modules"
    require(modules.resolve(strict=True) == modules and modules.is_dir(), "Nonphysical node_modules")
    directories = {str(p) for key in files | links.keys() for p in PurePosixPath(key).parents}
    pending = [modules]
    while pending:
        for child in pending.pop().iterdir():
            key = child.relative_to(root).as_posix()
            if child.is_symlink():
                target = os.readlink(child)
                owner = links.pop(key, {}).get(target)
                require(owner, f"Unexpected bin link: {key}")
                path, member = owner
                if key == "node_modules/.bin/frontspan":
                    require(owner == (CLI, LOCAL_BIN), "Wrong frontspan bin")
                installed = root / path / member
                members = entries[path]["files"]
                require(child.resolve(strict=True) == installed and os.access(child, os.X_OK, effective_ids=True)
                        and digest(physical_bytes(installed)) == members[member]["digest"],
                        f"Invalid executable: {path}")
                members[f".bin/{child.name}"] = {"kind": "bin-link", "length": len(target.encode()),
                                                 "allowedBinLinkTarget": target}
            elif child.is_dir():
                require(key in directories, f"Unexpected directory: {key}")
                pending.append(child)
            elif key == "node_modules/.package-lock.json":
                # npm's derived cache is not a package member or a source of evidence.
                physical_bytes(child)
            else:
                require(key in files, f"Unexpected installed file: {key}")
                files.remove(key)
    require(not files and not links, "Missing installed member or bin link")


def check_license(path, license_value, content, notices):
    # Both npm pins recognize LICENSE and LICENCE. Never fall back to a
    # conventional file when an explicit reference is malformed or absent.
    if isinstance(license_value, str) and re.search(r"\bSEE\s+LICEN[CS]E\s+IN\b", license_value, re.I):
        match = re.fullmatch(r"SEE LICEN[CS]E IN ([^\\:\x00-\x1f\x7f]+)", license_value)
        key = match and match[1]
        require(key and key == key.strip() and content.get(key)
                and not {"", ".", ".."}.intersection(key.split("/"))
                and sum(npm_key(item) == npm_key(key) for item in content) == 1,
                f"Invalid license reference: {path}")
        notices[key] = digest(content[key])
        return
    require(license_value and any(
        PurePosixPath(key).name.lower().startswith(("license", "licence", "copying")) and content[key]
        for key in notices
    ), f"Missing license: {path}")


def bin_commands(name, bins):
    if isinstance(bins, str):
        bins = {name.split("/")[-1]: bins}
    if isinstance(bins, list):
        # npm reduces by basename before linking; only the last duplicate owns it.
        commands = {}
        for member in bins:
            require(isinstance(member, str) and not re.search(r"[\\:\x00]", member), f"Invalid executable: {name}")
            target = PurePosixPath(member)
            require(not target.is_absolute() and ".." not in target.parts
                    and member.rpartition("/")[2] not in ("", ".", "__proto__"), f"Invalid executable: {name}")
            commands[target.name] = str(target)
        return commands
    require(isinstance(bins, dict) and all(isinstance(v, str) for v in bins.values()),
            f"Invalid executable: {name}")
    return {command: member.removeprefix("./") for command, member in bins.items()}


def package_entry(root, path, raw, lock, index, files, links, checks):
    locked = lock[path]
    content = read_tar(raw)
    if path == CLI:
        # verify() checks the entire carrier including these separately inventoried archives.
        content = {k: v for k, v in content.items() if not k.startswith("node_modules/")}
    if path == HTTP:
        verify_http(content)
    manifest = parse_object(content["package.json"])
    name, version = manifest["name"], manifest["version"]
    require(path.rsplit("node_modules/", 1)[1] == name and locked.get("name", name) == name
            and locked["version"] == version and not locked.get("link"), f"Package identity mismatch: {path}")
    if path in (CLI, CORE, HTTP):
        require(version == "0.0.0", f"Unexpected private version: {path}")
    if path in BUNDLES:
        require(version == BUNDLES[path] and locked.get("inBundle"), f"Unexpected bundle: {path}")
    else:
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
        require(locked.get("integrity") == integrity, f"Lock integrity mismatch: {path}")
        if path == ZOD:
            require(version == "4.6.7" and integrity == lock_integrity((REPO / "pnpm-lock.yaml").read_text(), name, version),
                    "Unexpected Zod archive")
    members, notices = {}, {}
    for key, data in content.items():
        require("node_modules" not in PurePosixPath(key.casefold()).parts, "Unexpected bundled package")
        relative = f"{path}/{key}"
        require(physical_bytes(root / relative) == data, f"Installed bytes differ: {relative}")
        files.add(relative)
        members[key] = {"kind": "file", "length": len(data), "digest": digest(data)}
        leaf = PurePosixPath(key).name.lower()
        if (leaf.startswith(("license", "licence", "copying", "notice", "thirdparty", "third-party"))
                or (name == "jsonschema" and key == "README.md")):
            notices[key] = digest(data)
    check_license(path, manifest.get("license"), content, notices)
    for command, member in bin_commands(name, manifest.get("bin", {})).items():
        require(re.fullmatch(r"[\w-][\w.-]*", command) and member in content, f"Invalid executable: {path}")
        # Link keys are relative to the owning package's containing node_modules.
        key = f".bin/{command}"
        link = path.removesuffix(name) + key
        target = f"../{name}/{member}"
        require(key not in members, "Ambiguous bin link")
        links.setdefault(link, {})[target] = (path, member)
    return {"name": name, "version": version, "manifestDigest": digest(content["package.json"]),
            "archiveDigest": digest(raw),
            "dependencies": edges(path, manifest, index, lock, checks, root),
            "files": members, "licenseAndNoticeDigests": notices}


def inventory(root, archives, producer, revision, candidate, expected):
    node, npm = toolchain()
    require(all(re.fullmatch("[0-9a-f]{40}", value) for value in (producer, revision)), "Invalid revision")
    app = physical_bytes(root / "package.json")
    # Probe npm's exact lookup on this volume, including aliases and dangling links.
    try:
        (root / "npm-shrinkwrap.json").lstat()
    except FileNotFoundError:
        pass
    else:
        raise ValueError("Competing root npm-shrinkwrap.json")
    lock = physical_bytes(root / "package-lock.json")
    require(digest(app) == expected["appManifestDigest"] and digest(lock) == expected["packageLockDigest"],
            "App input digest mismatch")
    manifest = parse_object(app)
    require(manifest.get("overrides", {}) == {},
            "Private package-lock-only profile requires root npm overrides to be absent or an empty object")
    frozen = parse_object(lock)
    require(frozen["lockfileVersion"] == 3, "Expected npm lock v3")
    locked = frozen["packages"]
    paths = set(archives)
    for path in paths:
        require(re.fullmatch(rf"node_modules/{NAME}(?:/node_modules/{NAME})*", path), "Invalid physical path")
    index = installed_index(paths)
    check_runtime(manifest, locked, candidate, root, index)
    checks = []
    direct = set(edges("", manifest, index, locked, checks, root).values())
    require({CLI, CORE} <= direct and BUNDLES.keys() <= paths, "Incomplete carrier graph")
    require(all(p in paths or not p or entry.get("optional") for p, entry in locked.items()), "Missing locked package")
    entries, files, links = {}, set(), {}
    for path in sorted(paths):
        raw = physical_bytes(archives[path])
        require(digest(raw) == expected["entries"][path]["archiveDigest"], f"Archive digest mismatch: {path}")
        entries[path] = package_entry(root, path, raw, locked, index, files, links, checks)
    check_versions(checks)
    reachable, pending = set(), direct.copy()
    while pending:
        path = pending.pop()
        reachable.add(path)
        pending.update(set(entries[path]["dependencies"].values()) - reachable)
    require(paths == reachable, "Unreachable installed package")
    check_layout(root, files, links, entries)
    for entry in entries.values():
        entry["installedTreeDigest"] = digest(canonical(entry["files"]))
    require(entries[CLI]["files"].get(".bin/frontspan", {}).get("allowedBinLinkTarget") == f"../{LOCAL_NAME}/{LOCAL_BIN}",
            "Wrong frontspan bin")
    actual = {
        "producerCommit": producer, "appRevision": revision, "appManifestDigest": digest(app),
        "packageLockDigest": digest(lock), "nodeVersion": node, "npmVersion": npm,
        "carrierEntryDigest": entries[CLI]["files"][LOCAL_BIN]["digest"], "entries": entries,
    }
    require(canonical(actual) == canonical(expected), "Package inventory differs")
    return actual


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("consumer", "registry_archives", "archive", "core", "app_archives", "expected"):
        parser.add_argument(field, type=Path)
    parser.add_argument("--producer-commit", required=True)
    parser.add_argument("--app-revision", required=True)
    parser.add_argument("--role", choices=("baseline", "candidate"), required=True)
    args = parser.parse_args()
    expected = parse_object(physical_bytes(args.expected))
    args.standalone, args.pilot = True, False
    args.producer_sha256 = expected["entries"][CLI]["archiveDigest"].removeprefix("sha256:")
    vendored, report = dependencies(args.registry_archives, standalone=True)
    verify(args, vendored)
    archives = {CLI: args.archive, CORE: args.core}
    for item in report:
        archives[f"{CLI}/{item['path']}"] = args.registry_archives / f"{item['name']}-{item['version']}.tgz"
    extra = set()
    for path, entry in expected["entries"].items():
        if path not in archives:
            pin = entry["archiveDigest"]
            require(re.fullmatch("sha256:[0-9a-f]{64}", pin), "Invalid archive digest")
            archives[path] = args.app_archives / (pin[7:] + ".tgz")
            extra.add(archives[path])
    require(set(args.app_archives.iterdir()) == extra, "App archive set differs")
    actual = inventory(args.consumer.absolute(), archives, args.producer_commit, args.app_revision,
                       args.role == "candidate", expected)
    print(canonical(actual).decode())


if __name__ == "__main__":
    main()
