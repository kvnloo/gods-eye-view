// Dream-loop app capture: split, target pairing, selection, build identity and manifest records.
// Pure functions over plain data + small file helpers. Contract: ../../dreamloop-eval/CONTRACT.md
// (gev-dreamloop/split-1, gev-dreamloop/capture-1). See README.md.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SPLIT_SCHEMA = 'gev-dreamloop/split-1';
export const MANIFEST_SCHEMA = 'gev-dreamloop/capture-1';
export const RENDER_MODES = ['score', 'look', 'clear'];
export const CLASSES = ['water', 'veg', 'building', 'road', 'other'];
// Optics: the techniques a CLEAR render drops (LOOK keeps them). Same rule as apploop's p2-clear arms.
export const OPTICS = ['dof'];
// Camera identity tolerance vs the views1000 reference capture (realized camera after lookAt).
export const CAMERA_TOL = { deg: 1e-7, m: 0.01 };

export const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
export const sha256Text = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Width/height from a PNG header (no decode). */
export function pngSize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(24);
    fs.readSync(fd, b, 0, 24, 0);
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('ascii', 12, 16) !== 'IHDR') throw new Error(`not a PNG: ${file}`);
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } finally { fs.closeSync(fd); }
}

// ---------- split ----------
export const locationOfView = (viewId) => {
  const m = /^(L\d{2})-S\d{2}-V\d{2}$/.exec(viewId);
  if (!m) throw new Error(`not a views1000 view id: ${viewId}`);
  return m[1];
};

/** Validate a split-1 object against the views1000 location list. Throws on any problem. */
export function validateSplit(split, locationIds) {
  if (split?.schema !== SPLIT_SCHEMA) throw new Error(`split schema must be ${SPLIT_SCHEMA}`);
  const { train, heldout } = split.panels ?? {};
  if (!Array.isArray(train) || !Array.isArray(heldout)) throw new Error('split needs panels.train and panels.heldout');
  if (train.length !== 8 || heldout.length !== 2) throw new Error(`split must be 8 TRAIN + 2 HELD-OUT, got ${train.length}+${heldout.length}`);
  const both = train.filter((l) => heldout.includes(l));
  if (both.length) throw new Error(`panel leakage: ${both.join(',')} in both panels`);
  const all = [...train, ...heldout];
  if (new Set(all).size !== all.length) throw new Error('duplicate location in split');
  const known = new Set(locationIds);
  const unknown = all.filter((l) => !known.has(l));
  if (unknown.length) throw new Error(`split names unknown locations: ${unknown.join(',')}`);
  const missing = locationIds.filter((l) => !all.includes(l));
  if (missing.length) throw new Error(`split leaves locations unassigned: ${missing.join(',')}`);
  return split;
}

/**
 * Check the persisted split against its authoritative source. Fails (never substitutes) when the source is
 * missing, has changed since the split was fixed, or no longer states the same held-out L-ids.
 */
export function verifySplitSource(split, readFile = (p) => fs.readFileSync(p)) {
  const src = split.source ?? {};
  let raw;
  try { raw = readFile(src.path); } catch (e) { throw new Error(`split source missing: ${src.path} (${e.code ?? e.message}); refusing to use or invent a split`); }
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  if (sha !== src.sha256) throw new Error(`split source changed: ${src.path} sha256 ${sha} != recorded ${src.sha256}`);
  const text = raw.toString('utf8');
  if (!text.includes(src.quote)) throw new Error('split source no longer contains the recorded held-out statement');
  const stated = [...src.quote.matchAll(/L\d{2}/g)].map((m) => m[0]).sort();
  const held = [...split.panels.heldout].sort();
  if (stated.join() !== held.join()) throw new Error(`held-out ${held} != source ${stated}`);
  return { ok: true, sha256: sha };
}

export function loadSplit(file, views) {
  const split = JSON.parse(fs.readFileSync(file, 'utf8'));
  const locs = views.locations.map((l) => `L${String(l.loc).padStart(2, '0')}`);
  validateSplit(split, locs);
  return split;
}

export function panelOf(split, locationId) {
  if (split.panels.train.includes(locationId)) return 'train';
  if (split.panels.heldout.includes(locationId)) return 'heldout';
  throw new Error(`location ${locationId} not in split`);
}

// ---------- targets ----------
/**
 * Resolve the per-view target for one view from a target source. Returns { ok:true, target } or
 * { ok:false, reason }. Pairing rules (a target is only valid for the exact view it was made from):
 *  d1b (views1000 bulk dir <root>/<view>/): CURRENT.json.id == view; CURRENT file sha256 == CURRENT.sha256;
 *      a views1000 manifest attempt for that file has status pass, id == view, target_sha256 == CURRENT sha,
 *      and source_sha256 == the view's reference capture rgb_sha256 (capture.json, pass:true).
 *  d2 (<root>/<view>/TARGET.json, schema gev-dreamloop/target-1): view_id == view, file sha256 matches,
 *      source_rgb_sha256 (when given) == the reference capture rgb_sha256. Same view ids as d1b.
 * io: { exists(p), readJson(p), sha(p) } (injectable for tests); manifestIndex: Map(`${id}|${basename}` -> attempt).
 */
export function resolveTarget(viewId, source, io, manifestIndex) {
  const dir = path.join(source.root, viewId);
  const refCapture = path.join(source.refRoot ?? source.root, viewId, 'capture.json');
  const ref = io.exists(refCapture) ? io.readJson(refCapture) : null;
  if (source.kind === 'd1b') {
    const curFile = path.join(dir, 'CURRENT.json');
    if (!io.exists(curFile)) return { ok: false, reason: 'no_target' };
    const cur = io.readJson(curFile);
    if (cur.id !== viewId) return { ok: false, reason: `target_view_mismatch:${cur.id}` };
    const file = path.join(dir, cur.current);
    if (!io.exists(file)) return { ok: false, reason: 'target_file_missing' };
    const sha = io.sha(file);
    if (sha !== cur.sha256) return { ok: false, reason: 'target_sha_mismatch' };
    if (!ref?.pass || !ref.rgb_sha256) return { ok: false, reason: 'reference_capture_not_passing' };
    const att = manifestIndex.get(`${viewId}|${cur.current}`);
    if (!att) return { ok: false, reason: 'target_not_in_views1000_manifest' };
    if (att.status !== 'pass') return { ok: false, reason: `target_attempt_status:${att.status}` };
    if (att.target_sha256 !== sha) return { ok: false, reason: 'manifest_target_sha_mismatch' };
    if (att.source_sha256 !== ref.rgb_sha256) return { ok: false, reason: 'target_painted_from_other_frame' };
    return { ok: true, target: { view_id: viewId, kind: 'd1b', version: `d1b:${att.recipe}:${cur.round}:${sha.slice(0, 12)}`,
      path: file, sha256: sha, recipe: att.recipe, round: cur.round, source_rgb_sha256: att.source_sha256 }, ref };
  }
  if (source.kind === 'd2') {
    const tf = path.join(dir, 'TARGET.json');
    if (!io.exists(tf)) return { ok: false, reason: 'no_target' };
    const t = io.readJson(tf);
    if (t.schema !== 'gev-dreamloop/target-1') return { ok: false, reason: 'target_schema' };
    if (t.view_id !== viewId) return { ok: false, reason: `target_view_mismatch:${t.view_id}` };
    const file = path.resolve(dir, t.file);
    if (!io.exists(file)) return { ok: false, reason: 'target_file_missing' };
    const sha = io.sha(file);
    if (sha !== t.sha256) return { ok: false, reason: 'target_sha_mismatch' };
    if (t.source_rgb_sha256 && ref?.rgb_sha256 && t.source_rgb_sha256 !== ref.rgb_sha256) return { ok: false, reason: 'target_painted_from_other_frame' };
    return { ok: true, target: { view_id: viewId, kind: 'd2', version: `d2:${t.version}:${sha.slice(0, 12)}`, path: file, sha256: sha,
      source_rgb_sha256: t.source_rgb_sha256 ?? null }, ref };
  }
  throw new Error(`unknown target kind ${source.kind}`);
}

export function indexViews1000Manifest(lines) {
  const idx = new Map();
  for (const line of lines) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (r.target_file) idx.set(`${r.id}|${path.basename(r.target_file)}`, r);
  }
  return idx;
}

/**
 * Select panel views that have a valid target. Returns { selected:[...], skipped:[{view_id, reason}] }.
 * A target sha that would serve two view ids drops both (cross-view pairing).
 */
export function selectViews(views, split, resolve) {
  const selected = []; const skipped = [];
  for (const v of views.views) {
    const loc = locationOfView(v.id);
    const panel = panelOf(split, loc);
    const r = resolve(v.id);
    if (!r.ok) { skipped.push({ view_id: v.id, location_id: loc, panel, reason: r.reason }); continue; }
    selected.push({ view: v, panel, location_id: loc, target: r.target, ref: r.ref });
  }
  const bySha = new Map();
  for (const s of selected) bySha.set(s.target.sha256, [...(bySha.get(s.target.sha256) ?? []), s.view.id]);
  const dup = new Set([...bySha.values()].filter((ids) => ids.length > 1).flat());
  return {
    selected: selected.filter((s) => !dup.has(s.view.id)),
    skipped: [...skipped, ...[...dup].map((id) => ({ view_id: id, reason: 'target_sha_shared_across_views' }))],
  };
}

// ---------- camera ----------
/** The scorer-facing camera of a views1000 job (identical for candidate and target). */
export const cameraOf = (job, groundM) => ({ lat: job.lat, lon: job.lon, agl_m: job.agl_m, pitch: job.pitch, heading: job.heading,
  time: job.time, ground_m: groundM, range_m: Math.round((job.agl_m / Math.sin(-job.pitch * Math.PI / 180)) * 1000) / 1000 });

export function cameraMatches(realized, reference, tol = CAMERA_TOL) {
  if (!realized || !reference) return false;
  return Math.abs(realized.cam_lat - reference.cam_lat) <= tol.deg && Math.abs(realized.cam_lon - reference.cam_lon) <= tol.deg
    && Math.abs(realized.cam_h - reference.cam_h) <= tol.m;
}

/** views1000 job fields that define the view (must match views.json exactly). */
const JOB_KEYS = ['id', 'lat', 'lon', 'heading', 'pitch', 'agl_m', 'time'];
export const jobMatches = (a, b) => JOB_KEYS.every((k) => a?.[k] === b?.[k]);

// ---------- build identity ----------
const slug = (s) => String(s).replace(/[^A-Za-z0-9._@+-]+/g, '_');
/**
 * build_id = <theme>@t<app tree sha12>[+d<dirty diff sha8>][+q<extra query sha8>]. The app tree is the repo tree
 * minus the dream-loop tooling, so recaptures of an unchanged app share the id even across tooling-only commits.
 */
export function buildIdOf({ theme, appTree, dirtySha, query }) {
  let id = `${theme}@t${appTree.slice(0, 12)}`;
  if (dirtySha) id += `+d${dirtySha.slice(0, 8)}`;
  if (query) id += `+q${sha256Text(query).slice(0, 8)}`;
  return slug(id);
}

// ---------- capture validation -> status ----------
/**
 * Decide status for one capture. incomplete = the frame was not fully loaded/stable; excluded = it is not the
 * same view / size / preset as required. Neither is ever scored.
 */
export function judgeCapture(cap, { job, frame, refCap, refFrame, expectTheme }) {
  const inc = []; const exc = [];
  if (!cap.ok) inc.push(`capture_error:${String(cap.error).slice(0, 80)}`);
  else {
    if (!cap.tiles?.complete || !cap.tiles2?.complete) inc.push('tiles_incomplete');
    if (cap.osm && !cap.osm.idle) inc.push('osm_not_idle');
    if (cap.nearField && !cap.nearField.idle) inc.push('near_field_not_idle');
    if (cap.recheck && !(cap.recheck.mad <= 1.0)) inc.push(`unstable:mad=${cap.recheck.mad}`);
    if (!jobMatches(cap.job, job)) exc.push('job_mismatch');
    if (refCap && cap.job?.ground_m !== refCap.ground?.ground) exc.push('ground_mismatch');
    if (!cameraMatches(cap.camera_check, refCap?.camera_check)) exc.push('camera_mismatch');
    if (cap.size?.width !== frame.width || cap.size?.height !== frame.height) exc.push('size_mismatch');
    if (refFrame && (refFrame[0] !== frame.width || refFrame[1] !== frame.height)) exc.push('reference_size_mismatch');
    if (expectTheme && cap.theme?.name !== expectTheme) exc.push(`theme_mismatch:${cap.theme?.name}`);
    if (cap.theme_errors?.length) exc.push('theme_errors');
  }
  if (exc.length) return { status: 'excluded', reason: [...exc, ...inc].join(';') };
  if (inc.length) return { status: 'incomplete', reason: inc.join(';') };
  return { status: 'complete', reason: null };
}

export function manifestRecord({ build, runId, sel, mode, capturePath, captureSha, size, classMask, status, reason, extra }) {
  return {
    schema: MANIFEST_SCHEMA,
    build_id: build.build_id, commit: build.commit, run_id: runId,
    panel: sel.panel, location_id: sel.location_id, view_id: sel.view_id,
    camera: sel.camera, width: size?.width ?? null, height: size?.height ?? null, render_mode: mode,
    target: { view_id: sel.target.view_id, version: sel.target.version, path: sel.target.path, sha256: sel.target.sha256, camera: sel.camera },
    class_mask: classMask ?? null,
    capture: capturePath ? { path: capturePath, sha256: captureSha } : null,
    status, reason,
    build, ...extra,
  };
}

/** Validate a run's records the way the scorer will (fail fast before handing over). */
export function checkManifest(records, split) {
  const errs = []; const keys = new Set(); const shaView = new Map();
  for (const r of records) {
    const k = `${r.build_id}|${r.run_id}|${r.view_id}|${r.render_mode}`;
    if (keys.has(k)) errs.push(`duplicate ${k}`); keys.add(k);
    if (!RENDER_MODES.includes(r.render_mode)) errs.push(`${k}: render_mode`);
    if (!r.view_id.startsWith(`${r.location_id}-`)) errs.push(`${k}: view/location`);
    if (panelOf(split, r.location_id) !== r.panel) errs.push(`${k}: panel disagrees with split`);
    if (r.target.view_id !== r.view_id) errs.push(`${k}: cross-view target`);
    const prev = shaView.get(r.target.sha256);
    if (prev && prev !== r.view_id) errs.push(`${k}: target sha also used by ${prev}`); shaView.set(r.target.sha256, r.view_id);
    if (r.status === 'complete') {
      if (!r.capture?.path || !fs.existsSync(r.capture.path)) errs.push(`${k}: capture missing`);
      else {
        if (sha256File(r.capture.path) !== r.capture.sha256) errs.push(`${k}: capture sha`);
        const s = pngSize(r.capture.path); if (s.width !== r.width || s.height !== r.height) errs.push(`${k}: size`);
      }
    } else if (!r.reason) errs.push(`${k}: ${r.status} without reason`);
  }
  return errs;
}
