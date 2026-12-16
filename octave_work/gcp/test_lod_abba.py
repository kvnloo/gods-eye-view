import base64
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, mock

from octave_work.gcp import lod_abba


def sample(arm, ms):
    return {
        "gl_renderer": "ANGLE (NVIDIA, NVIDIA L4)",
        "tile_miss_stall_ms": ms,
        "zoom_dive": {
            "arm": arm, "skipLevels": 1 if arm == "control" else 2,
            "visible": ["/glb/9/331/254.glb"], "height": 250,
            "width": 7680, "height_px": 4320, "sse": 16,
            "blank": 0, "duration_ms": 2000,
            "rgba": base64.b64encode(bytes(range(256)) * 144).decode(),
        },
    }


class TestLodAbba(TestCase):
    def test_rejects_visual_regression_and_software_rendering(self):
        for key, value in (("blank", 1), ("sse", 17), ("width", 1920),
                           ("visible", ["/glb/8/165/127.glb"]), ("rgba", "")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                candidate = sample("tpu", 50)
                candidate["zoom_dive"][key] = value
                lod_abba.compare(sample("control", 100), candidate)
        with self.assertRaises(ValueError):
            lod_abba.validate(dict(sample("control", 100), gl_renderer="SwiftShader"), "control")

    def test_order_and_gate(self):
        for ms, verdict in ((88, "keep"), (89, "discard")):
            arms = []

            def run(cmd, **kwargs):
                arm = cmd[-1]
                arms.append(arm)
                row = sample(arm, ms if arm == "tpu" else 100)
                return SimpleNamespace(returncode=0, stdout=json.dumps({"runs": [row]}))

            with mock.patch.object(lod_abba.subprocess, "run", run):
                result = lod_abba.run(Path("dist"), io.StringIO())
            self.assertEqual(arms, ["control"] * 2 + ["control", "tpu", "tpu", "control"] * 8)
            self.assertEqual(result["verdict"], verdict)

    def test_no_candidate_after_noisy_controls(self):
        def result(ms):
            return SimpleNamespace(returncode=0, stdout=json.dumps({"runs": [sample("control", ms)]}))

        with mock.patch.object(lod_abba.subprocess, "run", side_effect=[result(100), result(105)]) as run:
            with self.assertRaisesRegex(ValueError, "A/A drift"):
                lod_abba.run(Path("dist"), io.StringIO())
            self.assertEqual([call.args[0][-1] for call in run.call_args_list], ["control", "control"])

    def test_thumbnail_rounding_tolerance(self):
        a, b = sample("control", 100), sample("tpu", 80)
        pixels = bytearray(base64.b64decode(b["zoom_dive"]["rgba"]))
        pixels[0] += 1
        b["zoom_dive"]["rgba"] = base64.b64encode(pixels).decode()
        lod_abba.compare(a, b)
        pixels[0] += 1
        b["zoom_dive"]["rgba"] = base64.b64encode(pixels).decode()
        with self.assertRaisesRegex(ValueError, "thumbnail changed"):
            lod_abba.compare(a, b)
