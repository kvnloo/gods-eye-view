// Public HUM-15 JSON at GEV #357. The integrity check authenticates the
// published bytes. It makes no claim about real conditions on the ground.
export const revision = '1bdfac7fcdf3e72514200867ee2cd8d21313205c';
export const receiptDigest =
  'e8a2bfcd08fdaddaa32a53a912e17bbc79804cf28b6103870a0c0abedfd52fc7';
export const theaters = ['harvey', 'rasuwa', 'darfur'];

export async function digest(bytes) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (v) => v.toString(16).padStart(2, '0'),
  ).join('');
}

// synergy.ai #3 observer-shell contract. Synthetic L0 never adds an observer.
export function evaluateIndependence(shells = []) {
  const observers = new Set(shells.map((value) => String(value).toLowerCase()));
  const field = ['local', 'resident'].filter((name) =>
    observers.has(name),
  ).length;
  const grounded = field + Number(observers.has('agency'));
  const canTriangulate = field > 0 && observers.has('agency');
  const isEchoLoop =
    !grounded && (observers.has('ai') || observers.has('feed'));
  return {
    independentRoots: grounded || Number(isEchoLoop),
    echoClones: isEchoLoop ? 10 : 0,
    canTriangulate,
    isEchoLoop,
    statusCode: canTriangulate
      ? 'triangulated'
      : grounded
        ? 'single-umwelt'
        : 'echo-loop',
    verdict: canTriangulate
      ? 'Agency and field perspectives intersect'
      : grounded
        ? 'Missing cross-layer check'
        : isEchoLoop
          ? 'Algorithmic echoes only'
          : 'No observer',
  };
}

export async function loadDeck(
  read = async (name) => {
    const response = await fetch('/synergy/' + name);
    if (!response.ok) throw new Error('Relief data unavailable');
    return response.arrayBuffer();
  },
) {
  const [evidence, bytes] = await Promise.all(
    ['claim_bundle.v1.json', 'relief_policy_v1.json'].map(read),
  );
  const parse = (data) => JSON.parse(new TextDecoder().decode(data));
  if ((await digest(evidence)) !== receiptDigest)
    throw new Error('Invalid HUM-15 receipt');
  const bundle = parse(evidence);
  const hash = await digest(bytes);
  if (
    !bundle.provenance.artifacts.some(
      (a) => a.sha256 === hash && a.path.endsWith('/relief_policy_v1.json'),
    )
  )
    throw new Error('Invalid HUM-15 policy');
  const policy = parse(bytes);
  return {
    bundle,
    dossiers: theaters.map((id) => {
      const area = policy.theaters[id];
      const route = area.routes.find((r) => r.path?.length >= 2);
      const start = area.depots[route.d],
        end = area.zones[route.z];
      const observers = bundle.independence.per_theater[id].active_shells;
      return {
        id,
        start,
        end,
        km: route.km,
        path: route.path.map(([lat, lon]) => [lon, lat]),
        p95: area.metrics_holdout.C_minimax_regret.p95_unmet_pct,
        observers,
        score: evaluateIndependence(observers),
      };
    }),
  };
}
