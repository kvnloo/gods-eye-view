#!/usr/bin/env node
// Dream-loop app capture CLI. See README.md for the commands and the manifest contract.
//   node cli.mjs verify-split
//   node cli.mjs select  [--targets d1b:/Volumes/storage/gev-views] [--out <selection.json>]
//   node cli.mjs capture --selection <selection.json> --theme wintercats [--theme-param preset|theme] [--query '&x=1']
//                        [--modes score[,look,clear]] [--ids L00-S04-V00,..] [--per-panel N] [--run-id ID]
//                        [--out-root DIR] [--base http://127.0.0.1:8801] [--class-masks DIR] [--batch 10]
//   node cli.mjs finalize <run dir>      (rebuild a run's manifest from caps.jsonl)
//   node cli.mjs check   <manifest.jsonl>
//   node cli.mjs merge   <out.jsonl> <in.jsonl>...
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const FACTORY = '/Users/kvn/workspace/sandbox/tek/work/gev-factory';
const DEFAULTS = {
  split: path.join(HERE, 'split-gevg-L-v1.json'),
  views: `${FACTORY}/views1000/views.json`,
  v1kManifest: `${FACTORY}/views1000/manifest.jsonl`,
  targets: 'd1b:/Volumes/storage/gev-views',
  refRoot: '/Volumes/storage/gev-views',
  outRoot: `${FACTORY}/appcapture`,
  base: 'http://127.0.0.1:8801',
  exe: '/Users/kvn/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
};

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i > 0 ? argv[i + 1] : d; };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const io = { exists: (p) => fs.existsSync(p), readJson, sha: L.sha256File };
const die = (m) => { console.error(`error: ${m}`); process.exit(2); };

function loadAll() {
  const views = readJson(opt('views', DEFAULTS.views));
  const split = L.loadSplit(opt('split', DEFAULTS.split), views);
  return { views, split };
}

function parseTargets(spec) {
  const [kind, root] = spec.split(/:(.*)/s);
  if (!['d1b', 'd2'].includes(kind) || !root) die(`--targets must be d1b:<dir> or d2:<dir>, got ${spec}`);
  return { kind, root, refRoot: opt('ref-root', DEFAULTS.refRoot) };
}

function cmdVerifySplit() {
  const { split } = loadAll();
  const r = L.verifySplitSource(split);
  console.log(JSON.stringify({ ok: true, version: split.version, panels: split.panels, source_sha256: r.sha256 }));
}

function cmdSelect() {
  const { views, split } = loadAll();
  L.verifySplitSource(split);
  const source = parseTargets(opt('targets', DEFAULTS.targets));
  const idx = L.indexViews1000Manifest(fs.readFileSync(opt('views1000-manifest', DEFAULTS.v1kManifest), 'utf8').split('\n'));
  const { selected, skipped } = L.selectViews(views, split, (id) => L.resolveTarget(id, source, io, idx));
  const out = {
    schema: 'gev-dreamloop/selection-1', time: new Date().toISOString(), split: { version: split.version, sha256: L.sha256File(opt('split', DEFAULTS.split)) },
    views_json: { path: opt('views', DEFAULTS.views), sha256: L.sha256File(opt('views', DEFAULTS.views)), version: views.version },
    frame: views.frame, targets: source,
    counts: { selected: selected.length, train: selected.filter((s) => s.panel === 'train').length, heldout: selected.filter((s) => s.panel === 'heldout').length,
      skipped: skipped.length, by_reason: skipped.reduce((a, s) => ({ ...a, [s.reason]: (a[s.reason] ?? 0) + 1 }), {}) },
    views: selected.map((s) => {
      const refCap = readJson(path.join(source.refRoot, s.view.id, 'cap.json'));
      return { view_id: s.view.id, panel: s.panel, location_id: s.location_id, job: s.view,
        ref: { ground_m: refCap.ground?.ground, camera_check: refCap.camera_check, frame: s.ref.frame, rgb_sha256: s.ref.rgb_sha256,
          cap_job_matches: L.jobMatches(refCap.job, s.view) },
        camera: L.cameraOf(s.view, refCap.ground?.ground), target: s.target };
    }).filter((v) => {
      if (v.ref.cap_job_matches) return true;
      skipped.push({ view_id: v.view_id, reason: 'reference_job_differs_from_views_json' }); return false;
    }),
    skipped,
  };
  const file = opt('out', path.join(opt('out-root', DEFAULTS.outRoot), 'selections', `selection-${source.kind}-${out.time.replace(/[:.]/g, '')}.json`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ file, ...out.counts }));
}

function git(...a) { return execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8', maxBuffer: 256 << 20 }).trim(); }
// What the dev server renders: every tracked file except the dream-loop tooling itself, so a tooling-only commit
// (capture or scorer) keeps the build id. Uncommitted edits to app files count through dirty_sha256.
const APP = ['--', '.', ':(exclude)tools/dreamloop', ':(exclude)tools/dreamloop-eval'];
const TOOLING = /\ttools\/dreamloop(-eval)?\//;
const appTreeOf = (commit) => L.sha256Text(git('ls-tree', '-r', '--full-tree', commit).split('\n').filter((l) => !TOOLING.test(l)).join('\n'));
function buildState() {
  const commit = git('rev-parse', 'HEAD');
  const dirty = git('status', '--porcelain', '--untracked-files=no', ...APP);
  const dirtySha = dirty ? L.sha256Text(git('diff', 'HEAD', ...APP)) : null;
  return { commit, app_tree_sha256: appTreeOf(commit), dirty: !!dirty, dirtySha };
}

function serverCwd(base) {
  const port = new URL(base).port;
  if (port === '8797') die('port 8797 belongs to the views1000 capture rig; use the app on 8801');
  try {
    const pid = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).trim().split('\n')[0];
    const out = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
    return { pid: Number(pid), cwd: out.split('\n').find((l) => l.startsWith('n'))?.slice(1) };
  } catch { return null; }
}

function cmdCapture() {
  const { split } = loadAll();
  L.verifySplitSource(split);
  const sel = readJson(opt('selection') ?? die('--selection required'));
  const theme = opt('theme') ?? die('--theme required (the preset/theme the build is judged with)');
  const themeParam = opt('theme-param', 'preset');
  const query = opt('query', '');
  const modes = opt('modes', 'score').split(',');
  if (modes.some((m) => !L.RENDER_MODES.includes(m))) die(`modes must be in ${L.RENDER_MODES}`);
  const base = opt('base', DEFAULTS.base);
  const srv = serverCwd(base);
  if (!srv || fs.realpathSync(srv.cwd) !== fs.realpathSync(REPO)) die(`server on ${base} is not this worktree (${JSON.stringify(srv)}); build identity unknown`);
  const b0 = buildState();
  const build = { build_id: L.buildIdOf({ theme, appTree: b0.app_tree_sha256, dirtySha: b0.dirtySha, query: `${themeParam}|${query}` === 'preset|' ? '' : `${themeParam}|${query}` }),
    commit: b0.commit, app_tree_sha256: b0.app_tree_sha256, dirty: b0.dirty, dirty_sha256: b0.dirtySha, theme, theme_param: themeParam, query, base, server: srv };
  const runId = opt('run-id', `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}-${process.pid}`);
  const outRoot = opt('out-root', DEFAULTS.outRoot);
  const runDir = path.join(outRoot, 'builds', build.build_id, runId);
  if (fs.existsSync(runDir)) die(`run dir exists: ${runDir}`);
  fs.mkdirSync(runDir, { recursive: true });

  let vs = sel.views;
  const ids = opt('ids'); if (ids) { const want = ids.split(','); vs = vs.filter((v) => want.includes(v.view_id)); }
  const per = opt('per-panel'); if (per) vs = ['train', 'heldout'].flatMap((p) => vs.filter((v) => v.panel === p).slice(0, Number(per)));
  if (!vs.length) die('no views selected');
  const masks = opt('class-masks');
  const frame = { width: sel.frame.width, height: sel.frame.height };

  const batch = Number(opt('batch', 10));
  for (let i = 0; i < vs.length; i += batch) {
    const part = vs.slice(i, i + batch);
    const bf = path.join(runDir, `batch-${i}.json`);
    fs.writeFileSync(bf, JSON.stringify({ theme, themeParam, query, w: frame.width, h: frame.height, optics: L.OPTICS, modes,
      views: part.map((v) => ({ job: v.job, ground_m: v.ref.ground_m, out: Object.fromEntries(modes.map((m) => [m, path.join(runDir, m, `${v.view_id}.png`)])) })) }));
    const p = spawnSync('node', [path.join(HERE, 'rig.mjs'), base, opt('exe', DEFAULTS.exe), bf], { cwd: REPO, encoding: 'utf8', timeout: (300 + 240 * part.length * modes.length) * 1000, maxBuffer: 64 << 20 });
    fs.appendFileSync(path.join(runDir, 'rig.log'), `${p.stderr ?? ''}${p.error ? String(p.error) : ''}`);
    for (const line of (p.stdout ?? '').split('\n')) if (line.startsWith('{')) fs.appendFileSync(path.join(runDir, 'caps.jsonl'), `${line}\n`);
    console.error(JSON.stringify({ batch: i, views: part.length, exit: p.status }));
  }
  const b1 = buildState();
  fs.writeFileSync(path.join(runDir, 'run-input.json'), JSON.stringify({ selection: opt('selection'), view_ids: vs.map((v) => v.view_id), modes, theme, themeParam, query,
    masks: masks ?? null, build, build_end: b1, run_id: runId, out_root: outRoot, argv }, null, 1));
  finalizeRun(runDir);
}

function cmdFinalize() { finalizeRun(argv[1] ?? die('run dir required')); }

/** Build (or rebuild) a run's manifest from its rig output (caps.jsonl) and run-input.json. */
function finalizeRun(runDir) {
  const { split } = loadAll();
  const inp = readJson(path.join(runDir, 'run-input.json'));
  const { modes, theme, themeParam, masks, build, build_end: b1, run_id: runId, out_root: outRoot } = inp;
  const sel = readJson(inp.selection);
  const vs = inp.view_ids.map((id) => sel.views.find((v) => v.view_id === id));
  const frame = { width: sel.frame.width, height: sel.frame.height };
  const caps = new Map();
  const cf = path.join(runDir, 'caps.jsonl');
  if (fs.existsSync(cf)) for (const line of fs.readFileSync(cf, 'utf8').split('\n')) if (line.startsWith('{')) { const r = JSON.parse(line); caps.set(r.id, r); }
  // re-derive identity from the recorded commits (also upgrades runs recorded before app-tree ids)
  const treeStart = build.app_tree_sha256 ?? appTreeOf(build.commit);
  const treeEnd = b1.app_tree_sha256 ?? appTreeOf(b1.commit);
  Object.assign(build, { app_tree_sha256: treeStart, build_id: L.buildIdOf({ theme, appTree: treeStart, dirtySha: build.dirty_sha256,
    query: `${themeParam}|${inp.query}` === 'preset|' ? '' : `${themeParam}|${inp.query}` }) });
  const changed = treeEnd !== treeStart || (b1.dirtySha ?? null) !== (build.dirty_sha256 ?? null);

  const records = [];
  for (const v of vs) {
    const cap = caps.get(v.view_id) ?? { ok: false, error: 'no_output_from_rig', modes: {} };
    let classMask = null;
    if (masks) {
      const mf = path.join(masks, `${v.view_id}.classes.png`); const mj = `${mf}.json`;
      if (fs.existsSync(mf) && fs.existsSync(mj)) {
        const meta = readJson(mj);
        if (meta.view_id === v.view_id && meta.reference_rgb_sha256 === v.ref.rgb_sha256 && meta.sha256 === L.sha256File(mf))
          classMask = { view_id: v.view_id, path: mf, sha256: meta.sha256, classes: L.CLASSES };
      }
    }
    for (const mode of modes) {
      const m = cap.modes?.[mode] ?? {};
      const flat = { ok: cap.ok && !!m.file, error: cap.error ?? (m.file ? null : 'mode_not_rendered'), job: cap.job ? { ...cap.job } : null,
        tiles: cap.tiles, tiles2: m.tiles ?? cap.tiles2, osm: m.osm, nearField: m.nearField, recheck: m.recheck, size: m.size,
        camera_check: m.camera_now, theme: cap.theme, theme_errors: m.theme_errors };
      if (flat.job) { flat.job.ground_m = cap.job.ground_m; }
      const job = { ...v.job, ground_m: v.ref.ground_m };
      let { status, reason } = L.judgeCapture(flat, { job, frame, refCap: { ground: { ground: v.ref.ground_m }, camera_check: v.ref.camera_check }, refFrame: v.ref.frame,
        expectTheme: themeParam === 'preset' ? theme : null });
      if (flat.job && !L.jobMatches(flat.job, v.job)) { status = 'excluded'; reason = 'job_mismatch'; }
      if (changed) { status = 'excluded'; reason = `build_changed_during_run${reason ? `;${reason}` : ''}`; }
      const file = m.file && fs.existsSync(m.file) ? m.file : null;
      if (!file && status === 'complete') { status = 'incomplete'; reason = 'capture_file_missing'; }
      records.push(L.manifestRecord({ build: { ...build, preset_sha256: cap.theme?.preset_sha256 ?? null, preset_name: cap.theme?.name ?? null },
        runId, sel: v, mode, capturePath: file, captureSha: file ? L.sha256File(file) : null, size: file ? L.pngSize(file) : null,
        classMask, status, reason,
        extra: { target_kind: v.target.kind, provenance: { rig: 'tools/dreamloop/capture/rig.mjs (views1000/capture.mjs camera+wait)', split_version: split.version,
          selection: inp.selection, ref_rgb_sha256: v.ref.rgb_sha256, camera_realized: m.camera_now ?? null, camera_reference: v.ref.camera_check,
          tiles: flat.tiles2 ?? null, recheck: m.recheck ?? null, optics_dropped: mode === 'clear' ? L.OPTICS : [], technique_order: m.order ?? null,
          page_errors: cap.page_errors ?? [], ms: cap.ms } } }));
    }
  }
  const errs = L.checkManifest(records, split);
  const mf = path.join(outRoot, 'manifests', `${build.build_id}__${runId}.jsonl`);
  fs.mkdirSync(path.dirname(mf), { recursive: true });
  fs.writeFileSync(mf, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const summary = { manifest: mf, build_id: build.build_id, run_id: runId, records: records.length,
    status: records.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {}), build_changed: changed, check_errors: errs };
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ ...summary, build, build_end: b1, argv: inp.argv }, null, 1));
  console.log(JSON.stringify(summary));
  if (errs.length) process.exit(3);
}

function readJsonl(f) { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }

function cmdCheck() {
  const { split } = loadAll();
  const recs = readJsonl(argv[1] ?? die('manifest path required'));
  const errs = L.checkManifest(recs, split);
  console.log(JSON.stringify({ records: recs.length, errors: errs }));
  if (errs.length) process.exit(3);
}

function cmdMerge() {
  const { split } = loadAll();
  const [out, ...ins] = argv.slice(1);
  const recs = ins.flatMap(readJsonl);
  const errs = L.checkManifest(recs, split);
  if (errs.length) { console.log(JSON.stringify({ errors: errs })); process.exit(3); }
  fs.writeFileSync(out, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(JSON.stringify({ out, records: recs.length }));
}

({ 'verify-split': cmdVerifySplit, select: cmdSelect, capture: cmdCapture, finalize: cmdFinalize, check: cmdCheck, merge: cmdMerge }[cmd] ?? (() => die(`unknown command ${cmd}`)))();
