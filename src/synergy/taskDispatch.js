import { revision, receiptDigest } from './synergyDeck.js';

// A local draft. Only synergy-tasks can accept claims and verify PR heads.
export function claimLease(
  issue,
  claimant,
  base,
  now = new Date(),
  hours = 72,
) {
  if (
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    !/^[0-9a-f]{40}$/.test(base) ||
    typeof claimant !== 'string' ||
    !/^[a-z\d][a-z\d-]{0,38}$/i.test(claimant) ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > 168
  )
    throw new Error('Invalid claim');
  return {
    issue,
    claimant,
    harness: 'manual',
    base_revision: base,
    scope: 'Check public evidence for one simulated HUM-15 relief corridor.',
    work_url: 'pending',
    claimed_at: now.toISOString(),
    expires_at: new Date(now.getTime() + hours * 3600000).toISOString(),
  };
}

export function taskBundle(dossier, bundle, claim = null) {
  const { id, end, start, score } = dossier;
  const location = { lat: end.lat, lon: end.lon };
  const binding = {
    theater: id,
    location,
    source_revision: revision,
    source_sha256: receiptDigest,
  };
  return {
    schema: 'gev.synergy-task.v1',
    status: 'draft',
    brief: {
      ...binding,
      // i18n-ignore English task artifact for synergy-tasks.
      title: 'Review simulated relief access to ' + end.name,
      objective:
        'Compare the modeled corridor from ' +
        start.name +
        ' with independent public evidence. Report gaps and uncertainty. No field dispatch.',
      acceptance: [
        'Cite the source revision and destination coordinates',
        'Separate simulated outages from primary observations',
        'Document conflicting or missing evidence',
      ],
      deliverable: claim
        ? 'contributions/' + claim.issue + '/review.md'
        : 'contributions/<issue>/review.md',
    },
    claim,
    receipt: {
      issue: claim?.issue ?? null,
      base_revision: claim?.base_revision ?? null,
      head_revision: null,
      changed_files: [],
      ai_assistance:
        'GEV generated the brief. Complete disclosure before submission.',
      tests: { red: null, green: null },
    },
    'claim_bundle.v1.json': {
      ...bundle,
      selection: { ...binding, independence: score, field_observation: false },
    },
  };
}

export function glassPane({ id, end, p95 }) {
  return {
    schema: 'civ.glass-pane.v0',
    id: 'gev-hum15',
    visible: true,
    // i18n-ignore Published model identifier.
    seal: { glyph: '⬡', label: 'HUM-15' },
    context: {
      id,
      state: 'active',
      evidence: 'unverified',
      gate: 'Simulation only · seek field evidence',
      source:
        'https://github.com/kvnloo/gods-eye-view/blob/' +
        revision +
        '/public/hum-relief/claim_bundle.v1.json',
    },
    metric: {
      key: 'p95_unmet_pct',
      value: Number.isFinite(p95) ? p95.toFixed(2) : '?',
    },
    focus: { lat: end.lat, lon: end.lon },
  };
}
