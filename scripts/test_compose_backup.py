"""Linux tests with fictional Docker/CLI/site responses and real age and rclone on temporary files."""
import contextlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import compose_backup as backup

RUN = backup.run
SET = "logbird-20261230T010203Z-af12"


class ComposeBackup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = self.root / "objects"
        self.key = self.root / "key"
        self.cfg = self.root / "job.json"
        self.events = []
        self.stopped = set()
        self.fault = None
        self.last = self.root / "last-good.json"
        self.active = self.root / "active.json"
        self.previous = {"project": "qa", "boundary": time.time() - 3600, "reopened": time.time(),
                         "set": "logbird-20261229T010203Z-bbbb",
                         "files": {item: {"bytes": 7, "sha256": "a" * 64, "encrypted": "b" * 64}
                                   for item in backup.ARTIFACTS}}
        backup.persist(self.last, self.previous)
        env = patch.dict(os.environ, {"PATH": os.environ["PATH"], "HOME": tmp.name,
                         "LOGBIRD_INGEST_KEY": "fixture", "LOGBIRD_READ_KEY": "fixture"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        RUN("age-keygen", "-o", self.key)
        hook = self.root / "hook"
        hook.write_text("fixture")
        hook.chmod(0o700)
        site = self.root / "site.tar"
        with tarfile.open(site, "w") as tar:
            tar.add(hook, "access-recipe")
        site.chmod(0o600)
        self.config = {"project": "qa", "env": str(hook), "compose": [str(hook)], "state": tmp.name,
                       "origin": "https://qa.example.org", "hook": str(hook), "maxAgeHours": 24,
                       "recovery": str(site), "recipient": RUN("age-keygen", "-y", self.key).decode(),
                       "remote": "vault:qa"}
        self.mock = patch.object(backup, "run", self.run_tool)
        self.mock.start()
        self.addCleanup(self.mock.stop)

    def invoke(self, *args):
        self.cfg.write_text(json.dumps(self.config))
        self.cfg.chmod(0o600)
        with patch.object(sys, "argv", ["backup", str(self.cfg), *args]), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            backup.main()

    def container(self, name):
        values = {"POSTGRES_DB": "logbird", "DATABASE_URL": "postgresql://postgres:5432/logbird",
                  "CLICKHOUSE_URL": "http://clickhouse:8123", "CLICKHOUSE_DATABASE": "logbird",
                  "CLICKHOUSE_USER": "logbird", "CLICKHOUSE_PASSWORD": "fictional", "CLICKHOUSE_DB": "logbird",
                  "CLICKHOUSE_QUERY_PASSWORD": "fictional-query", "BULLMQ_PREFIX": "{qa}",
                  "REDIS_URL": "redis://redis:6379/0", "APP_URL": self.config["origin"]}
        if self.fault == "external":
            values["REDIS_URL"] = "redis://neighbor:6379"
        return {"Config": {"Labels": {"com.docker.compose.service": name},
                           "Env": [f"{k}={v}" for k, v in values.items()]},
                "Id": name, "Image": name + "-image",
                "State": {"Status": "exited" if name in self.stopped else "running",
                          "StartedAt": "changed" if self.fault == "changed" and "verify" in self.events else "original",
                          "ExitCode": 137 if self.fault == "killed" else 0, "Health": {"Status": "healthy"}}}

    def run_tool(self, cmd, action, *args, data=b"", **kwargs):
        if cmd == Path(self.config["hook"]):
            self.events.append(action)
            if action == "verify":
                if self.fault == "missing":
                    (self.remote / SET / "redis-aof.tar.age").unlink()
                if self.fault == "corrupt":
                    (self.remote / SET / "clickhouse.zip.age").write_bytes(b"bad")
                if self.fault == "decrypt":
                    self.key.write_text("unavailable")
                return backup.verify(data, self.remote, self.key, "qa").encode()
            if action == "alert":
                self.alert = json.loads(data)
            return b"" if self.fault == action else action.encode()
        if cmd == "age":
            return RUN(cmd, action, *args, data=data, **kwargs)
        if cmd == "rclone":
            if action == "listremotes":
                return b"vault: local" if self.fault == "local" else b"vault: sftp"
            if self.fault == "upload":
                raise OSError()
            paths = [str(p).replace("vault:qa/", str(self.remote) + "/") for p in args]
            return RUN(cmd, action, *paths, "--retries", "1", **kwargs)
        if cmd == "node":
            if action == "-e":
                return b'{"CLICKHOUSE_PASSWORD":"fictional"}'
            if "--help" in args:
                return b""
            if action == "scripts/smoke-prod.ts":
                self.events.append("canary")
                return b"SKIP" if self.fault == "canary" else b"PASS ingest + read (fictional smoke event retained)"
            self.assertEqual(action, "--", "Node must leave --env-file to the backup CLI")
            self.assertEqual(args[:2], ("packages/cli/src/cli.ts", "backup"))
            self.assertEqual(self.stopped, {"app", "server", "worker", "redis"})
            self.assertIn("--execute", args)
            self.assertIn("--json", args)
            self.assertIn("-f", args)
            self.events.append("native")
            if self.fault == "interrupt":
                backup.interrupt()
            folder = args[args.index("--out") + 1] / SET
            folder.mkdir()
            files = {}
            for name in ("postgres.dump", "clickhouse.zip"):
                path = folder / name
                path.write_bytes(b"fixture")
                files[name.split(".")[0]] = {"bytes": 7, "sha256": backup.digest(path), "name": name}
            if self.fault == "checksum":
                (folder / "postgres.dump").write_bytes(b"changed")
            (folder / "manifest.json").write_text(json.dumps({"id": SET, "version": 1, "files": files}))
            return json.dumps({"command": "backup", "ok": True, "executed": True, "data": {"set": str(folder)},
                               "checks": [{"status": "skipped" if self.fault == "skipped" else "pass"}]}).encode()
        self.assertEqual(cmd, "docker")
        if action == "compose":
            return b"unrelated" if self.fault == "mismatch" else args[-1].encode()
        if action == "ps":
            return " ".join(backup.SERVICES).encode()
        if action == "inspect":
            if args[0] == "-f":
                return b"healthy"
            return json.dumps([self.container(name) for name in backup.SERVICES]).encode()
        if action == "exec":
            if args[-1] == "INFO":
                return b"redis_version:7.4\naof_enabled:1\naof_last_write_status:ok\naof_rewrite_in_progress:0\nloading:0"
            value = {"dir": "/data", "appenddirname": "appendonlydir", "appendfilename": "appendonly.aof"}[args[-1]]
            return f"{args[-1]}\n{value}".encode()
        if action == "cp":
            self.assertEqual(args[0], "redis:/data/appendonlydir")
            folder = args[1]
            folder.mkdir()
            (folder / "appendonly.aof.manifest").write_text("file base.rdb seq 1 type b\nfile inc.aof seq 1 type i\n")
            (folder / "base.rdb").write_bytes(b"base")
            if self.fault != "part":
                (folder / "inc.aof").touch()
        elif action == "stop":
            self.stopped.add(args[-1])
            self.events.append("stop " + args[-1])
        elif action == "start":
            self.assertEqual(json.loads(self.active.read_text())["phase"], "restart")
            self.events.append("start " + args[-1])
            self.stopped.remove(args[-1])
            if self.fault == "restart":
                backup.interrupt()
        else:
            self.fail(action)

    def test_plan_and_rejected_targets_never_fence(self):
        self.invoke()
        for self.fault in ("local", "external", "mismatch"):
            with self.assertRaises(ValueError):
                self.invoke("--execute")
        self.assertEqual(self.events, ["alert"] * 3)

    def test_lock_and_abandoned_maintenance(self):
        backup.persist(self.active, {"phase": "restart"})
        with (self.root / "release.lock").open("a") as lock:
            backup.fcntl.flock(lock, backup.fcntl.LOCK_EX)
            self.invoke("--check")
            with self.assertRaises(BlockingIOError):
                self.invoke("--execute")
        with self.assertRaises(ValueError):
            self.invoke("--check")
        self.assertEqual(self.alert, {"phase": "interrupted", "unfinished": True})
        self.assertEqual(self.events, ["alert", "alert"])

    def test_complete_set(self):
        self.invoke("--execute")
        self.assertEqual(self.events, ["preflight", "fence", "fenced", "stop app", "stop server", "stop worker",
            "stop redis", "native", "verify", "fenced", "start redis", "start server", "start worker",
            "start app", "canary", "unfence", "success"])
        self.assertFalse(self.active.exists())
        self.assertEqual(json.loads(self.last.read_text())["set"], SET)
        self.assertEqual({p.name for p in (self.remote / SET).iterdir()}, {x + ".age" for x in backup.ARTIFACTS})
        for name in ("redis-aof.tar", "recovery.tar"):
            archive = self.root / name
            RUN("age", "-d", "-i", self.key, "-o", archive, self.remote / SET / (name + ".age"))
            with tarfile.open(archive) as tar:
                if name == "redis-aof.tar":
                    self.assertEqual(tar.extractfile("appendonlydir/base.rdb").read(), b"base")
                    self.assertIn("appendonlydir/inc.aof", tar.getnames())
                else:
                    self.assertEqual(set(tar.getnames()), {"installation.env", "site.tar", "compose-0.yml", "runtime.json"})
        self.invoke("--check")

    def test_capture_failures_reopen_without_advancing_freshness(self):
        for self.fault in ("interrupt", "skipped", "part", "checksum", "upload", "missing", "corrupt", "decrypt"):
            with self.subTest(self.fault):
                self.remote = self.root / self.fault
                self.events.clear()
                with self.assertRaises((OSError, ValueError, subprocess.CalledProcessError)):
                    self.invoke("--execute")
                self.assertEqual(self.events[-3:], ["canary", "unfence", "alert"])
                self.assertFalse(self.alert["unfinished"])
                self.assertNotIn("success", self.events)
                self.assertEqual(json.loads(self.last.read_bytes()), self.previous)

    def test_restart_failure_stays_fenced_and_blocks_retry(self):
        for self.fault in ("killed", "changed", "restart", "canary", "unfence"):
            with self.subTest(self.fault):
                self.remote = self.root / self.fault
                self.stopped.clear()
                self.events.clear()
                with self.assertRaises((OSError, ValueError)):
                    self.invoke("--execute")
                self.assertEqual(self.events[-2:], ["fence", "alert"])
                self.assertTrue(self.alert["unfinished"])
                self.assertNotIn("success", self.events)
                self.assertEqual(json.loads(self.last.read_bytes()), self.previous)
                self.events.clear()
                with self.assertRaises(ValueError):
                    self.invoke("--execute")
                self.assertEqual(self.events, ["alert"])
                self.active.unlink()

    def test_incomplete_receipt_cannot_pass_freshness_or_start_downloads(self):
        valid = self.previous["files"]["redis-aof.tar"]
        for entry in (None, {}, {**valid, "bytes": 0}, {**valid, "bytes": True},
                      {**valid, "sha256": "x" * 64}, {**valid, "encrypted": "f" * 63}):
            with self.subTest(entry):
                record = {**self.previous, "files": {**self.previous["files"], "redis-aof.tar": entry}}
                backup.persist(self.last, record)
                with self.assertRaises(ValueError):
                    self.invoke("--check")
                self.assertEqual(self.alert["phase"], "overdue")
                with patch.object(backup, "run") as tools, self.assertRaises(ValueError):
                    backup.verify(self.last.read_bytes(), self.remote, self.key, "qa")
                tools.assert_not_called()

    def test_overdue_and_missing(self):
        for age in (25, -1):
            backup.persist(self.last, {**self.previous, "boundary": time.time() - age * 3600})
            with self.assertRaises(ValueError):
                self.invoke("--check")
            self.assertEqual(self.alert["phase"], "overdue")
        self.last.unlink()
        with self.assertRaises(FileNotFoundError):
            self.invoke("--check")
        self.assertEqual(self.events, ["alert"] * 3)


if __name__ == "__main__":
    unittest.main()
