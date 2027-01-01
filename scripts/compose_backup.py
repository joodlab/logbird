"""Offline backup for one dedicated Linux Compose installation. See docs/compose-backup.md."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
SERVICES = ("postgres", "clickhouse", "redis", "server", "worker", "app")
ARTIFACTS = ("manifest.json", "postgres.dump", "clickhouse.zip", "redis-aof.tar", "recovery.tar")
# Keep Node from loading the CLI's --env-file into the child process environment at startup.
BACKUP_CLI = ("node", "--", "packages/cli/src/cli.ts", "backup")
SET_NAME = re.compile(r"logbird-\d{8}T\d{6}Z-[a-f0-9]{4}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args, data=b"", timeout=120, env=None):
    # No shell, no child diagnostics in cron output (including Compose interpolation).
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=timeout, cwd=ROOT, check=True, env=env).stdout.strip()


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def persist(path, value):
    with path.with_suffix(".tmp").open("w") as file:
        json.dump(value, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, path)
    sync_dir(path.parent)


def sync_dir(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private(path):
    file = Path(path)
    require(file.is_absolute() and file.is_file() and file.stat().st_size
            and not file.stat().st_mode & 0o077, "expected private, nonempty file")
    return file


def destination(remote):
    require(re.fullmatch(r"[a-zA-Z0-9_][\w-]*:[\w-]+(?:/[\w-]+)*", remote), "invalid destination")
    remotes = dict(line.rsplit(None, 1) for line in run("rclone", "listremotes", "--long").decode().splitlines())
    require(remotes.get(remote.split(":")[0] + ":") in {"sftp", "s3", "b2", "azureblob", "gcs"},
            "expected configured off-host remote")


def validate_receipt(record, project):
    require(record["project"] == project, "wrong project")
    require(SET_NAME.fullmatch(record["set"]), "invalid set")
    files = record["files"]
    require(isinstance(files, dict) and set(files) == set(ARTIFACTS), "incomplete receipt")
    for item in files.values():
        require(isinstance(item, dict) and type(item.get("bytes")) is int and item["bytes"] > 0,
                "invalid artifact size")
        for key in ("sha256", "encrypted"):
            require(isinstance(item.get(key), str) and re.fullmatch(r"[0-9a-f]{64}", item[key]),
                    "invalid artifact digest")


def verify(receipt, remote, identity, project):
    """Run only on the recovery host with its own remote and private key."""
    record = json.loads(receipt)
    validate_receipt(record, project)
    name = record["set"]
    with tempfile.TemporaryDirectory() as tmp:
        for item in ARTIFACTS:
            cipher, plain = Path(tmp) / (item + ".age"), Path(tmp) / item
            run("rclone", "copyto", f"{remote}/{name}/{cipher.name}", cipher, timeout=1800)
            expected = record["files"][item]
            require(digest(cipher) == expected["encrypted"], "ciphertext mismatch")
            run("age", "-d", "-i", identity, "-o", plain, cipher, timeout=1800)
            require(plain.stat().st_size == expected["bytes"] and digest(plain) == expected["sha256"],
                    "plaintext mismatch")
            plain.unlink()
            cipher.unlink()
    return hashlib.sha256(receipt).hexdigest()


def queue_archive(container, directory):
    folder = directory / "appendonlydir"
    run("docker", "cp", f"{container}:/data/appendonlydir", folder, timeout=1800)
    manifest = folder / "appendonly.aof.manifest"
    require(manifest.is_file() and not manifest.is_symlink(), "missing AOF manifest")
    types = []
    for line in manifest.read_text().splitlines():
        part = re.fullmatch(r"file ([\w.-]+) seq \d+ type ([bih])", line)
        require(part, "invalid AOF manifest")
        path = folder / part[1]
        require(path.is_file() and not path.is_symlink(), "missing AOF part")
        types.append(part[2])
    require("i" in types, "missing incremental AOF")
    with tarfile.open(directory / "redis-aof.tar", "w") as archive:
        archive.add(folder, "appendonlydir")


class Backup:
    def __init__(self, config):
        self.config = config
        self.state = Path(config["state"])
        self.active = self.state / "active.json"
        self.last = self.state / "last-good.json"
        require(self.state.is_absolute() and self.state.is_dir()
                and not self.state.stat().st_mode & 0o077, "expected private state directory")
        self.phase = "preflight"
        self.hook = private(config["hook"])
        require(os.access(self.hook, os.X_OK), "hook is not executable")

    def call(self, action, data=b""):
        result = run(self.hook, action, self.config["project"], data=data,
                     timeout=7200 if action == "verify" else 120)
        expected = hashlib.sha256(data).hexdigest() if action == "verify" else action
        require(result == expected.encode(), "hook did not acknowledge action")

    def validate(self):
        cfg = self.config
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", cfg["project"]), "invalid project")
        require(type(cfg["maxAgeHours"]) is int and cfg["maxAgeHours"] > 0, "invalid age")
        require(re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::\d+)?", cfg["origin"]), "expected HTTPS origin")
        require(cfg["compose"] and isinstance(cfg["compose"], list), "missing Compose files")
        self.env = private(cfg["env"])
        self.extra = private(cfg["recovery"])
        with tarfile.open(self.extra) as site:
            require(any(entry.isfile() and entry.size for entry in site), "empty site recovery archive")
        self.files = [Path(file) for file in cfg["compose"]]
        require(all(file.is_absolute() and file.is_file() for file in self.files), "invalid Compose file")
        self.target = ["-p", cfg["project"], "--env-file", self.env]
        for file in self.files:
            self.target.extend(["-f", file])
        require(re.fullmatch(r"age1[a-z0-9]{58}", cfg["recipient"]), "invalid age recipient")
        require(os.getenv("LOGBIRD_INGEST_KEY") and os.getenv("LOGBIRD_READ_KEY"), "missing canary keys")
        destination(cfg["remote"])
        run("age", "-r", cfg["recipient"], data=b"preflight")
        run(*BACKUP_CLI, "--help")
        self.components = self.inspect()
        for service in ("postgres", "clickhouse", "redis"):
            selected = run("docker", "compose", *self.target, "ps", "--quiet", service)
            require(selected == self.components[service]["Id"].encode(), "Compose target mismatch")
        self.check_target()
        self.check_redis()

    def inspect(self):
        ids = run("docker", "ps", "-aq", "--no-trunc", "--filter",
                  "label=com.docker.compose.project=" + self.config["project"]).split()
        result = {}
        for obj in json.loads(run("docker", "inspect", *ids)):
            service = obj["Config"]["Labels"]["com.docker.compose.service"]
            if service not in SERVICES:
                require(service == "caddy" or (service == "migrate" and obj["State"]["Status"] == "exited"
                        and obj["State"]["ExitCode"] == 0), "unexpected service or migration")
                continue
            require(service not in result, "multiple containers")
            result[service] = obj
        require(set(result) == set(SERVICES), "incomplete project")
        return result

    def check_target(self):
        def environment(service):
            return dict(item.split("=", 1) for item in self.components[service]["Config"]["Env"])

        self.health(self.components)
        pg = environment("postgres")
        ch = environment("clickhouse")
        server = environment("server")
        worker = environment("worker")
        for key in ("DATABASE_URL", "CLICKHOUSE_URL", "CLICKHOUSE_DATABASE", "CLICKHOUSE_USER",
                    "CLICKHOUSE_PASSWORD", "CLICKHOUSE_QUERY_PASSWORD", "REDIS_URL", "BULLMQ_PREFIX"):
            require(server[key] and server[key] == worker[key], "writer configuration mismatch")
        url = urlsplit(server["DATABASE_URL"])
        require(url.hostname == "postgres" and url.port in (None, 5432) and url.path == "/" + pg["POSTGRES_DB"]
                and not url.query and server["CLICKHOUSE_URL"] == "http://clickhouse:8123"
                and server["CLICKHOUSE_DATABASE"] == ch["CLICKHOUSE_DB"]
                and server["CLICKHOUSE_USER"] == ch["CLICKHOUSE_USER"]
                and server["CLICKHOUSE_PASSWORD"] == ch["CLICKHOUSE_PASSWORD"]
                and server["REDIS_URL"] in ("redis://redis:6379", "redis://redis:6379/0")
                and server["APP_URL"].rstrip("/") == self.config["origin"], "external or mismatched store")
        # The CLI reads this file directly with Node parseEnv, even for Coolify.
        values = json.loads(run("node", "-e",
            "console.log(JSON.stringify(require('node:util').parseEnv(require('node:fs').readFileSync(process.argv[1],'utf8'))))",
            self.env))
        db = urlsplit(values.get("DATABASE_URL", "")).path[1:] or values.get("POSTGRES_DB", "logbird")
        require(db == pg["POSTGRES_DB"] and values.get("CLICKHOUSE_DATABASE", "logbird") == ch["CLICKHOUSE_DB"]
                and values.get("CLICKHOUSE_PASSWORD") == ch["CLICKHOUSE_PASSWORD"], "CLI environment mismatch")

    @staticmethod
    def health(components):
        for item in components.values():
            require(item["State"]["Status"] == "running" and item["State"]["Health"]["Status"] == "healthy",
                    "unhealthy source")

    def check_redis(self):
        container = self.components["redis"]["Id"]
        info = run("docker", "exec", container, "redis-cli", "--raw", "INFO").splitlines()
        require(any(line.startswith(b"redis_version:7.") for line in info)
                and {b"aof_enabled:1", b"aof_last_write_status:ok", b"aof_rewrite_in_progress:0", b"loading:0"}
                .issubset(info), "Redis persistence unavailable")
        for key, expected in (("dir", "/data"), ("appenddirname", "appendonlydir"), ("appendfilename", "appendonly.aof")):
            actual = run("docker", "exec", container, "redis-cli", "--raw", "CONFIG", "GET", key)
            require(actual.splitlines() == [key.encode(), expected.encode()], "unsupported Redis layout")

    def mark(self, phase):
        self.phase = phase
        persist(self.active, {"phase": phase, "time": time.time(), "project": self.config["project"],
                              "containers": {k: v["Id"] for k, v in self.components.items()}})

    def snapshot(self, restarted=False):
        current = self.inspect()
        require(all(current[k]["Id"] == v["Id"] for k, v in self.components.items()), "container replaced")
        stable = ("postgres", "clickhouse") if restarted else SERVICES
        require(all(current[k]["State"]["StartedAt"] == self.components[k]["State"]["StartedAt"] for k in stable),
                "unexpected container restart")
        return current

    def capture(self, directory, boundary):
        self.mark("native")
        report = json.loads(run(*BACKUP_CLI, *self.target, "--out", directory,
                                "--execute", "--json", timeout=3600))
        require(report["command"] == "backup" and report["executed"] is True and report["ok"] is True
                and report["checks"] and all(c["status"] == "pass" for c in report["checks"]), "native checks failed")
        folder = Path(report["data"]["set"])
        require(folder.parent == directory and not folder.is_symlink() and SET_NAME.fullmatch(folder.name),
                "invalid native set")
        manifest = json.loads((folder / "manifest.json").read_bytes())
        require(manifest["id"] == folder.name and manifest["version"] == 1, "invalid native manifest")
        self.mark("queue")
        queue_archive(self.components["redis"]["Id"], folder)
        self.mark("configuration")
        runtime = directory / "runtime.json"
        runtime.write_text(json.dumps({k: {"image": v["Image"], "config": v["Config"]}
                                       for k, v in self.components.items()}))
        with tarfile.open(folder / "recovery.tar", "w") as archive:
            for file, name in [(self.env, "installation.env"), (self.extra, "site.tar"), (runtime, "runtime.json")]:
                archive.add(file.resolve(), name, recursive=False)
            for index, file in enumerate(self.files):
                archive.add(file.resolve(), f"compose-{index}.yml", recursive=False)
        self.mark("upload")
        receipt = {"project": self.config["project"], "boundary": boundary, "set": folder.name, "files": {}}
        for item in ARTIFACTS:
            path = folder / item
            size, sha = path.stat().st_size, digest(path)
            require(size > 0, "empty artifact")
            if item in ("postgres.dump", "clickhouse.zip"):
                require(manifest["files"][item.split(".")[0]] == {"name": item, "bytes": size, "sha256": sha},
                        "native checksum mismatch")
            encrypted = folder / (item + ".age")
            run("age", "-r", self.config["recipient"], "-o", encrypted, path, timeout=1800)
            receipt["files"][item] = {"bytes": size, "sha256": sha, "encrypted": digest(encrypted)}
            run("rclone", "copyto", "--immutable", encrypted,
                f"{self.config['remote']}/{folder.name}/{encrypted.name}", timeout=1800)
            encrypted.unlink()
        self.mark("verify")
        self.call("verify", json.dumps(receipt).encode())
        return receipt

    def reopen(self):
        self.mark("restart")
        self.call("fenced")
        current = self.snapshot()
        require(all(current[k]["State"]["Status"] == "exited" for k in ("redis", "app", "server", "worker")),
                "unexpected restart")
        self.health({k: current[k] for k in ("postgres", "clickhouse")})
        for service in ("redis", "server", "worker", "app"):
            container = self.components[service]["Id"]
            run("docker", "start", container)
            deadline = time.monotonic() + 180
            while run("docker", "inspect", "-f", "{{.State.Health.Status}}", container) != b"healthy":
                require(time.monotonic() < deadline, "readiness timeout")
                time.sleep(2)
            if service == "redis":
                self.check_redis()
        self.mark("canary")
        self.health(self.snapshot(restarted=True))
        output = run("node", "scripts/smoke-prod.ts", env={**os.environ, "BASE_URL": self.config["origin"],
                     "SMOKE_EMAIL": "", "SMOKE_COOKIE": "", "SMOKE_PROJECT_ID": ""})
        require(b"PASS ingest + read (fictional smoke event retained)" in output.splitlines(), "canary failed")
        self.mark("unfence")
        self.call("unfence")
        self.active.unlink()
        sync_dir(self.state)

    def execute(self):
        with (self.state / "release.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(not self.active.exists(), "unfinished backup")
            self.validate()
            self.call("preflight")
            self.mark("fence")
            try:
                self.call("fence")
                self.call("fenced")
                self.mark("drain")
                self.health(self.snapshot())
                for service in ("app", "server", "worker", "redis"):
                    run("docker", "stop", "-t", "330", self.components[service]["Id"], timeout=360)
                    state = self.snapshot()[service]["State"]
                    require(state["Status"] == "exited" and state["ExitCode"] in ((0, 143) if service == "app" else (0,)),
                            "unclean stop")
                boundary = time.time()
                try:
                    with tempfile.TemporaryDirectory(dir=self.state) as tmp:
                        receipt = self.capture(Path(tmp), boundary)
                finally:
                    failure = self.phase
                    self.reopen()
                    self.phase = failure
            except BaseException:
                if self.active.exists():
                    self.call("fence")
                raise
            self.phase = "receipt"
            receipt["reopened"] = time.time()
            persist(self.state / (receipt["set"] + ".json"), receipt)
            self.call("success", json.dumps(receipt).encode())
            persist(self.last, receipt)

    def check(self):
        self.phase = "interrupted"
        if self.active.exists():
            with (self.state / "release.lock").open("a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass  # A live capture can be in progress while we check the previous boundary.
                else:
                    require(not self.active.exists(), "abandoned maintenance")
        self.phase = "overdue"
        last = json.loads(self.last.read_bytes())
        hours = self.config["maxAgeHours"]
        validate_receipt(last, self.config["project"])
        require(type(hours) is int and hours > 0
                and last["boundary"] <= last["reopened"] <= time.time()
                and 0 <= time.time() - last["boundary"] <= hours * 3600, "missing or overdue backup")


def interrupt(*_):
    raise InterruptedError()


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("config", type=private)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true")
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    cfg = json.loads(args.config.read_bytes())
    if args.verify:
        destination(cfg["remote"])
        print(verify(sys.stdin.buffer.read(), cfg["remote"], private(cfg["identity"]), cfg["project"]))
        return
    job = Backup(cfg)
    try:
        if args.check:
            job.check()
        elif args.execute:
            job.execute()
        else:
            job.validate()
            print("Plan only: fence, drain app/server/worker/Redis, native backup, AOF and config, "
                  "encrypt, upload, verify remotely, restart, canary, unfence, publish receipt.")
    except BaseException:
        print(f"Backup failed during {job.phase}", file=sys.stderr)
        if args.execute or args.check:
            job.call("alert", json.dumps({"phase": job.phase, "unfinished": job.active.exists()}).encode())
        raise


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(f"Backup command failed ({type(error).__name__}). Check protected state and alert delivery.", file=sys.stderr)
        sys.exit(1)
