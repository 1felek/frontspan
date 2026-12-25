"""Offline R3 Packages comparison. Inputs are evidence, never approval.

Run with --help from the corresponding clean producer build. Supply the original
bundled tarballs in registry_archives and other app tarballs as <sha256 hex>.tgz
in a dedicated directory. Revisions come from the caller's independent checkout
bindings. No package code, npm scripts, installs or network access are needed.
"""

import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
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


def edges(path, manifest, paths):
    optional = set(manifest.get("optionalDependencies", {}))
    optional.update(k for k, v in manifest.get("peerDependenciesMeta", {}).items() if v.get("optional"))
    names = set().union(*(manifest.get(k, {}) for k in ("dependencies", "optionalDependencies", "peerDependencies")))
    if not path:
        names.update(manifest.get("devDependencies", {}))
    result = {}
    for name in sorted(names):
        require(re.fullmatch(NAME, name), "Invalid dependency name")
        # Walk actual node_modules ancestors, not a name/version index.
        parent = PurePosixPath(path)
        for ancestor in (parent, *parent.parents):
            if ancestor.name == "node_modules":
                continue
            target = (ancestor / "node_modules" / name).as_posix()
            if target in paths:
                result[name] = target
                break
        else:
            require(name in optional, f"Missing dependency: {path} -> {name}")
    return result


def check_layout(root, files, links):
    modules = root / "node_modules"
    require(modules.resolve(strict=True) == modules and modules.is_dir(), "Nonphysical node_modules")
    directories = {str(p) for key in files | links.keys() for p in PurePosixPath(key).parents}
    pending = [modules]
    while pending:
        for child in pending.pop().iterdir():
            key = child.relative_to(root).as_posix()
            if child.is_symlink():
                require(links.pop(key, None) == os.readlink(child), f"Unexpected bin link: {key}")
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


def package_entry(root, path, raw, locked, paths, files, links):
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
        require(not key.startswith("node_modules/"), "Unexpected bundled package")
        relative = f"{path}/{key}"
        require(physical_bytes(root / relative) == data, f"Installed bytes differ: {relative}")
        files.add(relative)
        members[key] = {"kind": "file", "length": len(data), "digest": digest(data)}
        leaf = PurePosixPath(key).name.lower()
        if (leaf.startswith(("license", "licence", "copying", "notice", "thirdparty", "third-party"))
                or (name == "jsonschema" and key == "README.md")):
            notices[key] = digest(data)
    require(manifest.get("license") and any(
        PurePosixPath(key).name.lower().startswith(("license", "licence", "copying")) and content[key]
        for key in notices
    ), f"Missing license: {path}")
    bins = manifest.get("bin", {})
    if isinstance(bins, str):
        bins = {name.split("/")[-1]: bins}
    for command, member in bins.items():
        member = member.removeprefix("./")
        require(re.fullmatch(r"[\w-][\w.-]*", command) and member in content
                and (root / path / member).stat().st_mode & 0o111, f"Invalid executable: {path}")
        # Link keys are relative to the owning package's containing node_modules.
        key = f".bin/{command}"
        link = path.removesuffix(name) + key
        target = f"../{name}/{member}"
        require(key not in members and link not in links, "Ambiguous bin link")
        links[link] = target
        members[key] = {"kind": "bin-link", "length": len(target.encode()), "allowedBinLinkTarget": target}
    return {"name": name, "version": version, "manifestDigest": digest(content["package.json"]),
            "archiveDigest": digest(raw), "installedTreeDigest": digest(canonical(members)),
            "dependencies": edges(path, manifest, paths), "files": members, "licenseAndNoticeDigests": notices}


def inventory(root, archives, producer, revision, candidate, expected):
    node, npm = toolchain()
    require(all(re.fullmatch("[0-9a-f]{40}", value) for value in (producer, revision)), "Invalid revision")
    app = physical_bytes(root / "package.json")
    lock = physical_bytes(root / "package-lock.json")
    require(digest(app) == expected["appManifestDigest"] and digest(lock) == expected["packageLockDigest"],
            "App input digest mismatch")
    manifest, frozen = parse_object(app), parse_object(lock)
    require(frozen["lockfileVersion"] == 3, "Expected npm lock v3")
    locked = frozen["packages"]
    paths = set(archives)
    for path in paths:
        require(re.fullmatch(rf"node_modules/{NAME}(?:/node_modules/{NAME})*", path), "Invalid physical path")
    for field in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
        require(manifest.get(field, {}) == locked[""].get(field, {}), "App manifest/lock mismatch")
    direct = set(edges("", manifest, paths).values())
    require({CLI, CORE} <= direct and BUNDLES.keys() <= paths, "Incomplete carrier graph")
    runtime = {HTTP, ZOD}
    require(runtime <= direct if candidate else paths.isdisjoint(runtime), "Wrong runtime graph")
    require(all(p in paths or not p or entry.get("optional") for p, entry in locked.items()), "Missing locked package")
    entries, files, links = {}, set(), {}
    for path in sorted(paths):
        raw = physical_bytes(archives[path])
        require(digest(raw) == expected["entries"][path]["archiveDigest"], f"Archive digest mismatch: {path}")
        entries[path] = package_entry(root, path, raw, locked[path], paths, files, links)
    reachable, pending = set(), direct.copy()
    while pending:
        path = pending.pop()
        reachable.add(path)
        pending.update(set(entries[path]["dependencies"].values()) - reachable)
    require(paths == reachable, "Unreachable installed package")
    check_layout(root, files, links)
    require(entries[CLI]["files"][".bin/frontspan"]["allowedBinLinkTarget"] == f"../{LOCAL_NAME}/{LOCAL_BIN}",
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
