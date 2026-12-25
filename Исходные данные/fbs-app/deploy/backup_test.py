"""Проверки backup на временных SQLite; внешние сервисы и рабочие данные не используются."""

import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("fbs_backup", Path(__file__).with_name("backup.py"))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="fbs-backup-tests-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        source = self.root / "source"
        source.mkdir()
        self.paths = [source / name for name in backup.NAMES]
        self.target = self.root / "backup"
        self.epoch = "synthetic-activation"
        self.metadata = {"epoch": self.epoch, "oldRevision": "a" * 40, "targetRevision": "b" * 40,
                         "oldImage": "sha256:" + "c" * 64, "manifestSha256": "d" * 64}
        self.main = sqlite3.connect(self.paths[0])
        self.addCleanup(self.main.close)
        self.main.executescript("""
            PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
            CREATE TABLE mark (code TEXT PRIMARY KEY, orderId TEXT);
            CREATE TABLE done (id TEXT PRIMARY KEY);
            CREATE TABLE oz_batch (id TEXT PRIMARY KEY, account TEXT, epoch TEXT);
            CREATE TABLE oz_batch_member (account TEXT, posting TEXT, batch TEXT);
            CREATE TABLE oz_batch_code (ki TEXT PRIMARY KEY, batch TEXT, orderId TEXT);
            CREATE TABLE oz_batch_operation (batch TEXT, kind TEXT, state TEXT, documentId TEXT);
            CREATE TABLE reserve_pending_v2 (epoch TEXT, src TEXT, tries INTEGER);
            INSERT INTO mark VALUES ('synthetic-full-code', '0009007199254740993');
            INSERT INTO done VALUES ('0009007199254740993');
            INSERT INTO oz_batch VALUES ('batch','oz','synthetic-activation');
            INSERT INTO oz_batch_member VALUES ('oz','0009007199254740993','batch');
            INSERT INTO oz_batch_code VALUES ('synthetic-full-code','batch','0009007199254740993');
            INSERT INTO oz_batch_operation VALUES ('batch','demand','confirmed','document');
            INSERT INTO reserve_pending_v2 VALUES ('synthetic-activation','reserve',554);
        """)
        with contextlib.closing(sqlite3.connect(self.paths[1])) as ledger:
            ledger.executescript("""
                CREATE TABLE epoch (id TEXT PRIMARY KEY);
                CREATE TABLE admitted_order (platform TEXT, account TEXT, id TEXT, epoch TEXT);
                CREATE TABLE operation (key TEXT PRIMARY KEY,epoch TEXT,platform TEXT,account TEXT,action TEXT,status TEXT,response_body TEXT);
                CREATE TABLE operation_order (platform TEXT,account TEXT,order_id TEXT,action TEXT,operation_key TEXT);
                CREATE TABLE resource (epoch TEXT,account TEXT,creator TEXT);
                CREATE TABLE posting_lineage (epoch TEXT);
                CREATE TABLE posting_split (epoch TEXT);
                CREATE TABLE reserve_reconciliation (operation_key TEXT);
                INSERT INTO epoch VALUES ('synthetic-activation');
                INSERT INTO admitted_order VALUES ('oz','oz','0009007199254740993','synthetic-activation');
                INSERT INTO operation VALUES ('document-op','synthetic-activation','oz','oz','ms.demand.create','acknowledged','{"id":"document"}');
                INSERT INTO operation VALUES ('unknown-op','synthetic-activation','oz','oz','oz.ship','attempted',NULL);
                INSERT INTO operation_order VALUES ('oz','oz','0009007199254740993','ms.demand.create','document-op');
                INSERT INTO resource VALUES ('synthetic-activation','oz','document-op');
            """)
            ledger.commit()
        with contextlib.closing(sqlite3.connect(self.paths[2])) as warehouse:
            warehouse.executescript("""
                CREATE TABLE operation (key TEXT PRIMARY KEY,epoch TEXT,status TEXT,payload BLOB);
                INSERT INTO operation VALUES ('move','synthetic-activation','attempted',X'001dff');
                INSERT INTO operation VALUES ('absent','synthetic-activation','confirmed_absent',NULL);
            """)
            warehouse.commit()

    def create(self, guard=lambda: None):
        return backup.create_backup(self.paths, self.target, self.metadata, guard)

    def closed_wal_sources(self):
        self.main.close()
        for path in self.paths:
            with contextlib.closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            self.assertFalse(Path(str(path) + "-wal").exists())

    def test_closed_wal_databases_create_verified_restorable_set(self):
        self.closed_wal_sources()
        original = {path.name: backup.digest(path) for path in self.paths}
        observed = []
        def guard():
            observed.append({path.name: Path(str(path) + "-wal").stat().st_size
                             if Path(str(path) + "-wal").exists() else None for path in self.paths})
        self.create(guard)
        self.assertGreaterEqual(len(observed), 2)
        self.assertEqual(observed[0], {name: None for name in backup.NAMES})
        self.assertEqual(observed[-1], {name: 0 for name in backup.NAMES})
        self.assertEqual({path.name: backup.digest(path) for path in self.paths}, original)
        backup.verify(self.target, self.epoch)
        restored = backup.restore_test(self.target, self.epoch, self.root)
        self.assertTrue((restored / "RESTORE_TEST.json").is_file())
        with contextlib.closing(backup.readonly(restored / "new-orders.sqlite", True)) as db:
            self.assertEqual(db.execute("SELECT status FROM operation WHERE key='unknown-op'").fetchone()[0], "attempted")
        with contextlib.closing(backup.readonly(restored / "fbs.db", True)) as db:
            self.assertEqual(db.execute("SELECT orderId FROM mark").fetchone()[0], "0009007199254740993")

    def test_closed_wal_real_commit_after_copy_prevents_complete(self):
        self.closed_wal_sources()
        original = backup.digest(self.paths[0])
        committed = False
        def guard():
            nonlocal committed
            if not committed and all((self.target / name).is_file() for name in backup.NAMES):
                writer = sqlite3.connect(self.paths[0])
                self.addCleanup(writer.close)
                writer.execute("INSERT INTO done VALUES ('real-later-commit')")
                writer.commit()
                committed = True
                self.assertEqual(backup.digest(self.paths[0]), original)
                self.assertGreater(Path(str(self.paths[0]) + "-wal").stat().st_size, 0)
        with self.assertRaisesRegex(backup.Refused, "Источники изменились"):
            self.create(guard)
        self.assertTrue(committed)
        self.assertFalse((self.target / "COMPLETE.json").exists())
        with self.assertRaises(backup.Refused):
            backup.verify(self.target, self.epoch)

    def test_family_normalizes_only_empty_wal(self):
        source = self.root / "family.sqlite"
        source.write_bytes(b"unchanged source")
        original = backup.family([source])
        wal = Path(str(source) + "-wal")
        wal.write_bytes(b"")
        self.assertEqual(backup.family([source]), original)
        wal.write_bytes(b"frame-one")
        nonempty = backup.family([source])
        self.assertNotEqual(nonempty, original)
        wal.write_bytes(b"frame-two")
        self.assertNotEqual(backup.family([source]), nonempty)
        wal.unlink()
        Path(str(source) + "-journal").write_bytes(b"")
        self.assertNotEqual(backup.family([source]), original)

    def test_wal_content_and_unknown_outcomes_survive_verified_restore(self):
        before = backup.family(self.paths)
        self.assertGreater(Path(str(self.paths[0]) + "-wal").stat().st_size, 0)
        self.create()
        self.assertEqual(backup.family(self.paths), before)
        backup.verify(self.target, self.epoch)
        restored = backup.restore_test(self.target, self.epoch, self.root)
        self.assertNotEqual(restored, self.target)
        for name in backup.NAMES:
            self.assertFalse(Path(str(self.target / name) + "-wal").exists())
            self.assertFalse(Path(str(self.target / name) + "-shm").exists())
        with contextlib.closing(backup.readonly(restored / "fbs.db", True)) as db:
            self.assertEqual(db.execute("SELECT code,orderId FROM mark").fetchall(), [("synthetic-full-code", "0009007199254740993")])
            self.assertEqual(db.execute("SELECT tries FROM reserve_pending_v2").fetchone()[0], 554)
        with contextlib.closing(backup.readonly(restored / "warehouse.sqlite", True)) as db:
            self.assertEqual(db.execute("SELECT status,payload FROM operation ORDER BY key").fetchall(), [("confirmed_absent", None), ("attempted", b"\x00\x1d\xff")])
        with contextlib.closing(backup.readonly(restored / "new-orders.sqlite", True)) as db:
            self.assertEqual(db.execute("SELECT status FROM operation WHERE key='unknown-op'").fetchone()[0], "attempted")
        receipt = (self.target / "COMPLETE.json").read_text()
        self.assertNotIn("synthetic-full-code", receipt)
        self.assertNotIn("0009007199254740993", receipt)

    def test_missing_database_refused_before_creating_directory(self):
        self.paths[2].unlink()
        with self.assertRaises(backup.Refused):
            self.create()
        self.assertFalse(self.target.exists())

    def test_existing_set_is_never_overwritten(self):
        self.create()
        before = {p.name: backup.digest(p) for p in self.target.iterdir()}
        with self.assertRaises(backup.Refused):
            self.create()
        self.assertEqual({p.name: backup.digest(p) for p in self.target.iterdir()}, before)

    def test_insufficient_space_refused_before_copy(self):
        before = backup.family(self.paths)
        with patch.object(backup.shutil, "disk_usage", return_value=shutil._ntuple_diskusage(100, 99, 1)):
            with self.assertRaisesRegex(backup.Refused, "места"):
                self.create()
        self.assertFalse(self.target.exists())
        self.assertEqual(backup.family(self.paths), before)

    def test_write_failure_leaves_partial_set_unaccepted_and_sources_unchanged(self):
        before = backup.family(self.paths)
        transfer = backup.transfer
        def broken(source, target):
            if target.name == "new-orders.sqlite":
                target.mkdir()
            transfer(source, target)
        with patch.object(backup, "transfer", side_effect=broken):
            with self.assertRaises(OSError):
                self.create()
        self.assertTrue((self.target / "STARTED.json").exists())
        self.assertFalse((self.target / "COMPLETE.json").exists())
        with self.assertRaises(backup.Refused):
            backup.verify(self.target, self.epoch)
        self.assertEqual(backup.family(self.paths), before)

    def test_database_write_lock_does_not_produce_success(self):
        locked = sqlite3.connect(self.paths[1])
        try:
            locked.execute("BEGIN EXCLUSIVE")
            with self.assertRaises(sqlite3.OperationalError):
                self.create()
        finally:
            locked.rollback()
            locked.close()
        self.assertFalse((self.target / "COMPLETE.json").exists())

    def test_resumed_writer_or_changed_manifest_aborts(self):
        calls = 0
        def guard():
            nonlocal calls
            calls += 1
            if calls == 3:
                raise backup.Refused("Писатель возобновился")
        with self.assertRaisesRegex(backup.Refused, "возобновился"):
            self.create(guard)
        self.assertFalse((self.target / "COMPLETE.json").exists())

    def test_source_change_during_copy_aborts(self):
        calls = 0
        def guard():
            nonlocal calls
            calls += 1
            if calls == 5:
                self.main.execute("INSERT INTO done VALUES ('later')")
                self.main.commit()
        with self.assertRaisesRegex(backup.Refused, "Источники изменились"):
            self.create(guard)
        self.assertFalse((self.target / "COMPLETE.json").exists())

    def test_old_ledger_and_foreign_epoch_are_rejected(self):
        with contextlib.closing(sqlite3.connect(self.paths[1])) as db:
            db.execute("UPDATE operation SET response_body='{}' WHERE key='document-op'")
            db.commit()
        with self.assertRaisesRegex(backup.Refused, "documents"):
            self.create()
        self.assertFalse((self.target / "COMPLETE.json").exists())
        with self.assertRaisesRegex(backup.Refused, "Эпоха"):
            backup.links([self.target / name for name in backup.NAMES], "another-epoch")

    def test_corruption_tampering_and_wal_beside_copy_are_refused(self):
        self.create()
        file = self.target / "warehouse.sqlite"
        with contextlib.closing(sqlite3.connect(file)) as db:
            db.execute("DELETE FROM operation")
            db.commit()
        with self.assertRaisesRegex(backup.Refused, "SHA"):
            backup.verify(self.target, self.epoch)
        with self.assertRaises(backup.Refused):
            backup.restore_test(self.target, self.epoch, self.root)
        file.write_bytes(b"broken SQLite")
        with self.assertRaises((sqlite3.DatabaseError, backup.Refused)):
            with contextlib.closing(backup.readonly(file, True)) as db:
                backup.inspect(db, backup.REQUIRED[2])
        Path(str(file) + "-wal").write_bytes(b"unrelated WAL")
        with self.assertRaisesRegex(backup.Refused, "журнал"):
            backup.readonly(file, True)

    def test_foreign_links_are_not_hidden_by_valid_sqlite(self):
        with contextlib.closing(sqlite3.connect(self.paths[1])) as db:
            db.execute("UPDATE operation_order SET operation_key='missing'")
            db.execute("UPDATE resource SET creator='another-operation'")
            db.commit()
        with self.assertRaisesRegex(backup.Refused, "orderOperations.*resourceCreators"):
            self.create()
        self.assertFalse((self.target / "COMPLETE.json").exists())

    def test_cli_verification_and_restore_use_complete_real_set(self):
        self.create()
        activation = self.root / "activation.json"
        activation.write_text(json.dumps({"version": 2, "project": "fbs-app", "activationId": self.epoch}))
        for action in ("verify", "restore-test"):
            result = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).with_name("backup.py")), action,
                                     "--directory", str(self.target), "--activation", str(activation),
                                     "--scratch-parent", str(self.root)], capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout.splitlines()[-1])["verified"])

    def test_production_guard_refuses_running_wrong_image_and_mounts(self):
        container = {"state": {"Status": "exited", "ExitCode": 0, "OOMKilled": False},
                     "image": self.metadata["oldImage"], "revision": self.metadata["oldRevision"],
                     "mounts": [{"Destination": "/data", "Source": str(self.paths[0].parent)},
                                {"Destination": "/admission-state", "Source": str(self.paths[1].parent)}]}
        for change in ({"state": {"Status": "running"}}, {"state": {"Status": "exited", "ExitCode": 137}},
                       {"image": "wrong"}, {"revision": "wrong"}, {"mounts": []}):
            result = subprocess.CompletedProcess([], 0, json.dumps({**container, **change}), "")
            with patch.object(backup.sys, "platform", "linux"), patch.object(backup.os, "geteuid", return_value=0, create=True), patch.object(backup.subprocess, "run", return_value=result):
                with self.assertRaises(backup.Refused):
                    backup.stopped_guard(self.paths, self.metadata["oldRevision"], self.metadata["oldImage"])

    def test_receipt_publication_failure_does_not_leave_complete(self):
        before = backup.family(self.paths)
        with patch.object(backup.os, "link", side_effect=PermissionError("synthetic publish failure")):
            with self.assertRaises(PermissionError):
                self.create()
        self.assertTrue((self.target / "receipt.pending.json").is_file())
        self.assertFalse((self.target / "COMPLETE.json").exists())
        self.assertEqual(backup.family(self.paths), before)

    def test_streaming_sqlite_digest_handles_large_blobs_and_types(self):
        one = self.root / "digest-one.sqlite"
        two = self.root / "digest-two.sqlite"
        blob = b"A" * 1_500_000 + b"\x00\xffZ"
        for path in (one, two):
            with contextlib.closing(sqlite3.connect(path)) as db:
                db.execute("CREATE TABLE sample (id INTEGER PRIMARY KEY, n REAL, s TEXT, b BLOB, empty BLOB)")
                db.execute("INSERT INTO sample VALUES (1, 3.5, 'текст', ?, NULL)", (blob,))
                db.execute("INSERT INTO sample VALUES (2, -0.0, '', X'', zeroblob(4))")
                db.commit()
        with contextlib.closing(backup.readonly(one)) as db1, contextlib.closing(backup.readonly(two)) as db2:
            d1 = backup.inspect(db1, {"sample"})
            d2 = backup.inspect(db2, {"sample"})
        self.assertEqual(d1, d2)
        with contextlib.closing(sqlite3.connect(two)) as db:
            db.execute("UPDATE sample SET b = ? WHERE id = 1", (blob[:-1] + b"Y",))
            db.commit()
        with contextlib.closing(backup.readonly(two)) as db2:
            self.assertNotEqual(d1, backup.inspect(db2, {"sample"}))

    def test_restore_cannot_select_working_directory(self):
        self.create()
        before = backup.family(self.paths)
        with self.assertRaisesRegex(backup.Refused, "Scratch"):
            backup.restore_test(self.target, self.epoch, self.paths[0].parent)
        self.assertEqual(backup.family(self.paths), before)
        self.assertFalse(list(self.paths[0].parent.glob("fbs-restore-test-*")))

    @unittest.skipUnless(sys.platform == "linux", "Нужен реальный Linux /proc")
    def test_linux_real_writer_is_detected_and_slot_released(self):
        alias = self.root / "another-mount-name.sqlite"
        os.link(self.paths[2], alias)
        writer = subprocess.Popen([sys.executable, "-I", "-c", "import sys; f=open(sys.argv[1],'r+b'); print('ready',flush=True); sys.stdin.read()", str(alias)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(writer.stdout.readline().strip(), "ready")
            with self.assertRaisesRegex(backup.Refused, "писатель"):
                backup.no_writers(self.paths)
        finally:
            writer.communicate(timeout=10)
        backup.no_writers(self.paths)
        self.create()
        self.assertEqual((self.target.stat().st_mode & 0o777), 0o700)
        for file in self.target.iterdir():
            self.assertEqual((file.stat().st_mode & 0o777), 0o600)

    @unittest.skipUnless(sys.platform == "linux" and os.environ.get("FBS_BACKUP_FULL_DIR"), "Нужен отдельный ограниченный tmpfs")
    def test_linux_actual_sqlite_full_preserves_source(self):
        source = self.root / "large.sqlite"
        with contextlib.closing(sqlite3.connect(source)) as db:
            db.execute("CREATE TABLE data (value BLOB)")
            db.execute("INSERT INTO data VALUES (zeroblob(1048576))")
            db.commit()
        before = backup.digest(source)
        with tempfile.TemporaryDirectory(dir=os.environ["FBS_BACKUP_FULL_DIR"], prefix="fbs-full-") as small:
            with contextlib.closing(backup.readonly(source)) as db:
                with self.assertRaises(sqlite3.DatabaseError) as failure:
                    backup.transfer(db, Path(small) / "copy.sqlite")
                self.assertEqual(failure.exception.sqlite_errorcode, sqlite3.SQLITE_FULL)
        self.assertEqual(backup.digest(source), before)


if __name__ == "__main__":
    unittest.main()
