'use strict';
/*
 * 流墨背景：WebGL2 上的稳定流体（Jos Stam, "Stable Fluids"）。
 * 只负责好看，不能妨碍使用：画布在最底层且不接收事件，墨色有浓度上限，
 * 窗口失焦、发送中时暂停；系统开启“减弱动态效果”时只画一帧静态画面。
 */
(() => {
  const canvas = document.getElementById('flow');
  const reduceQuery = matchMedia('(prefers-reduced-motion: reduce)');
  // 珊瑚、橘、金盏、翠、湖蓝、矢车菊、鸢尾
  const INKS = ['#f45b69', '#ff9848', '#f6cc4b', '#38c995', '#32c9d9', '#5685f5', '#9a55ef']
    .map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));
  const CONFIG = { sim: 128, dye: 640, dyeFade: 1.0, velocityFade: 0.8, pressureKeep: 0.8, iterations: 18, curl: 14, radius: 0.0024, force: 5200 };

  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false });
  const supported = gl && gl.getExtension('EXT_color_buffer_float');

  const VERTEX = `#version 300 es
    layout(location=0) in vec2 position; uniform vec2 texel; out vec2 uv, left, right, top, bottom;
    void main(){ uv = position * .5 + .5;
      left = uv - vec2(texel.x, 0.); right = uv + vec2(texel.x, 0.);
      top = uv + vec2(0., texel.y); bottom = uv - vec2(0., texel.y);
      gl_Position = vec4(position, 0., 1.); }`;
  const HEADER = `#version 300 es
    precision highp float; precision highp sampler2D;
    in vec2 uv, left, right, top, bottom; out vec4 color;
`;
  const SHADERS = {
    splat: `uniform sampler2D source; uniform vec2 point; uniform vec3 value; uniform float aspect, radius;
      void main(){ vec2 p = uv - point; p.x *= aspect;
        color = vec4(texture(source, uv).xyz + value * exp(-dot(p, p) / radius), 1.); }`,
    advect: `uniform sampler2D velocity, source; uniform vec2 simTexel; uniform float dt, fade;
      void main(){ vec2 from = uv - dt * texture(velocity, uv).xy * simTexel;
        color = texture(source, from) / (1. + fade * dt); }`,
    divergence: `uniform sampler2D velocity;
      void main(){ vec2 c = texture(velocity, uv).xy;
        float l = left.x < 0. ? -c.x : texture(velocity, left).x, r = right.x > 1. ? -c.x : texture(velocity, right).x;
        float t = top.y > 1. ? -c.y : texture(velocity, top).y, b = bottom.y < 0. ? -c.y : texture(velocity, bottom).y;
        color = vec4(.5 * (r - l + t - b), 0., 0., 1.); }`,
    curl: `uniform sampler2D velocity;
      void main(){ color = vec4(.5 * (texture(velocity, right).y - texture(velocity, left).y
        - texture(velocity, top).x + texture(velocity, bottom).x), 0., 0., 1.); }`,
    vorticity: `uniform sampler2D velocity, curlMap; uniform float strength, dt;
      void main(){
        vec2 force = .5 * vec2(abs(texture(curlMap, top).x) - abs(texture(curlMap, bottom).x),
                               abs(texture(curlMap, right).x) - abs(texture(curlMap, left).x));
        force /= length(force) + 1e-4;
        force *= strength * texture(curlMap, uv).x; force.y *= -1.;
        color = vec4(clamp(texture(velocity, uv).xy + force * dt, -1000., 1000.), 0., 1.); }`,
    pressure: `uniform sampler2D pressure, divergenceMap;
      void main(){ color = vec4(.25 * (texture(pressure, left).x + texture(pressure, right).x
        + texture(pressure, top).x + texture(pressure, bottom).x - texture(divergenceMap, uv).x), 0., 0., 1.); }`,
    gradient: `uniform sampler2D pressure, velocity;
      void main(){ vec2 slope = vec2(texture(pressure, right).x - texture(pressure, left).x,
                                     texture(pressure, top).x - texture(pressure, bottom).x);
        color = vec4(texture(velocity, uv).xy - slope, 0., 1.); }`,
    scale: `uniform sampler2D source; uniform float amount;
      void main(){ color = amount * texture(source, uv); }`,
    display: `uniform sampler2D source; uniform float limit;
      float noise(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main(){
        vec3 ink = texture(source, uv).rgb;
        // 把墨的浓度当高度，打一点侧光，得到丝绸一样的质感
        vec3 normal = normalize(vec3(length(texture(source, left).rgb) - length(texture(source, right).rgb),
                                     length(texture(source, bottom).rgb) - length(texture(source, top).rgb), .14));
        float shade = clamp(dot(normal, normalize(vec3(-.4, .55, .75))) + .27, .72, 1.25);
        float shine = pow(max(dot(normal, normalize(vec3(-.4, .55, 1.7))), 0.), 28.) * smoothstep(.04, .4, length(ink));
        float peak = max(ink.r, max(ink.g, ink.b));
        if (peak > 0.) ink *= limit * (1. - exp(-peak / limit)) / peak;   // 浓度上限，保证文字可读
        vec3 result = vec3(1.) - ink * (2. - shade) + shine * .07;
        color = vec4(result + (noise(gl_FragCoord.xy) - .5) / 255., 1.); }`,
  };

  const programs = {};
  let targets = null;
  let enabled = true;
  let busy = false;
  let focused = true;
  let frame = 0;
  let last = 0;
  let elapsed = Math.random() * 100;
  let activeUntil = 0;
  let hue = 0;

  // 白色背景上的墨水是从白色里“吸走”颜色，所以存补色
  const inkValue = (rgb, amount) => rgb.map((v) => (1 - v) * amount);

  function setup() {
    const compile = (type, text) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, VERTEX);
    for (const [name, body] of Object.entries(SHADERS)) {
      const program = gl.createProgram();
      gl.attachShader(program, vertex);
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, HEADER + body));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      const uniforms = {};
      for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
        const info = gl.getActiveUniform(program, i);
        uniforms[info.name] = gl.getUniformLocation(program, info.name);
      }
      programs[name] = { program, uniforms };
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  function createTarget(width, height) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) {
      gl.texParameteri(gl.TEXTURE_2D, key, value);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { texture, buffer, width, height };
  }

  function createPair(width, height) {
    const pair = { read: createTarget(width, height), write: createTarget(width, height) };
    pair.swap = () => { [pair.read, pair.write] = [pair.write, pair.read]; };
    return pair;
  }

  function sizeFor(resolution) {
    const aspect = canvas.width / canvas.height;
    return aspect >= 1 ? [Math.round(resolution * aspect), resolution] : [resolution, Math.round(resolution / aspect)];
  }

  function resize() {
    const ratio = Math.min(devicePixelRatio || 1, 1.25);
    const width = Math.max(2, Math.floor(innerWidth * ratio));
    const height = Math.max(2, Math.floor(innerHeight * ratio));
    if (targets && canvas.width === width && canvas.height === height) return false;
    canvas.width = width;
    canvas.height = height;
    if (targets) {
      for (const item of Object.values(targets)) {
        for (const t of item.read ? [item.read, item.write] : [item]) {
          gl.deleteTexture(t.texture);
          gl.deleteFramebuffer(t.buffer);
        }
      }
    }
    const sim = sizeFor(CONFIG.sim);
    targets = {
      dye: createPair(...sizeFor(CONFIG.dye)), velocity: createPair(...sim), pressure: createPair(...sim),
      divergence: createTarget(...sim), curl: createTarget(...sim),
    };
    return true;
  }

  // 绑定程序、纹理和参数，然后画到 target（null 表示屏幕）
  function draw(name, target, textures, values = {}, texelFrom = target) {
    const { program, uniforms } = programs[name];
    gl.useProgram(program);
    if (uniforms.texel) gl.uniform2f(uniforms.texel, 1 / texelFrom.width, 1 / texelFrom.height);
    Object.entries(textures).forEach(([key, source], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, source.texture);
      gl.uniform1i(uniforms[key], unit);
    });
    for (const [key, value] of Object.entries(values)) {
      if (Array.isArray(value)) gl[`uniform${value.length}f`](uniforms[key], ...value);
      else gl.uniform1f(uniforms[key], value);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.buffer : null);
    gl.viewport(0, 0, target ? target.width : canvas.width, target ? target.height : canvas.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function splat(x, y, dx, dy, ink, size = 1) {
    const aspect = canvas.width / canvas.height;
    const shared = { point: [x, y], aspect, radius: CONFIG.radius * size * Math.max(1, aspect) };
    const { velocity, dye } = targets;
    draw('splat', velocity.write, { source: velocity.read }, { ...shared, value: [dx, dy, 0] });
    velocity.swap();
    draw('splat', dye.write, { source: dye.read }, { ...shared, value: ink });
    dye.swap();
  }

  function step(dt) {
    const { velocity, dye, pressure, divergence, curl } = targets;
    const simTexel = [1 / velocity.read.width, 1 / velocity.read.height];
    draw('curl', curl, { velocity: velocity.read });
    draw('vorticity', velocity.write, { velocity: velocity.read, curlMap: curl }, { strength: CONFIG.curl, dt });
    velocity.swap();
    draw('divergence', divergence, { velocity: velocity.read });
    draw('scale', pressure.write, { source: pressure.read }, { amount: CONFIG.pressureKeep });
    pressure.swap();
    for (let i = 0; i < CONFIG.iterations; i++) {
      draw('pressure', pressure.write, { pressure: pressure.read, divergenceMap: divergence });
      pressure.swap();
    }
    draw('gradient', velocity.write, { pressure: pressure.read, velocity: velocity.read });
    velocity.swap();
    draw('advect', velocity.write, { velocity: velocity.read, source: velocity.read }, { simTexel, dt, fade: CONFIG.velocityFade });
    velocity.swap();
    draw('advect', dye.write, { velocity: velocity.read, source: dye.read }, { simTexel, dt, fade: CONFIG.dyeFade });
    dye.swap();
  }

  function render() {
    draw('display', null, { source: targets.dye.read }, { limit: 0.34 }, targets.dye.read);
  }

  // 三股缓慢游走的墨流：不动鼠标时背景也在流动
  function drift(dt) {
    const at = (t, i) => [0.5 + 0.43 * Math.sin(t * (0.13 + i * 0.05) + i * 2.6), 0.5 + 0.4 * Math.sin(t * (0.19 - i * 0.03) + i * 4.1)];
    elapsed += dt;
    for (let i = 0; i < 3; i++) {
      const [x, y] = at(elapsed, i);
      const [px, py] = at(elapsed - dt, i);
      const color = INKS[Math.floor(elapsed / 9 + i * 2.4) % INKS.length];
      splat(x, y, (x - px) * CONFIG.force * 1.6, (y - py) * CONFIG.force * 1.6, inkValue(color, dt * 0.5), 0.8);
    }
  }

  // 开场先铺几团墨，避免第一眼是空白
  function seed() {
    for (let i = 0; i < 5; i++) {
      const angle = i * 2.4;
      splat(0.5 + 0.42 * Math.cos(i * 1.7), 0.5 + 0.38 * Math.sin(i * 2.9), Math.cos(angle) * 340, Math.sin(angle) * 340,
        inkValue(INKS[(i * 2) % INKS.length], 0.42), 2.4);
    }
    for (let i = 0; i < 70; i++) step(1 / 40);
    render();
  }

  const canRun = () => supported && targets && enabled && !busy && focused && !document.hidden && !reduceQuery.matches;

  function loop(now) {
    frame = 0;
    if (!canRun()) return;
    // 平时 30 帧足够，鼠标在动时提到 60 帧
    if (now - last >= (now < activeUntil ? 15 : 32)) {
      const dt = Math.min((now - last) / 1000, 1 / 30);
      last = now;
      drift(dt);
      step(dt);
      render();
    }
    frame = requestAnimationFrame(loop);
  }

  function wake() {
    if (!frame && canRun()) {
      last = performance.now();
      frame = requestAnimationFrame(loop);
    }
  }

  window.flowBackground = {
    setEnabled(on) {
      if (!supported || on === enabled) return;
      enabled = on;
      canvas.hidden = !on;
      wake();
    },
    setBusy(on) { busy = on; wake(); },
  };

  if (!supported) { canvas.hidden = true; return; }
  try {
    setup();
    resize();
    seed();
  } catch (error) {
    console.warn('流动背景不可用', error);
    canvas.hidden = true;
    return;
  }

  // 控件和浮层上不出墨；卡片上可以划过，但只有点在空白处才绽放
  const CONTROLS = 'button, input, textarea, label, a, .segmented, .tokenfield, .popover, .toolbar, .overlay, .toast, .banner';
  const point = (e) => [e.clientX / innerWidth, 1 - e.clientY / innerHeight];
  let previous = null;
  addEventListener('pointermove', (e) => {
    if (!canRun() || e.buttons || e.target.closest?.(CONTROLS)) { previous = null; return; }
    const [x, y] = point(e);
    if (previous) {
      const dx = x - previous[0];
      const dy = y - previous[1];
      if (Math.abs(dx) + Math.abs(dy) > 0.002) {
        const color = INKS[Math.floor(hue++ / 30) % INKS.length];
        splat(x, y, dx * CONFIG.force, dy * CONFIG.force, inkValue(color, 0.14));
        previous = [x, y];
        activeUntil = performance.now() + 1500;
      }
    } else previous = [x, y];
  }, { passive: true });
  addEventListener('pointerdown', (e) => {
    if (!canRun() || e.button !== 0 || e.target.closest?.(`${CONTROLS}, .card`)) return;
    const [x, y] = point(e);
    for (let i = 0; i < INKS.length; i++) {
      const angle = (i / INKS.length) * Math.PI * 2 + Math.random() * 0.3;
      splat(x, y, Math.cos(angle) * 800, Math.sin(angle) * 800, inkValue(INKS[i], 0.22), 0.7);
    }
    activeUntil = performance.now() + 1500;
  }, { passive: true });
  document.addEventListener('pointerleave', () => { previous = null; });

  let resizeTimer;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (resize()) seed(); wake(); }, 150);
  });
  addEventListener('focus', () => { focused = true; wake(); });
  addEventListener('blur', () => { focused = false; });
  document.addEventListener('visibilitychange', wake);
  reduceQuery.addEventListener('change', wake);
  canvas.addEventListener('webglcontextlost', () => { targets = null; canvas.hidden = true; });
  wake();
})();
