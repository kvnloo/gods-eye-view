#!/usr/bin/env python3
"""Publish a checked, local-only replay. No solver, network or USD runtime in GEV."""
import argparse
import csv
import hashlib
import json
import math
from collections import Counter
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
from pxr import Usd


def check(ok, message):
    if not ok:
        raise ValueError(message)


def matches(x, y, label):
    check(math.isclose(float(x), float(y), abs_tol=1e-6, rel_tol=1e-8), f'{label}: {x} != {y}')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verified(path, expected):
    check(digest(path) == expected, f'input changed: {path.name}')
    return path


def load(path):
    return json.loads(path.read_text())


def rows(path, count):
    with path.open(newline='') as stream:
        records = list(csv.DictReader(stream))
    check(len(records) == count, f'{path.name}: incomplete run')
    return records


def world(root):
    globe, fit = load(root / 'globe.json'), load(root / 'tong.json')
    verified(root / 'tong-fit.csv', fit['frozen'])
    check(globe['panel'] == fit['panel'] and globe['samples'] == 600, 'panel lineage')
    panel = rows(verified(root / 'tong-panel.csv', fit['panel']), 600)
    lookup = {(r['region'], r['block']): r for r in panel}
    stage = Usd.Stage.Open(str(verified(root / 'energy.usdc', globe['scene'])))
    years = fit['audit']['blocks']
    check(len(globe['regions']) == 40 and list(map(int, years)) == list(range(2004, 2019)), 'scope')
    frames = []
    for t, year in enumerate(years, 1):
        countries = []
        for code, name in globe['regions'].items():
            prim = stage.GetPrimAtPath('/World/Regions/Mix_' + code)

            def value(key):
                return prim.GetAttribute('energy:' + key).Get(t)

            check(value('region') == name and int(value('weatherYear')) == int(year), 'USD time or region')
            row = lookup[name, str(year)]
            local, common = value('localService'), value('commonService')
            matches(local, row['mw_local'], name)
            matches(common, row['mw_common'], name)
            gain = value('gainPP')
            matches(gain, 100 * (local - common), name)
            countries.append(dict(code=code, name=name, lon=value('longitude'), lat=value('latitude'),
                                  gainPP=0 if abs(gain) <= 1e-8 else gain,
                                  localPct=100 * local, commonPct=100 * common,
                                  localSolar=value('localSolarPct'), commonSolar=value('commonSolarPct'),
                                  peakWorse=float(row['peak_gap_local']) > float(row['peak_gap_common']) + 1e-8))
        gains = [c['gainPP'] for c in countries]
        frames.append(dict(label=str(year), countries=countries, meanPP=sum(gains) / len(gains),
                           positive=sum(x > 0 for x in gains), negative=sum(x < 0 for x in gains),
                           tied=gains.count(0)))
    return frames


def nigeria(root, audit_dir):
    audit = load(audit_dir / 'audit.json')

    def source(name):
        return verified(root / name, audit['inputs'][name])

    network, frozen = load(source('network.json')), load(source('frozen.json'))
    result = load(root / 'summary.json')
    archive = load(verified(root / 'archive.json', frozen['artifacts']['archive.json']))
    check(frozen['choice'] == result['choice'] == 'generation+battery', 'unexpected portfolio')
    report = rows(verified(audit_dir / 'hourly.csv', audit['artifacts']['hourly.csv']), 96)
    screens = {(row['arm'], int(row['frame'])): row for row in report}
    grid = {key: network[key] for key in ('bus', 'xy', 'lines', 'from_bus', 'to_bus')}
    n, m = len(grid['bus']), len(grid['lines'])
    check(n == 71 and m == 95 and len(set(grid['bus'])) == n and len(set(grid['lines'])) == m,
          'network identities')
    check(np.shape(grid['xy']) == (n, 2) and all(len(grid[k]) == m and set(grid[k]) <= set(grid['bus'])
                                                for k in ('from_bus', 'to_bus')), 'network endpoints')
    plans = []
    for arm, name in [(frozen['choice'], 'Octave'), ('continuous', 'Nominal LP')]:
        design = frozen['arms'][arm]
        check(len(design) == 3 * n + m, 'capacity layout')
        additions = np.split(np.array(design), [n, 2 * n, 3 * n])
        for vector, expected in zip(additions, result['plans'][arm]['added'], strict=True):
            matches(vector.sum(), expected, 'portfolio additions')
        frames = []
        with np.load(source('trace-' + arm.replace('+', '-') + '.npz'), allow_pickle=False) as tr:
            by_bus = ['pv', 'wind', 'load', 'soc', 'ens', 'charge', 'dis']
            fields = {k: tr[k] for k in [*by_bus, 'flow']}
            for key, series in fields.items():
                check(series.shape == (48, m if key == 'flow' else n) and np.isfinite(series).all(), key)
            limit = tr['limit']
            check(limit.shape == (m,) and (limit > 0).all(), 'DC limits')
            for i, utc in enumerate(tr['utc'].astype('datetime64[h]')):
                row = screens[arm, i + 1]
                check(utc == np.datetime64('2013-03-05T00') + np.timedelta64(i, 'h') and str(utc) == row['model_hour']
                      and row['dc_solved'] == 'True', 'unsolved or misaligned hour')
                demand = fields['load'][i].sum()
                renewables = fields['pv'][i].sum() + fields['wind'][i].sum()
                matches(demand, row['demand_MW'], 'demand')
                matches(renewables, row['wind_plus_solar_MW'], 'renewables')
                frames.append(dict(time=str(utc) + 'Z', demand=float(demand), renewables=float(renewables),
                                   ac=row['ac_screen'], reason=row['ac_reasons'],
                                   peakPct=float(100 * max(abs(fields['flow'][i]) / limit)),
                                   **{key: series[i].round(6).tolist() for key, series in fields.items()}))
        counts = Counter(f['ac'] for f in frames)
        check(len(frames) == 48 and counts == audit['portfolios'][arm]['ac_hours'], 'AC totals')
        plans.append(dict(name=name, frames=frames, counts=counts, limit=limit.tolist(),
                          additions=[v.round(6).tolist() for v in additions]))
    spend = result['plans'][frozen['choice']]['spend']
    mix = '/'.join(f'{100 * cost / sum(spend):.0f}' for cost in spend)
    matched = result['pct_vs']['matched']
    notes = [dict(title='Frozen portfolio', detail=f'MAP-Elites archived {len(archive)} equal-budget designs. '
                  f'The frozen choice spends {mix}% on solar, wind, batteries and lines. Compare it with the original nominal LP.'),
             dict(title='Stress test', detail='Against a separate stress-matched benchmark, Octave operating cost was '
                  f"{matched['native']['operating']:+.2f}% on native demand and {matched['transfer']['operating']:+.2f}% on transfer. No universal winner.")]
    return grid, plans, notes


def redispatch(root, frames):
    audit = load(root / 'audit.json')
    check(audit['decision'] == 'pass' and audit['check']['strict_gate'], 'redispatch audit')
    comparison = audit['comparison']
    clean = comparison['range']['clean']
    records = rows(verified(root / 'Hourly.csv', audit['csv']), len(frames))
    hours = []
    for row, frame in zip(records, frames, strict=True):
        check(row['hour_UTC'] == frame['time'], 'redispatch timestamps')
        matches(row['demand_MWh'], frame['demand'], 'hourly demand')
        hours.append(dict(savedTonnes=float(row['clean_reference_tCO2']) - float(row['candidate_tCO2']),
                          extraLossMWh=float(row['candidate_loss_MWh']) - float(row['reference_loss_MWh'])))
    matches(sum(h['savedTonnes'] for h in hours), clean['saved_tCO2'], 'CO2')
    matches(sum(h['extraLossMWh'] for h in hours), comparison['loss_added_MWh'], 'losses')
    matches(sum(f['demand'] for f in frames), comparison['demand_MWh'], 'served')
    return dict(hours=hours, servedMWh=comparison['demand_MWh'], savedPct=clean['percent'],
                savedTonnes=clean['saved_tCO2'], extraLossMWh=comparison['loss_added_MWh'],
                replays=audit['check']['starts_same'])


def control_checks(engine, grid, plan):
    # Only the selected plan is shared. The redispatch comparator is NOT Nominal LP.
    root = engine / 'redispatch'
    repair = load(engine / 'spill_check/audit.json')
    hashes = {name: sha for sha, name in (l.split() for l in (root / 'SHA256SUMS').read_text().splitlines())}
    inputs = ['inputs/network.npz', 'inputs/plan-selected.npz']
    for name, sha in zip(inputs, repair['stamp']['inputs'][:2], strict=True):
        check(sha == hashes[name], 'repair input mismatch')
        verified(root / name, sha)
    with np.load(root / inputs[0]) as network, np.load(root / inputs[1]) as selected:
        check(network['ids'].tolist() == grid['bus'], 'repair bus order')
        for key in ['pv', 'load', 'flow']:
            np.testing.assert_allclose(selected[key], [f[key] for f in plan['frames']], atol=1e-6)
    records = rows(verified(root / 'per_hour.csv', hashes['per_hour.csv']), 96)
    checks = {int(r['hour']): r for r in records if r['plan'] == 'selected'}
    misses = {r['h']: r for r in repair['repair']}
    total = 0
    for h, frame in enumerate(plan['frames']):
        r = checks[h]
        check((r['ref_pass'] == 'True') == (frame['ac'] == 'passed'), 'AC reference mismatch')
        frame['boundedPass'] = r['status'] == 'pass'
        if frame['boundedPass']:
            check(h not in misses, 'unexpected repair')
            continue
        check(r['status'] == 'infeasible_certified' and misses[h]['utc'] == frame['time'], 'repair hour')
        trial = misses[h]['cases']['targeted']
        cuts = trial['cut_MW']
        check(trial['status'] == 'Solve_Succeeded' and len(cuts) == len(grid['bus']), 'solar repair')
        matches(sum(cuts), trial['spill_MW'], 'targeted cut')
        bus, = [grid['bus'][i] for i, mw in enumerate(cuts) if mw > 0.0001]
        frame['repair'] = dict(bus=bus, cutMW=max(cuts))
        total += sum(cuts)
    matches(total, repair['totals']['targeted']['spill_MWh'], 'total solar repair')
    passed = sum(f['boundedPass'] for f in plan['frames'])
    check(passed == repair['original']['selected']['redispatch_pass'] and
          passed + len(misses) == repair['selected_pass_after'] == 48, 'repair totals')
    return dict(fixed=plan['counts']['passed'], bounded=passed, repaired=repair['selected_pass_after'], cutMWh=total)


def export(twins, engine, destination):
    years = world(twins / 'global')
    grid, plans, notes = nigeria(twins / 'earth', engine / 'integrity')
    control = redispatch(engine / 'branch_losses', plans[0]['frames'])
    control['checks'] = control_checks(engine, grid, plans[0])
    cost = load(engine / 'least_cost/audit.json')
    check(cost['decision'] == 'withhold' and not cost['comparison_released'] and
          not cost['check']['strict_gate'], 'least-cost status changed; review before release')
    tests = control['checks']
    cases = [c for year in years for c in year['countries']]
    common, local = (sum(c[key] for c in cases) / len(cases) for key in ('commonPct', 'localPct'))
    worse = sum(c['peakWorse'] for c in cases)
    evidence = [
        dict(title='Independent tests', detail='Tong weather years compare wind/solar mixes. PyPSA-Earth models Nigeria. OpenUSD checks transfer, not grid feasibility.'),
        notes[0],
        dict(title='Fixed dispatch', detail=f"Mapped DC flows. Fixed AC checks at 0.95 lag with half compensation: Octave passed {tests['fixed']}/48, nominal LP {plans[1]['counts']['passed']}/48. Flagged = limit violation. Unresolved = no convergence, not proven infeasible."),
        dict(title='Octave only', detail=f"Bounded redispatch passed {tests['bounded']}/48. Cutting {tests['cutMWh']:.2f} MWh of additional solar at one bus cleared the rest. In a separate 10% ramp test, gas replacing oil cut direct CO₂ by "
             f"{control['savedTonnes']:,.0f} t vs the cleaner minimum-firm reference, adding {control['extraLossMWh']:.1f} MWh of losses. Same demand."),
        dict(title='Weather holdout', detail=f'1980–2003 fit, 2004–18 test. Fixed MW, 4 h storage, no trade. Mean service {common:.2f}% → {local:.2f}%; peak backup rose in {worse}/{len(cases)} country-years. Tong et al. doi:10.5281/zenodo.5463202.'),
        dict(title='Least-cost comparison withheld', detail='The solver did not meet the strict tolerance. No cost winner or investment recommendation.'),
        notes[1],
        dict(title='Interpretation', detail='Schematic connections and country label points. Neither a build recommendation nor a claim of measured energy or avoided emissions.'),
    ]
    receipts = {path.parent.name + '/' + path.name: digest(path) for path in
                [twins / 'global/globe.json', twins / 'global/tong.json', twins / 'earth/summary.json',
                 engine / 'integrity/audit.json', engine / 'branch_losses/audit.json',
                 engine / 'redispatch/per_hour.csv', engine / 'spill_check/audit.json', engine / 'least_cost/audit.json']}
    pack = dict(version=1, world=years, grid=grid, plans=plans, control=control, evidence=evidence, receipts=receipts)
    content = json.dumps(pack, allow_nan=False, separators=(',', ':'), ensure_ascii=False)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode='w', encoding='utf-8', dir=destination.parent, delete=False) as out:
        out.write(content)
    Path(out.name).replace(destination)
    print(f'{len(cases)} country-years · {common:.3f}% → {local:.3f}% · peak worse: {worse}')
    for plan in plans:
        print(plan['name'], dict(plan['counts']))
    print(f"Control: {control['savedPct']:.3f}% less direct CO2, {control['extraLossMWh']:+.2f} MWh losses")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('twins', 'engine', 'destination'):
        parser.add_argument(arg, type=Path)
    export(**vars(parser.parse_args()))