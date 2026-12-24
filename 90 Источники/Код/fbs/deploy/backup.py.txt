"""Согласованный комплект SQLite; источники и рабочее приложение не изменяются."""

import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time


NAMES = ("fbs.db", "new-orders.sqlite", "warehouse.sqlite")
REQUIRED = (
    {"mark", "done", "oz_batch", "oz_batch_member", "oz_batch_code", "oz_batch_operation", "reserve_pending_v2"},
    {"epoch", "admitted_order", "operation", "operation_order", "resource", "posting_lineage", "posting_split", "reserve_reconciliation"},
    {"operation"},
)


class Refused(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def digest(path):
    with path.open("rb") as stream:
        value = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
        return value.hexdigest()


def regular(path):
    require(not path.is_symlink() and path.is_file(), "Нет обычного файла из полного комплекта")


def readonly(path, standalone=False):
    regular(path)
    if standalone:
        require(not any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")),
                "У самостоятельной копии обнаружен сопутствующий журнал")
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro" + ("&immutable=1" if standalone else ""), uri=True, timeout=1)
    db.execute("PRAGMA query_only=ON")
    deadline = time.monotonic() + 120
    db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    return db


def quote(name):
    return '"' + name.replace('"', '""') + '"'


def update_cell_digest(digest_obj, value):
    if value is None:
        digest_obj.update(b"N;")
    elif isinstance(value, bool):
        digest_obj.update(b"B1;" if value else b"B0;")
    elif isinstance(value, int):
        raw = str(value).encode("ascii")
        digest_obj.update(b"I" + str(len(raw)).encode("ascii") + b":" + raw + b";")
    elif isinstance(value, float):
        raw = repr(value).encode("ascii")
        digest_obj.update(b"F" + str(len(raw)).encode("ascii") + b":" + raw + b";")
    elif isinstance(value, str):
        raw = value.encode("utf-8", "surrogatepass")
        digest_obj.update(b"T" + str(len(raw)).encode("ascii") + b":" + raw + b";")
    elif isinstance(value, (bytes, memoryview)):
        view = memoryview(value)
        digest_obj.update(b"X" + str(len(view)).encode("ascii") + b":")
        digest_obj.update(view)
        digest_obj.update(b";")
    else:
        raise Refused("Неподдерживаемый тип значения SQLite")


def inspect(db, required):
    require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "Нарушена целостность БД")
    require(db.execute("PRAGMA foreign_key_check").fetchone() is None, "Нарушены внешние ключи")
    tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    require(required <= set(tables), "Не соответствует обязательная схема БД")
    schema = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()
    result = {"schemaSha256": hashlib.sha256(json.dumps(schema, ensure_ascii=True).encode()).hexdigest(), "tables": {}}
    for table in tables:
        columns = [row[1] for row in db.execute("PRAGMA table_info(" + quote(table) + ")")]
        rows = db.execute("SELECT * FROM " + quote(table) + " ORDER BY " + ",".join(map(quote, columns)))
        count, content = 0, hashlib.sha256()
        for row in rows:
            content.update(b"R" + str(len(row)).encode("ascii") + b":")
            for value in row:
                update_cell_digest(content, value)
            content.update(b"\n")
            count += 1
        result["tables"][table] = {"rows": count, "sha256": content.hexdigest()}
    return result


def links(paths, epoch):
    with contextlib.closing(readonly(paths[0], True)) as db:
        db.execute("ATTACH DATABASE ? AS ledger", (paths[1].resolve().as_uri() + "?mode=ro&immutable=1",))
        db.execute("ATTACH DATABASE ? AS warehouse", (paths[2].resolve().as_uri() + "?mode=ro&immutable=1",))
        require(db.execute("SELECT id FROM ledger.epoch").fetchall() == [(epoch,)], "Эпоха ledger не совпадает с допуском")
        checks = {
            "admissionEpoch": "SELECT count(*) FROM ledger.admitted_order WHERE epoch<>?",
            "operationEpoch": "SELECT count(*) FROM ledger.operation WHERE epoch<>?",
            "resourceEpoch": "SELECT count(*) FROM ledger.resource WHERE epoch<>?",
            "lineageEpoch": "SELECT count(*) FROM ledger.posting_lineage WHERE epoch<>?",
            "splitEpoch": "SELECT count(*) FROM ledger.posting_split WHERE epoch<>?",
            "warehouseEpoch": "SELECT count(*) FROM warehouse.operation WHERE epoch<>?",
            "batchEpoch": "SELECT count(*) FROM oz_batch WHERE epoch<>?",
            "reserveEpoch": "SELECT count(*) FROM reserve_pending_v2 WHERE epoch<>?",
            "orderOperations": "SELECT count(*) FROM ledger.operation_order x LEFT JOIN ledger.operation o ON o.key=x.operation_key WHERE o.key IS NULL OR o.platform<>x.platform OR o.account<>x.account OR o.action<>x.action",
            "orderAdmissions": "SELECT count(*) FROM ledger.operation_order x LEFT JOIN ledger.admitted_order a ON a.platform=x.platform AND a.account=x.account AND a.id=x.order_id WHERE a.id IS NULL",
            "reconciliations": "SELECT count(*) FROM ledger.reserve_reconciliation r LEFT JOIN ledger.operation o ON o.key=r.operation_key WHERE o.key IS NULL",
            "resourceCreators": "SELECT count(*) FROM ledger.resource r LEFT JOIN ledger.operation o ON o.key=r.creator WHERE r.creator IS NOT NULL AND (o.key IS NULL OR o.account<>r.account OR o.epoch<>r.epoch)",
            "members": "SELECT count(*) FROM oz_batch_member m LEFT JOIN oz_batch b ON b.id=m.batch WHERE b.id IS NULL OR b.account<>m.account",
            "codes": "SELECT count(*) FROM oz_batch_code c LEFT JOIN oz_batch b ON b.id=c.batch WHERE b.id IS NULL",
            "batchOperations": "SELECT count(*) FROM oz_batch_operation o LEFT JOIN oz_batch b ON b.id=o.batch WHERE b.id IS NULL",
            "documents": """SELECT count(*) FROM oz_batch_operation o JOIN oz_batch b ON b.id=o.batch
                WHERE o.state='confirmed' AND (o.documentId IS NULL OR NOT EXISTS (
                SELECT 1 FROM ledger.operation op WHERE op.status='acknowledged' AND op.epoch=b.epoch
                AND op.account=b.account AND op.action=CASE o.kind WHEN 'demand' THEN 'ms.demand.create' WHEN 'retireorder' THEN 'ms.retireorder.create' END
                AND json_valid(op.response_body) AND coalesce(json_extract(op.response_body,'$.id'),json_extract(op.response_body,'$.result.id'))=o.documentId))""",
        }
        counts = {name: db.execute(sql, (epoch,) if "?" in sql else ()).fetchone()[0] for name, sql in checks.items()}
        require(not any(counts.values()), "Нарушены бизнес-связи комплекта: " + ", ".join(name for name, n in counts.items() if n))
        return counts


def family(paths):
    result = {}
    for source in paths:
        for path in (source, Path(str(source) + "-wal"), Path(str(source) + "-journal")):
            require(not path.is_symlink(), "Источник или журнал не должен быть символической ссылкой")
            value = digest(path) if path.exists() else None
            # Читающее соединение может создать пустой WAL. Нормализуем после чтения, не по размеру.
            if path == Path(str(source) + "-wal") and value == hashlib.sha256(b"").hexdigest():
                value = None
            result[str(path)] = value
    return result


def transfer(source, target):
    # Эксклюзивное создание не даёт перезаписать даже частичный прежний комплект.
    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    deadline = time.monotonic() + 120
    def progress(status, remaining, total):
        require(time.monotonic() <= deadline, "Истекло время SQLite backup")
    with contextlib.closing(sqlite3.connect(target)) as destination:
        source.backup(destination, pages=256, progress=progress, sleep=0.05)
        # Самостоятельная копия не зависит от WAL ни при проверке, ни при восстановлении.
        destination.execute("PRAGMA journal_mode=DELETE")
    with target.open("r+b") as stream:
        os.fsync(stream.fileno())


def save_new(path, value):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=True, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())


def create_backup(paths, target, metadata, guard):
    require(len(paths) == 3 and len({p.resolve() for p in paths}) == 3, "Требуются три разные БД")
    for path in paths:
        regular(path)
    require(target.parent.is_dir() and not target.exists() and not target.is_symlink(), "Нужен новый каталог комплекта с существующим родителем")
    for path in paths:
        require(not target.resolve().is_relative_to(path.parent.resolve()), "Комплект нельзя размещать внутри рабочего каталога БД")
    guard()
    needed = sum(path.stat().st_size + (Path(str(path) + "-wal").stat().st_size if Path(str(path) + "-wal").exists() else 0) for path in paths)
    require(shutil.disk_usage(target.parent).free >= needed * 2 + 64 * 1024 * 1024, "Недостаточно места для полного комплекта и проверки")
    before = family(paths)
    target.mkdir(mode=0o700)
    save_new(target / "STARTED.json", {"version": 1, "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()})
    reports = {}
    with contextlib.ExitStack() as stack:
        for index, (path, name) in enumerate(zip(paths, NAMES)):
            guard()
            source = stack.enter_context(contextlib.closing(readonly(path)))
            source.execute("BEGIN")
            original = inspect(source, REQUIRED[index])
            copy = target / name
            transfer(source, copy)
            with contextlib.closing(readonly(copy, True)) as db:
                require(inspect(db, REQUIRED[index]) == original, "Содержимое копии не совпадает с источником")
            reports[name] = {"sha256": digest(copy), "bytes": copy.stat().st_size, "content": original}
        checks = links([target / name for name in NAMES], metadata["epoch"])
        guard()
        require(family(paths) == before, "Источники изменились во время резервирования")
    epoch = metadata["epoch"]
    receipt = {"version": 1, "completedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
               "metadata": {k: v for k, v in metadata.items() if k != "epoch"},
               "epochSha256": hashlib.sha256(epoch.encode()).hexdigest(), "databases": reports, "links": checks}
    # COMPLETE появляется последним; частичные файлы остаются для диагностики и не принимаются как backup.
    pending = target / "receipt.pending.json"
    save_new(pending, receipt)
    os.link(pending, target / "COMPLETE.json")
    pending.unlink()
    if sys.platform != "win32":
        for directory in (target, target.parent):
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    return receipt


def verify(directory, epoch):
    regular(directory / "COMPLETE.json")
    receipt = json.loads((directory / "COMPLETE.json").read_text(encoding="utf-8"))
    require(isinstance(receipt, dict), "Некорректный receipt комплекта")
    require(receipt.get("version") == 1 and set(receipt.get("databases", {})) == set(NAMES), "Неполный receipt комплекта")
    require(receipt.get("epochSha256") == hashlib.sha256(epoch.encode()).hexdigest(), "Эпоха комплекта не совпадает")
    for index, name in enumerate(NAMES):
        path = directory / name
        regular(path)
        expected = receipt["databases"][name]
        require(digest(path) == expected["sha256"] and path.stat().st_size == expected["bytes"], "SHA или размер копии изменился")
        with contextlib.closing(readonly(path, True)) as db:
            require(inspect(db, REQUIRED[index]) == expected["content"], "Содержимое не совпадает с receipt")
    require(links([directory / name for name in NAMES], epoch) == receipt["links"], "Изменились связи комплекта")
    return receipt


def restore_test(directory, epoch, parent):
    receipt = verify(directory, epoch)
    require(parent.resolve() == directory.parent.resolve(), "Scratch должен находиться рядом с комплектом, вне рабочих каталогов")
    # Имя рабочего файла/каталога восстановлению передать нельзя: всегда создаётся новый scratch.
    scratch = Path(tempfile.mkdtemp(prefix="fbs-restore-test-", dir=parent))
    for index, name in enumerate(NAMES):
        with contextlib.closing(readonly(directory / name, True)) as source:
            transfer(source, scratch / name)
        with contextlib.closing(readonly(scratch / name, True)) as restored:
            require(inspect(restored, REQUIRED[index]) == receipt["databases"][name]["content"], "Восстановление изменило историю")
    require(links([scratch / name for name in NAMES], epoch) == receipt["links"], "Восстановление изменило связи")
    save_new(scratch / "RESTORE_TEST.json", {"backupReceiptSha256": digest(directory / "COMPLETE.json"), "verified": True})
    return scratch


def stopped_guard(paths, revision, image):
    require(sys.platform == "linux" and os.geteuid() == 0, "Production backup требует Linux/root для проверки всех писателей")
    fmt = '{"state":{{json .State}},"image":{{json .Image}},"revision":{{json (index .Config.Labels "org.opencontainers.image.revision")}},"mounts":{{json .Mounts}}}'
    result = subprocess.run(["docker", "inspect", "--format", fmt, "closed-fbs"], capture_output=True, text=True, timeout=15, check=True)
    container = json.loads(result.stdout)
    state = container["state"]
    require(state.get("Status") == "exited" and state.get("ExitCode") == 0 and not state.get("OOMKilled"), "FBS не завершён штатно; backup запрещён")
    require(container["image"] == image and container["revision"] == revision, "Остановлен другой образ или другая ревизия FBS")
    mounts = {item["Destination"]: Path(item["Source"]).resolve() for item in container["mounts"]}
    require(mounts.get("/data") == paths[0].parent.resolve() and mounts.get("/admission-state") == paths[1].parent.resolve(), "Источники не совпадают с томами FBS")
    no_writers(paths)


def no_writers(paths):
    # Путь внутри чужого mount namespace и имя жёсткой ссылки могут отличаться.
    watched = set()
    for path in paths:
        for suffix in ("", "-wal", "-shm", "-journal"):
            file = Path(str(path) + suffix)
            if file.exists():
                st = file.stat()
                watched.add((st.st_dev, st.st_ino))
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal() or int(process.name) == os.getpid():
            continue
        try:
            for fd in (process / "fd").iterdir():
                try:
                    st = fd.stat()
                    if (st.st_dev, st.st_ino) not in watched:
                        continue
                    info = (process / "fdinfo" / fd.name).read_text()
                    flags = next(line.split()[1] for line in info.splitlines() if line.startswith("flags:"))
                    require(int(flags, 8) & os.O_ACCMODE == os.O_RDONLY, "У БД обнаружен другой писатель")
                except FileNotFoundError:
                    continue
        except (FileNotFoundError, ProcessLookupError):
            continue


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["backup", "verify", "restore-test"])
    parser.add_argument("--directory", type=Path, required=True, help="Новый каталог backup либо существующий COMPLETE")
    parser.add_argument("--activation", type=Path, required=True)
    parser.add_argument("--main-db", type=Path)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--old-revision")
    parser.add_argument("--target-revision")
    parser.add_argument("--old-image")
    parser.add_argument("--scratch-parent", type=Path)
    args = parser.parse_args()
    regular(args.activation)
    activation = json.loads(args.activation.read_text(encoding="utf-8"))
    require(isinstance(activation, dict), "Некорректный manifest допуска")
    epoch = activation.get("activationId")
    require(activation.get("version") == 2 and activation.get("project") == "fbs-app" and isinstance(epoch, str) and bool(epoch), "Некорректный manifest допуска")
    if args.action == "backup":
        require(args.main_db is not None and args.state_dir is not None, "Нужны оба пути источников")
        require(all(re.fullmatch(r"[0-9a-f]{40}", value or "") for value in (args.old_revision, args.target_revision)), "Нужны полные SHA старого и нового кода")
        require(bool(re.fullmatch(r"sha256:[0-9a-f]{64}", args.old_image or "")), "Нужен точный ID прежнего образа")
        paths = [args.main_db, args.state_dir / NAMES[1], args.state_dir / NAMES[2]]
        manifest_hash = digest(args.activation)
        def guard():
            require(digest(args.activation) == manifest_hash, "Manifest изменился во время backup")
            stopped_guard(paths, args.old_revision, args.old_image)
        create_backup(paths, args.directory, {"epoch": epoch, "manifestSha256": manifest_hash,
                      "oldRevision": args.old_revision, "targetRevision": args.target_revision, "oldImage": args.old_image}, guard)
    elif args.action == "verify":
        verify(args.directory, epoch)
    else:
        require(args.scratch_parent is not None and args.scratch_parent.is_dir(), "Нужен отдельный существующий родитель scratch")
        scratch = restore_test(args.directory, epoch, args.scratch_parent)
        print(json.dumps({"scratch": str(scratch), "verified": True}, ensure_ascii=True))
    print(json.dumps({"action": args.action, "verified": True}, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except (Refused, OSError, sqlite3.Error, ValueError, KeyError, subprocess.SubprocessError) as error:
        # Исключение SQLite или subprocess может содержать рабочие значения; наружу только категория.
        message = str(error) if isinstance(error, Refused) else "Ошибка проверки или хранилища: " + type(error).__name__
        print(json.dumps({"verified": False, "error": message}, ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
