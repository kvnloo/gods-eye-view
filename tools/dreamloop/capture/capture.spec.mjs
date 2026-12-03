// node --test tools/dreamloop/capture/capture.spec.mjs
// (named .spec.mjs: `npm test` only runs src/server/downstream, and src/unitTestRunner.test.mjs rejects
// *.test.mjs files outside those roots.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as L from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPLIT = JSON.parse(fs.readFileSync(path.join(HERE, 'split-gevg-L-v1.json'), 'utf8'));
const LOCS = Array.from({ length: 10 }, (_, i) => `L${String(i).padStart(2, '0')}`);
const V1K_CAPTURE = '/Users/kvn/workspace/sandbox/tek/work/gev-factory/views1000/capture.mjs';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const clone = (x) => structuredClone(x);

// ---------- split ----------
test('persisted split is the GEV-G 8 TRAIN + 2 HELD-OUT split on exact L-ids', () => {
  L.validateSplit(SPLIT, LOCS);
  assert.deepEqual(SPLIT.panels.heldout, ['L03', 'L08']);
  assert.deepEqual(SPLIT.panels.train, ['L00', 'L01', 'L02', 'L04', 'L05', 'L06', 'L07', 'L09']);
  assert.equal(L.panelOf(SPLIT, 'L08'), 'heldout');
  assert.equal(L.panelOf(SPLIT, 'L00'), 'train');
  assert.throws(() => L.panelOf(SPLIT, 'L10'));
});

test('split rejects leakage, wrong sizes, unknown and unassigned locations', () => {
  const leak = clone(SPLIT); leak.panels.train[0] = 'L03';
  assert.throws(() => L.validateSplit(leak, LOCS), /leakage/);
  const small = clone(SPLIT); small.panels.train.pop();
  assert.throws(() => L.validateSplit(small, LOCS), /8 TRAIN \+ 2 HELD-OUT/);
  const unk = clone(SPLIT); unk.panels.train[0] = 'L42';
  assert.throws(() => L.validateSplit(unk, LOCS), /unknown/);
  assert.throws(() => L.validateSplit(SPLIT, [...LOCS, 'L10']), /unassigned/);
  assert.throws(() => L.validateSplit({ ...SPLIT, schema: 'x' }, LOCS), /schema/);
});

test('split source: missing or changed source fails, never substitutes', () => {
  const missing = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };
  assert.throws(() => L.verifySplitSource(SPLIT, missing), /split source missing.*refusing/);
  assert.throws(() => L.verifySplitSource(SPLIT, () => Buffer.from('{"heldout_ids":["H3","H8"]}')), /source changed/);
  const other = Buffer.from(`note: ${SPLIT.source.quote.replace('L08', 'L07')}`);
  const s2 = clone(SPLIT); s2.source.sha256 = sha(other); s2.source.quote = SPLIT.source.quote.replace('L08', 'L07');
  assert.throws(() => L.verifySplitSource(s2, () => other), /held-out/);
  const good = Buffer.from(`x ${SPLIT.source.quote} y`);
  const s3 = clone(SPLIT); s3.source.sha256 = sha(good);
  assert.equal(L.verifySplitSource(s3, () => good).ok, true);
});

test('split source on disk still matches the persisted split', { skip: !fs.existsSync(SPLIT.source.path) }, () => {
  assert.equal(L.verifySplitSource(SPLIT).ok, true);
});

test('view ids map to their location; non-views1000 ids are rejected', () => {
  assert.equal(L.locationOfView('L08-S09-V01'), 'L08');
  assert.throws(() => L.locationOfView('H3-V0'));
});

// ---------- target pairing (fixture bulk dir) ----------
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlcap-'));
  const manifest = [];
  const mk = (id, { rgb = `rgb-${id}`, tgt = `tgt-${id}`, curId = id, curSha, srcSha, status = 'pass', inManifest = true, refPass = true } = {}) => {
    const d = path.join(root, id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'target-01.png'), tgt);
    fs.writeFileSync(path.join(d, 'CURRENT.json'), JSON.stringify({ id: curId, current: 'target-01.png', sha256: curSha ?? sha(tgt), round: 'first-pass' }));
    fs.writeFileSync(path.join(d, 'capture.json'), JSON.stringify({ pass: refPass, rgb_sha256: sha(rgb), frame: [1536, 1024] }));
    if (inManifest) manifest.push(JSON.stringify({ id, target_file: path.join(d, 'target-01.png'), target_sha256: sha(tgt), source_sha256: srcSha ?? sha(rgb), status, recipe: 'r4' }));
  };
  return { root, mk, idx: () => L.indexViews1000Manifest(manifest) };
}
const io = { exists: fs.existsSync, readJson: (p) => JSON.parse(fs.readFileSync(p, 'utf8')), sha: L.sha256File };

test('d1b target pairs only with the exact view it was painted from', () => {
  const f = fixture();
  f.mk('L00-S04-V00');
  f.mk('L01-S04-V01', { curId: 'L02-S04-V02' });                 // CURRENT points at another view
  f.mk('L02-S04-V02', { curSha: 'f'.repeat(64) });                 // file bytes differ from CURRENT sha
  f.mk('L03-S04-V03', { srcSha: sha('rgb-L04-S04-V04') });         // painted from a different frame
  f.mk('L04-S04-V04', { inManifest: false });                      // provenance unknown
  f.mk('L05-S04-V05', { status: 'gate_fail' });
  f.mk('L06-S04-V06', { refPass: false });
  const src = { kind: 'd1b', root: f.root }; const idx = f.idx();
  const r = (id) => L.resolveTarget(id, src, io, idx);
  const ok = r('L00-S04-V00');
  assert.equal(ok.ok, true);
  assert.equal(ok.target.view_id, 'L00-S04-V00');
  assert.match(ok.target.version, /^d1b:r4:first-pass:[0-9a-f]{12}$/);
  assert.equal(r('L01-S04-V01').reason, 'target_view_mismatch:L02-S04-V02');
  assert.equal(r('L02-S04-V02').reason, 'target_sha_mismatch');
  assert.equal(r('L03-S04-V03').reason, 'target_painted_from_other_frame');
  assert.equal(r('L04-S04-V04').reason, 'target_not_in_views1000_manifest');
  assert.equal(r('L05-S04-V05').reason, 'target_attempt_status:gate_fail');
  assert.equal(r('L06-S04-V06').reason, 'reference_capture_not_passing');
  assert.equal(r('L07-S04-V07').reason, 'no_target');
});

test('selection keeps only targeted views, assigns panels from the split, drops shared target shas', () => {
  const f = fixture();
  f.mk('L00-S04-V00'); f.mk('L03-S04-V03');
  f.mk('L01-S04-V01', { tgt: 'same' }); f.mk('L02-S04-V02', { tgt: 'same' });
  const views = { views: ['L00-S04-V00', 'L01-S04-V01', 'L02-S04-V02', 'L03-S04-V03', 'L09-S00-V00'].map((id) => ({ id })) };
  const src = { kind: 'd1b', root: f.root }; const idx = f.idx();
  const { selected, skipped } = L.selectViews(views, SPLIT, (id) => L.resolveTarget(id, src, io, idx));
  assert.deepEqual(selected.map((s) => [s.view.id, s.panel]), [['L00-S04-V00', 'train'], ['L03-S04-V03', 'heldout']]);
  const why = Object.fromEntries(skipped.map((s) => [s.view_id, s.reason]));
  assert.equal(why['L09-S00-V00'], 'no_target');
  assert.equal(why['L01-S04-V01'], 'target_sha_shared_across_views');
  assert.equal(why['L02-S04-V02'], 'target_sha_shared_across_views');
});

test('d2 targets use the same view ids and the same pairing rules', () => {
  const f = fixture(); f.mk('L00-S04-V00'); f.mk('L01-S04-V01');
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dlcap-d2-'));
  const put = (id, body, t) => { fs.mkdirSync(path.join(d2, id)); fs.writeFileSync(path.join(d2, id, 't.png'), body);
    fs.writeFileSync(path.join(d2, id, 'TARGET.json'), JSON.stringify({ schema: 'gev-dreamloop/target-1', view_id: id, version: 'g1', file: 't.png', sha256: sha(body), ...t })); };
  put('L00-S04-V00', 'gp0', { source_rgb_sha256: sha('rgb-L00-S04-V00') });
  put('L01-S04-V01', 'gp1', { view_id: 'L00-S04-V00' });
  const src = { kind: 'd2', root: d2, refRoot: f.root };
  const a = L.resolveTarget('L00-S04-V00', src, io, new Map());
  assert.equal(a.ok, true); assert.equal(a.target.view_id, 'L00-S04-V00'); assert.match(a.target.version, /^d2:g1:/);
  assert.equal(L.resolveTarget('L01-S04-V01', src, io, new Map()).reason, 'target_view_mismatch:L00-S04-V00');
  assert.equal(L.resolveTarget('L02-S04-V02', src, io, new Map()).reason, 'no_target');
});

// ---------- capture status ----------
const JOB = { id: 'L00-S04-V00', lat: 37.8555, lon: -122.4885, heading: 0, pitch: -35, agl_m: 1319.8, time: '2026-06-21T22:09:57Z', ground_m: 22.7 };
const CAM = { cam_lat: 37.84, cam_lon: -122.49, cam_h: 1342.77 };
const goodCap = () => ({ ok: true, job: { ...JOB }, tiles: { complete: true }, tiles2: { complete: true }, osm: { idle: true }, nearField: null,
  recheck: { mad: 0 }, size: { width: 1536, height: 1024 }, camera_check: { ...CAM }, theme: { name: 'wintercats' }, theme_errors: [] });
const ctx = { job: JOB, frame: { width: 1536, height: 1024 }, refCap: { ground: { ground: 22.7 }, camera_check: CAM }, refFrame: [1536, 1024], expectTheme: 'wintercats' };

test('complete only when tiles, camera, size and theme all match the reference', () => {
  assert.deepEqual(L.judgeCapture(goodCap(), ctx), { status: 'complete', reason: null });
  const t = goodCap(); t.tiles2.complete = false;
  assert.deepEqual(L.judgeCapture(t, ctx), { status: 'incomplete', reason: 'tiles_incomplete' });
  const u = goodCap(); u.recheck.mad = 3.2;
  assert.equal(L.judgeCapture(u, ctx).status, 'incomplete');
  const c = goodCap(); c.camera_check.cam_h += 0.5;
  assert.equal(L.judgeCapture(c, ctx).reason, 'camera_mismatch');
  const s = goodCap(); s.size = { width: 1280, height: 720 };
  assert.equal(L.judgeCapture(s, ctx).reason, 'size_mismatch');
  const g = goodCap(); g.job.ground_m = 3;
  assert.match(L.judgeCapture(g, ctx).reason, /ground_mismatch/);
  const th = goodCap(); th.theme.name = 'cozy';
  assert.equal(L.judgeCapture(th, ctx).reason, 'theme_mismatch:cozy');
  assert.equal(L.judgeCapture({ ok: false, error: 'boom' }, ctx).status, 'incomplete');
});

test('build id is stable across recaptures and changes with app code, dirty edits or query', () => {
  const a = L.buildIdOf({ theme: 'wintercats', appTree: '1eaa7a8c7abcdef0' });
  assert.equal(a, L.buildIdOf({ theme: 'wintercats', appTree: '1eaa7a8c7abcdef0' }));
  assert.equal(a, 'wintercats@t1eaa7a8c7abc');
  assert.notEqual(a, L.buildIdOf({ theme: 'wintercats', appTree: '2eaa7a8c7abcdef0' }));
  assert.notEqual(a, L.buildIdOf({ theme: 'wintercats', appTree: '1eaa7a8c7abcdef0', dirtySha: 'ab'.repeat(32) }));
  assert.notEqual(a, L.buildIdOf({ theme: 'wintercats', appTree: '1eaa7a8c7abcdef0', query: 'preset|&nearField=1' }));
});

test('manifest check rejects cross-view targets, panel disagreement and duplicate keys', () => {
  const rec = (o) => ({ build_id: 'b', run_id: 'r', view_id: 'L00-S04-V00', location_id: 'L00', panel: 'train', render_mode: 'score',
    target: { view_id: 'L00-S04-V00', sha256: 'a' }, status: 'excluded', reason: 'x', ...o });
  assert.deepEqual(L.checkManifest([rec({})], SPLIT), []);
  assert.match(L.checkManifest([rec({ target: { view_id: 'L01-S04-V01', sha256: 'a' } })], SPLIT)[0], /cross-view/);
  assert.match(L.checkManifest([rec({ panel: 'heldout' })], SPLIT)[0], /panel/);
  assert.match(L.checkManifest([rec({}), rec({})], SPLIT)[0], /duplicate/);
  assert.match(L.checkManifest([rec({}), rec({ view_id: 'L01-S04-V01', location_id: 'L01', target: { view_id: 'L01-S04-V01', sha256: 'a' } })], SPLIT)[0], /also used/);
  assert.match(L.checkManifest([rec({ reason: null })], SPLIT)[0], /without reason/);
});

test('manifest record carries the contract fields from a selection entry', () => {
  const sel = { view_id: 'L03-S00-V00', panel: 'heldout', location_id: 'L03', camera: { lat: 1 }, target: { view_id: 'L03-S00-V00', version: 'd1b:r4:x:y', path: '/t.png', sha256: 'ab' } };
  const r = L.manifestRecord({ build: { build_id: 'b', commit: 'c' }, runId: 'r1', sel, mode: 'clear', capturePath: '/c.png', captureSha: 'cd',
    size: { width: 1536, height: 1024 }, classMask: null, status: 'complete', reason: null });
  for (const k of ['schema', 'build_id', 'commit', 'run_id', 'panel', 'location_id', 'view_id', 'camera', 'width', 'height', 'render_mode', 'target', 'class_mask', 'capture', 'status', 'reason'])
    assert.ok(k in r, k);
  assert.equal(r.schema, 'gev-dreamloop/capture-1');
  assert.equal(r.view_id, 'L03-S00-V00'); assert.equal(r.target.view_id, r.view_id);
  assert.deepEqual(r.target.camera, r.camera);
  assert.deepEqual(L.checkManifest([{ ...r, status: 'excluded', reason: 'x' }], SPLIT), []);
});

// ---------- reuse of the views1000 rig ----------
test('rig.mjs camera + tile-wait block is verbatim views1000/capture.mjs', { skip: !fs.existsSync(V1K_CAPTURE) }, () => {
  const rig = fs.readFileSync(path.join(HERE, 'rig.mjs'), 'utf8');
  const block = rig.split('// BEGIN views1000/capture.mjs (verbatim)\n')[1].split('\n// END views1000/capture.mjs (verbatim)')[0];
  const src = fs.readFileSync(V1K_CAPTURE, 'utf8');
  const chunks = block.split('\n\n').map((c) => c.trim()).filter(Boolean);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(src.includes(c), `drifted from views1000/capture.mjs:\n${c.slice(0, 200)}`);
  for (const fn of ['const settle', 'const setView', 'const loaded', 'async function waitTiles', 'async function osmIdle']) assert.ok(block.includes(fn), fn);
});
