import { build } from 'vite';
await build({
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    outDir: process.argv[2],
    minify: false,
    sourcemap: false,
    lib: {
      entry: 'octave_work/multilayer/scene.js',
      formats: ['es'],
      fileName: () => 'scene.js',
    },
  },
});
