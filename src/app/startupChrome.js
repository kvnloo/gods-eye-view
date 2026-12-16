import { initFirstRunExperience } from '../firstRunExperience.js';
import { releaseBootGate } from './bootGate.js';

/**
 * How long the page stays quiet after the cover goes before the optional
 * heavy fetches (the geoid grid and the cities pack, 2.5 MB) may start, so
 * the first frames and the user's first requests own the network.
 */
export const BOOT_GATE_IDLE_GRACE_MS = 1200;

/**
 * Reveal welcome controls only after restoration and the loading transition.
 * `playOpening` plays the opening (src/app/openingIntro.js) on a bare address
 * or a share of only a view.
 */
export function startApplicationChrome({
  loadingScreen,
  styleManager,
  dataManager,
  signal,
  initializeWelcome = initFirstRunExperience,
  initializeSettings,
  playOpening = null,
  waitForPresentation = null,
  // How long the cover stays at least; 0 hides it as soon as the app is ready.
  minimumDelayMs = 1000,
}) {
  let disposed = false;
  let firstRun;
  let opening = null;
  let revealTimer;
  let cancelGateRelease = () => {};
  let resolveDelay;
  const minimumDelay = new Promise((resolve) => {
    resolveDelay = resolve;
  });
  const delayTimer =
    minimumDelayMs > 0 ? setTimeout(resolveDelay, minimumDelayMs) : undefined;
  if (minimumDelayMs <= 0) resolveDelay();
  // A navigation stamped after this (a search, a posted view, a later link)
  // owns the camera: the opening must not take it back.
  const generationAtStart = styleManager._navigationGeneration;
  const revealFirstRun = () => {
    if (disposed || signal.aborted || firstRun) return;
    firstRun = initializeWelcome?.({ styleManager, dataManager });
    clearTimeout(revealTimer);
    loadingScreen.removeEventListener('transitionend', revealFirstRun);
  };
  // Welcome waits for the cover's fade, or for 900 ms where none ends.
  const revealAfterCover = () => {
    if (disposed || signal.aborted) return;
    loadingScreen.addEventListener('transitionend', revealFirstRun, {
      once: true,
    });
    revealTimer = setTimeout(revealFirstRun, 900);
  };
  void Promise.all([styleManager.initialRestorePromise, minimumDelay])
    .catch(() => {
      /* Restoration reports its own outcome through the controls. */
    })
    .then(async ([restored] = []) => {
      if (disposed || signal.aborted) return;
      if (waitForPresentation) {
        await waitForPresentation();
        if (disposed || signal.aborted) return;
      }
      // A bare address, or a share of only a view, opens with the opening
      // unless a newer navigation took the camera, the link was refused,
      // or startup placed the camera directly at a streamed view.
      // Hold the restored address through the flight so a reload or a copied
      // link opens at the destination.
      const shareLink = styleManager.shareLinkManager;
      const generation = Number.isInteger(restored?.navigationToken)
        ? restored.navigationToken
        : generationAtStart;
      const navigatedSince =
        Number.isFinite(generation) &&
        styleManager._navigationGeneration !== generation;
      const wanted =
        !!playOpening &&
        !navigatedSince &&
        !restored?.placedAtBoot &&
        !shareLink?.rejectedShareCode &&
        (!styleManager.hasShareState || sharesOnlyAView(restored));
      if (wanted) shareLink?.holdWrites?.(true, 'opening');
      try {
        opening = wanted
          ? playOpening({ viewer: styleManager.viewer, loadingScreen })
          : null;
      } catch (error) {
        console.error('The opening failed', error);
        opening = null;
      }
      // Optional heavy fetches (the geoid grid and the cities pack) wait
      // until the cover is gone and the page has idled. An opening hides the
      // cover itself, ~1.5 s in, so its grace starts only then.
      cancelGateRelease = opening
        ? releaseBootGateAfterCover(loadingScreen, opening.done)
        : releaseBootGateWhenIdle();
      const release = () => shareLink?.holdWrites?.(false, 'opening');
      if (opening) {
        // The cover fades long before a played-out opening ends; a skip
        // hides it only as the opening ends.
        let coverFaded = false;
        const onCoverFaded = () => {
          coverFaded = true;
        };
        loadingScreen.addEventListener('transitionend', onCoverFaded, {
          once: true,
        });
        void opening.done.then(() => {
          release();
          loadingScreen.removeEventListener('transitionend', onCoverFaded);
          if (coverFaded) revealFirstRun();
          else revealAfterCover();
        });
        return;
      }
      if (wanted) release();
      loadingScreen.classList.add('hidden');
      revealAfterCover();
    });
  const keySetup = Promise.resolve(
    signal.aborted ? null : initializeSettings?.({ signal }),
  );
  // Own the pending initializer too; it must not reveal a dialog after abort.
  void keySetup.catch(() =>
    console.error('Provider settings initialization failed'),
  );
  return async () => {
    disposed = true;
    opening?.cancel();
    clearTimeout(delayTimer);
    clearTimeout(revealTimer);
    resolveDelay();
    cancelGateRelease();
    releaseBootGate();
    loadingScreen.removeEventListener('transitionend', revealFirstRun);
    firstRun?.destroy();
    (await keySetup.catch(() => null))?.destroy();
  };
}

/**
 * Whether a start-up share restore left only a view: the camera landed where
 * the link points and nothing is followed or selected for it.
 */
function sharesOnlyAView(restored) {
  return (
    restored?.status === 'settled' &&
    restored.share?.camera === 'applied' &&
    restored.tracking?.status === 'skipped' &&
    restored.tracking.reason === 'no-shared-target' &&
    !restored.thing
  );
}

/**
 * Start {@link releaseBootGateWhenIdle} once the opening has hidden the cover
 * (seen through its class), or when the opening ends, whichever comes first.
 * Returns a canceller.
 */
function releaseBootGateAfterCover(loadingScreen, done) {
  let cancelled = false;
  let cancelRelease = null;
  let observer = null;
  const start = () => {
    if (cancelled || cancelRelease) return;
    observer?.disconnect();
    cancelRelease = releaseBootGateWhenIdle();
  };
  const Observer = globalThis.MutationObserver;
  if (typeof Observer === 'function' && loadingScreen?.nodeType === 1) {
    observer = new Observer(() => {
      if (loadingScreen.classList.contains('hidden')) start();
    });
    observer.observe(loadingScreen, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
  void Promise.resolve(done).then(start, start);
  return () => {
    cancelled = true;
    observer?.disconnect();
    cancelRelease?.();
  };
}

const GATE_INTERACTION_EVENTS = [
  'pointerdown',
  'keydown',
  'wheel',
  'touchstart',
];

/**
 * Open the boot gate once the cover has been gone for an idle grace, or at
 * once on the user's first explicit interaction (they may be asking for what
 * the gated data serves). Returns a canceller for the pending release.
 */
function releaseBootGateWhenIdle() {
  const target = globalThis.document ?? globalThis;
  let timer;
  let idleHandle;
  let done = false;
  const cleanup = () => {
    clearTimeout(timer);
    if (idleHandle !== undefined) globalThis.cancelIdleCallback?.(idleHandle);
    for (const type of GATE_INTERACTION_EVENTS)
      target.removeEventListener?.(type, open, { capture: true });
  };
  const open = () => {
    if (done) return;
    done = true;
    cleanup();
    releaseBootGate();
  };
  for (const type of GATE_INTERACTION_EVENTS)
    target.addEventListener?.(type, open, { passive: true, capture: true });
  timer = setTimeout(() => {
    if (done) return;
    if (typeof globalThis.requestIdleCallback === 'function')
      idleHandle = globalThis.requestIdleCallback(open, { timeout: 1500 });
    else open();
  }, BOOT_GATE_IDLE_GRACE_MS);
  return () => {
    done = true;
    cleanup();
  };
}
