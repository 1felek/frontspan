"""Run with python3 -B scripts/installed-producer/test_inventory.py on each pin."""

import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import inventory as inv
import package


def encoded(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def npm_reference(script, data):
    # Test-only oracle from the active, pinned npm distribution, never the app.
    npm = Path(shutil.which("npm")).resolve(strict=True).parents[1]
    source = """
        const load = require('node:module').createRequire(process.argv[1]);
        const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        (async () => {
    """ + script + "\n})().then(value => console.log(JSON.stringify(value)))"
    return json.loads(subprocess.check_output(
        ["node", "--no-global-search-paths", "-e", source, str(npm / "package.json")],
        cwd=npm, input=encoded(data), timeout=15))


class InventoryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tools = inv.toolchain()
        print("Node/npm:", *cls.tools)

    def setUp(self):
        tools = patch.object(inv, "toolchain", return_value=self.tools)
        tools.start()
        self.addCleanup(tools.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "app"
        self.archives, self.entries = {}, {}
        self.app = {"devDependencies": {"@frontspan/cli": "0.0.0", "@frontspan/core": "0.0.0",
                                        "typescript": "5.0.0", "argparse": "3.0.4"}}
        self.lock = {"": self.app}
        self.add(inv.CORE, "0.0.0")
        self.add("node_modules/typescript", "5.0.0")
        self.add("node_modules/argparse", "3.0.4")
        deps = {"@frontspan/core": inv.CORE}
        for path, version in inv.BUNDLES.items():
            name = path.split("/")[-1]
            deps[name] = path
            edge = {"argparse": deps["argparse"]} if name == "js-yaml" else {}
            self.add(path, version, edge)
        self.add(inv.CLI, "0.0.0", deps)
        (self.root / "package.json").write_bytes(encoded(self.app))
        self.lockfile = self.root / "package-lock.json"
        self.lockfile.write_bytes(encoded({"lockfileVersion": 3, "packages": self.lock}))
        self.expected = {"producerCommit": "a" * 40, "appRevision": "b" * 40,
                         "appManifestDigest": inv.digest(encoded(self.app)),
                         "packageLockDigest": inv.digest(self.lockfile.read_bytes()),
                         "carrierEntryDigest": inv.digest(b"fixture"),
                         "nodeVersion": self.tools[0], "npmVersion": self.tools[1], "entries": self.entries}

    def add(self, path, version, edges=None, declarations=None, extra_files=None, conventional=True):
        name = path.rsplit("node_modules/", 1)[1]
        manifest = {"name": name, "version": version, "license": "MIT",
                    "dependencies": {k: self.entries[v]["version"] for k, v in (edges or {}).items()}}
        if declarations:
            manifest.update(declarations)
        content = {"LICENSE": b"fixture license", "NOTICE": b"fixture notice"}
        if not conventional:
            del content["LICENSE"]
        content.update(extra_files or {})
        if path == inv.HTTP:
            del content["NOTICE"]
            content["README.md"] = b"fixture docs"
            for module in ("index", "request", "response"):
                for suffix in ("js", "d.ts"):
                    content[f"dist/{module}.{suffix}"] = module.encode()
        if name == "jsonschema":
            content["README.md"] = b"attribution"
        if path == inv.CLI:
            manifest["bin"] = {"frontspan": inv.LOCAL_BIN}
            content[inv.LOCAL_BIN] = b"fixture"
            for key in package.OPENAPI_ASSETS:
                content.setdefault(key, b"synthetic asset")
        content["package.json"] = encoded(manifest)
        members = {}
        for key, data in content.items():
            installed = self.root / path / key
            installed.parent.mkdir(parents=True, exist_ok=True)
            installed.write_bytes(data)
            members[key] = {"kind": "file", "length": len(data), "digest": inv.digest(data)}
        if path == inv.CLI:
            (self.root / path / inv.LOCAL_BIN).chmod(0o755)
            self.bin = self.root / "node_modules/.bin/frontspan"
            self.bin.parent.mkdir()
            target = "../@frontspan/cli/bin/frontspan.mjs"
            self.bin.symlink_to(target)
            members[".bin/frontspan"] = {"kind": "bin-link", "length": len(target), "allowedBinLinkTarget": target}
        archive = self.base / f"{len(self.archives)}.tgz"
        package.pack(archive, content)
        self.archives[path] = archive
        raw = archive.read_bytes()
        self.lock[path] = {"version": version, "dependencies": manifest["dependencies"], "inBundle": path in inv.BUNDLES,
                           "integrity": "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode()}
        self.entries[path] = {"name": name, "version": version, "manifestDigest": inv.digest(content["package.json"]),
                              "archiveDigest": inv.digest(raw), "installedTreeDigest": inv.digest(encoded(members)),
                              "dependencies": edges or {}, "files": members,
                              "licenseAndNoticeDigests": {k: inv.digest(content[k]) for k in content if k in ("LICENSE", "NOTICE") or k.startswith("licenses/")
                                                         or (name == "jsonschema" and k == "README.md")}}

    def check(self, candidate=False):
        return inv.inventory(self.root, self.archives, "a" * 40, "b" * 40, candidate, self.expected)

    def test_physical_duplicates_and_exact_replay(self):
        actual = self.check()
        self.assertEqual(list(actual["entries"]), sorted(self.entries))
        self.assertEqual(actual, self.check())
        nested = inv.CLI + "/node_modules/js-yaml"
        self.entries[nested]["dependencies"]["argparse"] = "node_modules/argparse"
        with self.assertRaisesRegex(ValueError, "inventory differs"):
            self.check()

    def test_exact_record(self):
        for obj, key in [(self.expected, "carrierEntryDigest"), (self.expected, "appRevision"),
                         (self.expected, "npmVersion"), (self.entries[inv.CORE], "installedTreeDigest"),
                         (self.entries[inv.CLI], "licenseAndNoticeDigests"), (self.entries[inv.CORE], "manifestDigest")]:
            with self.subTest(key=key), patch.dict(obj, {key: "changed"}), self.assertRaises(ValueError):
                self.check()
        with self.assertRaisesRegex(ValueError, "Wrong runtime graph"):
            self.check(candidate=True)

    def test_missing_and_altered_members(self):
        for key in ("package.json", "package-lock.json", inv.CORE + "/LICENSE", inv.CLI + "/NOTICE",
                    inv.CLI + "/node_modules/jsonschema/README.md", inv.CLI + "/" + inv.LOCAL_BIN):
            path = self.root / key
            data = path.read_bytes()
            path.write_bytes(data + b" ")
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.check()
            path.unlink()
            with self.subTest(key=key), self.assertRaises(FileNotFoundError):
                self.check()
            path.write_bytes(data)

    def test_unexpected_members_and_physical_links(self):
        extra = self.root / inv.CORE / "foreign.js"
        extra.touch()
        with self.assertRaisesRegex(ValueError, "Unexpected installed file"):
            self.check()
        extra.unlink()
        os.link(self.root / inv.CORE / "LICENSE", self.base / "alias")
        with self.assertRaisesRegex(ValueError, "physical regular file"):
            self.check()
        (self.base / "alias").unlink()
        core = self.root / inv.CORE
        core.rename(self.base / "other")
        core.symlink_to(self.base / "other")
        with self.assertRaisesRegex(ValueError, "Physical resolution mismatch"):
            self.check()

    def test_bin(self):
        entry = self.root / inv.CLI / inv.LOCAL_BIN
        entry.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "Invalid executable"):
            self.check()
        entry.chmod(0o755)
        self.bin.unlink()
        with self.assertRaisesRegex(ValueError, "Missing installed member"):
            self.check()
        self.bin.symlink_to("../@frontspan/cli/./bin/frontspan.mjs")
        with self.assertRaisesRegex(ValueError, "Unexpected bin link"):
            self.check()

    def add_command(self, name, command):
        path = f"node_modules/{name}"
        self.app["devDependencies"][name] = "1.0.0"
        self.add(path, "1.0.0", declarations={"bin": {command: "./run.js"}},
                 extra_files={"run.js": name.encode(), "other.js": name.encode()})
        self.refresh_inputs()
        return self.root / path / "run.js"

    def test_bin_access_for_invoking_owner(self):
        script = self.add_command("tool", "run")
        link = self.bin.with_name("run")
        target = "../tool/run.js"
        link.symlink_to(target)
        script.chmod(0o700)
        entry = self.entries["node_modules/tool"]
        entry["files"][".bin/run"] = {"kind": "bin-link", "length": len(target), "allowedBinLinkTarget": target}
        entry["installedTreeDigest"] = inv.digest(encoded(entry["files"]))
        self.assertEqual(self.check(), self.expected)
        for executable in (self.bin, link):
            for mode in (0o641, 0o654, 0o644, 0o700, 0o755):
                with self.subTest(link=executable.name, mode=oct(mode)):
                    executable.chmod(mode)
                    allowed = npm_reference("""
                        const fs = require('node:fs');
                        try { fs.accessSync(input, fs.constants.X_OK); return true }
                        catch (e) { if (e.code !== 'EACCES') throw e; return false }
                    """, str(executable))
                    self.assertEqual(allowed, bool(mode & 0o100))
                    if allowed:
                        self.assertEqual(self.check(), self.expected)
                    else:
                        with self.assertRaisesRegex(ValueError, "Invalid executable"):
                            self.check()

    def test_array_bin_normalization(self):
        cases = [[], ["bin/run.js"], ["./bin/run.js", "bin/test"], ["bin//./run.js"],
                 ["a/run", "b/run"], ["b/run", "a/run"], ["run", "run"],
                 ["a/1", "bin/2", "other/1"], "./run.js", {"tool": "./run.js"}]
        expected = npm_reference("""
            const normalize = load('npm-normalize-package-bin');
            return input.map(bin => normalize({name: '@scope/tool', bin}).bin || {});
        """, cases)
        self.assertEqual([inv.bin_commands("@scope/tool", case) for case in cases], expected)
        for member in (None, 1, {}, "", "/run", "../run", "bin/../run", "bin\\run", "C:/run",
                       "bad\x00name", "./", "bin/.", "__proto__"):
            with self.subTest(member=member), self.assertRaisesRegex(ValueError, "Invalid executable"):
                inv.bin_commands("tool", [member, "run"])

    def test_array_bin_ownership(self):
        path = "node_modules/@scope/tool"
        self.app["devDependencies"]["@scope/tool"] = "1.0.0"
        self.add(path, "1.0.0", declarations={"bin": ["old/run.js", "./bin/run.js", "bin/frontspan"]},
                 extra_files={"old/run.js": b"old", "bin/run.js": b"winner", "bin/frontspan": b"loser"})
        self.add_command("sibling", "run.js")
        entry = self.entries[path]
        target = "../@scope/tool/bin/run.js"
        link = self.bin.with_name("run.js")
        link.symlink_to(target)
        link.chmod(0o700)
        entry["files"][".bin/run.js"] = {"kind": "bin-link", "length": len(target), "allowedBinLinkTarget": target}
        entry["installedTreeDigest"] = inv.digest(encoded(entry["files"]))
        self.assertEqual(self.check(), self.expected)
        link.unlink()
        link.symlink_to("../@scope/tool/old/run.js")
        link.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "Unexpected bin link"):
            self.check()

    def test_sibling_bin_winners(self):
        link = self.bin.with_name("tool")
        for name in ("first", "second"):
            self.add_command(name, "tool")
        for name in ("first", "second"):
            target = f"../{name}/run.js"
            link.symlink_to(target)
            link.chmod(0o755)
            entry = self.entries[f"node_modules/{name}"]
            with self.subTest(winner=name), patch.dict(entry), patch.dict(entry["files"]):
                entry["files"][".bin/tool"] = {"kind": "bin-link", "length": len(target),
                                               "allowedBinLinkTarget": target}
                entry["installedTreeDigest"] = inv.digest(encoded(entry["files"]))
                self.assertEqual(self.check(), self.expected)
                link.unlink()
                link.symlink_to("../second/run.js" if name == "first" else "../first/run.js")
                link.chmod(0o755)
                with self.assertRaisesRegex(ValueError, "inventory differs"):
                    self.check()
                link.unlink()

    def test_sibling_bin_refusals(self):
        script = self.add_command("first", "tool")
        self.add_command("second", "tool")
        link = self.bin.with_name("tool")
        with self.assertRaisesRegex(ValueError, "Missing installed member"):
            self.check()
        for target in ("../first/other.js", "../first/missing", "../third/run.js", "../@frontspan/cli/bin/frontspan.mjs",
                       "../../package.json", "../second/../first/run.js", str(script)):
            link.symlink_to(target)
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "Unexpected bin link"):
                self.check()
            link.unlink()
        link.symlink_to("../first/run.js")
        script.chmod(0o755)
        script.write_bytes(b"other")
        with self.assertRaisesRegex(ValueError, "Installed bytes differ"):
            self.check()
        script.unlink()
        with self.assertRaises(FileNotFoundError):
            self.check()
        script.symlink_to("other.js")
        with self.assertRaisesRegex(ValueError, "physical regular file"):
            self.check()

    def test_frontspan_must_win(self):
        self.add_command("other", "frontspan").chmod(0o755)
        self.assertEqual(self.check(), self.expected)
        self.bin.unlink()
        self.bin.symlink_to("../other/run.js")
        with self.assertRaisesRegex(ValueError, "Wrong frontspan bin"):
            self.check()

    def test_explicit_license_inventory(self):
        for name, key, conventional in (("one", "COPYRIGHT", True), ("two", "legal/Terms of Use", False)):
            path = f"node_modules/{name}"
            self.app["devDependencies"][name] = "1.0.0"
            self.add(path, "1.0.0", declarations={"license": "SEE LICENSE IN " + key},
                     extra_files={key: b"rights", "THIRD-PARTY.txt": b"credits"}, conventional=conventional)
            self.refresh_inputs()
            notices = self.entries[path]["licenseAndNoticeDigests"]
            notices["THIRD-PARTY.txt"] = inv.digest(b"credits")
            with self.assertRaisesRegex(ValueError, "inventory differs"):
                self.check()
            notices[key] = inv.digest(b"rights")
            self.assertEqual(self.check(), self.expected)
            installed = self.root / path / key
            installed.write_bytes(b"edited")
            with self.assertRaisesRegex(ValueError, "Installed bytes differ"):
                self.check()
            installed.write_bytes(b"rights")

    def test_explicit_license_refusals(self):
        for key in ("", "MISSING", "copyright", "../COPYRIGHT", "./COPYRIGHT", "legal//COPYRIGHT",
                    "/COPYRIGHT", "C:/COPYRIGHT", "legal\\COPYRIGHT", "COPYRIGHT ", "COPYRIGHT\n", "EMPTY"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "Invalid license reference"):
                inv.check_license("pkg", "SEE LICENSE IN " + key,
                                  {"LICENSE": b"fallback", "COPYRIGHT": b"rights", "EMPTY": b""}, {"LICENSE": ""})
        with self.assertRaisesRegex(ValueError, "Invalid license reference"):
            inv.check_license("pkg", "SEE LICENCE IN COPYRIGHT", {"COPYRIGHT": b"a", "Copyright": b"b"}, {})

    def test_same_version_archive_drift(self):
        archive = self.archives[inv.CLI]
        content = package.read_tar(archive.read_bytes())
        archive.unlink()
        content[inv.LOCAL_BIN] = b"changed"
        package.pack(archive, content)
        (self.root / inv.CLI / inv.LOCAL_BIN).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Archive digest mismatch"):
            self.check()

    def test_root_overrides_against_arborist(self):
        self.app["dependencies"] = {"a": "1.0.0"}
        self.add("node_modules/b", "1.0.0")
        self.add("node_modules/a", "1.0.0", {"b": "node_modules/b"}, {"dependencies": {"b": "^1"}})
        self.refresh_inputs()
        lock = self.lockfile.read_bytes()
        manifest = self.root / "package.json"
        for fields, spec, error in (({}, "^1", None), ({"overrides": {}}, "^1", None),
                                    ({"overrides": {"a": {"b": "1.0.0"}}}, "1.0.0", None),
                                    ({"overrides": {"a": {"b": "2.0.0"}}}, "2.0.0", "INVALID")):
            with self.subTest(fields=fields):
                raw = encoded(self.app | fields) + b"\n"
                manifest.write_bytes(raw)
                self.expected["appManifestDigest"] = inv.digest(raw)
                edge = npm_reference("""
                    const Arborist = load('@npmcli/arborist');
                    const root = await new Arborist({path: input, offline: true}).loadActual();
                    const edge = root.children.get('a').edgesOut.get('b');
                    return [edge.rawSpec, edge.spec, edge.to.location, edge.error];
                """, str(self.root))
                self.assertEqual(edge, ["^1", spec, "node_modules/b", error])
                if fields.get("overrides"):
                    with self.assertRaisesRegex(ValueError, "root npm overrides"):
                        self.check()
                else:
                    self.assertEqual(self.check(), self.expected)
                self.assertEqual(manifest.read_bytes(), raw)
                self.assertEqual(self.lockfile.read_bytes(), lock)

    def test_root_overrides_refused_before_graph_checks(self):
        manifest = self.root / "package.json"
        cases = {
            "root npm overrides": (b'null', b'false', b'0', b'""', b'[]', b'{"unused":{}}'),
            "Duplicate JSON key": (b'{"b":"2"},"overrides":{}', b'{},"overr\\u0069des":{}', b'{"b":1,"b":2}'),
        }
        for diagnostic, values in cases.items():
            for value in values:
                raw = b'{"overrides":' + value + b'}'
                manifest.write_bytes(raw)
                self.expected["appManifestDigest"] = inv.digest(raw)
                for candidate in (False, True):
                    with self.subTest(value=value, candidate=candidate), self.assertRaisesRegex(ValueError, diagnostic):
                        self.check(candidate)

    def test_root_lock_selection(self):
        hidden = self.root / "node_modules/.package-lock.json"
        hidden.write_bytes(encoded({"lockfileVersion": 3, "packages": {}}))
        shrinkwrap = self.root / "npm-shrinkwrap.json"

        def selected():
            return npm_reference("""
                const Shrinkwrap = load('@npmcli/arborist/lib/shrinkwrap.js');
                return (await Shrinkwrap.load({path: input})).filename;
            """, str(self.root))

        self.assertEqual(selected(), str(self.lockfile))
        self.assertEqual(self.check(), self.expected)
        for name in (shrinkwrap, self.root / "NPM-SHRINKWRAP.JSON"):
            name.write_bytes(hidden.read_bytes())
            if shrinkwrap.exists():
                self.assertEqual(selected(), str(shrinkwrap))
                with self.assertRaisesRegex(ValueError, "Competing root"):
                    self.check()
            else:
                self.assertEqual(selected(), str(self.lockfile))
                self.assertEqual(self.check(), self.expected)
            name.unlink()
        for target in (self.lockfile, hidden, self.root / "missing", shrinkwrap):
            shrinkwrap.symlink_to(target)
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "Competing root"):
                self.check()
            shrinkwrap.unlink()
        shrinkwrap.hardlink_to(self.lockfile)
        with self.assertRaisesRegex(ValueError, "Competing root"):
            self.check()
        shrinkwrap.unlink()
        hidden.unlink()
        hidden.symlink_to(self.lockfile)
        with self.assertRaisesRegex(ValueError, "Unexpected bin link"):
            self.check()

    def test_lock_and_paths(self):
        self.lock[inv.CORE]["version"] = "0.0.1"
        self.lockfile.write_bytes(encoded({"lockfileVersion": 3, "packages": self.lock}))
        self.expected["packageLockDigest"] = inv.digest(self.lockfile.read_bytes())
        with self.assertRaisesRegex(ValueError, "identity mismatch"):
            self.check()
        self.archives["node_modules/../escape"] = self.base
        with self.assertRaisesRegex(ValueError, "Invalid physical path"):
            self.check()

    def test_standalone_entry_point(self):
        # Substitute synthetic build and registry inputs, not the archive or installation checks.
        extra = self.base / "extra"
        extra.mkdir()
        vendored, report = {}, []
        for path, archive in self.archives.items():
            if path in inv.BUNDLES:
                name = self.entries[path]["name"]
                version = self.entries[path]["version"]
                relative = path.removeprefix(inv.CLI + "/")
                report.append({"path": relative, "name": name, "version": version})
                for key, data in package.read_tar(archive.read_bytes()).items():
                    vendored[f"{relative}/{key}"] = data
                archive.rename(self.base / f"{name}-{version}.tgz")
            elif path not in (inv.CORE, inv.CLI):
                archive.rename(extra / (package.sha256(archive.read_bytes()) + ".tgz"))
        carrier = self.archives[inv.CLI]
        own = package.read_tar(carrier.read_bytes())
        carrier.unlink()
        package.pack(carrier, own | vendored)
        raw = carrier.read_bytes()
        self.entries[inv.CLI]["archiveDigest"] = inv.digest(raw)
        self.lock[inv.CLI]["integrity"] = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode()
        self.lockfile.write_bytes(encoded({"lockfileVersion": 3, "packages": self.lock}))
        self.expected["packageLockDigest"] = inv.digest(self.lockfile.read_bytes())
        expected = self.base / "expected.json"
        expected.write_bytes(encoded(self.expected))
        args = ["inventory.py", str(self.root), str(self.base), str(carrier), str(self.archives[inv.CORE]),
                str(extra), str(expected), "--producer-commit", "a" * 40, "--app-revision", "b" * 40,
                "--role", "baseline"]
        with (patch.object(sys, "argv", args), patch.object(sys, "stdout", io.StringIO()) as output,
              patch.object(package, "CORE_SHA256", package.sha256(self.archives[inv.CORE].read_bytes())),
              patch.object(package, "own_files", return_value=own),
              patch.object(inv, "dependencies", return_value=(vendored, report))):
            inv.main()
            self.assertEqual(json.loads(output.getvalue()), self.expected)
            self.bin.chmod(0o641)
            with self.assertRaisesRegex(ValueError, "Non-executable installed bin"):
                inv.main()
            self.bin.chmod(0o700)
            (extra / "unbound.tgz").touch()
            with self.assertRaisesRegex(ValueError, "archive set differs"):
                inv.main()
            (self.root / inv.CLI / "NOTICE").unlink()
            with self.assertRaisesRegex(ValueError, "Producer archive to installation"):
                inv.main()

    def refresh_inputs(self):
        (self.root / "package.json").write_bytes(encoded(self.app))
        self.expected["appManifestDigest"] = inv.digest(encoded(self.app))
        self.lockfile.write_bytes(encoded({"lockfileVersion": 3, "packages": self.lock}))
        self.expected["packageLockDigest"] = inv.digest(self.lockfile.read_bytes())

    def test_nonroot_declaration_drift_even_with_refreshed_lock_digest(self):
        path = inv.CLI + "/node_modules/js-yaml"
        for field, value in (("dependencies", {}), ("dependencies", {"argparse": "^3"}),
                             ("optionalDependencies", {"extra": "*"}), ("peerDependencies", {"extra": "^1"}),
                             ("peerDependenciesMeta", {"argparse": {"optional": True}})):
            with self.subTest(field=field), patch.dict(self.lock[path], {field: value}):
                self.refresh_inputs()
                with self.assertRaisesRegex(ValueError, "Dependency declaration mismatch"):
                    self.check()

    def test_nearest_incompatible_copy_and_unsupported_specs(self):
        path = inv.CLI + "/node_modules/js-yaml"
        archive = self.archives[path]
        contents = package.read_tar(archive.read_bytes())
        manifest = json.loads(contents["package.json"])
        for spec in ("^4.0.0", "latest", "file:../other.tgz", "npm:other@3", "workspace:*"):
            manifest["dependencies"] = {"argparse": spec}
            self.lock[path]["dependencies"] = manifest["dependencies"]
            contents["package.json"] = encoded(manifest)
            (self.root / path / "package.json").write_bytes(contents["package.json"])
            archive.unlink()
            package.pack(archive, contents)
            self.entries[path]["archiveDigest"] = inv.digest(archive.read_bytes())
            self.refresh_inputs()
            with self.subTest(spec=spec), self.assertRaisesRegex(ValueError, "incompatible dependency"):
                self.check()

    def test_range_resolution_and_optional_peers(self):
        fields = {"dependencies": {"typescript": "^5.0.0 || ^6.0.0"},
                  "peerDependencies": {"missing": "*"}, "peerDependenciesMeta": {"missing": {"optional": True}}}
        checks = []
        self.lock[inv.CLI].update(fields)
        result = inv.edges(inv.CLI, fields, set(self.entries), self.lock, checks)
        self.assertEqual(result, {"typescript": inv.CLI + "/node_modules/typescript"})
        inv.check_versions(checks)
        fields["dependencies"]["typescript"] = "^5.0.0"
        checks = []
        inv.edges(inv.CLI, fields, set(self.entries), self.lock, checks)
        with self.assertRaisesRegex(ValueError, "incompatible dependency"):
            inv.check_versions(checks)

    def test_root_optional_override_present_and_absent(self):
        self.app["devDependencies"].pop("typescript")
        self.app["dependencies"] = {"typescript": "^4", "absent": "1.0.0"}
        self.app["optionalDependencies"] = {"typescript": "^5", "absent": "^2"}
        self.lock[""] = {"devDependencies": self.app["devDependencies"],
                         "optionalDependencies": self.app["optionalDependencies"]}
        self.refresh_inputs()
        self.assertEqual(self.check(), self.expected)

    def test_archived_optional_override_preserves_required_edges(self):
        path = "node_modules/adapter"
        self.app["dependencies"] = {"adapter": "1.0.0"}
        self.add(path, "1.0.0", {"typescript": "node_modules/typescript", "argparse": "node_modules/argparse"},
                 declarations={"dependencies": {"typescript": "^4", "argparse": "^3", "absent": "^1"},
                               "optionalDependencies": {"typescript": "^5", "absent": "^2"}})
        self.lock[path].update(dependencies={"argparse": "^3"},
                               optionalDependencies={"typescript": "^5", "absent": "^2"})
        self.refresh_inputs()
        self.assertEqual(self.check(), self.expected)
        for field in ("dependencies", "optionalDependencies"):
            with self.subTest(field=field), patch.dict(self.lock[path], {field: {}}):
                self.refresh_inputs()
                with self.assertRaisesRegex(ValueError, "Dependency declaration mismatch"):
                    self.check()

    def test_optional_override_validates_winning_range(self):
        self.app["devDependencies"].pop("typescript")
        self.app["dependencies"] = {"typescript": "^5"}
        for spec in ("^4", "latest"):
            self.app["optionalDependencies"] = {"typescript": spec}
            self.lock[""] = {"devDependencies": self.app["devDependencies"],
                             "optionalDependencies": {"typescript": spec}}
            self.refresh_inputs()
            with self.subTest(spec=spec), self.assertRaisesRegex(ValueError, "incompatible dependency"):
                self.check()

    def test_optional_override_cannot_satisfy_runtime_role(self):
        self.add(inv.HTTP, "0.0.0")
        self.add(inv.ZOD, "4.6.7")
        runtime = {"@frontspan/http": "0.0.0", "zod": "4.6.7"}
        self.app["dependencies"] = runtime
        for name, version in runtime.items():
            self.app["optionalDependencies"] = {name: version}
            self.lock[""] = {**self.app, "dependencies": {k: v for k, v in runtime.items() if k != name}}
            self.refresh_inputs()
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "required production dependency"):
                self.check(candidate=True)
            with self.assertRaisesRegex(ValueError, "Wrong runtime graph"):
                self.check()

    def test_archived_optional_peer_overlap(self):
        path = "node_modules/adapter"
        self.app["dependencies"] = {"adapter": "1.0.0"}
        declarations = {"dependencies": {},
                        "optionalDependencies": {"absent": "^2", "typescript": "^5"},
                        "peerDependencies": {"absent": "^1", "typescript": "^4"}}
        self.add(path, "1.0.0", {"typescript": "node_modules/typescript"}, declarations=declarations)
        self.lock[path].update(declarations)
        self.refresh_inputs()
        self.assertEqual(self.check(), self.expected)
        # The peer is shadowed only for resolution, never for lock comparison.
        self.lock[path]["peerDependencies"]["absent"] = "^2"
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Dependency declaration mismatch"):
            self.check()

    def test_installed_peer_shadow(self):
        adapter = "node_modules/adapter"
        local = adapter + "/node_modules/typescript"
        self.app["dependencies"] = {"adapter": "1.0.0"}
        self.add(local, "5.0.0")
        for optional in (False, True):
            declarations = {"dependencies": {}, "peerDependencies": {"typescript": "^5"},
                            "peerDependenciesMeta": {"typescript": {"optional": optional}}}
            self.add(adapter, "1.0.0", {"typescript": local}, declarations=declarations)
            self.lock[adapter].update(declarations)
            self.refresh_inputs()
            with self.subTest(optional=optional), self.assertRaisesRegex(ValueError, "PEER LOCAL"):
                self.check()
            self.archives.pop(adapter).unlink()
        declarations["optionalDependencies"] = {"typescript": "^5"}
        self.add(adapter, "1.0.0", {"typescript": local}, declarations=declarations)
        self.lock[adapter].update(declarations)
        self.refresh_inputs()
        self.assertEqual(self.check(), self.expected)

    def test_peer_placement_against_arborist(self):
        fields = ("peerDependencies", "dependencies", "optionalDependencies", "devDependencies")
        cases = []
        for mask in range(1, 16):
            manifest = {field: {"item": f"^{i + 1}"} for i, field in enumerate(fields) if mask & (1 << i)}
            for optional in range(2 if mask & 1 else 1):
                if optional:
                    manifest = {**manifest, "peerDependenciesMeta": {"item": {"optional": True}}}
                for path, placements in (("", ("absent", "local")), (inv.CORE, ("absent", "local", "ancestor", "both"))):
                    cases.extend((path, manifest, placement) for placement in placements)
        oracle = npm_reference("""
            const {Node} = load('@npmcli/arborist');
            const Shrinkwrap = load('@npmcli/arborist/lib/shrinkwrap.js');
            return input.map(([path, pkg, placement]) => {
                const root = new Node({path: '/fixture', pkg: path ? {} : pkg});
                const from = path ? new Node({parent: root, name: '@frontspan/core', pkg}) : root;
                const add = parent => new Node({parent, name: 'item', pkg: {version: '1.0.0'}});
                if (['ancestor', 'both'].includes(placement)) add(root);
                if (['local', 'both'].includes(placement)) add(from);
                const edge = from.edgesOut.get('item');
                return [Shrinkwrap.metaFromNode(from, root.path), edge?.spec, edge?.to?.location, edge?.error];
            });
        """, cases)
        for (path, manifest, placement), (meta, spec, target, error) in zip(cases, oracle, strict=True):
            paths = set()
            if placement in ("local", "both"):
                paths.add(f"{path}/node_modules/item".lstrip("/"))
            if placement in ("ancestor", "both"):
                paths.add("node_modules/item")
            locked = {path: meta, **{p: {"version": "1.0.0"} for p in paths}}
            checks = []
            with self.subTest(path=path, manifest=manifest, placement=placement):
                if error in ("MISSING", "PEER LOCAL"):
                    with self.assertRaisesRegex(ValueError, "Missing dependency" if error == "MISSING" else error):
                        inv.edges(path, manifest, paths, locked, checks)
                else:
                    # Range validity is checked separately; compare the exact winning spec here.
                    result = inv.edges(path, manifest, paths, locked, checks)
                    self.assertEqual(result, {"item": target} if target else {})
                    self.assertEqual([check[0] for check in checks], [spec] if spec else [])

    def test_effective_edge_precedence(self):
        # Pinned npm Arborist edgesOut, from lowest to highest priority.
        fields = ("peerDependencies", "dependencies", "optionalDependencies", "devDependencies")
        for path in ("", inv.CORE):
            for mask in range(1, 16):
                manifest = {field: {"item": f"^{i + 1}"} for i, field in enumerate(fields) if mask & (1 << i)}
                lock = dict(manifest)
                if "optionalDependencies" in lock:
                    lock.pop("dependencies", None)
                if path:
                    lock.pop("devDependencies", None)
                winner = next((field for field in reversed(fields) if field in lock), None)
                for present in (False, True):
                    with self.subTest(path=path, fields=list(manifest), present=present):
                        target = "node_modules/item"
                        locked = {path: lock, target: {"version": "1.0.0"}}
                        paths = {target} if present else set()
                        checks = []
                        if not present and winner not in (None, "optionalDependencies"):
                            with self.assertRaisesRegex(ValueError, "Missing dependency"):
                                inv.edges(path, manifest, paths, locked, checks)
                            continue
                        result = inv.edges(path, manifest, paths, locked, checks)
                        self.assertEqual(result, {"item": target} if winner and present else {})
                        self.assertEqual([spec for spec, _, _ in checks], [lock[winner]["item"]] if winner else [])

    def test_overlap_validates_only_winning_range(self):
        for winner in ("dependencies", "optionalDependencies", "devDependencies"):
            for winning, shadowed, valid in (("^5", "^4", True), ("^4", "^5", False)):
                with self.subTest(winner=winner, winning=winning):
                    manifest = {winner: {"typescript": winning}, "peerDependencies": {"typescript": shadowed},
                                "peerDependenciesMeta": {"typescript": {"optional": True}}}
                    checks = []
                    inv.edges("", manifest, set(self.entries), {**self.lock, "": manifest}, checks)
                    if valid:
                        inv.check_versions(checks)
                    else:
                        with self.assertRaisesRegex(ValueError, "incompatible dependency"):
                            inv.check_versions(checks)

    def test_dev_overlap_cannot_satisfy_production_role(self):
        self.add(inv.HTTP, "0.0.0")
        self.add(inv.ZOD, "4.6.7")
        self.app["dependencies"] = {"@frontspan/http": "0.0.0", "zod": "4.6.7"}
        for name, version in self.app["dependencies"].items():
            with self.subTest(name=name), patch.dict(self.app["devDependencies"], {name: version}):
                self.refresh_inputs()
                with self.assertRaisesRegex(ValueError, "required production dependency"):
                    self.check(candidate=True)

    def test_present_optional_target_requires_version(self):
        self.app["optionalDependencies"] = {"typescript": "*"}
        self.app["devDependencies"].pop("typescript")
        self.lock["node_modules/typescript"]["version"] = None
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Missing resolved version"):
            self.check()

    def test_private_root_tarballs_require_exact_resolution(self):
        self.app["devDependencies"]["@frontspan/cli"] = inv.LOCAL_FILES[inv.CLI]
        self.lock[inv.CLI]["resolved"] = inv.LOCAL_FILES[inv.CLI]
        self.refresh_inputs()
        self.assertEqual(self.check(), self.expected)
        self.lock[inv.CLI]["resolved"] = "file:../other.tgz"
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Local archive resolution mismatch"):
            self.check()

    def assert_embedded_package_refused(self, name):
        member = f"lib/node_modules/{name}/package.json"
        self.add("node_modules/typescript", "5.0.0", extra_files={
            member: encoded({"name": name, "version": "1.0.0"})})
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Unexpected bundled package"):
            self.check()

    def test_embedded_zod(self):
        self.assert_embedded_package_refused("zod")

    def test_embedded_http(self):
        self.assert_embedded_package_refused("@frontspan/http")

    def test_embedded_unrelated_package(self):
        self.assert_embedded_package_refused("unrelated")

    def assert_node_resolves(self, source, name, target):
        # Resolve a manifest only; do not execute any installed package code.
        result = subprocess.check_output([
            "node", "--no-global-search-paths", "-p", "require.resolve(process.argv[1] + '/package.json')", name,
        ], cwd=self.root / source, text=True).strip()
        self.assertTrue((self.root / target / "package.json").samefile(result))

    def test_runtime_case_variants(self):
        for name in ("ZOD", "@frontspan/HTTP"):
            path = "node_modules/" + name
            self.add(path, "1.0.0")
            self.app["devDependencies"][name] = "1.0.0"
            self.refresh_inputs()
            if (self.root / path.lower()).exists():
                self.assert_node_resolves("", name.lower(), path)
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Wrong runtime graph"):
                self.check()
            self.archives.pop(path).unlink()
            del self.app["devDependencies"][name], self.lock[path], self.entries[path]

    def test_physical_nearest_case_variant(self):
        parent = "node_modules/parent"
        near = parent + "/node_modules/TypeScript"
        self.app["devDependencies"]["parent"] = "1.0.0"
        self.add(near, "5.0.0")
        self.add(parent, "1.0.0", {"typescript": near})
        self.refresh_inputs()
        if not (self.root / near.lower()).exists():
            self.assert_node_resolves(parent, "typescript", "node_modules/typescript")
            with self.assertRaisesRegex(ValueError, "Physical resolution mismatch"):
                self.check()
            return
        self.assert_node_resolves(parent, "typescript", near)
        self.assertEqual(self.check(), self.expected)
        self.entries[parent]["dependencies"]["typescript"] = "node_modules/typescript"
        with self.assertRaisesRegex(ValueError, "inventory differs"):
            self.check()
        del self.archives[near], self.entries[near], self.lock[near]
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Physical resolution mismatch"):
            self.check()

    def test_scoped_case_variant_preserves_raw_identity(self):
        path = "node_modules/@tools/Builder"
        self.add(path, "1.0.0")
        self.app["devDependencies"]["@tools/builder"] = "1.0.0"
        self.refresh_inputs()
        if not (self.root / path.lower()).exists():
            with self.assertRaisesRegex(ValueError, "Physical resolution mismatch"):
                self.check()
            return
        self.assert_node_resolves("", "@tools/builder", path)
        self.assertEqual(self.check(), self.expected)
        self.lock[path]["name"] = "@tools/builder"
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Package identity mismatch"):
            self.check()

    def test_case_ambiguity(self):
        self.app["devDependencies"]["TypeScript"] = "5.0.0"
        self.refresh_inputs()
        with self.assertRaisesRegex(ValueError, "Ambiguous dependency declarations"):
            self.check()
        self.archives["node_modules/TypeScript"] = self.archives["node_modules/typescript"]
        with self.assertRaisesRegex(ValueError, "Ambiguous installed packages"):
            self.check()

    def test_baseline_forbids_nested_runtime_identities(self):
        for name in ("@frontspan/http", "zod"):
            for leaf in (name, "alias"):
                path = inv.CORE + "/node_modules/" + leaf
                with self.subTest(path=path), patch.dict(self.lock, {path: {"name": name, "optional": True}}):
                    self.refresh_inputs()
                    with self.assertRaisesRegex(ValueError, "Wrong runtime graph"):
                        self.check()

    def test_candidate_requires_production_dependencies(self):
        self.add(inv.HTTP, "0.0.0")
        self.add(inv.ZOD, "4.6.7")
        runtime = {"@frontspan/http": "0.0.0", "zod": "4.6.7"}
        for name, version in runtime.items():
            for field in ("devDependencies", "optionalDependencies", "peerDependencies"):
                self.app["dependencies"] = {k: v for k, v in runtime.items() if k != name}
                with self.subTest(name=name, field=field), patch.dict(self.app.setdefault(field, {}), {name: version}):
                    self.refresh_inputs()
                    with self.assertRaisesRegex(ValueError, "required production dependency"):
                        self.check(candidate=True)
            self.app["dependencies"] = runtime
            for flag in ("dev", "optional", "devOptional", "peer"):
                with patch.dict(self.lock["node_modules/" + name], {flag: True}):
                    self.refresh_inputs()
                    with self.assertRaisesRegex(ValueError, "required production dependency"):
                        self.check(candidate=True)

    def test_candidate_requires_independent_registry_pin(self):
        self.add(inv.HTTP, "0.0.0")
        self.add(inv.ZOD, "4.6.7")
        self.app["dependencies"] = {"@frontspan/http": "0.0.0", "zod": "4.6.7"}
        self.refresh_inputs()
        for key, data in package.read_tar(self.archives[inv.HTTP].read_bytes()).items():
            target = (self.base if key == "LICENSE" else self.base / "packages/http") / key
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        fixture_lock = self.base / "pnpm-lock.yaml"
        with patch.object(package, "REPO", self.base), patch.object(inv, "REPO", self.base):
            for integrity in (self.lock[inv.ZOD]["integrity"], "sha512-other"):
                fixture_lock.write_text("  zod@4.6.7:\n    resolution: {integrity: " + integrity + "}\n")
                if integrity == "sha512-other":
                    with self.assertRaisesRegex(ValueError, "Unexpected Zod archive"):
                        self.check(candidate=True)
                else:
                    self.assertEqual(self.check(candidate=True), self.expected)
                    with self.assertRaisesRegex(ValueError, "Wrong runtime graph"):
                        self.check()

    def test_http_members(self):
        build = self.base / "packages/http"
        (build / "dist").mkdir(parents=True)
        members = {"LICENSE": b"fixture", "package.json": b"{}\n", "README.md": b"docs"}
        for name in ("index", "request", "response"):
            for suffix in ("js", "d.ts"):
                members[f"dist/{name}.{suffix}"] = name.encode()
        for key, data in members.items():
            ((self.base if key == "LICENSE" else build) / key).write_bytes(data)
        with patch.object(package, "REPO", self.base):
            package.verify_http(members)
            for key in members:
                with self.subTest(key=key), self.assertRaises(ValueError):
                    package.verify_http(members | {key: b"changed"})
            with self.assertRaises(ValueError):
                package.verify_http(members | {"foreign.js": b""})
            del members["LICENSE"]
            with self.assertRaises(ValueError):
                package.verify_http(members)

    def test_archive_and_json_ambiguity(self):
        with self.assertRaisesRegex(ValueError, "Duplicate JSON"):
            package.parse_object(b'{"entries":{},"entries":{}}')
        for path, kind in (("package/../escape", tarfile.REGTYPE), ("package/file", tarfile.REGTYPE),
                           ("package/link", tarfile.SYMTYPE), ("package/empty", tarfile.DIRTYPE)):
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode="w:gz") as tar:
                tar.addfile(tarfile.TarInfo("package/file"))
                item = tarfile.TarInfo(path)
                item.type = kind
                tar.addfile(item)
            with self.subTest(path=path), self.assertRaises(ValueError):
                package.read_tar(data.getvalue())


if __name__ == "__main__":
    unittest.main()
