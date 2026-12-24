"""Safety checks for explicit snapshot staging, without invoking the CLI."""

from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from stage_snapshot import MAX_BYTES, stage


class StageSnapshotTest(unittest.TestCase):
    def setUp(self):
        run = TemporaryDirectory()
        self.addCleanup(run.cleanup)
        self.root = Path(run.name).resolve() / "app"
        self.contracts = self.root / "frontspan/contracts"
        self.contracts.mkdir(parents=True)
        self.source = self.root.parent / "export.json"
        self.data = b"{}\n"
        self.source.write_bytes(self.data)
        self.target = self.contracts / ".snapshots/widgets" / (sha256(self.data).hexdigest() + ".json")

    def test_stages_exact_bytes_without_replacing_existing_file(self):
        self.assertEqual(stage(self.root, "widgets", self.source), self.target.relative_to(self.root))
        self.assertEqual(self.target.read_bytes(), self.data)
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o600)
        inode = self.target.stat().st_ino
        with self.assertRaises(FileExistsError):
            stage(self.root, "widgets", self.source)
        self.assertEqual(self.target.stat().st_ino, inode)
        self.assertEqual(self.target.read_bytes(), self.data)

    def test_refuses_snapshot_parent_symlink(self):
        outside = self.root.parent / "outside"
        outside.mkdir()
        (self.contracts / ".snapshots").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            stage(self.root, "widgets", self.source)
        self.assertEqual(list(outside.iterdir()), [])

    def test_refuses_dangling_snapshot_symlink(self):
        self.target.parent.mkdir(parents=True)
        outside = self.root.parent / "absent"
        self.target.symlink_to(outside)
        with self.assertRaises(FileExistsError):
            stage(self.root, "widgets", self.source)
        self.assertEqual(self.target.readlink(), outside)
        self.assertFalse(outside.exists())

    def test_refuses_invalid_inputs_without_creating_staging_parents(self):
        alias = self.root.parent / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(ValueError):
            stage(alias, "widgets", self.source)
        with self.assertRaises(ValueError):
            stage(self.root, "../widgets", self.source)
        for data in (b"", b"x" * (MAX_BYTES + 1)):
            self.source.write_bytes(data)
            with self.assertRaises(ValueError):
                stage(self.root, "widgets", self.source)
        self.assertEqual(list(self.contracts.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
