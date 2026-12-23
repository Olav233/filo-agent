"""Executable oracle for the isolated SQL fixture. No external tables, files or services."""
import json
import random
import signal
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

CHANNELS = {
    "web": ("paid", 100, 135),
    "retail": ("done", 80, 210),
    "mobile": ("captured", 150, 95),
    "market": ("settled", 250, 325),
    "club": ("paid", 50, 75),
    "partner": ("closed", 400, 180),
}
BASE = ("orders", "gross", "net", "payout")
DELTAS = ("refunded_cents", "full_returns")


def inputs(seed):
    rng = random.Random(seed)
    records = []
    for i, (ch, (status, minimum, _)) in enumerate(CHANNELS.items()):
        # Cross-channel order IDs, equal revision ties, stale valid states, and boundary amounts.
        amounts = [minimum, minimum - 1, 1309, 1589, 951, 800, 700, 3000, 2405, 1938, 2903, 5045]
        amounts.extend(rng.randint(410, 50000) for _ in range(14 if seed else 0))
        for j, amount in enumerate(amounts):
            account = "X" + str(j % 3)
            day = "2026-04-" + str(10 + j % 4)
            key = (ch, 1000 + j, account, day)
            if j in (2, 3, 4):
                records.append((*key, 1, 8, status, 6999, 0, 0))
            if j == 4:
                records.append((*key, 2, 1, status, 7111, 11, 20))
            coupon = [0, 0, 14, None, 170, -9, 800, 123, 10, 222, 5, 0][j % 12]
            refund = [0, 0, 68, None, 2900, -45, 0, 1, 2395, 222, None, 10][j % 12]
            if j >= 12:
                coupon = rng.randint(-300, amount + 100)
                refund = rng.choice([None, 0, -20, rng.randint(10, amount + 300)])
            records.append((*key, 2, 2, "void" if j == 2 else status, amount + (i if j >= 3 else 0), coupon, refund))
        records.append((ch, 991, "zero", "2026-04-30", 1, 1, status, 500, 550, 1))
    rng.shuffle(records)
    return records


def oracle(records):
    latest = {}
    for r in records:
        key = r[:2]
        if key not in latest or latest[key][4:6] < r[4:6]:
            latest[key] = r
    buckets = {k: defaultdict(list) for k in range(31, 37)}
    for (ch, oid), r in latest.items():
        _, _, account, day, _, _, status, amount, coupon, refund = r
        target, minimum, bps = CHANNELS[ch]
        if status != target or amount < minimum:
            continue
        gross = max(0, amount - max(coupon or 0, 0))
        returned = min(gross, max(refund or 0, 0))
        net = gross - returned
        payout = net - net * bps // 10000
        facts = (day, ch, gross, net, payout, returned, int(gross > 0 and not net))
        keys = [(account, day, ch, oid), (account, day, ch), (account, day), (account,), (account,), (account,)]
        for v, key in enumerate(keys, 31):
            buckets[v][key].append(facts)
    return buckets


def expected(v, rows, stage):
    totals = dict(zip(BASE + DELTAS, [len(rows)] + [sum(r[i] for r in rows) for i in range(2, 7)]))
    values = {k: totals[k] for k in BASE if v != 31 or k != "orders"}
    channels = len({r[1] for r in rows})
    if v == 35:
        return {"channels": channels}
    if v in (34, 36):
        values["days"] = len({r[0] for r in rows})
    if v == 36:
        values["channels"] = channels
    if stage in ("detail", "feature"):
        values.update({k: totals[k] for k in DELTAS})
    if stage == "feature" and v == 36:
        values["refund_bps"] = totals["refunded_cents"] * 10000 // (totals["gross"] or 1)
        values["return_days"] = len({r[0] for r in rows if r[5] > 0})
    return values


def check(stage, seed):
    records = inputs(seed)
    buckets = oracle(records)
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA temp_store = MEMORY")
    db.execute("CREATE TABLE raw_orders(channel,order_id,account,day,revision,seq,status,amount,coupon,refund)")
    db.executemany("INSERT INTO raw_orders VALUES (?,?,?,?,?,?,?,?,?,?)", records)
    # Each editable file contains only a SELECT body. No extension loading, DDL or filesystem access.
    allowed = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION}
    def authorize(action, a, b, schema, source):
        if action == sqlite3.SQLITE_FUNCTION and b in ("load_extension", "writefile", "readfile"):
            return sqlite3.SQLITE_DENY
        if action == sqlite3.SQLITE_CREATE_TEMP_VIEW and a == target:
            return sqlite3.SQLITE_OK
        if action in (sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_INSERT) and a == "sqlite_temp_master":
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_OK if action in allowed else sqlite3.SQLITE_DENY
    db.set_authorizer(authorize)
    db.set_progress_handler(lambda: 0, 10000)
    for i in range(1, 37):
        target = "v%02d" % i
        text = Path(target + ".sql").read_text(encoding="utf8")
        if len(text) > 32000:
            raise ValueError("oversized " + target)
        try:
            db.execute("CREATE TEMP VIEW " + target + " AS " + text)
        except sqlite3.Error as exc:
            raise ValueError(target + " " + str(exc)) from None
    keys = ["account day channel order_id", "account day channel", "account day", "account", "account", "account"]
    last = {"orders": 31, "detail": 34, "feature": 36, "repair": 36}[stage]
    issues, checks = [], 0
    for v in range(31, last + 1):
        fields = keys[v - 31].split()
        gold = {k: expected(v, rs, stage) for k, rs in buckets[v].items()}
        columns = list(next(iter(gold.values())))
        cur = db.execute("SELECT " + ",".join(fields + columns) + " FROM v" + str(v))
        actual = {}
        for row in cur.fetchmany(len(gold) + 2):
            key = row[:len(fields)]
            if key in actual:
                issues.append([v, "duplicate", key])
            actual[key] = dict(zip(columns, row[len(fields):]))
        for key in sorted(set(actual) | set(gold), key=str):
            checks += 1
            if key not in gold or key not in actual:
                issues.append([v, "missing" if key in gold else "extra", key])
            elif actual[key] != gold[key]:
                mismatch = {k: [gold[key][k], actual[key][k]] for k in columns if actual[key][k] != gold[key][k]}
                issues.append([v, key, mismatch])
    db.close()
    return checks, issues


if __name__ == "__main__":
    signal.alarm(10)
    stage = sys.argv[1]
    seeds = [131, 207, 593] if sys.argv[2:] == ["hidden"] else [0]
    total, failures = 0, []
    try:
        for seed in seeds:
            checks, issues = check(stage, seed)
            total += checks
            failures += issues
    except (sqlite3.Error, ValueError, OSError) as exc:
        failures.append(str(exc)[:250])
    print(json.dumps({"stage": stage, "row_checks": total, "failures": len(failures),
                      "examples_expected_actual": failures[:8]}, ensure_ascii=True)[:2200])
    sys.exit(int(bool(failures)))
