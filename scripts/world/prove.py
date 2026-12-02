# /// script
# requires-python = ">=3.11"
# dependencies = ["pypsa==1.4.0", "netcdf4"]
# ///
"""Reproduce the PyPSA stochastic line-loss regression on one solved example.
The control is the removed conversion, not a second build of the whole library.
"""

import datetime
import logging
import numpy as np
import pypsa
from collect import save

logging.disable(logging.WARNING)
n = pypsa.examples.ac_dc_meshed()
n.set_scenarios({"a": 0.5, "b": 0.5})
n.lines["s_nom_max"] = 2000
status, reason = n.optimize(
    transmission_losses=True, solver_name="highs", solver_options={"output_flag": False}
)
if (status, reason) != ("ok", "optimal"):
    raise RuntimeError((status, reason))
p0, p1 = n.lines_t.p0, n.lines_t.p1
if (
    p0.empty
    or not p0.columns.equals(p1.columns)
    or not p0.index.equals(p1.index)
    or not all(np.isfinite(p.to_numpy()).all() for p in (p0, p1))
):
    raise RuntimeError("Flow outputs missing or misaligned")
loss = n.model["Line-loss"].solution
if loss.ndim != 3:
    raise RuntimeError("Unexpected dimensions")
try:
    loss.to_pandas()
except ValueError as err:
    control = str(err)
else:
    raise RuntimeError("Removed conversion now works; reassess the evidence")
result = dict(
    version=pypsa.__version__,
    measured=datetime.datetime.now(datetime.timezone.utc).isoformat(),
    case="ac_dc_meshed",
    scenarios=2,
    legacyError=control,
    dimensions=list(loss.dims),
    status=reason,
    shape=list(p0.shape),
    alignedFinite=True,
    diff="https://github.com/PyPSA/PyPSA/pull/1892/files",
)
save("probe.json", result)
print(result)
