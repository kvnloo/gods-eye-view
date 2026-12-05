import { createAssetDirectorySource } from '../director/packs/source.js';
import { createApplicationTools } from '../app/tools.js';
import { startStandaloneChrome } from './startupChrome.js';
import { loadToolCatalog } from './toolCatalog.js';
export function createStandaloneTools(options) {
  const tools = createApplicationTools({
    startChrome: startStandaloneChrome,
    sceneDataPacks: {
      sources: {
        assets: createAssetDirectorySource({
          // A panel names the app's address; see src/tools/globePanel.js.
          baseUrl: new URL(
            '/scene-assets/',
            globalThis.GEV_APP_BASE_URL ?? document.baseURI,
          ).href,
        }),
      },
    },
    ...options,
    voice: {
      supportedProviders: ['openai', 'gemini'],
      panel: true,
      toolCatalog: loadToolCatalog,
      ...options?.voice,
    },
  });
  mountHumanHistoryWhenAsked(options);
  return tools;
}

/**
 * `?history=1` opens the human history atlas. It loads on demand so the
 * default bundle does not carry it; an embedded globe never gets it.
 */
function mountHumanHistoryWhenAsked({ scene, defer }) {
  const params = new URLSearchParams(globalThis.location?.search ?? '');
  if (params.get('history') !== '1' || params.get('embed') === '1') return;
  let dispose = null;
  let ended = false;
  defer(() => {
    ended = true;
    dispose?.();
  });
  import('../humanHistory/layer.js')
    .then(({ mountHumanHistoryAtlas }) => {
      if (!ended) dispose = mountHumanHistoryAtlas({ viewer: scene.viewer });
    })
    .catch((error) => console.error('Human history atlas failed:', error));
}
