"""Build local GEV replay packs. No solver, network access or raw inputs in the app."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def read(file, checksum=None):
    if checksum:
        require(digest(file) == checksum, f'Checksum mismatch: {file}')
    return json.loads(file.read_bytes())


def ids(values):
    names = list(map(str, values))
    require(len(set(names)) == len(names) and all(names), 'Missing or duplicate component ID')
    return names


def topology(source, buses, lon, lat, lines, bus0, bus1, nominal) -> dict:
    buses, lines = ids(buses), ids(lines)
    require(buses and lines, 'Empty network')
    lookup = {name: i for i, name in enumerate(buses)}
    nodes = list(zip(buses, lon, lat, strict=True))
    require(all(-180 <= x <= 180 and -90 <= y <= 90 for _, x, y in nodes), 'Expected WGS84')
    edges = [(line, lookup[str(a)], lookup[str(b)], float(rating))
             for line, a, b, rating in zip(lines, bus0, bus1, nominal, strict=True)]
    require(all(rating > 0 for _, _, _, rating in edges), 'Expected positive line ratings')
    return dict(schema=1, source=source, buses=nodes, lines=edges, snapshots=[])


def asset(grid, key, names, buses, carriers):
    ix = {bus[0]: i for i, bus in enumerate(grid['buses'])}
    grid[key] = [(name, ix[str(bus)], str(carrier)) for name, bus, carrier in
                 zip(ids(names), buses, carriers, strict=True)]


def encode(data):
    return json.dumps(data, separators=(',', ':'), allow_nan=False).encode()


def save(out, grid, frames):
    # Content-address each frame. Switch the index only after all frames validate;
    # a running browser cannot join an old topology to a newly exported frame.
    out.mkdir(parents=True, exist_ok=True)
    seen = set()
    for time, cases in frames:
        require(time not in seen and cases, 'Missing cases or duplicate time')
        seen.add(time)
        grid.setdefault('cases', list(cases))
        require(list(cases) == grid['cases'], 'Scenario order changed')
        for values in cases.values():
            for key in ('flowMW', 'limitMW'):
                require(len(values[key]) == len(grid['lines']), f'{key} does not match lines')
            require(min(values['limitMW']) > 0, 'Invalid line limit')
            for key in ('generators', 'loads', 'storage'):
                require(len(values.get(key, [])) == len(grid.get(key, [])), f'Mismatched {key}')
        data = encode(dict(time=time, cases=cases))
        name = hashlib.sha256(data).hexdigest() + '.json'
        (out / name).write_bytes(data)
        grid['snapshots'].append([time, name])
    require(seen, 'No snapshots')
    temp = out / '.index.tmp'
    temp.write_bytes(encode(grid))
    temp.replace(out / 'index.json')
    print(out, len(grid['buses']), 'buses,', len(grid['lines']), 'lines,', len(seen),
          'samples,', grid['cases'])


def seasons(root, out):
    net = root / 'network.json'
    n = read(net)
    require(n['crs'] == 'EPSG:4326', 'Not WGS84')
    grid = topology(n['source'], n['buses'], n['lon'], n['lat'], n['lines'],
                    n['bus0'], n['bus1'], n['s_nom'])
    grid['inputSha256'] = n['sha256']
    size, factor = np.array(n['s_nom']), np.array(n['factor'])
    require(len(n['snapshots']) % 24 == 0, 'Incomplete seasonal window')

    def frames():
        for j in range(len(n['snapshots']) // 24):
            result = read(root / f'result{j:02}.json')
            file = root / f'flows{j:02}.npz'
            require(digest(file) == result['flow_sha256'], f'Wrong archive: {file}')
            times = n['snapshots'][j * 24 + 12:(j + 1) * 24]
            require(times == [f"{result['day']}T{h}:00:00" for h in range(12, 24)], 'Wrong day')
            require([n['lines'][i] for i in result['indices']] == result['lines'], 'Wrong line order')
            with np.load(file, allow_pickle=False) as f:
                require(np.array_equal(size, f['s_nom']) and np.array_equal(factor, f['factor']),
                        'Line ratings do not match network')
                series = {}
                for key in ('base', 'ranked', 'uniform', 'frozen', 'frozen_uniform'):
                    stats = result['tests'][key]
                    added = np.zeros_like(size)
                    if key != 'base':
                        pick = result['frozen_indices' if key.startswith('frozen') else 'indices']
                        added[pick] = 0.1 * size[pick]
                        if 'uniform' in key:
                            added = size * (added.sum() / size.sum())
                    require(stats['status'] == 'optimal' and abs(added.sum() - stats['extra_mva']) < 1e-6,
                            'Invalid dispatch receipt')
                    limit = (size + added) * factor
                    flow = f['full_' + key]  # never mix in the fixed-shortfall sensitivity
                    require(flow.shape == (12, len(size)) and np.max(abs(flow) - limit) < 1e-4,
                            'Invalid line flow')
                    series[key] = (flow, limit.tolist(), added.tolist())
                for h, time in enumerate(times):
                    yield time, {k: dict(flowMW=p[h].tolist(), limitMW=limit, addedMVA=added)
                                 for k, (p, limit, added) in series.items()}

    save(out, grid, frames())


def scigrid(root, out):
    meta = read(root / 'dispatch.json')
    n = read(root / 'topology.json', meta['topology_sha256'])
    grid = topology(meta['fixture'], n['bus'], n['lon'], n['lat'], n['line'],
                    n['bus0'], n['bus1'], n['snom_MVA'])
    grid['inputSha256'] = meta['input_sha256']
    for key, tag in [('generators', 'gen'), ('loads', 'load'), ('storage', 'storage')]:
        asset(grid, key, n[tag], n[tag + '_bus'], n.get(tag + '_carrier', [''] * len(n[tag])))
    series = {}
    for case in ('base', 'thermal'):
        receipt = meta[case]
        file, extra = root / (case + '.npy'), root / (case + '.npz')
        require(receipt['termination'] == 'optimal' and digest(file) == receipt['flow_sha256']
                and digest(extra) == receipt['other_series_sha256'], 'Wrong dispatch or arrays')
        p = np.load(file, allow_pickle=False)
        nominal = np.array(n['snom_MVA'])
        limit = nominal * (1.1 if case == 'thermal' else 1.0)
        require(p.shape == (len(n['snapshot']), len(nominal)) and np.max(abs(p) - limit) < 1e-4,
                'Invalid line flow')
        with np.load(extra, allow_pickle=False) as f:
            series[case] = dict(flow=p, limit=limit.tolist(), added=(limit - nominal).tolist(),
                                generators=f['gen'], loads=f['load'], storage=f['storage'], soc=f['soc'])

    def frames():
        for i, time in enumerate(n['snapshot']):
            yield time, {k: dict(flowMW=v['flow'][i].tolist(), limitMW=v['limit'], addedMVA=v['added'],
                                 generators=v['generators'][i].tolist(), loads=v['loads'][i].tolist(),
                                 storage=v['storage'][i].tolist(), socMWh=v['soc'][i].tolist())
                         for k, v in series.items()}

    save(out, grid, frames())


def network(path, out):
    """Native solved PyPSA NetCDF. Align by ID; never infer dispatch from capacities."""
    import pypsa
    n = pypsa.Network(path)
    require(str(n.crs) == 'EPSG:4326', 'Reproject buses to EPSG:4326 before export')
    lines = n.lines
    rating = lines.s_nom.where(~lines.s_nom_extendable, lines.s_nom_opt)
    grid = topology('PyPSA NetCDF', n.buses.index, n.buses.x, n.buses.y, lines.index,
                    lines.bus0, lines.bus1, rating)
    grid['inputSha256'] = digest(path)
    p = n.lines_t.p0
    require(not p.empty and lines.index.isin(p.columns).all(), 'Missing Line-p0 dispatch')
    factor = n.get_switchable_as_dense('Line', 's_max_pu', n.snapshots).loc[:, lines.index]
    require(n.snapshots.nlevels == 1, 'Select one investment period before export')

    def frames():
        for t in n.snapshots:
            yield str(t), {'base': dict(flowMW=p.loc[t, lines.index].tolist(),
                                        limitMW=(rating * factor.loc[t]).tolist())}

    save(out, grid, frames())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('kind', choices=['eur', 'de', 'custom'])
    parser.add_argument('input', type=Path, help='seasonal directory, SciGRID receipt directory or solved .nc')
    parser.add_argument('--out', type=Path, default=Path('public/pypsa'))
    args = parser.parse_args()
    {'eur': seasons, 'de': scigrid, 'custom': network}[args.kind](args.input, args.out / args.kind)
