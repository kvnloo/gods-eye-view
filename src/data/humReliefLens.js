// HUM-15 Humanitarian Relief Lens (feature flag `?humRelief=1`).
//
// Draws the TPU-verified relief policy (octave_work/tpu, Stage-1) as one
// imported GeoJSON file: depots with their minimax-regret pre-positioned stock,
// demand zones, depot→zone road paths and the hazard elements those paths cross.
// Every feature carries its synergy.ai stratum and epistemic class, so the
// map never shows model output as if it were a field observation.
//
// Provenance is checked before anything is drawn: the policy's SHA-256 must be
// one of the artifacts listed in the claim bundle the run produced.

export const HUM_RELIEF_FLAG = 'humRelief';
export const HUM_RELIEF_BASE = '/hum-relief/';
export const HUM_RELIEF_FILE = 'hum_relief_lens.geojson';
export const HUM_RELIEF_ATTRIBUTION =
  'Roads © OpenStreetMap contributors (ODbL) · Flood zones: FEMA NFHL (public domain) · ' +
  'Relief policy: GEV HUM-15 model output, synthetic outage worlds';

const STRATA = ['L4', 'L3', 'L2', 'L1', 'L0'];

/** True only for an explicit `?humRelief=1`. */
export function humReliefEnabled(search) {
  try {
    return (
      new URLSearchParams(String(search ?? '')).get(HUM_RELIEF_FLAG) === '1'
    );
  } catch {
    return false;
  }
}

function epistemicOf(policy, theater) {
  const graph = theater.graph ?? {};
  const inputs = new Set(['synthetic']);
  for (const s of graph.sources ?? [])
    if (s?.epistemic) inputs.add(s.epistemic);
  return {
    stratum: 'L4',
    epistemic: 'synthetic',
    stage0_tag: 'L0/synthetic',
    field_observation: false,
    inputs: [...inputs].sort(),
    data_class: policy.data_class ?? '',
  };
}

function round(value, places = 2) {
  const f = 10 ** places;
  return Math.round(Number(value) * f) / f;
}

function sum(values) {
  return (values ?? []).reduce((a, b) => a + Number(b || 0), 0);
}

/**
 * The policy as a GeoJSON FeatureCollection ([lon, lat] order). Arm C (minimax
 * regret) is the stock shown; A (greedy nearest) is kept for comparison.
 */
export function reliefLensGeoJson(policy) {
  if (policy?.schema !== 'gev.relief_policy.v1') {
    throw new Error('not a gev.relief_policy.v1 document');
  }
  const features = [];
  for (const [key, th] of Object.entries(policy.theaters ?? {})) {
    const tag = epistemicOf(policy, th);
    const base = { theater: key, theater_label: th.label ?? key, ...tag };
    const c = th.metrics_holdout?.C_minimax_regret ?? {};
    const a = th.metrics_holdout?.A_greedy_nearest ?? {};
    th.depots.forEach((d, i) => {
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [d.lon, d.lat] },
        properties: {
          ...base,
          kind: 'depot',
          name: d.name,
          depot: i,
          capacity_t: round(d.capacity_t),
          prepositioned_t_C: round(sum(d.prepositioned_t?.C)),
          prepositioned_t_A: round(sum(d.prepositioned_t?.A)),
          p95_unmet_pct_C: round(c.p95_unmet_pct),
          p95_unmet_pct_A: round(a.p95_unmet_pct),
        },
      });
    });
    th.zones.forEach((z, j) => {
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [z.lon, z.lat] },
        properties: {
          ...base,
          kind: 'zone',
          name: z.name,
          zone: j,
          base_demand_t: round(sum(z.base_demand_t)),
          fallback_depots: (z.fallback_depots ?? [])
            .map((d) => th.depots[d]?.name)
            .filter(Boolean)
            .join(' → '),
        },
      });
    });
    for (const r of th.routes ?? []) {
      const from = th.depots[r.d];
      const to = th.zones[r.z];
      const path =
        Array.isArray(r.path) && r.path.length >= 2
          ? r.path
          : [
              [from.lat, from.lon],
              [to.lat, to.lon],
            ];
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: path.map(([lat, lon]) => [lon, lat]),
        },
        properties: {
          ...base,
          kind: 'route',
          name: `${from.name} → ${to.name}`,
          km: r.km == null ? null : round(r.km, 1),
          hours: round(r.hours),
          capacity_t: round(r.capacity_t),
          hazards_crossed: (r.hazards ?? []).length,
        },
      });
    }
    for (const h of th.hazards ?? []) {
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [h.lon, h.lat] },
        properties: {
          ...base,
          kind: 'hazard',
          name: h.name,
          p_fail_synthetic: round(h.p_fail, 4),
          cluster: h.cluster,
          element_types: Object.keys(h.element_types ?? {}).join(', '),
        },
      });
    }
  }
  return {
    type: 'FeatureCollection',
    name: 'HUM-15 Relief Lens (L4 model output — not a field observation)',
    attribution: HUM_RELIEF_ATTRIBUTION,
    features,
  };
}

/** Lowercase hex SHA-256 of a string (Web Crypto). */
export async function sha256Hex(text, subtle = globalThis.crypto?.subtle) {
  if (!subtle) throw new Error('Web Crypto unavailable');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Refuses a bundle that would put model output on a lower stratum than L4 or
 * claim a field observation, and a policy whose hash the bundle does not list.
 */
export function checkProvenance(bundle, policySha256) {
  const problems = [];
  if (bundle?.schema !== 'claim_bundle.v1') problems.push('bundle schema');
  if (bundle?.layer !== 'L4') problems.push('bundle layer must be L4');
  if (JSON.stringify(bundle?.strata?.order) !== JSON.stringify(STRATA)) {
    problems.push('strata order must be L4..L0');
  }
  for (const lid of ['L1', 'L0']) {
    if ((bundle?.strata?.layers?.[lid]?.entries ?? []).length) {
      problems.push(
        `${lid} must stay empty (no field / physical-ground input)`,
      );
    }
  }
  if ((bundle?.epistemic_tags?.field_observation ?? []).length) {
    problems.push('field_observation must be empty');
  }
  if (
    (bundle?.claims ?? []).some(
      (c) => c?.epistemic?.field_observation !== false,
    )
  ) {
    problems.push('every claim must be tagged field_observation=false');
  }
  if (bundle?.independence?.result?.canTriangulate) {
    problems.push('model output cannot be triangulated');
  }
  const listed = (bundle?.provenance?.artifacts ?? []).map((x) => x.sha256);
  if (!listed.includes(policySha256))
    problems.push('policy hash not in bundle');
  return { ok: problems.length === 0, problems };
}

/**
 * synergy-tasks (Verified OSS Loop) receipt for a contribution that carries
 * this bundle. Keys match `.github/scripts/common.py` handle_receipt();
 * runtime_evidence binds the artifacts and the epistemic limits.
 */
export function toSynergyTaskReceipt(bundle, submission) {
  const {
    issue,
    baseRevision,
    headRevision,
    changedFiles = [],
    tests,
    policyRevision = null,
    aiAssistance,
  } = submission ?? {};
  if (
    !issue ||
    !baseRevision ||
    !headRevision ||
    !tests?.red ||
    !tests?.green ||
    !aiAssistance
  ) {
    throw new Error(
      'issue, baseRevision, headRevision, tests.red/green and aiAssistance are required',
    );
  }
  const run = bundle?.provenance?.run?.device ?? {};
  const perTheater = bundle?.independence?.per_theater ?? {};
  return {
    issue: Number(issue),
    base_revision: baseRevision,
    head_revision: headRevision,
    changed_files: [...changedFiles],
    policy_revision: policyRevision,
    tests: {
      red: tests.red,
      green: tests.green,
      sabotage: tests.sabotage ?? 'n/a',
    },
    builds: [],
    runtime_evidence: [
      ...(bundle?.provenance?.artifacts ?? []).map(
        (x) => `${x.path} sha256=${x.sha256} bytes=${x.bytes}`,
      ),
      `device=${run.device_kind ?? 'unknown'} x${run.device_count ?? '?'} backend=${run.backend ?? '?'}`,
      ...(bundle?.claims ?? [])
        .filter((c) => c.id === 'hum15.verifier')
        .map((c) => `float64_constraint_violations=${c.value}`),
    ],
    security_checks: [],
    resource_usage: { wall_seconds: 0, tokens: null, api_cost_estimate: null },
    limitations: [
      `claim bundle ${bundle?.id} is synergy ${bundle?.layer} model output; stage0_tag L0/synthetic`,
      'no field observation: strata L1 and L0 are empty',
      ...Object.entries(perTheater).map(
        ([k, v]) =>
          `${k}: ${v.independence?.statusCode} (${(v.active_shells ?? []).join('+')})`,
      ),
    ],
    ai_assistance: aiAssistance,
  };
}

/** The receipt as the fenced YAML block synergy-tasks parses from a PR body. */
export function synergyReceiptBlock(receipt) {
  const y = (v, pad) => {
    if (Array.isArray(v)) {
      return v.length
        ? v.map((x) => `\n${pad}- ${JSON.stringify(x)}`).join('')
        : ' []';
    }
    if (v && typeof v === 'object') {
      return Object.entries(v)
        .map(([k, x]) => `\n${pad}${k}:${y(x, pad + '  ')}`)
        .join('');
    }
    return ` ${JSON.stringify(v)}`;
  };
  const body = Object.entries(receipt)
    .map(([k, v]) => `${k}:${y(v, '  ')}`)
    .join('\n');
  return '```yaml\n# verified-oss-loop receipt\n' + body + '\n```';
}

/**
 * Fetch, verify and import the lens through the TOOLS ▸ Import handle.
 * Returns the import outcome, or `{ refused }` when provenance fails.
 */
export async function mountHumReliefLens(
  geoImport,
  { fetchImpl = globalThis.fetch, base = HUM_RELIEF_BASE, subtle } = {},
) {
  if (!geoImport?.importFiles) return { refused: ['no import handle'] };
  const get = async (name) => {
    const res = await fetchImpl(`${base}${name}`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return res.text();
  };
  const [policyText, bundleText] = await Promise.all([
    get('relief_policy_v1.json'),
    get('claim_bundle.v1.json'),
  ]);
  const verdict = checkProvenance(
    JSON.parse(bundleText),
    await sha256Hex(policyText, subtle),
  );
  if (!verdict.ok) return { refused: verdict.problems };
  const geojson = JSON.stringify(reliefLensGeoJson(JSON.parse(policyText)));
  const file = new File([geojson], HUM_RELIEF_FILE, {
    type: 'application/geo+json',
  });
  return { imported: await geoImport.importFiles([file]) };
}
