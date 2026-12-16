// The two root tiles of Cesium's packaged public-domain Natural Earth map.
const tiles = [0, 1].map(
  (x) => `/cesium/Assets/Textures/NaturalEarthII/0/${x}/0.jpg`,
);

const vertexSource = `#version 300 es
out vec2 screen;
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  screen = corner * 2.0 - 1.0;
  gl_Position = vec4(screen, 0.0, 1.0);
}`;

// Orthographic inverse projection centred over the North Atlantic.
const fragmentSource = `#version 300 es
precision highp float;
in vec2 screen;
uniform sampler2D earth;
uniform vec2 aspect;
out vec4 color;
void main() {
  vec2 p = screen * aspect;
  float radius = dot(p, p);
  if (radius > 1.0) discard;
  vec3 eye = vec3(p, sqrt(1.0 - radius));
  vec3 east = vec3(0.707107, 0.707107, 0.0);
  vec3 north = vec3(-0.5, 0.5, 0.707107);
  vec3 near = vec3(0.5, -0.5, 0.707107);
  vec3 surface = eye.x * east + eye.y * north + eye.z * near;
  vec2 uv = vec2(
    atan(surface.y, surface.x) / 6.2831853 + 0.5,
    0.5 - asin(clamp(surface.z, -1.0, 1.0)) / 3.1415927
  );
  vec3 land = texture(earth, uv).rgb;
  float light = 0.62 + 0.38 * max(dot(eye, normalize(vec3(-0.6, 0.7, 1.0))), 0.0);
  color = vec4(land * light, 1.0);
}`;

function loadTile(url) {
  const image = new Image();
  image.src = url;
  return image.decode().then(() => image);
}

function compile(gl, kind, source) {
  const shader = gl.createShader(kind);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
}

function draw(canvas, gl, [west, east]) {
  const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return false;
  }

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(
    gl.TEXTURE_2D,
    1,
    gl.RGBA8,
    west.width + east.width,
    west.height,
  );
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, west);
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    west.width,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    east,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.useProgram(program);
  const diameter = Math.min(canvas.width, canvas.height) * 0.87;
  gl.uniform2f(
    gl.getUniformLocation(program, 'aspect'),
    canvas.width / diameter,
    canvas.height / diameter,
  );
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.deleteTexture(texture);
  gl.deleteProgram(program);
  return !gl.isContextLost();
}

/**
 * Paint the keyless, coarse world while the full renderer loads. The loader
 * stays in control until the application can accept input. On browsers that
 * cannot paint this frame the loader keeps its ordinary backdrop.
 */
export function startStartupGlobe(host, cover) {
  let disposed = false;
  const canvas = document.createElement('canvas');
  let gl;
  const release = () => {
    disposed = true;
    canvas.remove();
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    gl = undefined;
  };
  const dismiss = () => {
    release();
    cover.classList.remove('with-startup-globe');
  };
  const ready = Promise.all(tiles.map(loadTile))
    .then((images) => {
      if (disposed || !host.isConnected) return;
      const scale = Math.min(
        1,
        960 / Math.max(host.clientWidth, host.clientHeight, 1),
      );
      canvas.width = Math.max(1, Math.round(host.clientWidth * scale));
      canvas.height = Math.max(1, Math.round(host.clientHeight * scale));
      canvas.setAttribute('aria-hidden', 'true');
      canvas.className = 'startup-globe';
      gl = canvas.getContext('webgl2', {
        alpha: false,
        preserveDrawingBuffer: true,
      });
      if (!gl) return;
      host.prepend(canvas);
      if (draw(canvas, gl, images)) cover.classList.add('with-startup-globe');
      else canvas.remove();
    })
    .catch(dismiss);
  return { ready, release, dismiss };
}
