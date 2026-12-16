import { createApp, defineAsyncComponent, nextTick } from 'vue';
import { applicationPinia } from '../vueRuntime.js';
import { applicationI18n } from '../i18n.js';
import LayerPanelsView from './LayerPanelsView.vue';
import CommandDockView from './CommandDockView.vue';
import DisplayControlsView from './DisplayControlsView.vue';
import SceneChromeView from './SceneChromeView.vue';
import IntelHudView from './IntelHudView.vue';

/** Each lazy view's loader, by component; see whenApplicationViewsReady. */
const viewLoaders = new Map();

/**
 * A view whose code is a chunk of its own, rendered into its host as soon as
 * the chunk arrives. A failed load is tried again on the next request.
 */
function lazyView(load) {
  let loading = null;
  const loader = () =>
    (loading ||= load().then(
      (module) => module.default,
      (error) => {
        loading = null;
        throw error;
      },
    ));
  const view = defineAsyncComponent(loader);
  viewLoaders.set(view, loader);
  return view;
}

// Welcome, Context, Cockpit, Provider Settings and Stories stay out of the
// page's entry script: they sit behind the loading cover, a dialog or a
// mode, so they render a moment after the eager views.
const WelcomeView = lazyView(() => import('./WelcomeView.vue'));
const ContextView = lazyView(() => import('./ContextView.vue'));
const CockpitView = lazyView(() => import('./CockpitView.vue'));
const ProviderSettingsView = lazyView(
  () => import('./ProviderSettingsView.vue'),
);
const StoriesView = lazyView(() => import('./StoriesView.vue'));

/**
 * Application views by name. A page places each one with a host element,
 * `<div class="gev-view" data-gev-view="NAME"></div>` (`display: contents`),
 * where the view's markup belongs.
 */
export const APPLICATION_VIEWS = Object.freeze({
  'provider-settings': ProviderSettingsView,
  'scene-chrome': SceneChromeView,
  cockpit: CockpitView,
  'display-controls': DisplayControlsView,
  'command-dock': CommandDockView,
  'layer-panels': LayerPanelsView,
  context: ContextView,
  welcome: WelcomeView,
  'intel-hud': IntelHudView,
  stories: StoriesView,
});

const mounted = new WeakMap();

/**
 * Render every application view into its host. Views belong to the page, as
 * their static markup did, so they are unmounted only when a later call omits
 * them; omit views before any control code is wired to them. Call before anything
 * reads or translates the page; repeated calls are harmless.
 * @param {Document} [doc] Page document.
 * @param {{omit?: string[]}} [options] Views this page leaves out; their
 *   hosts are removed, unmounting a view an earlier call rendered.
 */
export function mountApplicationViews(
  doc = globalThis.document,
  { omit = [] } = {},
) {
  for (const name of omit) {
    if (!Object.hasOwn(APPLICATION_VIEWS, name))
      throw new Error(`Unknown application view: ${name}`);
  }
  for (const host of doc?.querySelectorAll?.('[data-gev-view]') ?? []) {
    const name = host.getAttribute('data-gev-view');
    if (omit.includes(name)) {
      mounted.get(host)?.unmount();
      mounted.delete(host);
      host.remove();
      continue;
    }
    if (mounted.has(host)) continue;
    if (!Object.hasOwn(APPLICATION_VIEWS, name))
      throw new Error(`Unknown application view: ${name}`);
    const props =
      name === 'scene-chrome'
        ? {
            externalGlobe: Boolean(
              doc.querySelector('[data-standalone-globe]'),
            ),
          }
        : undefined;
    const app = createApp(APPLICATION_VIEWS[name], props)
      .use(applicationPinia())
      .use(applicationI18n());
    app.mount(host);
    mounted.set(host, app);
  }
}

/**
 * Resolve once every view mounted in `doc` has rendered its markup: the lazy
 * views' chunks have loaded and Vue has drawn them. Control code that reads
 * a lazy view's markup waits for this (createApplication does, before its
 * controls phase).
 * @param {Document} [doc] Page document.
 * @returns {Promise<void>}
 */
export async function whenApplicationViewsReady(doc = globalThis.document) {
  const loads = [];
  for (const host of doc?.querySelectorAll?.('[data-gev-view]') ?? []) {
    if (!mounted.has(host)) continue;
    const load = viewLoaders.get(
      APPLICATION_VIEWS[host.getAttribute('data-gev-view')],
    );
    if (load) loads.push(load());
  }
  if (!loads.length) return;
  await Promise.all(loads);
  // The async wrapper re-renders on the flush after its loader settles.
  await nextTick();
  await nextTick();
}
