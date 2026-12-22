"""Verify two dated downstream leads against published artifacts, not activity counts.
Only reads package members in memory. No execution of downloaded source.
"""

import io, json, tarfile, tomllib, re, subprocess
from datetime import datetime, timezone
from concurrent.futures import ThreadPoolExecutor
from collect import save, gh


def read(url):
    return subprocess.check_output(
        ["curl", "-fsSL", "--max-time", "35", "--max-filesize", "8000000", url]
    )


def crate(version):
    name = "mcap-" + version
    data = read(f"https://static.crates.io/crates/mcap/{name}.crate")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:

        def member(path):
            item = t.getmember(name + "/" + path)
            if not item.isfile() or item.size > 2_000_000:
                raise ValueError(path)
            return t.extractfile(item).read().decode()

        return (
            json.loads(member(".cargo_vcs_info.json"))["git"]["sha1"],
            member("benches/reader.rs"),
            member("src/sans_io/indexed_reader.rs"),
        )


def merge(repo, number):
    route = f"repos/{repo}/pulls/{number}"
    pr = gh(route)
    if not pr["merged_at"] or pr["user"]["login"].lower() != "kvnloo":
        raise ValueError("Not one of Kevin's accepted changes")
    return pr["merge_commit_sha"], pr["html_url"]


def compare(repo, sha, target, accept):
    if not re.fullmatch(r"[a-f0-9]{40}", sha) or not re.fullmatch(
        r"[a-f0-9]{40}|v[0-9.]+", target
    ):
        raise ValueError("Bad reference")
    ref = f"{repo}/compare/{sha}...{target}"
    if gh("repos/" + ref + "?per_page=1")["status"] not in accept:
        raise ValueError("Ancestry changed; review publication status")
    return "https://github.com/" + ref


def check():
    viewer = "rerun-io/rerun/0.47.0/Cargo.lock"
    node = "nodejs/node/v26.13.1/deps/ada/ada.h"
    raw = "https://raw.githubusercontent.com/"
    with ThreadPoolExecutor(3) as pool:
        old, new = [pool.submit(crate, v) for v in ("0.25.0", "0.26.0")]
        pin, header = [pool.submit(read, raw + path) for path in (viewer, node)]
        mcap = pool.submit(merge, "foxglove/mcap", 1850)
        ada = pool.submit(merge, "ada-url/ada", 1396)
        before, after = old.result(), new.result()
        lock = tomllib.loads(pin.result().decode())["package"]
        versions = [i["version"] for i in lock if i["name"] == "mcap"]
        if (
            versions != ["0.25.0"]
            or b'#define ADA_VERSION "4.0.0"' not in header.result().splitlines()
        ):
            raise ValueError("Review downstream pins")
        mark = "IndexedReader_100k_zstd_1msg_chunks"
        if (
            mark in before[1]
            or mark not in after[1]
            or "zstd_dctx" in after[2]
            or "decompressors.decompress_chunk" not in after[2]
        ):
            raise ValueError("Review MCAP implementation and benchmark")
        sha, url = mcap.result()
        a_sha, a_url = ada.result()
        patch = gh("repos/foxglove/mcap/pulls/1850/files")
        if not any(
            mark in l and l.startswith("+")
            for f in patch
            for l in f.get("patch", "").splitlines()
        ):
            raise ValueError("Benchmark provenance")
        new_ref = pool.submit(
            compare, "foxglove/mcap", sha, after[0], {"ahead", "identical"}
        )
        old_ref = pool.submit(compare, "foxglove/mcap", sha, before[0], {"behind"})
        node_ref = pool.submit(compare, "ada-url/ada", a_sha, "v4.0.0", {"behind"})
        data = dict(
            measured=datetime.now(timezone.utc).isoformat(),
            mcap=dict(
                merge=url,
                package="https://docs.rs/crate/mcap/0.26.0/source/benches/reader.rs",
                reader="https://docs.rs/crate/mcap/0.26.0/source/src/sans_io/indexed_reader.rs",
                pin=raw + viewer,
                prior=old_ref.result(),
                included=new_ref.result(),
            ),
            ada=dict(merge=a_url, pin=raw + node, prior=node_ref.result()),
        )
        save("traces.json", data)
        print(
            "PASS: MCAP benchmark in published 0.26.0, not Rerun 0.47.0 pin 0.25.0. Node 26.13.1 pins Ada 4.0.0, before merge."
        )


if __name__ == "__main__":
    check()
