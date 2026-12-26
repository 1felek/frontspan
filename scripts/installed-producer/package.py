"""Build or externally verify the isolated #107 npm carrier; no authority inputs."""

import argparse
import base64
import gzip
import hashlib
import io
import json
import os
import re
import tarfile
from pathlib import Path, PurePosixPath
from urllib.request import urlopen

REPO = Path(__file__).resolve().parents[2]
NAME = "@frontspan/first-generation-producer"
ARCHIVE = "frontspan-first-generation-producer-0.0.0.tgz"
PILOT_ARCHIVE = "frontspan-first-generation-pilot-0.0.0.tgz"
PILOT_BIN = "dist/pilot-cli.mjs"
PILOT_SOURCES = REPO / "scripts/first-generation-pilot"
LOCAL_NAME = "@frontspan/cli"
LOCAL_ARCHIVE = "frontspan-cli-local-0.0.0.tgz"
LOCAL_BIN = "bin/frontspan.mjs"
LOCAL_SOURCES = REPO / "scripts/first-generation-local"
LOCAL_DEPS = {"commander": "15.1.0", "typescript": "6.0.3"}
LOCAL_BINS = {
    "node_modules/.bin/js-yaml": "../js-yaml/bin/js-yaml.mjs",
    "node_modules/.bin/tsc": "../typescript/bin/tsc",
    "node_modules/.bin/tsserver": "../typescript/bin/tsserver",

}
PILOT_DEPS = {"typescript": "6.0.3"}
CORE_SHA256 = "5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75"
PINS = {"argparse": "3.0.4", "js-yaml": "5.5.0", "jsonschema": "1.5.0"}
CLOSURE = [(f"node_modules/{name}", name, version) for name, version in PINS.items()]
JSONSCHEMA_SHA256 = "186bdeaa2b46adfcb3224cd8a2df8b572ac5cf0f54405f8d63727797084c13f6"
OPENAPI_DIST = REPO / "packages/openapi/dist"
# Match the approved OpenAPI copy-trusted-assets build contract. Notices go at
# the package root so their relative references name the shipped files.
OPENAPI_ASSETS = {
    "dist/resolve/draft-04.schema.json": (
        "resolve/draft-04.schema.json", 4357, "e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2",
    ),
    "dist/resolve/swagger-2.0.schema.json": (
        "resolve/swagger-2.0.schema.json", 40247, "b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5",
    ),
    "licenses/LICENSE.draft-04.BSD-3-Clause.txt": (
        "licenses/LICENSE.draft-04.BSD-3-Clause.txt", 1482, "d57ac1ad2022def8ddbf253b57452abf7a713465e494443cf52cc1bbd721b323",
    ),
    "licenses/LICENSE.jsonschema.MIT.txt": (
        "licenses/LICENSE.jsonschema.MIT.txt", 1121, "d8677215c6a06c7e47ddfb1aa10002b5f4ddb9116736b762864d014be6ee971e",
    ),
    "NOTICE": ("NOTICE", 906, "c91e52a732917b334d6adb3e791a3be046b7a6415aa5a68e5206a5bbbd0edd26"),
    "LICENSE": ("LICENSE", 11357, "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"),
}
MANIFEST = {
    "name": NAME,
    "version": "0.0.0",
    "private": True,
    "type": "module",
    "license": "Apache-2.0",
    "engines": {"node": "^24.22.3 || ^26.13.1"},
    "exports": {},
    "dependencies": {"@frontspan/core": "0.0.0", **PINS},
    "bundledDependencies": sorted(PINS),
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def physical_bytes(path):
    path = path.absolute()
    require(path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1,
            f"Not a physical regular file: {path.name}")
    return path.read_bytes()


def parse_object(data):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs), "Duplicate JSON key")
        return result

    value = json.loads(data.decode("utf-8"), object_pairs_hook=unique,
                       parse_constant=lambda _: require(False, "Invalid JSON number"))
    require(isinstance(value, dict), "Expected JSON object")
    return value


def read_tar(data):
    """Read regular files without extracting paths or following archive links."""
    files, seen, directories = {}, set(), set()
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            parts = member.name.split("/")
            require(parts[0] == "package" and "\\" not in member.name and not {"", ".", ".."}.intersection(parts), "Invalid archive path")
            require(member.name not in seen, f"Duplicate archive path: {member.name}")
            seen.add(member.name)
            if member.isdir():
                directories.add(member.name)
                continue
            require(len(parts) > 1 and member.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not member.sparse, f"Nonregular archive member: {member.name}")
            files["/".join(parts[1:])] = archive.extractfile(member).read()
    if directories:
        parents = {str(p) for key in files for p in (PurePosixPath("package") / key).parents}
        require(directories <= parents, "Unexpected empty archive directory")
    return files


def lock_integrity(lock, name, version):
    key = re.escape(f"{name}@{version}")
    matches = re.findall(rf"^  (?:'{key}'|{key}):\n    resolution: \{{integrity: (sha512-[^}}]+)\}}$", lock, re.M)
    require(len(matches) == 1, f"Missing or ambiguous lock integrity: {name}@{version}")
    return matches[0]


def dependencies(directory, fetch=False, pilot=False, standalone=False):
    lock = (REPO / "pnpm-lock.yaml").read_text()
    files, report = {}, []
    extra = LOCAL_DEPS if standalone else PILOT_DEPS if pilot else {}
    closure = CLOSURE + [(f"node_modules/{name}", name, version) for name, version in extra.items()]
    for target, name, version in closure:
        leaf = name.split("/")[-1]
        filename = f"{leaf}-{version}.tgz"
        source = f"https://registry.npmjs.org/{name}/-/{filename}"
        local = directory / f"{name.replace('/', '-')}-{version}.tgz"
        expected = lock_integrity(lock, name, version)
        if fetch and not local.exists():
            with urlopen(source, timeout=20) as response:
                raw = response.read(16 * 1024**2 + 1)
            require(len(raw) <= 16 * 1024**2, f"Oversized registry response: {name}")
        else:
            raw = physical_bytes(local)
        actual = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
        require(actual == expected, f"Registry tarball integrity mismatch: {name}@{version}")
        archive_sha256 = sha256(raw)
        content = read_tar(raw)
        manifest = parse_object(content["package.json"])
        require((manifest["name"], manifest["version"]) == (name, version), f"Unexpected manifest: {name}")
        require(not any("node_modules" in PurePosixPath(path).parts for path in content), f"Unexpected bundled dependencies: {name}")
        licenses = {path: sha256(data) for path, data in content.items() if PurePosixPath(path).name.lower().startswith(("license", "licence", "copying", "notice"))}
        require(licenses and manifest.get("license"), f"Missing license: {name}")
        if name == "jsonschema":
            require(archive_sha256 == JSONSCHEMA_SHA256 and len(content) == 10,
                    "Unexpected jsonschema archive inventory")
            require(manifest["license"] == "MIT" and "LICENSE" in content and "README.md" in content,
                    "Missing jsonschema MIT license or README attribution")
            require(not any(manifest.get(field) for field in (
                "dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies",
            )), "Unexpected jsonschema production dependencies")
            licenses["README.md"] = sha256(content["README.md"])
        if fetch and not local.exists():
            with local.open("xb") as output:
                output.write(raw)
        files.update({f"{target}/{path}": data for path, data in content.items()})
        report.append({"path": target, "name": name, "version": version, "source": source, "integrity": expected,
                       "sha256": archive_sha256, "files": len(content), "license": manifest["license"], "notices": licenses})
    return files, report


def replace_once(files, path, old, new):
    require(files[path].count(old) == 1, f"Unexpected composition seam: {path}")
    files[path] = files[path].replace(old, new)


def require_parser_pin(files, path):
    """Generated locks record the validator that this carrier actually ships."""
    versions = re.findall(rb'^  parser: "([^"]+)",$', files[path], re.M)
    require(versions == [PINS["jsonschema"].encode()], f"Recorded parser version does not match the bundled validator: {path}")


def mark_pack_change(files, path, description):
    data = files[path]
    offset = data.index(b"\n") + 1 if data.startswith(b"#!") else 0
    notice = f"// Modified by Frontspan during packaging: {description}\n".encode()
    files[path] = data[:offset] + notice + data[offset:]


def openapi_assets():
    files = {}
    for target, (source, size, digest) in OPENAPI_ASSETS.items():
        path = OPENAPI_DIST / source
        require(path.is_file() and path.resolve() == path, f"Missing or nonphysical OpenAPI build asset: {source}")
        require(path.stat().st_size == size, f"OpenAPI build asset size mismatch: {source}")
        data = path.read_bytes()
        require(len(data) == size and sha256(data) == digest, f"OpenAPI build asset SHA-256 mismatch: {source}")
        files[target] = data
    return files


def own_files(pilot=False, standalone=False):
    manifest = MANIFEST
    if pilot:
        manifest = {**MANIFEST, "bin": {"frontspan-pilot": PILOT_BIN},
                    "dependencies": {**MANIFEST["dependencies"], **PILOT_DEPS},
                    "bundledDependencies": sorted(PINS | PILOT_DEPS)}
    if standalone:
        manifest = {**MANIFEST, "name": LOCAL_NAME, "bin": {"frontspan": LOCAL_BIN},
                    "dependencies": {**MANIFEST["dependencies"], **LOCAL_DEPS},
                    "bundledDependencies": sorted(PINS | LOCAL_DEPS)}
    files = {**openapi_assets(), "package.json": (json.dumps(manifest, indent=2) + "\n").encode(),
             "dist/producer.mjs": (Path(__file__).with_name("producer.mjs")).read_bytes()}
    for package, directories, destination in [
        ("openapi", ["internal", "resolve", "normalize", "select"], "dist"),
        ("codegen", ["artifacts", "barrels", "internal", "plan", "types"], "dist/codegen"),
    ]:
        dist = REPO / "packages" / package / "dist"
        for directory in directories:
            modules = sorted((dist / directory).glob("*"))
            runtime = [p for p in modules if p.name.endswith((".js", ".mjs"))]
            require(runtime, f"Missing build: {package}/{directory}")
            for path in runtime:
                files[f"{destination}/{path.relative_to(dist).as_posix()}"] = path.read_bytes()
    require("dist/resolve/swagger-draft4.mjs" in files, "Missing built Swagger Draft 4 adapter")
    files["dist/codegen/services/admission.js"] = (REPO / "packages/codegen/dist/services/admission.js").read_bytes()
    if pilot or standalone:
        # Co-emit Core privately; public Core stays the separately pinned #105 archive.
        for package, prefix in [("core", "dist/core"), ("codegen", "dist/codegen")]:
            dist = REPO / "packages" / package / "dist"
            for path in sorted(dist.rglob("*")):
                if path.is_file() and path.suffix in (".js", ".mjs", ".json") and not path.name.endswith(".d.json"):
                    files[f"{prefix}/{path.relative_to(dist).as_posix()}"] = path.read_bytes()
        require("dist/core/first-generation-api.js" in files and "dist/codegen/sync/first-generation.js" in files,
                "Missing first-generation build")
    if pilot:
        # Adapt only the installed pilot check reader. Do not change
        # the separately installed #105 Core or the Swagger worker layout.
        workflow = "dist/codegen/sync/workflow.js"
        for specifier, target in [
            (b"@frontspan/core/config", b"../../check-config-reader.mjs"),
            (b"@frontspan/core/config-writer", b"../../core/config-plan.js"),
        ]:
            replace_once(files, workflow, b'from "' + specifier + b'"', b'from "' + target + b'"')
        mark_pack_change(files, workflow, "resolve the private pilot config and writer imports")
        for source, dest in [("cli.mjs", PILOT_BIN), ("check-config-reader.mjs", "dist/check-config-reader.mjs"), ("recapture.mjs", "dist/recapture.mjs"), ("receipt.mjs", "dist/receipt.mjs")]:
            files[dest] = (PILOT_SOURCES / source).read_bytes()
        require_parser_pin(files, "dist/recapture.mjs")
    if standalone:
        cli = REPO / "packages/cli"
        dist = cli / "dist"
        for path in sorted(dist.rglob("*")):
            if path.is_file() and path.suffix in (".js", ".mjs"):
                target = f"dist/{path.relative_to(dist).as_posix()}"
                require(target not in files, f"CLI build collision: {target}")
                files[target] = path.read_bytes()
        files[LOCAL_BIN] = (cli / LOCAL_BIN).read_bytes()
        replace_once(files, LOCAL_BIN, b"  writeOut:",
                     b'  runGenerate: (request) => import("../dist/local-generate.mjs").then(({ runGenerate }) => runGenerate(request)),\n  writeOut:')
        mark_pack_change(files, LOCAL_BIN, "wire the private local generate handler")
        for source, target in [("generate.mjs", "local-generate.mjs"), ("custody.mjs", "local-custody.mjs")]:
            files[f"dist/{target}"] = (LOCAL_SOURCES / source).read_bytes()
        require_parser_pin(files, "dist/local-generate.mjs")
        files["dist/receipt.mjs"] = (PILOT_SOURCES / "receipt.mjs").read_bytes()
        # Keep the worker's exact physical layout and individual grants. Only
        # the standalone archive's package identity differs from the pilot.
        validator = "dist/resolve/swagger-validator.mjs"
        replace_once(files, validator, b'"@frontspan/first-generation-producer"', b'"@frontspan/cli"')
        replace_once(files, validator, b'first-generation-producer`', b'cli`')
        mark_pack_change(files, validator, "use the standalone CLI package identity")
        for path, specifier, target in [
            ("dist/validation.js", "config", "./core/load-config.js"),
            ("dist/scaffold/service.js", "config-writer", "../core/writer-api.js"),
            ("dist/codegen/sync/workflow.js", "config", "../../core/load-config.js"),
            ("dist/codegen/sync/workflow.js", "config-writer", "../../core/config-plan.js"),
        ]:
            replace_once(files, path, f'from "@frontspan/core/{specifier}"'.encode(), f'from "{target}"'.encode())
        for path in ("dist/validation.js", "dist/scaffold/service.js", "dist/codegen/sync/workflow.js"):
            mark_pack_change(files, path, "resolve Core imports to the co-emitted build")
    return files


def pack(path, files):
    with path.open("xb") as output, gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|") as archive:
            for name, data in sorted(files.items()):
                member = tarfile.TarInfo(f"package/{name}")
                member.size = len(data)
                if name in (PILOT_BIN, LOCAL_BIN):
                    member.mode = 0o755
                archive.addfile(member, io.BytesIO(data))


def install_bytes(root, bin_links=None):
    require(root.is_dir() and root.resolve() == root, f"Not a physical installed directory: {root.name}")
    result = {}
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            require(bin_links is not None and bin_links.get(relative) == os.readlink(path),
                    f"Unexpected symlink: {relative}")
            continue
        if not path.is_dir():
            require(path.is_file(), f"Nonregular installed member: {path.relative_to(root)}")
            result[relative] = path.read_bytes()
    return result


def compare(actual, expected, label):
    changed = sorted(key for key in actual.keys() | expected.keys() if actual.get(key) != expected.get(key))
    require(not changed, f"{label} byte inventory differs: {', '.join(changed[:12])}")


def verify_http(files):
    root = REPO / "packages/http"
    members = ["package.json", "README.md"] + [
        f"dist/{module}.{suffix}" for module in ("index", "request", "response") for suffix in ("js", "d.ts")
    ]
    expected = {name: physical_bytes(root / name) for name in members}
    expected["LICENSE"] = physical_bytes(REPO / "LICENSE")
    # pnpm 11 omits the final LF; keep the original bytes in the inventory.
    if files.get("package.json") == expected["package.json"].removesuffix(b"\n"):
        expected["package.json"] = files["package.json"]
    compare(files, expected, "HTTP build to archive")


def verify(args, vendored):
    raw = physical_bytes(args.archive)
    require(sha256(raw) == args.producer_sha256, "Producer archive SHA-256 mismatch")
    files = read_tar(raw)
    compare({key: data for key, data in files.items() if key.startswith("node_modules/")}, vendored, "Registry to bundled dependency")
    compare({key: data for key, data in files.items() if not key.startswith("node_modules/")}, own_files(args.pilot, args.standalone), "Build to archive")
    core = physical_bytes(args.core)
    require(sha256(core) == CORE_SHA256, "Core archive does not match the #105 handoff")
    if args.consumer:
        modules = args.consumer.absolute() / "node_modules"
        name = LOCAL_NAME if args.standalone else NAME
        compare(install_bytes(modules / name, LOCAL_BINS if args.standalone else None), files,
                "Producer archive to installation")
        if args.standalone:
            bin_link = modules / ".bin/frontspan"
            require(bin_link.parent.resolve() == bin_link.parent and bin_link.is_symlink() and os.readlink(bin_link) == f"../{LOCAL_NAME}/{LOCAL_BIN}"
                    and bin_link.resolve() == modules / LOCAL_NAME / LOCAL_BIN, "Unexpected frontspan bin link")
        compare(install_bytes(modules / "@frontspan/core"), read_tar(core), "Core archive to installation")
        if args.pilot or args.standalone:
            executable = bin_link if args.standalone else modules / name / PILOT_BIN
            require(os.access(executable, os.X_OK, effective_ids=True), "Non-executable installed bin")
    return {path: {"bytes": len(files[path]), "sha256": sha256(files[path])} for path in OPENAPI_ASSETS}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    http = sub.add_parser("verify-http")
    http.add_argument("archive", type=Path)
    for action in ["fetch", "pack", "verify"]:
        command = sub.add_parser(action)
        command.add_argument("registry_archives", type=Path)
        mode = command.add_mutually_exclusive_group()
        mode.add_argument("--pilot", action="store_true")
        mode.add_argument("--standalone", action="store_true")
        if action == "pack":
            command.add_argument("destination", type=Path)
        if action == "verify":
            command.add_argument("archive", type=Path)
            command.add_argument("core", type=Path)
            command.add_argument("--producer-sha256", required=True)
            command.add_argument("--consumer", type=Path)
    args = parser.parse_args()
    if args.action == "verify-http":
        raw = physical_bytes(args.archive)
        verify_http(read_tar(raw))
        print(f"HTTP archive matches build: sha256:{sha256(raw)}")
        return
    vendored, report = dependencies(args.registry_archives, fetch=args.action == "fetch", pilot=args.pilot, standalone=args.standalone)
    if args.action == "pack":
        path = args.destination / (LOCAL_ARCHIVE if args.standalone else PILOT_ARCHIVE if args.pilot else ARCHIVE)
        pack(path, {**own_files(args.pilot, args.standalone), **vendored})
        print(json.dumps({"archive": path.name, "sha256": sha256(path.read_bytes())}, indent=2))
    elif args.action == "verify":
        assets = verify(args, vendored)
        print(json.dumps({"producerSha256": args.producer_sha256, "coreSha256": CORE_SHA256,
                          "installationChecked": args.consumer is not None, "dependencies": report,
                          "openapiAssets": assets}, indent=2))


if __name__ == "__main__":
    main()
