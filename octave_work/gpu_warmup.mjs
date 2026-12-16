/**
 * Browser GPU warm-up shared by the certification instruments.
 *
 * On a freshly booted Spot L4 the first WebGL page of a new Chromium process can lose
 * its context while the GPU process finishes initialising (shader compile log null,
 * webglcontextlost). That is a start-up artefact of the process, not of the page under
 * test. Calling this once right after `puppeteer.launch` spends that first page on a
 * throwaway canvas (WebGL2 context, shader compile, draw, readback), so every measured
 * page runs against an initialised GPU process. It never touches the measured pages.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function warmUpGpu(browser, { attempts = 4, settleMs = 2500 } = {}) {
  const report = { attempts: 0, ok: false, renderer: null };
  for (let i = 0; i < attempts && !report.ok; i += 1) {
    report.attempts += 1;
    const page = await browser.newPage();
    try {
      const res = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 256;
        let lost = false;
        canvas.addEventListener('webglcontextlost', () => (lost = true));
        const gl = canvas.getContext('webgl2');
        if (!gl) return { ok: false, reason: 'no webgl2' };
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : null;
        const sh = (type, src) => {
          const s = gl.createShader(type);
          gl.shaderSource(s, src);
          gl.compileShader(s);
          return s;
        };
        const prog = gl.createProgram();
        const vs = sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 p;void main(){gl_Position=vec4(p,0.,1.);}');
        const fs = sh(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;out vec4 c;void main(){c=vec4(.2,.4,.6,1.);}');
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        const linked = gl.getProgramParameter(prog, gl.LINK_STATUS);
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.useProgram(prog);
        const loc = gl.getAttribLocation(prog, 'p');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const px = new Uint8Array(4);
        gl.readPixels(128, 128, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        await new Promise((r) => setTimeout(r, 500));
        return { ok: linked && !lost && !gl.isContextLost() && px[3] === 255, renderer, linked, lost };
      });
      report.ok = !!res.ok;
      report.renderer = res.renderer ?? report.renderer;
    } catch (e) {
      report.error = String(e?.message ?? e);
    } finally {
      await page.close().catch(() => {});
    }
    await sleep(settleMs);
  }
  return report;
}
