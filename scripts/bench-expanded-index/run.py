#!/usr/bin/env python3
"""Stream Gigabase into the read-only benchmark and record its working set."""
import argparse
import json
import subprocess
import tempfile
import time
from pathlib import Path


def sql_path(path):
    return "'" + str(path.resolve()).replace("'", "''") + "'"


def resident_kib(pid):
    try:
        lines = Path(f"/proc/{pid}/status").read_text().splitlines()
        return next((int(line.split()[1]) for line in lines if line.startswith("VmRSS:")), 0)
    except FileNotFoundError:
        return 0


def temporary_size(directory):
    total = 0
    for file in directory.rglob("*"):
        try:
            if file.is_file():
                total += file.stat().st_size
        except FileNotFoundError:
            pass
    return total


def run(args):
    with tempfile.TemporaryDirectory(prefix="chessora-discovery-", dir=args.scratch) as temp:
        spill = Path(temp) / "spill"
        select = """
            SELECT coalesce(fen, ''), coalesce(result, '*'),
                   CASE WHEN fen IS NULL THEN to_uci(movedata) ELSE to_uci(movedata, fen) END
            FROM games
        """
        if args.limit is not None:
            select += f" LIMIT {args.limit}"
        # COPY streams rows. The CLI's ordinary SELECT printer retains substantial
        # output even with a low DuckDB query memory limit.
        query = f"""
            LOAD {sql_path(args.aix)};
            SET threads=1;
            SET memory_limit='192MiB';
            SET preserve_insertion_order=true;
            SET temp_directory={sql_path(spill)};
            COPY ({select}) TO '/dev/stdout' (
                FORMAT CSV, DELIMITER '\\t', HEADER false, QUOTE '', ESCAPE '', USE_TMP_FILE false
            );
        """
        command = [
            args.duckdb, args.database, "-readonly", "-unsigned", "-batch",
            "-noheader", "-list", "-separator", "\t", "-c", query,
        ]
        output = Path(temp) / "result.json"
        max_resident = 0
        max_spill = 0
        measured_rss = Path("/proc/self/status").is_file()
        start = time.monotonic()
        with subprocess.Popen(command, stdout=subprocess.PIPE) as source, output.open("wb") as result:
            assert source.stdout is not None
            with subprocess.Popen(
                [args.binary, str(args.limit or args.games), args.named, *args.broadcast],
                stdin=source.stdout,
                stdout=result,
            ) as benchmark:
                source.stdout.close()
                while benchmark.poll() is None:
                    max_spill = max(max_spill, temporary_size(spill))
                    if measured_rss:
                        max_resident = max(
                            max_resident, resident_kib(source.pid) + resident_kib(benchmark.pid)
                        )
                    time.sleep(0.25)
                if benchmark.returncode != 0:
                    raise subprocess.CalledProcessError(benchmark.returncode, benchmark.args)
            if source.wait() != 0:
                raise subprocess.CalledProcessError(source.returncode, source.args)

        payload = json.loads(output.read_text())
        payload["pipeline"] = {
            "elapsed_seconds": time.monotonic() - start,
            "peak_rss_kib": max_resident if measured_rss else None,
            "peak_sampled_duckdb_spill_bytes": max_spill,
            "sample_interval_seconds": 0.25,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--duckdb", type=Path, required=True)
    parser.add_argument("--aix", type=Path, required=True)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--games", type=int, required=True)
    parser.add_argument("--limit", type=int)
    parser.add_argument("--scratch", type=Path)
    parser.add_argument("--named", type=Path, required=True)
    parser.add_argument("broadcast", type=Path, nargs="+")
    args = parser.parse_args()
    if args.games < 1 or (args.limit is not None and not 1 <= args.limit <= args.games):
        parser.error("Choose a positive source size and a limit within that size.")
    run(args)
