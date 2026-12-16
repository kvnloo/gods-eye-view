import { build } from 'vite';
import vue from '@vitejs/plugin-vue';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { VUE_PLUGIN_OPTIONS } from '../../build/vueOptions.js';

export function wantsSynergy(path) {
  const url = new URL(path || '/', 'http://localhost');
  return (
    ['/', '/index.html'].includes(url.pathname) &&
    url.searchParams.get('synergy') === '1'
  );
}

const entry = 'src/render/cesium/synergy/mount.js';
const script = (src) => '<script type="module" src="/' + src + '"></script>';

// Keep the optional app out of the main module graph (including preloads).
// Static deployments can apply the same internal rewrite as preview.
export function synergyPlugin() {
  let config;
  return {
    name: 'gev-synergy',
    configResolved(value) {
      config = value;
    },
    transformIndexHtml(html, ctx) {
      if (
        config.command === 'serve' &&
        wantsSynergy(ctx.originalUrl ?? ctx.path)
      )
        return html.replace('</body>', script(entry) + '</body>');
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url?.includes('?') && wantsSynergy(req.url))
          req.url = '/synergy.html';
        next();
      });
    },
    async writeBundle(options, bundle) {
      const index = bundle['index.html'];
      if (!index || index.type !== 'asset') return;
      const dir = options.dir;
      const { output } = await build({
        root: config.root,
        configFile: false,
        envFile: false,
        publicDir: false,
        plugins: [vue(VUE_PLUGIN_OPTIONS)],
        define: {
          __VUE_I18N_FULL_INSTALL__: 'false',
          __VUE_I18N_LEGACY_API__: 'false',
        },
        build: {
          outDir: dir,
          emptyOutDir: false,
          target: config.build.target,
          rolldownOptions: {
            input: join(config.root, entry),
            output: {
              entryFileNames: 'synergy/[name]-[hash].js',
              chunkFileNames: 'synergy/[name]-[hash].js',
              assetFileNames: 'synergy/[name]-[hash][extname]',
            },
          },
        },
      });
      const module = output.find((file) => file.isEntry);
      const styles = output
        .filter((file) => file.fileName.endsWith('.css'))
        .map((file) => '<link rel="stylesheet" href="/' + file.fileName + '">')
        .join('');
      await writeFile(
        join(dir, 'synergy.html'),
        String(index.source)
          .replace('</head>', styles + '</head>')
          .replace('</body>', script(module.fileName) + '</body>'),
      );
    },
  };
}
