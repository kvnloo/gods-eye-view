"""Isolated contract tests. No test rows or networks are written to the served site."""

import json
import tempfile
import unittest
from datetime import date
from pathlib import Path

import pandas as pd
import pypsa
from prepare_twins import screened
from twin_handoff import features, replace


class Contracts(unittest.TestCase):
    def feed(self, kind, row, local=(), **params):
        payload = {
            "approved_for_local_display": True,
            "scenario": "test",
            "rows": [row],
            "time": "2020-01-01T00:00Z",
            **params,
        }
        return features(kind, payload, local)[0][0]["properties"]

    def test_optional_scenarios(self):
        site = {"site": "test", "lat": 0, "lon": 0}
        self.assertRaises(
            ValueError, self.feed, "opendc", dict(site, facility_power_kw=20)
        )
        row = {**site, "facility_power_kw": 20, "includes_overhead": True}
        self.assertEqual(self.feed("opendc", row)["facility_power_kw"], 20)
        self.assertRaises(
            ValueError, self.feed, "opendc", row, approved_for_local_display=False
        )
        self.assertRaises(ValueError, self.feed, "opendc", row, time="2020-01-01")
        self.assertRaises(ValueError, self.feed, "opendc", {**row, "lon": 300})
        self.assertRaises(
            ValueError,
            self.feed,
            "bluemira",
            {**site, "dispatch_fraction": 2, "net_electric_mw": 4},
        )
        self.assertEqual(
            self.feed(
                "bluemira", {**site, "dispatch_fraction": 0.25, "net_electric_mw": 4}
            )["dispatched_mw"],
            1,
        )

    def test_aggregate_only(self):
        row = {
            "project": "test",
            "area_lon": 5,
            "area_lat": 5,
            "validated": 2,
            "total": 3,
            "raw": "never serialize",
        }
        self.assertNotIn("raw", self.feed("progress", row))
        self.assertRaises(ValueError, self.feed, "progress", {**row, "validated": 4})

    def test_traffic_requires_one_match_and_known_direction(self):
        junction = {
            "id": "j",
            "geometry": {"coordinates": [0, 0]},
            "properties": {"matched_signal_nodes": "123", "approaches": "NB, SB"},
        }
        row = {
            "osm_node_ids": [123],
            "approach": "NB",
            "queue_veh": 10,
            "delay_s": 3,
            "volume_capacity": 0.6,
            "los": "A",
        }
        self.assertEqual(self.feed("traffic", row, [junction])["queue_veh"], 10)
        for match in ([], [junction, junction]):
            self.assertRaises(ValueError, self.feed, "traffic", row, match)
        self.assertRaises(
            ValueError, self.feed, "traffic", {**row, "approach": "WB"}, [junction]
        )

    def test_pass_screen(self):
        rows = [
            [f"2020-01-0{i}T00:00Z", 1, v, 0.1, n, None]
            for i, (v, n) in enumerate([(3, 5), (33, 5), (3, 5), (1, 4), (4, 5)], 1)
        ]
        self.assertEqual(screened(rows, 0.05, date(2020, 1, 4)), [rows[0], rows[2]])

    def test_net_cdf_roundtrip(self):
        # Explicit synthetic unit fixture, not an assignment of the Buffalo examples.
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "site/twins").mkdir(parents=True)
            dates = pd.date_range("2017-01-01", periods=8760, freq="h")
            data = {
                "features": [{"id": "test"}],
                "samples": [
                    [str(d.strftime("%Y/%m/%d %H:%M:%S")), 250]
                    for d in dates + pd.Timedelta(hours=1)
                ],
            }
            (path / "site/twins/demand.json").write_text(json.dumps(data))
            meta = {
                "dedicated_gross_baselines_confirmed": True,
                "label": "start",
                "network_clock": "UTC",
                "source_fixed_offset_minutes": 0,
                "buildings": {
                    "test": {
                        "load": "load",
                        "bus": "bus",
                        "feeder": "fixture",
                        "mapping_source": "test",
                    }
                },
            }
            mapping = path / "mapping.json"
            mapping.write_text(json.dumps(meta))
            net = pypsa.Network()
            net.set_snapshots(dates[:2])
            net.add("Bus", "bus", country="US")
            net.add("Load", "load", bus="bus", p_set=[2, 3])
            before = path / "source.nc"
            after = path / "new.nc"
            net.export_to_netcdf(before)
            replace(path, before, mapping, after)
            self.assertEqual(
                pypsa.Network(after).loads_t.p_set["load"].tolist(), [0.25, 0.25]
            )
            self.assertEqual(
                pypsa.Network(before).loads_t.p_set["load"].tolist(), [2, 3]
            )
            meta["buildings"]["test"]["bus"] = "wrong"
            mapping.write_text(json.dumps(meta))
            self.assertRaises(
                ValueError, replace, path, before, mapping, path / "bad.nc"
            )
            self.assertFalse((path / "bad.nc").exists())


if __name__ == "__main__":
    unittest.main()
