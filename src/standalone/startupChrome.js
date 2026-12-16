import { startApplicationChrome } from '../app/startupChrome.js';
import { playOpeningIntro } from '../app/openingIntro.js';
import { initKeySetup } from '../keySetup.js';
import { streetLevelFromParams } from '../view/index.js';
import { rendererOf } from '../render/rendererOf.js';
export function startStandaloneChrome(options) {
  // A Street Level link opens its photos at its view, so it plays no
  // opening. Read now: the address is rewritten once the link restores.
  const streetLevel = streetLevelFromParams(
    new URLSearchParams(globalThis.location?.hash.slice(1) ?? ''),
  );
  // A globe that's already on screen hands over by fading the cover once the
  // live renderer presents the restored view. A shared view, an explicit
  // opening, or a browser that couldn't paint the startup globe keeps the
  // usual cinematic opening.
  const simpleHandoff =
    !globalThis.location?.hash &&
    new URLSearchParams(globalThis.location?.search).get('intro') !== '1' &&
    options.loadingScreen.classList.contains('with-startup-globe');
  const renderer = simpleHandoff
    ? rendererOf(options.styleManager.viewer)
    : null;
  const waitForPresentation = renderer
    ? () => renderer.frame.renderOnce({ timeoutMs: 600 }).catch(() => {})
    : null;
  return startApplicationChrome({
    initializeSettings: initKeySetup,
    playOpening: streetLevel || simpleHandoff ? null : playOpeningIntro,
    waitForPresentation,
    // The app is ready when this runs: no artificial extra wait on the cover.
    minimumDelayMs: 0,
    ...options,
  });
}
