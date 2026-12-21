"""Fail closed on unlocated, unapproved or mixed-clock exports. No private rows are copied verbatim."""

import argparse
import csv
import math
import re
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import prepare_twins as twins


def ident(text):
    if not isinstance(text, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}", text
    ):
        raise ValueError("Expected a non-personal site or scenario identifier")
    return text


def instant(value):
    stamp = datetime.fromisoformat(value)
    if stamp.tzinfo is None:
        raise ValueError("Provide a timezone")
    return stamp.astimezone(UTC).isoformat()


def number(value, minimum=0):
    if type(value) not in (float, int) or not math.isfinite(value) or value < minimum:
        raise ValueError("Out-of-range value")
    return value


def features(kind, payload, local):
    if payload.get("approved_for_local_display") is not True:
        raise ValueError("Local display not approved")
    when = instant(payload["time"])
    case = ident(payload["scenario"])
    output = []
    for r in payload["rows"]:
        props: dict[str, object] = {"time_utc": when, "scenario": case}
        if kind == "traffic":
            nodes = {str(int(n)) for n in r["osm_node_ids"]}
            matches = [
                f
                for f in local
                if nodes.intersection(
                    f["properties"]["matched_signal_nodes"].split(", ")
                )
            ]
            if len(matches) != 1:
                raise ValueError("No unambiguous matched signal")
            junction = matches[0]
            direction = ident(r["approach"])
            if direction not in junction["properties"]["approaches"].split(", ") or r[
                "los"
            ] not in list("ABCDEF"):
                raise ValueError("Unknown approach or LOS")
            x, y = junction["geometry"]["coordinates"]
            key = f"{junction['id']}:{direction}"
            props.update(
                approach=direction,
                los=r["los"],
                delay_s=number(r["delay_s"]),
                queue_veh=number(r["queue_veh"]),
                volume_capacity=number(r["volume_capacity"]),
            )
            label = f"{direction} · LOS {r['los']} · {r['delay_s']} s · {r['queue_veh']} veh"
        elif kind == "progress":
            # A single authorized aggregate pin per project. No task, household or enumerator fields.
            key = ident(r["project"])
            x, y = number(r["area_lon"], -180), number(r["area_lat"], -90)
            total = r["total"]
            done = r["validated"]
            if not (
                type(total) is int
                and type(done) is int
                and total > 0
                and 0 <= done <= total
            ):
                raise ValueError("Invalid task totals")
            props.update(total=total, validated=done)
            label = f"{key} · {done}/{total} validated"
        else:
            key = ident(r["site"])
            x, y = number(r["lon"], -180), number(r["lat"], -90)
            if kind == "opendc":
                if r.get("includes_overhead") is not True:
                    raise ValueError("Component-only demand is not a facility load")
                value = number(r["facility_power_kw"])
                props["facility_power_kw"] = value
                label = f"HYPOTHETICAL · {key} · {value} kW facility"
            elif kind == "bluemira":
                net = number(r["net_electric_mw"])
                fraction = number(r["dispatch_fraction"])
                if fraction > 1:
                    raise ValueError("Invalid dispatch")
                props.update(
                    net_electric_mw=net,
                    dispatch_fraction=fraction,
                    dispatched_mw=net * fraction,
                )
                label = f"HYPOTHETICAL · {key} · {net * fraction:.2f} MW net dispatched"
            else:
                raise ValueError("Unrecognized source")
        output.append(twins.point(key, x, y, name=label, **props))
    if not output or len({f["id"] for f in output}) != len(output):
        raise ValueError("Empty or duplicate aggregate records")
    return output, f"{case} · {when}"


def demand(root):
    data = twins.read(root / "site/twins/demand.json")
    keys = [str(f["id"]) for f in data["features"]]
    if len(set(keys)) != len(keys) or len(data["samples"]) != 8760:
        raise ValueError("Unexpected building pack")
    return keys, data["samples"]


def export(root):
    keys, samples = demand(root)
    out = root / "handoff"
    out.mkdir(exist_ok=True)
    with (out / "gross-facility-mw.csv").open("w", newline="") as output:
        write = csv.writer(output).writerow
        write(["source_hour_ending"] + ["building_" + k + "_mw" for k in keys])
        for tag, *row in samples:
            write([tag, *[number(v) / 1000 for v in row]])
    print("Unassigned model hours:", len(samples))


def replace(root, network, mapping, output):
    # Only replace explicitly dedicated baseline loads. Never append to regional demand.
    import pandas as pd
    import pypsa

    keys, samples = demand(root)
    config = twins.read(mapping)
    if config.get("dedicated_gross_baselines_confirmed") is not True or set(
        config["buildings"]
    ) != set(keys):
        raise ValueError("Explicit dedicated loads required")
    if config["network_clock"] != "UTC" or config["label"] not in ["start", "end"]:
        raise ValueError("UTC single-period clock required")
    offset = timezone(timedelta(minutes=config["source_fixed_offset_minutes"]))
    shift = timedelta(hours=int(config["label"] == "start"))
    index = pd.DatetimeIndex(
        [
            (
                datetime.strptime(row[0], "%Y/%m/%d %H:%M:%S")
                .replace(tzinfo=offset)
                .astimezone(UTC)
                - shift
            ).replace(tzinfo=None)
            for row in samples
        ]
    )
    net = pypsa.Network(network)
    if (
        not isinstance(net.snapshots, pd.DatetimeIndex)
        or not net.snapshots.is_unique
        or not net.snapshots.isin(index).all()
    ):
        raise ValueError("Network clock mismatch")
    if not net.lines_t.p0.empty:
        raise ValueError("Start from an unsolved baseline; never retain stale results")
    assigned = set()
    for i, key in enumerate(keys, 1):
        row = config["buildings"][key]
        target = row["load"]
        bus = row["bus"]
        if (
            target in assigned
            or not row["feeder"]
            or not row["mapping_source"]
            or bus not in net.buses.index
            or net.buses.at[bus, "country"] != "US"
            or target not in net.loads.index
            or net.loads.at[target, "bus"] != bus
        ):
            raise ValueError("Missing or conflicting US feeder/bus/load assignment")
        assigned.add(target)
        values = pd.Series([number(r[i]) / 1000 for r in samples], index=index)
        net.loads_t.p_set[target] = values.reindex(net.snapshots)
    if output.exists() or output.suffix != ".nc":
        raise ValueError("Provide a new .nc output path")
    net.export_to_netcdf(output)
    print("UNSOLVED: replace-only demand case; solve before importing into GEV")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument(
        "source",
        choices=["traffic", "progress", "bluemira", "opendc", "demand", "replace"],
    )
    parser.add_argument("inputs", nargs="*", type=Path)
    args = parser.parse_args()
    twins.ROOT = args.root
    if args.source == "demand":
        export(args.root)
    elif args.source == "replace":
        replace(args.root, *args.inputs)
    else:
        (file,) = args.inputs
        rows = (
            twins.read(args.root / "site/twins/junctions.json")["features"]
            if args.source == "traffic"
            else []
        )
        data, info = features(args.source, twins.read(file), rows)
        twins.emit(args.source, data, info)
