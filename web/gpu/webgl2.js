// WebGL2 side of the renderpearl browser backend (Java: mcport.gpu.webgpu.*), for browsers without WebGPU:
// Safari on macOS 15 and older (every Intel Mac that cannot run macOS 26), iOS 18 and older, and GPUs
// Safari will not expose to WebGPU. It implements the same __mcGPU interface as gpu/webgpu.js, so the Java
// backend and everything above it are unchanged.
//
// Conventions:
//  * WebGL is GL: render targets already have GL's memory layout (row 0 = bottom), so unlike the WebGPU path
//    nothing is flipped; scissor rectangles, gl_FragCoord and readbacks agree with the Java side as they are.
//  * renderpearl uses zero-to-one depth. With EXT_clip_control the clip space is switched to it; otherwise
//    every vertex shader maps z to GL's -1..1 range (z' = 2z - w), which lands on the same window depth.
//  * Shaders are the GLSL sources Java compiled (kept by web/native/shaders.js per SPIR-V module), rewritten
//    to GLSL ES 3.00. Uniform i of a pipeline is uniform-buffer binding i / texture unit i.
//  * Buffers bound as index buffers get their own ELEMENT_ARRAY_BUFFER (WebGL forbids using one buffer for
//    both) and a CPU copy in the native heap; transient chunks are streamed into a shared index buffer.
'use strict';
(function () {
  const H = () => globalThis.__mcHeap;
  // gl.getError() waits for the GPU to finish everything queued: only when asked for (?gldebug=1)
  const GL_DEBUG = /[?&]gldebug=1/.test((globalThis.location && location.search) || '');
  const W = {
    backend: 'webgl2', api: null, ready: false, error: '',
    gl: null, canvas: null, ext: {},
    obj: [null], free: [], nextSerial: 0,
    frame: 0, terrainDraws: 0, terrainDrawsCur: 0,
    presentMs: 0, presentAvg: 0, intervalMs: 0, intervalAvg: 0, gpuAvg: 0, lastPresentAt: 0,
    errors: [], pendingReadbacks: [], readbacks: [],
    transient: [], pipelines: new Set(),
    shaders: false, shadersSupported: false,
    adapterName: '', vendor: '', isFallback: false, lost: null,
    stats: { draws: 0, passes: 0, submits: 0, pipelines: 0, programs: 0, programErrors: 0,
      liveBuffers: 0, liveTextures: 0, liveViews: 0, liveSamplers: 0, livePipelines: 0,
      transientBytes: 0, transientChunks: 0, bufferWrites: 0, bufferWriteBytes: 0, textureWrites: 0,
      textureWriteBytes: 0, textureCopies: 0, readbacks: 0, indexStreamBytes: 0, attribSets: 0,
      shaderMs: 0, pipelineMs: 0, cpuCopies: 0, syncReads: 0, segments: 0, segmentBytes: 0, repaired: 0,
      levelChanges: 0, fboBinds: 0, gpuCopies: 0, blits: 0, texUploads: 0, attribSkips: 0 },
  };
  globalThis.__mcWebGL2 = W;
  // last operations, printed when the context is lost (which call killed the GPU process)
  const TRACE = [];
  function trace(t) { TRACE.push(t); if (TRACE.length > 40) TRACE.shift(); }
  W.trace = TRACE;

  // ------------------------------------------------------------------ handles
  function countLive(kind, d) {
    const s = W.stats;
    if (kind === 'buffer') s.liveBuffers += d; else if (kind === 'texture') s.liveTextures += d;
    else if (kind === 'view') s.liveViews += d; else if (kind === 'sampler') s.liveSamplers += d;
    else if (kind === 'pipeline') s.livePipelines += d;
  }
  function put(o) {
    o.serial = ++W.nextSerial;
    countLive(o.kind, 1);
    if (W.free.length) { const i = W.free.pop(); W.obj[i] = o; return i; }
    W.obj.push(o);
    return W.obj.length - 1;
  }
  function release(i) {
    if (i > 0 && W.obj[i]) { countLive(W.obj[i].kind, -1); W.obj[i] = null; W.free.push(i); }
  }

  // ------------------------------------------------------------------ heap staging
  // WebGL rejects views of a resizable ArrayBuffer (the native heap grows on demand), so heap bytes go
  // through one reused fixed buffer. With a fixed heap the bytes are passed directly.
  const STAGE_KEEP = 4 << 20;
  let stage = new Uint8Array(1 << 20);
  function heapBytes(addr, n) {
    const h = H();
    if (!h.resizable) return new Uint8Array(h.buffer, addr, n);
    // An atlas or a full terrain block is copied for its one upload; a buffer of that size stayed for good (32 MB).
    if (n > STAGE_KEEP) return h.u8.slice(addr, addr + n);
    if (stage.length < n) {
      let cap = stage.length;
      while (cap < n) cap *= 2;
      stage = new Uint8Array(cap);
    }
    stage.set(h.u8.subarray(addr, addr + n));
    return stage.subarray(0, n);
  }

  // ------------------------------------------------------------------ init
  W.init = async function () {
    W.error = '';
    try {
      let c = document.getElementById('mc-canvas');
      if (!c) {
        c = document.createElement('canvas');
        c.id = 'mc-canvas';
        c.style.display = 'none';
        (document.body || document.documentElement).appendChild(c);
      }
      const gl = c.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
      if (!gl) { W.error = 'WebGL2 is not available in this browser'; return false; }
      W.gl = gl;
      W.canvas = c;
      const ext = W.ext;
      ext.cbf = gl.getExtension('EXT_color_buffer_float');
      ext.cbhf = gl.getExtension('EXT_color_buffer_half_float');
      ext.flin = gl.getExtension('OES_texture_float_linear');
      ext.aniso = gl.getExtension('EXT_texture_filter_anisotropic');
      ext.clip = gl.getExtension('EXT_clip_control');
      ext.par = gl.getExtension('KHR_parallel_shader_compile');
      ext.norm16 = gl.getExtension('EXT_texture_norm16');
      ext.bvbi = gl.getExtension('WEBGL_draw_instanced_base_vertex_base_instance');
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext.clip) ext.clip.clipControlEXT(ext.clip.LOWER_LEFT_EXT, ext.clip.ZERO_TO_ONE_EXT);
      W.adapterName = String((dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || 'WebGL2');
      W.vendor = String((dbg && gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) || gl.getParameter(gl.VENDOR) || 'unknown');
      W.isFallback = /swiftshader|llvmpipe|software/i.test(W.adapterName);
      W.limits = {
        maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        uboAlign: Math.max(16, gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) | 0),
        maxUBO: gl.getParameter(gl.MAX_UNIFORM_BLOCK_SIZE),
        maxUBOBindings: gl.getParameter(gl.MAX_UNIFORM_BUFFER_BINDINGS),
        maxUnits: gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS),
        maxAttribs: gl.getParameter(gl.MAX_VERTEX_ATTRIBS),
        maxDrawBuffers: gl.getParameter(gl.MAX_DRAW_BUFFERS),
      };
      ALIGN = W.limits.uboAlign;
      // On by default: in Safari it cut the time spent in GL calls from 35 to 5 ms a frame; in Chrome the two are equal.
      PLAIN_UBO = !/[?&]ubo=block/.test((globalThis.location && location.search) || '');
      TBW = W.limits.maxTex >= 4096 ? 4096 : 2048;
      TBW_SHIFT = TBW === 4096 ? 12 : 11;
      W.vao = gl.createVertexArray();
      gl.bindVertexArray(W.vao);
      SCRATCH = { vao: W.vao, elem: undefined };
      st.vaoEntry = SCRATCH;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.frontFace(gl.CCW);
      gl.cullFace(gl.BACK);
      c.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        W.lost = { message: 'WebGL context lost at frame ' + W.frame };
        console.error('WebGL2 context lost at frame ' + W.frame + ' (' + W.stats.programs + ' programs compiled); last operations, newest first: '
          + TRACE.slice().reverse().join(' | '));
        // Nothing more can be drawn: say so instead of leaving a frozen picture.
        if (typeof globalThis.__mcFail === 'function') {
          globalThis.__mcFail('The browser stopped the game\'s graphics (WebGL context lost). '
            + 'Reload the page; on iPhone/iPad, updating to iOS 26 lets the game use WebGPU instead.');
        }
      });
      W.ready = true;
      if (/[?&]gltime=1/.test((globalThis.location && location.search) || '')) timeEntryPoints();
      // The Java backend talks to this object through the same interface as the WebGPU one.
      W.api = 'WebGPU';
      globalThis.__mcGPU = W;
      globalThis.__mcWebGPU = W;
      console.log('[WebGL2] ' + W.adapterName + ' | clip-control ' + !!ext.clip + ' | float-color ' + !!ext.cbf +
        ' | float-linear ' + !!ext.flin + ' | base-vertex ' + !!ext.bvbi + ' | ubo-align ' + W.limits.uboAlign);
      return true;
    } catch (e) {
      W.error = String(e && e.message || e);
      console.warn('WebGL2 unavailable: ' + W.error);
      return false;
    }
  };

  // ?gltime=1: time spent inside this backend (GL calls and the JS around them), summed per frame.
  // Rounded clocks (Safari) still average out: the error of each reading is uniform around zero.
  function timeEntryPoints() {
    W.stats.glMs = 0;
    // Count every WebGL call by name too (W.glCalls), so the per-frame report shows which ones dominate.
    const gl = W.gl, counts = W.glCalls = Object.create(null);
    for (const k in gl) {
      const f = gl[k];
      if (typeof f !== 'function') continue;
      counts[k] = 0;
      gl[k] = function () { counts[k]++; return f.apply(gl, arguments); };
    }
    let depth = 0;
    const skip = new Set(['init', 'info', 'snapshot', 'stats', 'captureFrame', 'captureImage']);
    for (const k of Object.keys(W)) {
      const f = W[k];
      if (typeof f !== 'function' || skip.has(k)) continue;
      W[k] = function () {
        if (depth++) { try { return f.apply(this, arguments); } finally { depth--; } }
        const t = performance.now();
        try { return f.apply(this, arguments); } finally { depth--; W.stats.glMs += performance.now() - t; }
      };
    }
  }

  W.info = function () {
    return JSON.stringify({
      name: W.adapterName + ' (WebGL2)', vendor: W.vendor, maxTextureSize: W.limits.maxTex,
      minUniformOffsetAlignment: W.limits.uboAlign, maxBufferSize: 1073741824,
      maxColorAttachments: Math.min(8, W.limits.maxDrawBuffers), fallback: W.isFallback, features: [],
    });
  };

  // ------------------------------------------------------------------ formats
  const FORMATS = ['R8_UNORM', 'R8_SNORM', 'RG8_UNORM', 'RG8_SNORM', 'RGB8_UNORM', 'RGB8_SNORM', 'RGBA8_UNORM', 'RGBA8_SNORM',
    'R16_UNORM', 'R16_SNORM', 'RG16_UNORM', 'RG16_SNORM', 'RGB16_UNORM', 'RGB16_SNORM', 'RGBA16_UNORM', 'RGBA16_SNORM',
    'R8_UINT', 'R8_SINT', 'RG8_UINT', 'RG8_SINT', 'RGB8_UINT', 'RGB8_SINT', 'RGBA8_UINT', 'RGBA8_SINT',
    'R16_UINT', 'R16_SINT', 'RG16_UINT', 'RG16_SINT', 'RGB16_UINT', 'RGB16_SINT', 'RGBA16_UINT', 'RGBA16_SINT',
    'R32_UINT', 'R32_SINT', 'RG32_UINT', 'RG32_SINT', 'RGB32_UINT', 'RGB32_SINT', 'RGBA32_UINT', 'RGBA32_SINT',
    'R16_FLOAT', 'RG16_FLOAT', 'RGB16_FLOAT', 'RGBA16_FLOAT', 'R32_FLOAT', 'RG32_FLOAT', 'RGB32_FLOAT', 'RGBA32_FLOAT',
    'RGB10A2_UNORM', 'RGB10A2_UINT', 'RG11B10_FLOAT', 'D32_FLOAT', 'D32_FLOAT_S8_UINT', 'D24_UNORM_S8_UINT', 'D16_UNORM', 'S8_UINT'];
  let GLF = null;
  /** name -> {ifmt, fmt, type, bpt, kind: f(loat-ish) | uf (unfilterable float) | i | u | d | ds} */
  function glFormats() {
    if (GLF) return GLF;
    const g = W.gl;
    const n16 = W.ext.norm16;
    GLF = {
      R8_UNORM: [g.R8, g.RED, g.UNSIGNED_BYTE, 1, 'f'], R8_SNORM: [g.R8_SNORM, g.RED, g.BYTE, 1, 'f'],
      RG8_UNORM: [g.RG8, g.RG, g.UNSIGNED_BYTE, 2, 'f'], RG8_SNORM: [g.RG8_SNORM, g.RG, g.BYTE, 2, 'f'],
      RGB8_UNORM: [g.RGB8, g.RGB, g.UNSIGNED_BYTE, 3, 'f'], RGB8_SNORM: [g.RGB8_SNORM, g.RGB, g.BYTE, 3, 'f'],
      RGBA8_UNORM: [g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, 4, 'f'], RGBA8_SNORM: [g.RGBA8_SNORM, g.RGBA, g.BYTE, 4, 'f'],
      R16_UNORM: n16 ? [n16.R16_EXT, g.RED, g.UNSIGNED_SHORT, 2, 'f'] : [g.R16F, g.RED, g.HALF_FLOAT, 2, 'f', 'u16->f16'],
      RG16_UNORM: n16 ? [n16.RG16_EXT, g.RG, g.UNSIGNED_SHORT, 4, 'f'] : [g.RG16F, g.RG, g.HALF_FLOAT, 4, 'f', 'u16->f16'],
      RGBA16_UNORM: n16 ? [n16.RGBA16_EXT, g.RGBA, g.UNSIGNED_SHORT, 8, 'f'] : [g.RGBA16F, g.RGBA, g.HALF_FLOAT, 8, 'f', 'u16->f16'],
      R16_SNORM: n16 ? [n16.R16_SNORM_EXT, g.RED, g.SHORT, 2, 'f'] : [g.R16F, g.RED, g.HALF_FLOAT, 2, 'f'],
      RG16_SNORM: n16 ? [n16.RG16_SNORM_EXT, g.RG, g.SHORT, 4, 'f'] : [g.RG16F, g.RG, g.HALF_FLOAT, 4, 'f'],
      RGBA16_SNORM: n16 ? [n16.RGBA16_SNORM_EXT, g.RGBA, g.SHORT, 8, 'f'] : [g.RGBA16F, g.RGBA, g.HALF_FLOAT, 8, 'f'],
      R8_UINT: [g.R8UI, g.RED_INTEGER, g.UNSIGNED_BYTE, 1, 'u'], R8_SINT: [g.R8I, g.RED_INTEGER, g.BYTE, 1, 'i'],
      RG8_UINT: [g.RG8UI, g.RG_INTEGER, g.UNSIGNED_BYTE, 2, 'u'], RG8_SINT: [g.RG8I, g.RG_INTEGER, g.BYTE, 2, 'i'],
      RGB8_UINT: [g.RGB8UI, g.RGB_INTEGER, g.UNSIGNED_BYTE, 3, 'u'], RGB8_SINT: [g.RGB8I, g.RGB_INTEGER, g.BYTE, 3, 'i'],
      RGBA8_UINT: [g.RGBA8UI, g.RGBA_INTEGER, g.UNSIGNED_BYTE, 4, 'u'], RGBA8_SINT: [g.RGBA8I, g.RGBA_INTEGER, g.BYTE, 4, 'i'],
      R16_UINT: [g.R16UI, g.RED_INTEGER, g.UNSIGNED_SHORT, 2, 'u'], R16_SINT: [g.R16I, g.RED_INTEGER, g.SHORT, 2, 'i'],
      RG16_UINT: [g.RG16UI, g.RG_INTEGER, g.UNSIGNED_SHORT, 4, 'u'], RG16_SINT: [g.RG16I, g.RG_INTEGER, g.SHORT, 4, 'i'],
      RGB16_UINT: [g.RGB16UI, g.RGB_INTEGER, g.UNSIGNED_SHORT, 6, 'u'], RGB16_SINT: [g.RGB16I, g.RGB_INTEGER, g.SHORT, 6, 'i'],
      RGBA16_UINT: [g.RGBA16UI, g.RGBA_INTEGER, g.UNSIGNED_SHORT, 8, 'u'], RGBA16_SINT: [g.RGBA16I, g.RGBA_INTEGER, g.SHORT, 8, 'i'],
      R32_UINT: [g.R32UI, g.RED_INTEGER, g.UNSIGNED_INT, 4, 'u'], R32_SINT: [g.R32I, g.RED_INTEGER, g.INT, 4, 'i'],
      RG32_UINT: [g.RG32UI, g.RG_INTEGER, g.UNSIGNED_INT, 8, 'u'], RG32_SINT: [g.RG32I, g.RG_INTEGER, g.INT, 8, 'i'],
      RGB32_UINT: [g.RGB32UI, g.RGB_INTEGER, g.UNSIGNED_INT, 12, 'u'], RGB32_SINT: [g.RGB32I, g.RGB_INTEGER, g.INT, 12, 'i'],
      RGBA32_UINT: [g.RGBA32UI, g.RGBA_INTEGER, g.UNSIGNED_INT, 16, 'u'], RGBA32_SINT: [g.RGBA32I, g.RGBA_INTEGER, g.INT, 16, 'i'],
      R16_FLOAT: [g.R16F, g.RED, g.HALF_FLOAT, 2, 'f'], RG16_FLOAT: [g.RG16F, g.RG, g.HALF_FLOAT, 4, 'f'],
      RGB16_FLOAT: [g.RGB16F, g.RGB, g.HALF_FLOAT, 6, 'f'], RGBA16_FLOAT: [g.RGBA16F, g.RGBA, g.HALF_FLOAT, 8, 'f'],
      R32_FLOAT: [g.R32F, g.RED, g.FLOAT, 4, 'uf'], RG32_FLOAT: [g.RG32F, g.RG, g.FLOAT, 8, 'uf'],
      RGB32_FLOAT: [g.RGB32F, g.RGB, g.FLOAT, 12, 'uf'], RGBA32_FLOAT: [g.RGBA32F, g.RGBA, g.FLOAT, 16, 'uf'],
      RGB10A2_UNORM: [g.RGB10_A2, g.RGBA, g.UNSIGNED_INT_2_10_10_10_REV, 4, 'f'],
      RGB10A2_UINT: [g.RGB10_A2UI, g.RGBA_INTEGER, g.UNSIGNED_INT_2_10_10_10_REV, 4, 'u'],
      RG11B10_FLOAT: [g.R11F_G11F_B10F, g.RGB, g.UNSIGNED_INT_10F_11F_11F_REV, 4, 'f'],
      D32_FLOAT: [g.DEPTH_COMPONENT32F, g.DEPTH_COMPONENT, g.FLOAT, 4, 'd'],
      D32_FLOAT_S8_UINT: [g.DEPTH32F_STENCIL8, g.DEPTH_STENCIL, g.FLOAT_32_UNSIGNED_INT_24_8_REV, 8, 'ds'],
      D24_UNORM_S8_UINT: [g.DEPTH24_STENCIL8, g.DEPTH_STENCIL, g.UNSIGNED_INT_24_8, 4, 'ds'],
      D16_UNORM: [g.DEPTH_COMPONENT16, g.DEPTH_COMPONENT, g.UNSIGNED_SHORT, 2, 'd'],
      S8_UINT: [g.DEPTH24_STENCIL8, g.DEPTH_STENCIL, g.UNSIGNED_INT_24_8, 4, 'ds'],
    };
    if (W.ext.flin) for (const k of ['R32_FLOAT', 'RG32_FLOAT', 'RGB32_FLOAT', 'RGBA32_FLOAT']) GLF[k][4] = 'f';
    return GLF;
  }
  function fmtOf(ordinal) {
    const name = FORMATS[ordinal];
    const f = glFormats()[name];
    if (!f) throw new Error('unsupported texture format ' + name);
    return { name, ifmt: f[0], fmt: f[1], type: f[2], bpt: f[3], kind: f[4], conv: f[5] || null };
  }

  // ------------------------------------------------------------------ GL state cache
  const st = {
    prog: null, pipe: null, readFbo: undefined, drawFbo: undefined, drawBuffersKey: '',
    blend: null, depthOn: null, depthFunc: -1, depthMask: null, cull: null, mask: -1, poly: null,
    scissorOn: null, sx: -1, sy: -1, sw: -1, sh: -1, vw: -1, vh: -1,
    unitTex: [], unitTarget: [], unitSampler: [], activeUnit: -1,
    ubo: [], vaoEntry: null,
    attr: [], attrOn: [],
    copyRead: null, copyWrite: null, arrayBuf: null, unpackBuf: undefined, packBuf: undefined,
  };
  function resetStateCache() {
    st.prog = null; st.pipe = null; st.readFbo = undefined; st.drawFbo = undefined; st.drawBuffersKey = '';
    st.blend = null; st.depthOn = null; st.depthFunc = -1; st.depthMask = null; st.cull = null; st.mask = -1; st.poly = null;
    st.scissorOn = null; st.sx = st.sy = st.sw = st.sh = -1; st.vw = st.vh = -1;
    st.unitTex = []; st.unitTarget = []; st.unitSampler = []; st.activeUnit = -1; st.ubo = [];
    st.attr = []; st.attrOn = []; st.copyRead = null; st.copyWrite = null; st.arrayBuf = null;
    if (SCRATCH) SCRATCH.elem = undefined;
    dropVaos();
    if (W.gl && W.vao) { W.gl.bindVertexArray(W.vao); }
    st.vaoEntry = SCRATCH || { elem: undefined };
    st.unpackBuf = undefined; st.packBuf = undefined;
  }
  function setScissorTest(on) {
    if (st.scissorOn !== on) { const gl = W.gl; on ? gl.enable(gl.SCISSOR_TEST) : gl.disable(gl.SCISSOR_TEST); st.scissorOn = on; }
  }
  function setScissorRect(x, y, w, h) {
    if (st.sx !== x || st.sy !== y || st.sw !== w || st.sh !== h) { W.gl.scissor(x, y, w, h); st.sx = x; st.sy = y; st.sw = w; st.sh = h; }
  }
  function setMask(m) {
    if (st.mask !== m) { W.gl.colorMask(!!(m & 1), !!(m & 2), !!(m & 4), !!(m & 8)); st.mask = m; }
  }
  function setDepthMask(on) {
    if (st.depthMask !== on) { W.gl.depthMask(on); st.depthMask = on; }
  }
  function bindReadFbo(f) { if (st.readFbo !== f) { const gl = W.gl; gl.bindFramebuffer(gl.READ_FRAMEBUFFER, f); st.readFbo = f; } }
  function bindDrawFbo(f) { if (st.drawFbo !== f) { const gl = W.gl; gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, f); st.drawFbo = f; W.stats.fboBinds++; } }
  function bindCopyRead(b) { if (st.copyRead !== b) { W.gl.bindBuffer(W.gl.COPY_READ_BUFFER, b); st.copyRead = b; } }
  function bindCopyWrite(b) { if (st.copyWrite !== b) { W.gl.bindBuffer(W.gl.COPY_WRITE_BUFFER, b); st.copyWrite = b; } }
  function bindArrayBuf(b) { if (st.arrayBuf !== b) { W.gl.bindBuffer(W.gl.ARRAY_BUFFER, b); st.arrayBuf = b; } }
  // The element buffer binding belongs to the bound vertex array object: st.vaoEntry.elem tracks it.
  function bindElem(b) { const v = st.vaoEntry; if (v.elem !== b) { W.gl.bindBuffer(W.gl.ELEMENT_ARRAY_BUFFER, b); v.elem = b; } }
  function bindUnpack(b) { if (st.unpackBuf !== b) { W.gl.bindBuffer(W.gl.PIXEL_UNPACK_BUFFER, b); st.unpackBuf = b; } }
  function bindPack(b) { if (st.packBuf !== b) { W.gl.bindBuffer(W.gl.PIXEL_PACK_BUFFER, b); st.packBuf = b; } }
  function activeUnit(u) { if (st.activeUnit !== u) { W.gl.activeTexture(W.gl.TEXTURE0 + u); st.activeUnit = u; } }
  /** Binds a texture for uploads/state changes on a scratch unit, keeping the draw units' cache valid. */
  const SCRATCH_UNIT = 31;
  function bindForEdit(t) {
    const gl = W.gl;
    const u = Math.min(SCRATCH_UNIT, W.limits.maxUnits - 1);
    activeUnit(u);
    if (st.unitTex[u] !== t.tex) { gl.bindTexture(t.target, t.tex); st.unitTex[u] = t.tex; st.unitTarget[u] = t.target; }
  }

  // ------------------------------------------------------------------ buffers
  const B_MAP_READ = 1, B_MAP_WRITE = 2, B_COPY_DST = 8, B_COPY_SRC = 16, B_VERTEX = 32, B_INDEX = 64, B_UNIFORM = 128,
    B_TEXEL = 256, B_INDIRECT = 512;
  void B_COPY_DST; void B_COPY_SRC;

  W.createBuffer = function (size, usage, label) {
    const gl = W.gl;
    const b = { kind: 'buffer', size, usage, label: label || '', glbuf: null, ebo: null, shadow: 0, version: 0 };
    if (size >= (1 << 20)) trace('buf ' + (label || '') + ' ' + size + ' u' + usage);
    const uniformOnly = !!(usage & B_UNIFORM) && !(usage & (B_INDEX | B_VERTEX | B_TEXEL));
    const generic = !uniformOnly && (!(usage & B_INDEX) || (usage & (B_VERTEX | B_UNIFORM | B_TEXEL)));
    const alloc = Math.max(16, Math.ceil(size / 16) * 16);
    if (generic) {
      b.glbuf = gl.createBuffer();
      bindCopyWrite(b.glbuf);
      gl.bufferData(gl.COPY_WRITE_BUFFER, alloc, (usage & B_UNIFORM) ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    }
    if (usage & B_INDEX) {
      b.ebo = gl.createBuffer();
      bindElem(b.ebo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, alloc, gl.STATIC_DRAW);
    }
    if (usage & (B_INDEX | B_INDIRECT | B_TEXEL | B_MAP_READ | B_MAP_WRITE | B_UNIFORM)) b.shadow = H().calloc(Math.max(16, alloc));
    // uniform-only buffers: reads go through segments of the CPU copy (see uniformSeg)
    b.uniformMode = uniformOnly;
    b.segs = [];
    b.writes = [];
    b.writeSerial = 0;
    b.dirtyLo = Infinity; b.dirtyHi = 0;
    return put(b);
  };

  W.destroyBuffer = function (id) {
    const b = W.obj[id];
    if (!b) return;
    release(id);
    const gl = W.gl;
    if (b.glbuf) { if (st.copyWrite === b.glbuf) st.copyWrite = null; if (st.copyRead === b.glbuf) st.copyRead = null;
      if (st.arrayBuf === b.glbuf) st.arrayBuf = null; if (st.unpackBuf === b.glbuf) st.unpackBuf = undefined;
      dropVaosOf(b.glbuf); gl.deleteBuffer(b.glbuf); }
    if (b.ebo) { if (st.vaoEntry && st.vaoEntry.elem === b.ebo) st.vaoEntry.elem = undefined; gl.deleteBuffer(b.ebo); }
    if (b.shadow) H().free(b.shadow);
    if (b.texel) { gl.deleteTexture(b.texel.tex); b.texel = null; }
    if (b.segs) { for (const sg of b.segs) retire('other', sg.buf); b.segs.length = 0; }
    b.dead = true;
  };

  W.mapBuffer = function (id) {
    const b = W.obj[id];
    if (!b.shadow) b.shadow = H().calloc(Math.max(16, b.size));
    return b.shadow;
  };
  W.unmapBuffer = function (id, offset, length, written) {
    const b = W.obj[id];
    if (written && length > 0) writeBuffer(b, offset, b.shadow + offset, length);
  };

  /** Heap bytes -> buffer (its GL buffers and CPU copy). */
  function writeBuffer(b, dstOffset, srcAddr, size) {
    if (size <= 0) return;
    const gl = W.gl;
    W.stats.bufferWrites++;
    W.stats.bufferWriteBytes += size;
    if (b.chunk) {
      // A write into a transient chunk: its CPU copy is authoritative; the range is uploaded on next use.
      const c = b.chunk;
      if (srcAddr !== c.shadow + dstOffset) H().u8.copyWithin(c.shadow + dstOffset, srcAddr, srcAddr + size);
      if (dstOffset < c.synced) {
        // rewritten after its upload: drop the segments that hold the old bytes
        c.segs = c.segs.filter((sg) => { const keep = sg.to <= dstOffset || sg.from >= dstOffset + size; if (!keep) retire('other', sg.buf); return keep; });
      }
      if (dstOffset + size > c.used) c.used = dstOffset + size;
      return;
    }
    const n = Math.min(size, b.size - dstOffset);
    if (n <= 0) return;
    if (b.shadow && !(srcAddr >= b.shadow && srcAddr < b.shadow + b.size + 16)) {
      H().u8.copyWithin(b.shadow + dstOffset, srcAddr, srcAddr + n);
    }
    if (b.uniformMode) {
      b.writes.push(dstOffset, dstOffset + n, ++b.writeSerial);
      if (dstOffset < b.dirtyLo) b.dirtyLo = dstOffset;
      if (dstOffset + n > b.dirtyHi) b.dirtyHi = dstOffset + n;
      b.version++;
      return;
    }
    const bytes = heapBytes(srcAddr, n);
    if (b.glbuf) { bindCopyWrite(b.glbuf); gl.bufferSubData(gl.COPY_WRITE_BUFFER, dstOffset, bytes); }
    if (b.ebo) { bindElem(b.ebo); gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, dstOffset, bytes); }
    b.version++;
  }
  W.writeBufferStaged = function (dst, dstOffset, srcAddr, size) { writeBuffer(W.obj[dst], dstOffset, srcAddr, size); };

  /** CPU bytes of [off, off+size) of a buffer, as a heap address (allocating a temporary when it has no CPU copy). */
  function cpuBytesOf(b, off, size) {
    if (b.chunk) return { addr: b.chunk.shadow + off, temp: 0 };
    if (b.shadow) return { addr: b.shadow + off, temp: 0 };
    // GPU-only buffer: read it back synchronously (rare: copies into index/indirect buffers).
    const gl = W.gl;
    W.stats.syncReads++;
    const tmp = new Uint8Array(size);
    bindCopyRead(b.glbuf);
    gl.getBufferSubData(gl.COPY_READ_BUFFER, off, tmp);
    const p = H().malloc(Math.max(16, size), 16);
    H().u8.set(tmp, p);
    return { addr: p, temp: p };
  }

  W.copyBuffer = function (src, srcOff, dst, dstOff, size) {
    const s = W.obj[src], d = W.obj[dst];
    if (!s || !d || size <= 0) return;
    const gl = W.gl;
    if (!d.chunk && !d.ebo && !d.shadow && d.glbuf && (s.chunk || (s.glbuf && !s.uniformMode))) {
      // GPU copy (staging -> vertex pool, the common path)
      let sb = s.glbuf, so = srcOff;
      if (s.chunk) { const sg = chunkSeg(s.chunk, srcOff, srcOff + size); sb = sg.buf; so = srcOff - sg.from; }
      bindCopyRead(sb);
      bindCopyWrite(d.glbuf);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, so, dstOff, Math.min(size, d.size - dstOff));
      W.stats.gpuCopies++;
      d.version++;
      return;
    }
    W.stats.cpuCopies++;
    const r = cpuBytesOf(s, srcOff, size);
    writeBuffer(d, dstOff, r.addr, size);
    if (r.temp) H().free(r.temp);
  };

  // ------------------------------------------------------------------ streamed data (segments)
  // Writing into a GL buffer that draws earlier in the frame still read makes ANGLE/Metal (and other
  // tilers) end the render pass, copy, and start it again: hundreds of times a frame that took the GPU
  // 300-900 ms. Data that changes during a frame therefore never goes into a buffer in use: every new
  // range is uploaded into its own small buffer ("segment") with bufferData, which gives the driver
  // fresh storage. Segment buffer objects are pooled and reused two frames later.
  const POOL = { other: [], elem: [] };
  const poolLow = { other: 0, elem: 0 };   // fewest left in the pool since the last trimPool
  const RETIRED = [];
  let ALIGN = 16;
  function newSeg(kind, bytes) {
    const gl = W.gl;
    const buf = POOL[kind].pop() || gl.createBuffer();
    if (POOL[kind].length < poolLow[kind]) poolLow[kind] = POOL[kind].length;
    buf.__mcBytes = bytes.length;
    if (kind === 'elem') { bindElem(buf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, bytes, gl.STREAM_DRAW); }
    else { bindCopyWrite(buf); gl.bufferData(gl.COPY_WRITE_BUFFER, bytes, gl.STREAM_DRAW); }
    W.stats.segments++;
    W.stats.segmentBytes += bytes.length;
    return buf;
  }
  function retire(kind, buf) { RETIRED.push(kind, buf, W.frame); }
  function recycleRetired() {
    let n = 0;
    while (n < RETIRED.length && RETIRED[n + 2] <= W.frame - 2) {
      POOL[RETIRED[n]].push(RETIRED[n + 1]);
      n += 3;
    }
    if (n) RETIRED.splice(0, n);
  }

  /**
   * Buffer objects in the pool keep the data of their last use. Those the last period never reached
   * give it back (the texture atlases leave 24 MB behind at start); the objects stay pooled.
   */
  function trimPool() {
    const gl = W.gl;
    for (const kind of ['other', 'elem']) {
      const pool = POOL[kind];
      for (let i = Math.min(poolLow[kind], pool.length) - 1; i >= 0; i--) {
        const buf = pool[i];
        if (buf.__mcBytes <= 65536) continue;
        if (kind === 'elem') { useScratch(); bindElem(buf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 16, gl.STREAM_DRAW); }
        else { bindCopyWrite(buf); gl.bufferData(gl.COPY_WRITE_BUFFER, 16, gl.STREAM_DRAW); }
        buf.__mcBytes = 16;
      }
      poolLow[kind] = pool.length;
    }
  }

  // Transient chunks: Java writes into the chunk's CPU copy (native heap). Bytes written since the last
  // upload become one segment the first time a draw or copy needs them.
  const CHUNK = 4 << 20;
  W.transientAlloc = function (size, alignment) {
    alignment = Math.max(16, alignment | 0);
    size = Math.max(16, Math.ceil(size / 16) * 16);
    let chunk = null;
    for (const c of W.transient) {
      const off = Math.ceil(c.used / alignment) * alignment;
      if (off + size <= c.size) { chunk = c; break; }
    }
    if (!chunk) {
      const csize = Math.max(CHUNK, Math.ceil(size / CHUNK) * CHUNK);
      chunk = { size: csize, used: 0, synced: 0, segs: [], shadow: H().malloc(csize, 256), lastUsed: W.frame };
      chunk.id = put({ kind: 'buffer', size: csize, usage: -1, chunk, glbuf: null, shadow: chunk.shadow, version: 0 });
      W.transient.push(chunk);
      W.stats.transientBytes += csize;
      W.stats.transientChunks = W.transient.length;
    }
    const off = Math.ceil(chunk.used / alignment) * alignment;
    chunk.used = off + size;
    chunk.lastUsed = W.frame;
    W.lastTransient = chunk;
    return off;
  };
  W.lastTransientId = () => W.lastTransient.id;
  W.lastTransientAddress = () => W.lastTransient.shadow;

  /** Segment holding chunk bytes [off, end), uploading what was written since the last upload. */
  function chunkSeg(c, off, end) {
    if (c.used > c.synced && end > c.synced) {
      const from = c.synced - (c.synced % ALIGN), to = c.used;
      const seg = { from, to, buf: newSeg('other', heapBytes(c.shadow + from, to - from)) };
      c.segs.push(seg);
      c.synced = to;
      const o = W.obj[c.id];
      if (o) o.version++;
    }
    for (let i = c.segs.length - 1; i >= 0; i--) {
      const sg = c.segs[i];
      if (sg.from <= off && end <= sg.to) return sg;
    }
    // a range that straddles two uploads (or was written after its upload): upload it on its own
    const from = off - (off % ALIGN), to = Math.min(c.size, Math.max(end, off + 16));
    const seg = { from, to, buf: newSeg('other', heapBytes(c.shadow + from, to - from)) };
    c.segs.push(seg);
    return seg;
  }
  function recycleTransient() {
    for (const c of W.transient) {
      if (c.segs.length) {
        for (const sg of c.segs) retire('other', sg.buf);
        c.segs.length = 0;
      }
      c.used = 0;
      c.synced = 0;
    }
  }

  /** Frees 4 MB chunks (in the native heap) that no frame needed lately; two stay. Between frames only. */
  function trimTransient() {
    const idle = W.transient.filter((c) => !c.used && W.frame - c.lastUsed >= 240).sort((a, b) => a.lastUsed - b.lastUsed);
    let bytes = 0;
    for (const c of W.transient) bytes += c.size;
    for (const c of idle) {
      if (bytes <= (8 << 20)) break;
      bytes -= c.size;
      release(c.id);
      H().free(c.shadow);
      W.transient.splice(W.transient.indexOf(c), 1);
    }
    W.stats.transientBytes = bytes;
    W.stats.transientChunks = W.transient.length;
  }

  /**
   * Uniform buffers Java writes during the frame (mapped ring buffers, dynamic uniforms) live in their
   * CPU copy; a draw binds a segment of the current bytes. A segment stays valid until a later write
   * overlaps it, so unchanged uniforms are uploaded once.
   */
  // A segment is a snapshot of [from, to) of the CPU copy. It still serves [off, end) as long as no later
  // write touched [off, end): writes elsewhere in the span do not change those bytes.
  // On a miss the new segment also takes in everything written since the last one (when that stays under
  // UNIFORM_SPAN_MAX), so a frame that fills its uniform ring and then draws uploads it once, not per draw.
  const UNIFORM_SPAN_MAX = 1 << 20;
  function uniformSeg(b, off, size) {
    const end = off + size;
    for (let i = b.segs.length - 1; i >= 0; i--) {
      const sg = b.segs[i];
      if (sg.from > off || end > sg.to) continue;
      let stale = false;
      for (let k = b.writes.length - 3; k >= 0; k -= 3) {
        if (b.writes[k + 2] <= sg.serial) break;
        if (b.writes[k] < end && off < b.writes[k + 1]) { stale = true; break; }
      }
      if (!stale) return sg;
    }
    let from = off, to = Math.max(end, off + 16);
    if (b.dirtyHi > b.dirtyLo) {
      const lo = Math.min(from, b.dirtyLo), hi = Math.max(to, b.dirtyHi);
      if (hi - lo <= UNIFORM_SPAN_MAX) { from = lo; to = hi; }
    }
    from -= from % ALIGN;
    to = Math.min(b.size, to);
    b.dirtyLo = Infinity; b.dirtyHi = 0;
    const seg = { from, to, serial: b.writeSerial, buf: newSeg('other', heapBytes(b.shadow + from, to - from)) };
    b.segs.push(seg);
    if (b.segs.length > 48) retire('other', b.segs.shift().buf);
    return seg;
  }
  function trimUniformWrites() {
    for (const p of W.obj) {
      if (!p || p.kind !== 'buffer' || !p.uniformMode || !p.writes.length) continue;
      let oldest = Infinity;
      for (const sg of p.segs) if (sg.serial < oldest) oldest = sg.serial;
      let k = 0;
      while (k < p.writes.length && p.writes[k + 2] <= oldest) k += 3;
      if (k) p.writes.splice(0, k);
    }
  }

  /** Index data without its own element buffer (transient chunks, CPU-side buffers): an element segment. */
  function streamIndices(addr, bytes) {
    const buf = newSeg('elem', heapBytes(addr, bytes));
    retire('elem', buf);
    bindElem(buf);
    W.stats.indexStreamBytes += bytes;
    return 0;
  }

  // ------------------------------------------------------------------ textures
  const T_COPY_DST = 1, T_COPY_SRC = 2, T_BINDING = 4, T_ATTACHMENT = 8, T_CUBE = 16;
  void T_COPY_DST; void T_COPY_SRC; void T_BINDING; void T_ATTACHMENT;

  W.createTexture = function (label, usage, formatOrdinal, w, h, layers, mips) {
    const gl = W.gl;
    const f = fmtOf(formatOrdinal);
    w = Math.max(1, w); h = Math.max(1, h); layers = Math.max(1, layers); mips = Math.max(1, mips);
    const cube = !!(usage & T_CUBE);
    const target = cube ? gl.TEXTURE_CUBE_MAP : layers > 1 ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
    const tex = gl.createTexture();
    trace('tex ' + (label || '') + ' ' + f.name + ' ' + w + 'x' + h + 'x' + layers + ' m' + mips);
    const t = { kind: 'texture', tex, target, f, w, h, layers, mips, cube, label: label || '', base: 0, max: mips - 1, fbos: new Set() };
    bindForEdit(t);
    if (target === gl.TEXTURE_2D_ARRAY) gl.texStorage3D(target, mips, f.ifmt, w, h, layers);
    else gl.texStorage2D(target, mips, f.ifmt, w, h);
    gl.texParameteri(target, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, mips - 1);
    return put(t);
  };

  W.destroyTexture = function (id) {
    const t = W.obj[id];
    if (!t) return;
    release(id);
    const gl = W.gl;
    for (const key of t.fbos) {
      const e = FBOS.get(key);
      if (e) { if (st.drawFbo === e.fbo) st.drawFbo = undefined; if (st.readFbo === e.fbo) st.readFbo = undefined; gl.deleteFramebuffer(e.fbo); FBOS.delete(key); }
    }
    for (let u = 0; u < st.unitTex.length; u++) if (st.unitTex[u] === t.tex) st.unitTex[u] = null;
    gl.deleteTexture(t.tex);
    t.dead = true;
  };

  W.createView = function (texId, baseMip, mipCount) {
    const t = W.obj[texId];
    return put({ kind: 'view', t, texId, baseMip, mipCount: Math.max(1, mipCount) });
  };
  W.destroyView = function (id) { release(id); };

  const ADDRESS_REPEAT = 0;
  W.createSampler = function (u, v, min, mag, aniso, maxLod) {
    const gl = W.gl;
    const mk = (filtering) => {
      const s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, u === ADDRESS_REPEAT ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, v === ADDRESS_REPEAT ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, v === ADDRESS_REPEAT ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      const lin = filtering && min === 1, magLin = filtering && mag === 1;
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, lin ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_NEAREST);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, magLin ? gl.LINEAR : gl.NEAREST);
      if (maxLod >= 0) gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, maxLod);
      if (filtering && aniso > 1 && min === 1 && mag === 1 && W.ext.aniso) {
        gl.samplerParameterf(s, W.ext.aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(16, aniso));
      }
      return s;
    };
    return put({ kind: 'sampler', s: mk(true), nearest: mk(false) });
  };
  W.destroySampler = function (id) {
    const s = W.obj[id];
    if (!s) return;
    release(id);
    for (let u = 0; u < st.unitSampler.length; u++) if (st.unitSampler[u] === s.s || st.unitSampler[u] === s.nearest) st.unitSampler[u] = undefined;
    W.gl.deleteSampler(s.s);
    W.gl.deleteSampler(s.nearest);
  };

  /** RGBA float/half conversion for R16_UNORM without EXT_texture_norm16 (rare). */
  function convertU16ToF16(addr, count) {
    const out = new Uint16Array(count);
    const dv = H().dv;
    for (let i = 0; i < count; i++) out[i] = toHalf(dv.getUint16(addr + i * 2, true) / 65535);
    return out;
  }
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  function toHalf(v) {
    f32[0] = v;
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 112, m = x & 0x7fffff;
    if (e <= 0) return sign;
    if (e >= 31) return sign | 0x7c00;
    return sign | (e << 10) | (m >>> 13);
  }

  function texUpload(t, mip, x, y, w, h, layer, pixels) {
    const gl = W.gl, f = t.f;
    W.stats.texUploads++;
    bindForEdit(t);
    if (t.target === gl.TEXTURE_2D_ARRAY) gl.texSubImage3D(t.target, mip, x, y, layer | 0, w, h, 1, f.fmt, f.type, pixels);
    else if (t.cube) gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + (layer | 0), mip, x, y, w, h, f.fmt, f.type, pixels);
    else gl.texSubImage2D(gl.TEXTURE_2D, mip, x, y, w, h, f.fmt, f.type, pixels);
  }

  W.writeTexture = function (texId, srcAddr, srcBytes, mip, x, y, w, h, layer, srcStride) {
    const t = W.obj[texId];
    if (!t || w <= 0 || h <= 0) return;
    const gl = W.gl, f = t.f;
    W.stats.textureWrites++;
    W.stats.textureWriteBytes += srcBytes || (w * h * f.bpt);
    bindUnpack(null);
    const stride = srcStride || w * f.bpt;
    const rowLen = Math.floor(stride / f.bpt);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLen !== w ? rowLen : 0);
    const n = stride * (h - 1) + w * f.bpt;
    let pixels;
    if (f.conv === 'u16->f16') pixels = convertU16ToF16(srcAddr, n / 2);
    else {
      const bytes = heapBytes(srcAddr, n);
      pixels = viewFor(f.type, bytes);
    }
    texUpload(t, mip, x, y, w, h, layer, pixels);
    if (rowLen !== w) gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  };
  /** texSubImage2D wants a typed array matching the pixel type. */
  function viewFor(type, bytes) {
    const gl = W.gl;
    const aligned = (k) => (bytes.byteOffset % k === 0 ? bytes : bytes.slice());
    switch (type) {
      case gl.UNSIGNED_BYTE: return bytes;
      case gl.BYTE: return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
      case gl.UNSIGNED_SHORT: case gl.HALF_FLOAT: { const b = aligned(2); return new Uint16Array(b.buffer, b.byteOffset, b.length >> 1); }
      case gl.SHORT: { const b = aligned(2); return new Int16Array(b.buffer, b.byteOffset, b.length >> 1); }
      case gl.FLOAT: { const b = aligned(4); return new Float32Array(b.buffer, b.byteOffset, b.length >> 2); }
      case gl.INT: { const b = aligned(4); return new Int32Array(b.buffer, b.byteOffset, b.length >> 2); }
      default: { const b = aligned(4); return new Uint32Array(b.buffer, b.byteOffset, b.length >> 2); }
    }
  }

  W.copyBufferToTexture = function (bufId, srcOffset, srcRowLength, srcRows, texId, mip, x, y, w, h, layer) {
    const b = W.obj[bufId], t = W.obj[texId];
    if (!b || !t) return;
    W.stats.textureCopies++;
    const gl = W.gl, f = t.f;
    const rowLen = (srcRowLength || w);
    let glb = b.uniformMode ? null : b.glbuf, srcOff = srcOffset;
    if (b.chunk) { const sg = chunkSeg(b.chunk, srcOffset, srcOffset + rowLen * f.bpt * h); glb = sg.buf; srcOff = srcOffset - sg.from; }
    if (glb && !f.conv && srcOffset % f.bpt === 0) {
      bindUnpack(glb);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLen !== w ? rowLen : 0);
      bindForEdit(t);
      if (t.target === gl.TEXTURE_2D_ARRAY) gl.texSubImage3D(t.target, mip, x, y, layer | 0, w, h, 1, f.fmt, f.type, srcOff);
      else if (t.cube) gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + (layer | 0), mip, x, y, w, h, f.fmt, f.type, srcOff);
      else gl.texSubImage2D(gl.TEXTURE_2D, mip, x, y, w, h, f.fmt, f.type, srcOff);
      if (rowLen !== w) gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      bindUnpack(null);
      return;
    }
    const r = cpuBytesOf(b, srcOffset, rowLen * f.bpt * h);
    W.writeTexture(texId, r.addr, rowLen * f.bpt * h, mip, x, y, w, h, layer, rowLen * f.bpt);
    if (r.temp) H().free(r.temp);
  };

  // ------------------------------------------------------------------ framebuffers
  const FBOS = new Map();
  function attach(gl, fbo, point, t, level, layer) {
    if (t.target === gl.TEXTURE_2D_ARRAY) gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, point, t.tex, level, layer | 0);
    else if (t.cube) gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, point, gl.TEXTURE_CUBE_MAP_POSITIVE_X + (layer | 0), t.tex, level);
    else gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, point, gl.TEXTURE_2D, t.tex, level);
  }
  /** colors: [[texture, level, layer] | null], depth: [texture, level] | null */
  function fboFor(colors, depth) {
    let key = '';
    for (const c of colors) key += c ? c[0].serial + ':' + c[1] + ':' + c[2] + ',' : '-,';
    key += '|' + (depth ? depth[0].serial + ':' + depth[1] : '-');
    let e = FBOS.get(key);
    if (e) return e;
    const gl = W.gl;
    const fbo = gl.createFramebuffer();
    // both bindings: drawBuffers() applies to the draw framebuffer, readBuffer() to the read one
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    st.drawFbo = fbo;
    st.readFbo = fbo;
    const bufs = [];
    colors.forEach((c, i) => {
      if (c) { attach(gl, fbo, gl.COLOR_ATTACHMENT0 + i, c[0], c[1], c[2]); bufs.push(gl.COLOR_ATTACHMENT0 + i); c[0].fbos.add(key); }
      else bufs.push(gl.NONE);
    });
    if (depth) {
      const d = depth[0];
      attach(gl, fbo, d.f.kind === 'ds' ? gl.DEPTH_STENCIL_ATTACHMENT : gl.DEPTH_ATTACHMENT, d, depth[1], 0);
      d.fbos.add(key);
    }
    gl.drawBuffers(bufs.length ? bufs : [gl.NONE]);
    if (bufs.length) gl.readBuffer(bufs[0] !== gl.NONE ? bufs[0] : gl.NONE);
    else gl.readBuffer(gl.NONE);
    const status = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER);
    e = { fbo, key, ok: status === gl.FRAMEBUFFER_COMPLETE, status };
    if (!e.ok) {
      const msg = 'framebuffer incomplete 0x' + status.toString(16) + ' (' + colors.map((c) => c ? c[0].f.name + ' ' + c[0].label : '-').join(',') +
        ' / ' + (depth ? depth[0].f.name : '-') + ')';
      if (W.errors.length < 50) W.errors.push(msg);
      console.warn('[WebGL2] ' + msg);
    }
    FBOS.set(key, e);
    if (FBOS.size > 512) {
      // Old framebuffers of long-gone attachment sets: drop the oldest half.
      let n = 0;
      for (const [k, v] of FBOS) {
        if (v === e) continue;
        if (st.drawFbo === v.fbo) st.drawFbo = undefined;
        if (st.readFbo === v.fbo) st.readFbo = undefined;
        gl.deleteFramebuffer(v.fbo);
        FBOS.delete(k);
        if (++n >= 256) break;
      }
    }
    return e;
  }

  // ------------------------------------------------------------------ clears
  function clearAttachment(t, level, layer, color, depth) {
    const gl = W.gl;
    const e = t.f.kind === 'd' || t.f.kind === 'ds' ? fboFor([], [t, level]) : fboFor([[t, level, layer]], null);
    bindDrawFbo(e.fbo);
    setScissorTest(false);
    if (color) {
      setMask(15);
      const k = t.f.kind;
      if (k === 'i') gl.clearBufferiv(gl.COLOR, 0, new Int32Array(color.map(Math.trunc)));
      else if (k === 'u') gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array(color.map((v) => Math.max(0, Math.trunc(v)))));
      else gl.clearBufferfv(gl.COLOR, 0, color);
    } else {
      setDepthMask(true);
      if (t.f.kind === 'ds') gl.clearBufferfi(gl.DEPTH_STENCIL, 0, depth, 0);
      else gl.clearBufferfv(gl.DEPTH, 0, [depth]);
    }
  }
  W.clearColor = function (texId, r, g, b, a) {
    const t = W.obj[texId];
    if (!t) return;
    endPass();
    for (let layer = 0; layer < (t.cube ? 6 : t.layers); layer++) clearAttachment(t, 0, layer, [r, g, b, a], 0);
  };
  W.clearDepth = function (texId, depth) {
    const t = W.obj[texId];
    if (!t) return;
    endPass();
    clearAttachment(t, 0, 0, null, depth);
  };
  W.clearColorDepthRegion = function (colorId, r, g, b, a, depthId, depth, x, y, w, h) {
    const c = W.obj[colorId], d = W.obj[depthId];
    if (!c || !d) return;
    endPass();
    const gl = W.gl;
    const e = fboFor([[c, 0, 0]], [d, 0]);
    bindDrawFbo(e.fbo);
    setScissorTest(true);
    setScissorRect(x, y, w, h);
    setMask(15);
    setDepthMask(true);
    gl.clearBufferfv(gl.COLOR, 0, [r, g, b, a]);
    if (d.f.kind === 'ds') gl.clearBufferfi(gl.DEPTH_STENCIL, 0, depth, 0);
    else gl.clearBufferfv(gl.DEPTH, 0, [depth]);
  };

  // ------------------------------------------------------------------ copies and readbacks
  W.copyTextureToTexture = function (src, dst, mip, dx, dy, sx, sy, w, h) {
    const s = W.obj[src], d = W.obj[dst];
    if (!s || !d) return;
    endPass();
    const gl = W.gl;
    const depth = s.f.kind === 'd' || s.f.kind === 'ds';
    const se = depth ? fboFor([], [s, mip]) : fboFor([[s, mip, 0]], null);
    const de = depth ? fboFor([], [d, mip]) : fboFor([[d, mip, 0]], null);
    bindReadFbo(se.fbo);
    bindDrawFbo(de.fbo);
    setScissorTest(false);
    if (!depth) setMask(15); else setDepthMask(true);
    const bits = depth ? (s.f.kind === 'ds' ? gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT : gl.DEPTH_BUFFER_BIT) : gl.COLOR_BUFFER_BIT;
    gl.blitFramebuffer(sx, sy, sx + w, sy + h, dx, dy, dx + w, dy + h, bits, gl.NEAREST);
    W.stats.blits++;
  };

  /** Texture -> buffer readback: readPixels into a pixel-pack buffer, collected once its fence has signalled. */
  W.copyTextureToBuffer = function (texId, bufId, dstOffset, mip, x, y, w, h, callbackId) {
    const t = W.obj[texId];
    W.stats.readbacks++;
    endPass();
    const gl = W.gl;
    const shadow = W.mapBuffer(bufId);
    const f = t.f;
    if (f.kind === 'd' || f.kind === 'ds') {
      // WebGL cannot read depth; report zeros instead of stalling Java forever.
      H().u8.fill(0, shadow + dstOffset, shadow + dstOffset + w * h * f.bpt);
      W.pendingReadbacks.push(callbackId);
      return;
    }
    const e = fboFor([[t, mip, 0]], null);
    bindReadFbo(e.fbo);
    let rfmt = f.fmt, rtype = f.type, rbpt = f.bpt, post = null;
    if (f.kind === 'f' && f.type !== gl.UNSIGNED_BYTE) {
      // float-ish formats read back as RGBA float and are packed again into the texture's format
      rfmt = gl.RGBA; rtype = gl.FLOAT; rbpt = 16;
      post = (src) => packFloats(src, f, w * h);
    } else if (f.type === gl.UNSIGNED_BYTE && f.fmt !== gl.RGBA) {
      rfmt = gl.RGBA; rbpt = 4;
      const comps = f.bpt;
      post = (src) => { const o = new Uint8Array(w * h * comps); for (let i = 0; i < w * h; i++) for (let c = 0; c < comps; c++) o[i * comps + c] = src[i * 4 + c]; return o; };
    } else if (f.kind === 'i' || f.kind === 'u') {
      rfmt = gl.RGBA_INTEGER; rtype = f.kind === 'i' ? gl.INT : gl.UNSIGNED_INT; rbpt = 16;
      post = (src) => packInts(src, f, w * h);
    }
    const pbo = gl.createBuffer();
    bindPack(pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * rbpt, gl.STREAM_READ);
    gl.readPixels(x, y, w, h, rfmt, rtype, 0);
    bindPack(null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    W.readbacks.push({ pbo, sync, bytes: w * h * rbpt, shadow, dstOffset, post, callbackId });
  };
  function packFloats(src, f, n) {
    const fl = new Float32Array(src.buffer, src.byteOffset, n * 4);
    const comps = Math.max(1, Math.round(f.bpt / (f.type === W.gl.HALF_FLOAT ? 2 : f.type === W.gl.FLOAT ? 4 : 1)));
    if (f.type === W.gl.FLOAT) { const o = new Float32Array(n * comps); for (let i = 0; i < n; i++) for (let c = 0; c < comps; c++) o[i * comps + c] = fl[i * 4 + c]; return new Uint8Array(o.buffer); }
    if (f.type === W.gl.HALF_FLOAT) { const o = new Uint16Array(n * comps); for (let i = 0; i < n; i++) for (let c = 0; c < comps; c++) o[i * comps + c] = toHalf(fl[i * 4 + c]); return new Uint8Array(o.buffer); }
    const o = new Uint8Array(n * f.bpt);
    for (let i = 0; i < n; i++) for (let c = 0; c < f.bpt; c++) o[i * f.bpt + c] = Math.round(Math.min(1, Math.max(0, fl[i * 4 + c])) * 255);
    return o;
  }
  function packInts(src, f, n) {
    const iv = new Int32Array(src.buffer, src.byteOffset, n * 4);
    const g = W.gl;
    const size = f.type === g.UNSIGNED_BYTE || f.type === g.BYTE ? 1 : f.type === g.UNSIGNED_SHORT || f.type === g.SHORT ? 2 : 4;
    const comps = Math.max(1, f.bpt / size);
    const o = new Uint8Array(n * f.bpt);
    const dv = new DataView(o.buffer);
    for (let i = 0; i < n; i++) for (let c = 0; c < comps; c++) {
      const v = iv[i * 4 + c], p = (i * comps + c) * size;
      if (size === 1) o[p] = v & 255; else if (size === 2) dv.setUint16(p, v & 0xffff, true); else dv.setUint32(p, v >>> 0, true);
    }
    return o;
  }
  function pollReadbacks() {
    if (!W.readbacks.length) return;
    const gl = W.gl;
    for (let i = 0; i < W.readbacks.length; i++) {
      const r = W.readbacks[i];
      const s = gl.getSyncParameter(r.sync, gl.SYNC_STATUS);
      if (s !== gl.SIGNALED && !W.lost) continue;
      gl.deleteSync(r.sync);
      let data = new Uint8Array(r.bytes);
      if (!W.lost) {
        bindPack(r.pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
        bindPack(null);
      }
      gl.deleteBuffer(r.pbo);
      if (r.post) data = r.post(data);
      H().u8.set(data, r.shadow + r.dstOffset);
      W.pendingReadbacks.push(r.callbackId);
      W.readbacks.splice(i--, 1);
    }
  }
  W.pollReadback = function () {
    if (!W.pendingReadbacks.length) pollReadbacks();
    return W.pendingReadbacks.length ? W.pendingReadbacks.shift() : 0;
  };

  // ------------------------------------------------------------------ pipelines
  const GLSL_HEADER = '#version 300 es\n' +
    'precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp sampler3D;\n' +
    'precision highp samplerCube;\nprecision highp sampler2DArray;\nprecision highp sampler2DShadow;\n' +
    'precision highp isampler2D;\nprecision highp usampler2D;\nprecision highp isampler3D;\nprecision highp usampler3D;\n' +
    'precision highp isamplerCube;\nprecision highp usamplerCube;\nprecision highp isampler2DArray;\nprecision highp usampler2DArray;\n';
  let TBW = 4096, TBW_SHIFT = 12;

  /** Calls fn(name, argsText) -> replacement for every call to `name(...)` with balanced parentheses. */
  function rewriteCalls(src, name, fn) {
    const rx = new RegExp('\\b' + name + '\\s*\\(', 'g');
    let out = '', last = 0, m;
    while ((m = rx.exec(src))) {
      let depth = 1, i = m.index + m[0].length;
      for (; i < src.length && depth; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
      }
      if (depth) break;
      const args = src.slice(m.index + m[0].length, i - 1);
      const r = fn(args);
      if (r == null) continue;
      out += src.slice(last, m.index) + r;
      last = i;
      rx.lastIndex = i;
    }
    return out + src.slice(last);
  }
  function splitArgs(args) {
    const parts = [];
    let depth = 0, start = 0;
    for (let i = 0; i < args.length; i++) {
      const ch = args[i];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === ',' && !depth) { parts.push(args.slice(start, i)); start = i + 1; }
    }
    parts.push(args.slice(start));
    return parts.map((s) => s.trim());
  }

  /** GLSL source Java compiled (desktop GLSL, Vulkan bindings added by shaders.js) -> GLSL ES 3.00. */
  function toES(src, stage, texelBuffers) {
    let s = src;
    s = s.replace(/^[ \t]*#[ \t]*version[^\n]*\n?/m, '');
    s = s.replace(/^[ \t]*#[ \t]*extension[^\n]*$/gm, '');
    s = s.replace(/^[ \t]*#[ \t]*line[ \t]+\d+[ \t]+"[^"\n]*"[^\n]*$/gm, '');
    // layout qualifiers: no set/binding in ES; varyings match by name, and vertex inputs are bound by name
    s = s.replace(/layout\s*\(([^)]*)\)(\s*(?:(?:flat|smooth|noperspective|centroid|highp|mediump|lowp|invariant)\s+)*)(in|out|uniform|buffer)\b/g,
      (all, inner, quals, kind) => {
        let parts = inner.split(',').map((p) => p.trim()).filter((p) => p && !/^(set|binding)\s*=/.test(p));
        if (kind === 'in' || (kind === 'out' && stage === 'vertex')) parts = parts.filter((p) => !/^location\s*=/.test(p));
        return (parts.length ? 'layout(' + parts.join(', ') + ')' : '') + quals + kind;
      });
    s = s.replace(/\bnoperspective\s+/g, '');
    // Vulkan GLSL built-ins (shaderc accepted them) -> GL names. WebGL has no base vertex, and
    // the backend folds baseVertex into the attribute offsets, so gl_VertexID is the same index.
    s = s.replace(/\bgl_VertexIndex\b/g, 'gl_VertexID').replace(/\bgl_InstanceIndex\b/g, 'gl_InstanceID');
    // texel buffers -> 2D integer/float textures addressed by element index
    for (const [name, tb] of texelBuffers) {
      const rx = new RegExp('\\buniform\\s+(?:(?:highp|mediump|lowp)\\s+)?([iu]?)samplerBuffer\\s+' + name + '\\s*;');
      s = s.replace(rx, (all, p) => 'uniform highp ' + p + 'sampler2D ' + name + ';');
      s = rewriteCalls(s, 'texelFetch', (args) => {
        const a = splitArgs(args);
        if (a[0] !== name || a.length !== 2) return null;
        return 'texelFetch(' + name + ', mc_tb(int(' + a[1] + ')), 0)';
      });
      void tb;
    }
    if (PLAIN_UBO) s = plainBlocks(s);
    let head = GLSL_HEADER;
    if (texelBuffers.size) head += 'ivec2 mc_tb(int i) { return ivec2(i & ' + (TBW - 1) + ', i >> ' + TBW_SHIFT + '); }\n';
    if (stage === 'vertex' && !W.ext.clip) {
      // renderpearl's zero-to-one clip depth -> GL's -1..1, same window depth
      const before = s;
      s = s.replace(/\bvoid\s+main\s*\(\s*(?:void)?\s*\)/, 'void mc_main()');
      if (s !== before) s += '\nvoid main() { mc_main(); gl_Position.z = 2.0 * gl_Position.z - gl_Position.w; }\n';
    }
    return head + s;
  }

  // ---- Uniform blocks as plain uniform arrays (?ubo=plain|block).
  // `layout(std140) uniform B { mat4 M; vec4 C; int I; }` becomes `uniform highp vec4 mcU_B[n]`
  // (plus an ivec4 twin for the integer members) and one macro per member that reads its std140
  // slot, so the bytes Java wrote are passed unchanged with uniform4fv. Safari on the iOS Simulator
  // loses the WebGL context on the first draw that reads any uniform block (see
  // scripts/ios_gltest.html); the game can only run there with plain uniforms.
  const STD140 = { float: [4, 4, 'f'], int: [4, 4, 'i'], uint: [4, 4, 'u'], bool: [4, 4, 'b'],
    vec2: [8, 8, 'f'], vec3: [16, 12, 'f'], vec4: [16, 16, 'f'], ivec2: [8, 8, 'i'], ivec3: [16, 12, 'i'], ivec4: [16, 16, 'i'],
    uvec2: [8, 8, 'u'], uvec3: [16, 12, 'u'], uvec4: [16, 16, 'u'], mat2: [16, 32, 'm'], mat3: [16, 48, 'm'], mat4: [16, 64, 'm'] };
  let PLAIN_UBO = false;
  /** Rewrites every uniform block of the source; throws when a block has a member it cannot place. */
  function plainBlocks(src) {
    return src.replace(/(?:layout\s*\([^)]*\)\s*)?\buniform\s+(\w+)\s*\{([^}]*)\}\s*;/g, (all, block, body) => {
      const text = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      let off = 0, ints = false;
      const defs = [];
      for (const decl of text.split(';').map((d) => d.trim()).filter(Boolean)) {
        const m = /^(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(.+)$/s.exec(decl);
        const ty = m && STD140[m[1]];
        if (!ty) throw new Error('uniform block ' + block + ': cannot lower "' + decl + '"');
        for (const name of m[2].split(',').map((n) => n.trim())) {
          if (!/^\w+$/.test(name)) throw new Error('uniform block ' + block + ': cannot lower "' + name + '"');
          off = Math.ceil(off / ty[0]) * ty[0];
          const slot = off >> 4, first = (off & 15) >> 2;
          const count = Number(/[234]$/.exec(m[1]) || 1);
          const u = 'mcU_' + block, iu = 'mcI_' + block;
          let e;
          if (ty[2] === 'm') {
            const sw = '.xyzw'.slice(0, count + 1);
            const cols = [];
            for (let c = 0; c < count; c++) cols.push(u + '[' + (slot + c) + ']' + (count === 4 ? '' : sw));
            e = m[1] + '(' + cols.join(', ') + ')';
          } else {
            const sw = '.' + 'xyzw'.slice(first, first + count);
            if (ty[2] === 'f') e = u + '[' + slot + ']' + (count === 4 ? '' : sw);
            else {
              ints = true;
              const v = iu + '[' + slot + ']' + (count === 4 ? '' : sw);
              e = ty[2] === 'i' ? v : ty[2] === 'b' ? '(' + v + ' != 0)' : m[1] + '(' + v + ')';
            }
          }
          defs.push('#define ' + name + ' ' + e);
          off += ty[1];
        }
      }
      const n = Math.max(1, Math.ceil(off / 16));
      return '\nuniform highp vec4 mcU_' + block + '[' + n + '];\n'
        + (ints ? 'uniform highp ivec4 mcI_' + block + '[' + n + '];\n' : '') + defs.join('\n') + '\n';
    });
  }

  // ---- GLSL ES repair: desktop GLSL converts int to float implicitly, GLSL ES does not.
  // Lines the compiler rejects get their int operands cast (uv / 256.0 -> vec2(uv) / 256.0) and
  // integer literals in float context written as floats; then the shader is compiled again.
  const REPAIRED = new Map();
  const INT_TYPES = { int: 'float', uint: 'float', ivec2: 'vec2', ivec3: 'vec3', ivec4: 'vec4', uvec2: 'vec2', uvec3: 'vec3', uvec4: 'vec4' };
  function intDecls(src) {
    const out = new Map();
    const rx = /\b(u?int|[iu]vec[234])\s+([A-Za-z_]\w*)\s*(?=[;,=)\[])/g;
    let m;
    while ((m = rx.exec(src))) if (!out.has(m[2])) out.set(m[2], m[1]);
    // integer members of blocks lowered by plainBlocks
    const mx = /^#define (\w+) \(?mcI_\w+\[\d+\](?:\.(\w+))?$/gm;
    while ((m = mx.exec(src))) { const c = m[2] ? m[2].length : 4; out.set(m[1], c === 1 ? 'int' : 'ivec' + c); }
    out.set('gl_VertexID', 'int');
    out.set('gl_InstanceID', 'int');
    return out;
  }
  const FLOAT_LIT = '(?:\\d+\\.\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
  function castInts(line, ints, broad) {
    let out = line;
    for (const [name, type] of ints) {
      if (out.indexOf(name) < 0) continue;
      const to = INT_TYPES[type];
      const rxs = broad
        ? [new RegExp('(?<![\\w.])' + name + '(?![\\w\\[(.])(?=\\s*[-+*/)<>,;]|\\s*$)', 'g')]
        : [new RegExp('(?<![\\w.])' + name + '(?![\\w\\[(.])(?=\\s*[-+*/]\\s*(?:' + FLOAT_LIT + '|vec[234]\\(|float\\())', 'g'),
          new RegExp('(?<=(?:' + FLOAT_LIT + '|\\))\\s*[-+*/]\\s*)' + name + '(?![\\w\\[(.])', 'g')];
      for (const rx of rxs) out = out.replace(rx, (m0, off, str) => {
        // already cast, or a declaration of the variable itself
        if (/(?:float|vec[234])\(\s*$/.test(str.slice(0, off)) || new RegExp('\\b' + type + '\\s*$').test(str.slice(0, off))) return m0;
        return to + '(' + name + ')';
      });
    }
    return out;
  }
  function floatLits(line) {
    const eq = line.indexOf('=');
    const head = eq >= 0 ? line.slice(0, eq + 1) : '';
    let tail = eq >= 0 ? line.slice(eq + 1) : line;
    let depth = 0, out = '';
    for (let i = 0; i < tail.length; i++) {
      const ch = tail[i];
      if (ch === '[') depth++;
      if (ch === ']') depth--;
      if (!depth && /\d/.test(ch) && !/[\w.]/.test(tail[i - 1] || '')) {
        let j = i;
        while (j < tail.length && /\d/.test(tail[j])) j++;
        if (!/[\w.]/.test(tail[j] || '')) { out += tail.slice(i, j) + '.0'; i = j - 1; continue; }
      }
      out += ch;
    }
    return head + out;
  }
  function repairES(src, log) {
    const lines = src.split('\n');
    const ints = intDecls(src);
    let changed = false;
    const rx = /ERROR: \d+:(\d+): (.*)/g;
    let m;
    const seen = new Set();
    while ((m = rx.exec(log))) {
      const n = Number(m[1]) - 1, msg = m[2];
      if (n < 0 || n >= lines.length || seen.has(n)) continue;
      const intVsFloat = /int/.test(msg) && /float/.test(msg);
      const overload = /no matching overloaded function/.test(msg);
      if (!intVsFloat && !overload && !/cannot convert/.test(msg)) continue;
      seen.add(n);
      let line = castInts(lines[n], ints, false);
      if (line === lines[n] && /of type '[^']*\bint' and a right operand of type '[^']*float/.test(msg)) {
        line = line.replace(new RegExp('(?<![\\w)])(\\([^()]*\\))(\\s*[-+*/]\\s*' + FLOAT_LIT + ')', 'g'), 'float$1$2');
      }
      if (line === lines[n] && /left-hand operand of type '[^']*float[^']*' and a right operand of type '[^']*\bint'/.test(msg)) {
        line = line.replace(new RegExp('(' + FLOAT_LIT + '\\s*[-+*/]\\s*)(\\([^()]*\\))', 'g'), '$1float$2');
      }
      if (line === lines[n] && /operand of type 'const (u?int)'/.test(msg)) line = floatLits(lines[n]);
      if (line === lines[n]) line = castInts(lines[n], ints, true);
      if (line === lines[n] && (/cannot convert from '[^']*int[^']*' to '[^']*(float|vec)/.test(msg) || overload)) line = floatLits(lines[n]);
      if (line !== lines[n]) { lines[n] = line; changed = true; }
    }
    return changed ? lines.join('\n') : null;
  }
  /** Compile, and on failure repair and compile again (a few rounds); the result is remembered per source. */
  function compileRepaired(type, src) {
    const gl = W.gl;
    const known = REPAIRED.get(src);
    let code = known || src;
    for (let round = 0; round < 6; round++) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, code);
      gl.compileShader(sh);
      if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        if (code !== src) { REPAIRED.set(src, code); W.stats.repaired++; }
        return { sh, code, ok: true };
      }
      const log = gl.getShaderInfoLog(sh) || '';
      const fixed = repairES(code, log);
      if (!fixed || round === 5) return { sh, code, ok: false, log };
      gl.deleteShader(sh);
      code = fixed;
    }
    return { sh: null, code, ok: false, log: 'repair failed' };
  }

  const SPV_INPUT = 1, DEC_LOCATION = 30, DEC_BUILTIN = 11;
  /** Vertex shader input names by location, from the SPIR-V Java hands over (locations already relocated). */
  function vertexInputs(words) {
    const S = globalThis.__mcShaders;
    const m = S.parse(words);
    const out = [];
    for (const v of m.vars) {
      if (v.storage !== SPV_INPUT) continue;
      const d = m.decor[v.id] || {};
      if (d[DEC_BUILTIN] || !d[DEC_LOCATION]) continue;
      const name = m.names[v.id];
      if (name) out.push({ name, location: d[DEC_LOCATION].value });
    }
    return out;
  }

  const COMPARE = ['ALWAYS', 'LESS', 'LEQUAL', 'EQUAL', 'NOTEQUAL', 'GEQUAL', 'GREATER', 'NEVER'];
  const BLEND_FACTOR = { CONSTANT_ALPHA: 'CONSTANT_ALPHA', CONSTANT_COLOR: 'CONSTANT_COLOR', DST_ALPHA: 'DST_ALPHA', DST_COLOR: 'DST_COLOR',
    ONE: 'ONE', ONE_MINUS_CONSTANT_ALPHA: 'ONE_MINUS_CONSTANT_ALPHA', ONE_MINUS_CONSTANT_COLOR: 'ONE_MINUS_CONSTANT_COLOR',
    ONE_MINUS_DST_ALPHA: 'ONE_MINUS_DST_ALPHA', ONE_MINUS_DST_COLOR: 'ONE_MINUS_DST_COLOR', ONE_MINUS_SRC_ALPHA: 'ONE_MINUS_SRC_ALPHA',
    ONE_MINUS_SRC_COLOR: 'ONE_MINUS_SRC_COLOR', SRC_ALPHA: 'SRC_ALPHA', SRC_ALPHA_SATURATE: 'SRC_ALPHA_SATURATE', SRC_COLOR: 'SRC_COLOR', ZERO: 'ZERO' };
  const BLEND_OP = { ADD: 'FUNC_ADD', SUBTRACT: 'FUNC_SUBTRACT', REVERSE_SUBTRACT: 'FUNC_REVERSE_SUBTRACT', MIN: 'MIN', MAX: 'MAX' };
  const TOPOLOGY = { LINES: 'LINES', DEBUG_LINES: 'LINES', DEBUG_LINE_STRIP: 'LINE_STRIP', POINTS: 'POINTS',
    TRIANGLES: 'TRIANGLES', TRIANGLE_STRIP: 'TRIANGLE_STRIP', TRIANGLE_FAN: 'TRIANGLE_FAN', QUADS: 'TRIANGLES' };
  // vertex format -> [components, type key, normalized, integer]
  const VF = {
    R8_UNORM: [1, 'UNSIGNED_BYTE', true], R8_SNORM: [1, 'BYTE', true], RG8_UNORM: [2, 'UNSIGNED_BYTE', true], RG8_SNORM: [2, 'BYTE', true],
    RGB8_UNORM: [3, 'UNSIGNED_BYTE', true], RGB8_SNORM: [3, 'BYTE', true], RGBA8_UNORM: [4, 'UNSIGNED_BYTE', true], RGBA8_SNORM: [4, 'BYTE', true],
    R16_UNORM: [1, 'UNSIGNED_SHORT', true], R16_SNORM: [1, 'SHORT', true], RG16_UNORM: [2, 'UNSIGNED_SHORT', true], RG16_SNORM: [2, 'SHORT', true],
    RGB16_UNORM: [3, 'UNSIGNED_SHORT', true], RGB16_SNORM: [3, 'SHORT', true], RGBA16_UNORM: [4, 'UNSIGNED_SHORT', true], RGBA16_SNORM: [4, 'SHORT', true],
    R8_UINT: [1, 'UNSIGNED_BYTE', false, true], R8_SINT: [1, 'BYTE', false, true], RG8_UINT: [2, 'UNSIGNED_BYTE', false, true],
    RG8_SINT: [2, 'BYTE', false, true], RGB8_UINT: [3, 'UNSIGNED_BYTE', false, true], RGB8_SINT: [3, 'BYTE', false, true],
    RGBA8_UINT: [4, 'UNSIGNED_BYTE', false, true], RGBA8_SINT: [4, 'BYTE', false, true],
    R16_UINT: [1, 'UNSIGNED_SHORT', false, true], R16_SINT: [1, 'SHORT', false, true], RG16_UINT: [2, 'UNSIGNED_SHORT', false, true],
    RG16_SINT: [2, 'SHORT', false, true], RGB16_UINT: [3, 'UNSIGNED_SHORT', false, true], RGB16_SINT: [3, 'SHORT', false, true],
    RGBA16_UINT: [4, 'UNSIGNED_SHORT', false, true], RGBA16_SINT: [4, 'SHORT', false, true],
    R32_UINT: [1, 'UNSIGNED_INT', false, true], R32_SINT: [1, 'INT', false, true], RG32_UINT: [2, 'UNSIGNED_INT', false, true],
    RG32_SINT: [2, 'INT', false, true], RGB32_UINT: [3, 'UNSIGNED_INT', false, true], RGB32_SINT: [3, 'INT', false, true],
    RGBA32_UINT: [4, 'UNSIGNED_INT', false, true], RGBA32_SINT: [4, 'INT', false, true],
    R16_FLOAT: [1, 'HALF_FLOAT', false], RG16_FLOAT: [2, 'HALF_FLOAT', false], RGB16_FLOAT: [3, 'HALF_FLOAT', false], RGBA16_FLOAT: [4, 'HALF_FLOAT', false],
    R32_FLOAT: [1, 'FLOAT', false], RG32_FLOAT: [2, 'FLOAT', false], RGB32_FLOAT: [3, 'FLOAT', false], RGBA32_FLOAT: [4, 'FLOAT', false],
    RGB10A2_UNORM: [4, 'UNSIGNED_INT_2_10_10_10_REV', true],
  };

  function compile(gl, type, code, label) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, code);
    gl.compileShader(sh);
    return sh;
  }

  W.createPipeline = function (json) {
    const gl = W.gl;
    const desc = JSON.parse(json);
    trace('pipe ' + desc.name);
    const p = { kind: 'pipeline', desc, error: null, prog: null, linked: false, units: [], ubos: [], texel: new Map(), attribs: [] };
    const t0 = performance.now();
    try {
      const S = globalThis.__mcShaders;
      desc.uniforms.forEach((u, i) => { if (u.type === 'TEXEL_BUFFER') p.texel.set(u.name, { index: i, format: u.format }); });
      let vsrc = null, fsrc = null, inputs = [];
      for (const sh of desc.shaders) {
        const words = new Uint32Array(H().buffer.slice(sh.spv[0], sh.spv[0] + sh.spv[1]));
        const g = S.glslBySpv.get(S.spvKey(words));
        if (!g) throw new Error('GLSL source of the ' + sh.stage + ' shader is unknown (compiled before the page loaded?)');
        if (sh.stage === 'vertex') { vsrc = toES(g.source, 'vertex', p.texel); inputs = vertexInputs(words); }
        else fsrc = toES(g.source, 'fragment', p.texel);
      }
      if (!vsrc) throw new Error('no vertex shader');
      if (!fsrc) fsrc = GLSL_HEADER + 'void main() {}\n';
      vsrc = REPAIRED.get(vsrc) || vsrc;
      fsrc = REPAIRED.get(fsrc) || fsrc;
      // Compiled on first use (or by warmPrograms between frames), not here: the client creates
      // every pipeline it might ever need while it boots (~200), and compiling them all at once
      // lost the WebGL context in Safari on the iOS Simulator before the second frame.
      Object.assign(p, { vsrc, fsrc, inputs });
      UNCOMPILED.add(p);
    } catch (e) {
      p.error = String(e && e.message || e);
      console.warn('[WebGL2] pipeline ' + desc.name + ' unavailable: ' + p.error);
    }
    // fixed-function state
    const d = desc;
    const t = d.targets && d.targets.find((x) => x);
    p.mode = gl[TOPOLOGY[d.topology] || 'TRIANGLES'];
    p.cull = !!d.cull;
    p.mask = t ? (t.mask == null ? 15 : t.mask) : 15;
    p.blend = t && t.blend ? [gl[BLEND_OP[t.blend.color.op]], gl[BLEND_OP[t.blend.alpha.op]], gl[BLEND_FACTOR[t.blend.color.src]],
      gl[BLEND_FACTOR[t.blend.color.dst]], gl[BLEND_FACTOR[t.blend.alpha.src]], gl[BLEND_FACTOR[t.blend.alpha.dst]]] : null;
    p.blendKey = p.blend ? p.blend.join(',') : '';
    p.depth = d.depth ? { func: gl[COMPARE[d.depth.compare]], write: !!d.depth.write, scale: d.depth.biasScale || 0, units: d.depth.biasConst || 0 } : null;
    p.drawBuffers = (d.targets || []).map((x, i) => x ? gl.COLOR_ATTACHMENT0 + i : gl.NONE);
    p.vbs = d.vertexBuffers || [];
    W.stats.shaderMs += performance.now() - t0;
    W.stats.pipelines++;
    W.pipelines.add(p);
    return put(p);
  };

  const UNCOMPILED = new Set();
  /** Creates, compiles and links the pipeline's program (linking may finish in the background). */
  function startCompile(p) {
    UNCOMPILED.delete(p);
    if (p.prog || p.error) return;
    const gl = W.gl;
    const t0 = performance.now();
    const prog = gl.createProgram();
    const vs = compile(gl, gl.VERTEX_SHADER, p.vsrc, p.desc.name);
    const fs = compile(gl, gl.FRAGMENT_SHADER, p.fsrc, p.desc.name);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    for (const a of p.inputs) gl.bindAttribLocation(prog, a.location, a.name);
    gl.linkProgram(prog);
    Object.assign(p, { prog, vs, fs });
    W.stats.programs++;
    W.stats.shaderMs += performance.now() - t0;
    trace('compile ' + p.desc.name);
  }
  /** Between frames, compiles a few pipelines nobody has drawn with yet, so a later first use does not stall. */
  function warmPrograms() {
    if (!UNCOMPILED.size || W.frame < 120 || W.lost) return;
    let n = (W.frame % 4 === 0) ? 1 : 0;
    for (const p of UNCOMPILED) { if (n-- <= 0) break; startCompile(p); }
  }

  /** Link status and the program's uniform/attribute tables, the first time the pipeline is used. */
  function finishLink(p) {
    if (p.linked || p.error) return !p.error;
    const gl = W.gl;
    trace('link ' + p.desc.name);
    p.linked = true;
    if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS)) {
      // compile errors: repair the failing stage(s) and link again
      let retried = false;
      for (const [key, type] of [['vs', gl.VERTEX_SHADER], ['fs', gl.FRAGMENT_SHADER]]) {
        if (gl.getShaderParameter(p[key], gl.COMPILE_STATUS)) continue;
        const srcKey = key === 'vs' ? 'vsrc' : 'fsrc';
        const r = compileRepaired(type, p[srcKey]);
        if (!r.ok) continue;
        gl.detachShader(p.prog, p[key]);
        gl.deleteShader(p[key]);
        gl.attachShader(p.prog, r.sh);
        p[key] = r.sh;
        p[srcKey] = r.code;
        retried = true;
      }
      if (retried) gl.linkProgram(p.prog);
    }
    if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS)) {
      const log = (gl.getShaderInfoLog(p.vs) || '') + (gl.getShaderInfoLog(p.fs) || '') + (gl.getProgramInfoLog(p.prog) || '');
      p.error = 'GLSL ES: ' + log.trim().split('\n').slice(0, 8).join(' | ');
      W.stats.programErrors++;
      if (W.errors.length < 50) W.errors.push(p.desc.name + ': ' + p.error);
      console.warn('[WebGL2] pipeline ' + p.desc.name + ' failed to link: ' + p.error);
      for (const [key, srcKey] of [['vs', 'vsrc'], ['fs', 'fsrc']]) {
        const slog = gl.getShaderInfoLog(p[key]) || '';
        const lines = slog.match(/ERROR: \d+:(\d+)/g) || [];
        const src = (p[srcKey] || '').split('\n');
        for (const l of lines.slice(0, 3)) {
          const n = Number(l.replace(/^ERROR: \d+:/, '')) - 1;
          console.warn('[WebGL2]   ' + key + ' ' + l + ' -> ' + [src[n - 1], src[n], src[n + 1]].map((x) => (x || '').trim().slice(0, 160)).join(' // '));
        }
      }
      return false;
    }
    gl.useProgram(p.prog);
    st.prog = p.prog;
    p.desc.uniforms.forEach((u, i) => {
      if (u.type === 'UNIFORM_BUFFER' && PLAIN_UBO) {
        const f = gl.getUniformLocation(p.prog, 'mcU_' + u.name + '[0]'), n = gl.getUniformLocation(p.prog, 'mcI_' + u.name + '[0]');
        if (!f && !n) return;
        // both arrays span the whole block, but the linker may trim the unused end of either
        let slots = 0;
        for (let k = 0, c = gl.getProgramParameter(p.prog, gl.ACTIVE_UNIFORMS); k < c; k++) {
          const a = gl.getActiveUniform(p.prog, k);
          if (a && (a.name === 'mcU_' + u.name + '[0]' || a.name === 'mcI_' + u.name + '[0]')) slots = Math.max(slots, a.size);
        }
        const ints = new Int32Array(slots * 4);
        p.ubos.push({ i, size: slots * 16, f, n, ints, floats: new Float32Array(ints.buffer), set: false });
      } else if (u.type === 'UNIFORM_BUFFER') {
        const idx = gl.getUniformBlockIndex(p.prog, u.name);
        if (idx !== gl.INVALID_INDEX && idx !== 0xffffffff) {
          gl.uniformBlockBinding(p.prog, idx, i);
          p.ubos.push({ i, size: gl.getActiveUniformBlockParameter(p.prog, idx, gl.UNIFORM_BLOCK_DATA_SIZE) });
        }
      } else {
        const loc = gl.getUniformLocation(p.prog, u.name);
        if (loc) { gl.uniform1i(loc, i); p.units.push({ i, texel: u.type === 'TEXEL_BUFFER' }); }
      }
    });
    // attribute pointers: one entry per vertex attribute the program really reads
    const active = new Map();
    const n = gl.getProgramParameter(p.prog, gl.ACTIVE_ATTRIBUTES);
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveAttrib(p.prog, i);
      if (!a || a.name.startsWith('gl_')) continue;
      const loc = gl.getAttribLocation(p.prog, a.name);
      const integer = [gl.INT, gl.INT_VEC2, gl.INT_VEC3, gl.INT_VEC4, gl.UNSIGNED_INT, gl.UNSIGNED_INT_VEC2,
        gl.UNSIGNED_INT_VEC3, gl.UNSIGNED_INT_VEC4].includes(a.type);
      active.set(loc, integer);
    }
    for (const a of p.desc.attribs) {
      if (!active.has(a.location)) continue;
      const vf = VF[a.format];
      if (!vf) { console.warn('[WebGL2] unsupported vertex format ' + a.format + ' in ' + p.desc.name); continue; }
      const vb = p.vbs.find((x) => x.slot === a.slot) || { stride: 0, step: 0 };
      p.attribs.push({ loc: a.location, slot: a.slot, offset: a.offset, size: vf[0], type: gl[vf[1]], norm: !!vf[2],
        integer: active.get(a.location) && !!vf[3], stride: vb.stride, divisor: vb.step || 0 });
    }
    // Pipelines with the same vertex format share pointer state: compare by layout, not by object.
    for (const a of p.attribs) a.key = [a.size, a.type, a.norm, a.integer, a.stride].join(',');
    p.vaoLayout = p.attribs.map((a) => a.loc + '/' + a.key + '/' + a.divisor).join(';');
    p.attribMask = p.attribs.map((a) => a.loc);
    return true;
  }

  W.pipelineError = (id) => (W.obj[id] && W.obj[id].error) || '';
  W.destroyPipeline = function (id) {
    const p = W.obj[id];
    if (!p) return;
    W.pipelines.delete(p);
    const gl = W.gl;
    UNCOMPILED.delete(p);
    if (p.prog) { if (st.prog === p.prog) st.prog = null; if (st.pipe === p) st.pipe = null; gl.deleteProgram(p.prog); }
    if (p.vs) gl.deleteShader(p.vs);
    if (p.fs) gl.deleteShader(p.fs);
    p.desc = null;
    release(id);
  };

  // ------------------------------------------------------------------ passes and draws
  let pass = null;   // {width, height, area, pipeline, vertex: [[obj, offset]], index: [obj, is32], scissor}
  function endPass() { pass = null; }

  const beginPassCache = new Map();
  W.beginPass = function (json) {
    let d = beginPassCache.get(json);
    if (!d) {
      d = JSON.parse(json);
      if (beginPassCache.size > 512) beginPassCache.clear();
      beginPassCache.set(json, d);
    }
    const gl = W.gl;
    const colors = d.colors.map((c) => {
      if (!c) return null;
      const v = W.obj[c[0]];
      return v ? [v.t, v.baseMip, c[1] | 0] : null;
    });
    let depth = null;
    if (d.depth) { const v = W.obj[d.depth[0]]; if (v) depth = [v.t, v.baseMip]; }
    const e = fboFor(colors, depth);
    bindDrawFbo(e.fbo);
    if (W.frame < 4) trace('pass ' + e.key);
    const first = colors.find((c) => c) || (depth ? [depth[0], depth[1]] : null);
    const tw = first ? Math.max(1, first[0].w >> first[1]) : 1, th = first ? Math.max(1, first[0].h >> first[1]) : 1;
    if (st.vw !== tw || st.vh !== th) { gl.viewport(0, 0, tw, th); st.vw = tw; st.vh = th; }
    // load-op clears cover the whole attachment
    let cleared = false;
    d.colors.forEach((c, i) => {
      if (!c || !c[2] || !colors[i]) return;
      if (!cleared) { setScissorTest(false); cleared = true; }
      setMask(15);
      const k = colors[i][0].f.kind;
      const val = [c[3], c[4], c[5], c[6]];
      if (k === 'i') gl.clearBufferiv(gl.COLOR, i, new Int32Array(val.map(Math.trunc)));
      else if (k === 'u') gl.clearBufferuiv(gl.COLOR, i, new Uint32Array(val.map((x) => Math.max(0, Math.trunc(x)))));
      else gl.clearBufferfv(gl.COLOR, i, val);
    });
    if (d.depth && d.depth[1] && depth) {
      if (!cleared) { setScissorTest(false); cleared = true; }
      setDepthMask(true);
      if (depth[0].f.kind === 'ds') gl.clearBufferfi(gl.DEPTH_STENCIL, 0, d.depth[2], 0);
      else gl.clearBufferfv(gl.DEPTH, 0, [d.depth[2]]);
    }
    const r = clampRect(d.area, tw, th);
    pass = { width: tw, height: th, area: d.area, pipeline: null, vertex: [], index: null, scissor: r, fboOk: e.ok, hasDepth: !!depth,
      colorCount: colors.length };
    setScissorTest(true);
    setScissorRect(r[0], r[1], r[2], r[3]);
    W.stats.passes++;
  };
  function clampRect(r, tw, th) {
    const x = Math.max(0, Math.min(r[0], tw)), y = Math.max(0, Math.min(r[1], th));
    return [x, y, Math.max(0, Math.min(r[2], tw - x)), Math.max(0, Math.min(r[3], th - y))];
  }
  W.endPass = function () { endPass(); };

  W.setPipeline = function (id) { if (pass) pass.pipeline = W.obj[id]; };
  W.setVertexBuffer = function (slot, bufId, offset) {
    if (!pass) return;
    pass.vertex[slot] = bufId ? [W.obj[bufId], offset] : null;
  };
  W.setIndexBuffer = function (bufId, is32) {
    if (!pass) return;
    pass.index = bufId ? [W.obj[bufId], is32] : null;
  };
  W.setScissor = function (enabled, x, y, w, h) {
    if (!pass) return;
    const r = enabled ? clampRect([x, y, w, h], pass.width, pass.height) : clampRect(pass.area, pass.width, pass.height);
    pass.scissor = r;
    setScissorRect(r[0], r[1], r[2], r[3]);
  };

  const MAX_UNIFORMS = 64;
  const uKind = new Int32Array(MAX_UNIFORMS), uA = new Int32Array(MAX_UNIFORMS), uB = new Float64Array(MAX_UNIFORMS), uC = new Float64Array(MAX_UNIFORMS);
  W.setUniformBuffer = function (i, bufId, offset, size) {
    if (i < 0 || i >= MAX_UNIFORMS) return;
    uKind[i] = 1; uA[i] = bufId; uB[i] = offset; uC[i] = size;
  };
  W.setUniformTexture = function (i, viewId, samplerId) {
    if (i < 0 || i >= MAX_UNIFORMS) return;
    uKind[i] = 2; uA[i] = viewId; uB[i] = samplerId;
  };
  W.clearUniforms = function (count) { uKind.fill(0, 0, Math.min(MAX_UNIFORMS, count | 0)); };

  function applyPipelineState(p) {
    const gl = W.gl;
    if (st.prog !== p.prog) { gl.useProgram(p.prog); st.prog = p.prog; }
    st.pipe = p;
    const bk = p.blendKey;
    if (st.blend !== bk) {
      if (!p.blend) gl.disable(gl.BLEND);
      else {
        if (!st.blend) gl.enable(gl.BLEND);
        gl.blendEquationSeparate(p.blend[0], p.blend[1]);
        gl.blendFuncSeparate(p.blend[2], p.blend[3], p.blend[4], p.blend[5]);
      }
      st.blend = bk;
    }
    const dOn = !!p.depth;
    if (st.depthOn !== dOn) { dOn ? gl.enable(gl.DEPTH_TEST) : gl.disable(gl.DEPTH_TEST); st.depthOn = dOn; }
    if (dOn) {
      if (st.depthFunc !== p.depth.func) { gl.depthFunc(p.depth.func); st.depthFunc = p.depth.func; }
      setDepthMask(p.depth.write);
      const poly = (p.depth.scale || p.depth.units) ? p.depth.scale + ',' + p.depth.units : '';
      if (st.poly !== poly) {
        if (!poly) gl.disable(gl.POLYGON_OFFSET_FILL);
        else { if (!st.poly) gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(p.depth.scale, p.depth.units); }
        st.poly = poly;
      }
    } else if (st.poly) { gl.disable(gl.POLYGON_OFFSET_FILL); st.poly = ''; }
    if (st.cull !== p.cull) { p.cull ? gl.enable(gl.CULL_FACE) : gl.disable(gl.CULL_FACE); st.cull = p.cull; }
    setMask(p.mask);
  }

  function texelTexture(b, off, size, format) {
    const gl = W.gl;
    const fmt = glFormats()[format] || glFormats().R8_SINT;
    const bpt = fmt[3];
    const n = Math.floor(size / bpt);
    const key = off + ':' + size + ':' + b.version;
    let tb = b.texel;
    if (tb && tb.key === key) return tb;
    const rows = Math.max(1, Math.ceil(n / TBW));
    if (!tb || tb.rows !== rows || tb.ifmt !== fmt[0]) {
      if (tb) gl.deleteTexture(tb.tex);
      tb = b.texel = { tex: gl.createTexture(), rows, ifmt: fmt[0], key: '' };
      const t = { tex: tb.tex, target: gl.TEXTURE_2D };
      bindForEdit(t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, fmt[0], TBW, rows);
    }
    const src = b.chunk ? b.chunk.shadow + off : b.shadow ? b.shadow + off : 0;
    if (src) {
      const bytes = new Uint8Array(TBW * rows * bpt);
      bytes.set(H().u8.subarray(src, src + n * bpt));
      bindUnpack(null);
      bindForEdit({ tex: tb.tex, target: gl.TEXTURE_2D });
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TBW, rows, fmt[1], fmt[2], viewFor(fmt[2], bytes));
    }
    tb.key = key;
    return tb;
  }

  /** Plain-uniform mode: the block's bytes from the buffer's CPU copy, sent only when they changed for this program. */
  function plainBlock(u, b, off) {
    const base = b.chunk ? b.chunk.shadow : b.shadow;
    if (!base) return false;
    const src = H().i32, at = (base + off) >>> 2, w = u.ints;
    const n = Math.min(w.length, ((b.chunk ? b.chunk.size : b.size) - off) >> 2);
    let k = 0;
    if (u.set) while (k < n && w[k] === src[at + k]) k++;
    if (u.set && k >= n) return true;
    for (; k < n; k++) w[k] = src[at + k];
    u.set = true;
    if (u.f) W.gl.uniform4fv(u.f, u.floats);
    if (u.n) W.gl.uniform4iv(u.n, u.ints);
    return true;
  }

  /** Bind uniforms and textures for the pipeline's next draw; false when the draw must be skipped. */
  function bindResources(p) {
    const gl = W.gl, obj = W.obj;
    const us = p.desc.uniforms;
    for (let k = 0; k < p.ubos.length; k++) {
      const i = p.ubos[k].i;
      if (uKind[i] !== 1) return false;
      const b = obj[uA[i]];
      if (!b) return false;
      const off = uB[i];
      if (PLAIN_UBO) { if (!plainBlock(p.ubos[k], b, off)) return false; continue; }
      let size = Math.max(uC[i], p.ubos[k].size);
      size = Math.min(Math.ceil(size / 16) * 16, (b.chunk ? b.chunk.size : b.size) - off);
      let glb = b.glbuf, boff = off;
      if (b.chunk || b.uniformMode) {
        const sg = b.chunk ? chunkSeg(b.chunk, off, off + size) : uniformSeg(b, off, size);
        glb = sg.buf;
        boff = off - sg.from;
        size = Math.min(size, sg.to - off);
      }
      if (!glb) return false;
      const cur = st.ubo[i];
      if (!cur || cur[0] !== glb || cur[1] !== boff || cur[2] !== size) {
        gl.bindBufferRange(gl.UNIFORM_BUFFER, i, glb, boff, size);
        st.ubo[i] = [glb, boff, size];
      }
    }
    for (let k = 0; k < p.units.length; k++) {
      const u = p.units[k], i = u.i;
      let tex, target, sampler;
      if (u.texel) {
        if (uKind[i] !== 1) return false;
        const b = obj[uA[i]];
        if (!b) return false;
        const tb = texelTexture(b, uB[i], uC[i], us[i].format);
        tex = tb.tex; target = gl.TEXTURE_2D; sampler = null;
      } else {
        if (uKind[i] !== 2) return false;
        const v = obj[uA[i]], s = obj[uB[i]];
        if (!v || !v.t || v.t.dead) return false;
        const t = v.t;
        tex = t.tex; target = t.target;
        const k2 = t.f.kind;
        sampler = s ? (k2 === 'f' ? s.s : s.nearest) : null;
        // a view is a mip range of the texture
        const maxL = v.baseMip + v.mipCount - 1;
        if (t.base !== v.baseMip || t.max !== maxL) {
          activeUnit(i);
          if (st.unitTex[i] !== tex) { gl.bindTexture(target, tex); st.unitTex[i] = tex; st.unitTarget[i] = target; }
          gl.texParameteri(target, gl.TEXTURE_BASE_LEVEL, v.baseMip);
          gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, maxL);
          t.base = v.baseMip; t.max = maxL;
          W.stats.levelChanges++;
        }
      }
      if (st.unitTex[i] !== tex || st.unitTarget[i] !== target) {
        activeUnit(i);
        if (st.unitTarget[i] !== undefined && st.unitTarget[i] !== target && st.unitTex[i]) gl.bindTexture(st.unitTarget[i], null);
        gl.bindTexture(target, tex);
        st.unitTex[i] = tex; st.unitTarget[i] = target;
      }
      if (st.unitSampler[i] !== sampler) { gl.bindSampler(i, sampler); st.unitSampler[i] = sampler; }
    }
    return true;
  }

  /** Attribute pointers for the draw; baseVertex/firstInstance are folded into the offsets (no base-vertex draws in WebGL2). */
  // Vertex array objects for draws whose vertex data sits in persistent buffers (chunk sections,
  // static meshes): binding one replaces a vertexAttribPointer per attribute, which in Safari is a
  // round trip to the GPU process (~15 us each, ~600 a frame). Keyed by the pipeline's vertex
  // layout and each attribute's buffer and offset, so a section drawn every frame keeps its VAO.
  // Transient vertex data (different offsets every frame) keeps using the scratch VAO (W.vao).
  const USE_VAOS = !/[?&]vao=0/.test((globalThis.location && location.search) || '');
  let SCRATCH = null;
  const VAOS = new Map();
  let bufSerial = 0;
  function dropVaos() {
    const gl = W.gl;
    for (const e of VAOS.values()) gl.deleteVertexArray(e.vao);
    VAOS.clear();
  }
  function dropVaosOf(glb) {
    const keys = glb && glb.__mcVaos;
    if (!keys) return;
    const gl = W.gl;
    for (const k of keys) {
      const e = VAOS.get(k);
      if (!e) continue;
      VAOS.delete(k);
      if (st.vaoEntry === e) { gl.bindVertexArray(W.vao); st.vaoEntry = SCRATCH; }
      gl.deleteVertexArray(e.vao);
    }
    glb.__mcVaos = null;
  }
  function useScratch() {
    if (st.vaoEntry !== SCRATCH) { W.gl.bindVertexArray(W.vao); st.vaoEntry = SCRATCH; }
  }
  function bindCachedVao(p, baseVertex, firstInstance) {
    const gl = W.gl;
    let key = p.vaoLayout;
    for (let k = 0; k < p.attribs.length; k++) {
      const a = p.attribs[k];
      const vb = pass.vertex[a.slot];
      if (!vb || !vb[0] || vb[0].chunk || !vb[0].glbuf) return 0;
      const glb = vb[0].glbuf;
      if (!glb.__mcId) glb.__mcId = ++bufSerial;
      key += '|' + glb.__mcId + ':' + (vb[1] + a.offset + (a.divisor ? firstInstance * a.stride : baseVertex * a.stride));
    }
    let e = VAOS.get(key);
    if (!e) {
      if (VAOS.size >= 4096) dropVaos();
      e = { vao: gl.createVertexArray(), elem: undefined };
      gl.bindVertexArray(e.vao);
      st.vaoEntry = e;
      for (let k = 0; k < p.attribs.length; k++) {
        const a = p.attribs[k];
        const vb = pass.vertex[a.slot];
        const glb = vb[0].glbuf;
        const off = vb[1] + a.offset + (a.divisor ? firstInstance * a.stride : baseVertex * a.stride);
        if (off < 0) { useScratch(); gl.deleteVertexArray(e.vao); return -1; }
        bindArrayBuf(glb);
        if (a.integer) gl.vertexAttribIPointer(a.loc, a.size, a.type, a.stride, off);
        else gl.vertexAttribPointer(a.loc, a.size, a.type, a.norm, a.stride, off);
        if (a.divisor) gl.vertexAttribDivisor(a.loc, a.divisor);
        gl.enableVertexAttribArray(a.loc);
        (glb.__mcVaos || (glb.__mcVaos = [])).push(key);
        W.stats.attribSets++;
      }
      VAOS.set(key, e);
      W.stats.vaosCreated = (W.stats.vaosCreated || 0) + 1;
      return 1;
    }
    if (st.vaoEntry !== e) { gl.bindVertexArray(e.vao); st.vaoEntry = e; }
    return 1;
  }

  function bindAttribs(p, baseVertex, firstInstance) {
    if (USE_VAOS) {
      const r = bindCachedVao(p, baseVertex, firstInstance);
      if (r > 0) return true;
      if (r < 0) return false;
      useScratch();
    }
    const gl = W.gl;
    const want = p.attribMask;
    for (let loc = 0; loc < st.attrOn.length; loc++) {
      if (st.attrOn[loc] && !want.includes(loc)) { gl.disableVertexAttribArray(loc); st.attrOn[loc] = false; }
    }
    for (let k = 0; k < p.attribs.length; k++) {
      const a = p.attribs[k];
      const vb = pass.vertex[a.slot];
      if (!vb || !vb[0]) return false;
      const b = vb[0];
      let glb = b.glbuf, base = vb[1];
      if (b.chunk) { const sg = chunkSeg(b.chunk, vb[1], vb[1] + 1); glb = sg.buf; base = vb[1] - sg.from; }
      if (!glb) return false;
      const off = base + a.offset + (a.divisor ? firstInstance * a.stride : baseVertex * a.stride);
      if (off < 0) return false;
      const cur = st.attr[a.loc];
      if (!cur || cur[0] !== glb || cur[1] !== off || cur[2] !== a.key) {
        bindArrayBuf(glb);
        if (a.integer) gl.vertexAttribIPointer(a.loc, a.size, a.type, a.stride, off);
        else gl.vertexAttribPointer(a.loc, a.size, a.type, a.norm, a.stride, off);
        if (!cur || cur[3] !== a.divisor) gl.vertexAttribDivisor(a.loc, a.divisor);
        st.attr[a.loc] = [glb, off, a.key, a.divisor];
        W.stats.attribSets++;
      }
      if (!st.attrOn[a.loc]) { gl.enableVertexAttribArray(a.loc); st.attrOn[a.loc] = true; }
    }
    return true;
  }

  function prepare(baseVertex, firstInstance) {
    if (!pass || !pass.fboOk || W.lost) return null;
    const p = pass.pipeline;
    if (!p || p.error) return null;
    if (!p.prog) startCompile(p);
    if (!p.prog || !finishLink(p)) return null;
    applyPipelineState(p);
    if (!bindResources(p)) return null;
    if (!bindAttribs(p, baseVertex, firstInstance)) return null;
    return p;
  }

  W.draw = function (vertexCount, instanceCount, firstVertex, firstInstance) {
    const p = prepare(0, firstInstance);
    if (!p) return;
    const gl = W.gl;
    if (instanceCount > 1) gl.drawArraysInstanced(p.mode, firstVertex, vertexCount, instanceCount);
    else gl.drawArrays(p.mode, firstVertex, vertexCount);
    W.stats.draws++;
  };

  /** ELEMENT_ARRAY_BUFFER and byte offset for indices [firstIndex, firstIndex+count). */
  function indexSource(firstIndex, count) {
    const ib = pass.index;
    if (!ib || !ib[0]) return -1;
    const b = ib[0], isz = ib[1] ? 4 : 2;
    if (b.ebo) { bindElem(b.ebo); return firstIndex * isz; }
    if (b.chunk || b.shadow) {
      const base = b.chunk ? b.chunk.shadow : b.shadow;
      return streamIndices(base + firstIndex * isz, count * isz);
    }
    return -1;
  }

  W.drawIndexed = function (indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
    if (!pass || !pass.index) return;
    const p = prepare(baseVertex, firstInstance);
    if (!p) return;
    const gl = W.gl;
    const off = indexSource(firstIndex, indexCount);
    if (off < 0) return;
    const type = pass.index[1] ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    if (instanceCount > 1) gl.drawElementsInstanced(p.mode, indexCount, type, off, instanceCount);
    else gl.drawElements(p.mode, indexCount, type, off);
    W.stats.draws++;
  };

  W.multiDrawIndexed = function (addr, drawCount) {
    const dv = H().dv;
    for (let i = 0; i < drawCount; i++) {
      const a = addr + i * 12;
      W.drawIndexed(dv.getInt32(a + 4, true), 1, dv.getInt32(a, true), dv.getInt32(a + 8, true), 0);
    }
  };

  function indirectBytes(bufId, offset, size) {
    const b = W.obj[bufId];
    if (!b) return null;
    const base = b.chunk ? b.chunk.shadow : b.shadow;
    if (!base) return null;
    return new DataView(H().u8.slice(base + offset, base + offset + size).buffer);
  }
  W.drawIndexedIndirect = function (bufId, offset, drawCount) {
    const dv = indirectBytes(bufId, offset, drawCount * 20);
    if (!dv) return;
    for (let i = 0; i < drawCount; i++) {
      const o = i * 20;
      const n = dv.getUint32(o, true);
      if (n) W.drawIndexed(n, dv.getUint32(o + 4, true), dv.getUint32(o + 8, true), dv.getInt32(o + 12, true), dv.getUint32(o + 16, true));
    }
  };
  W.drawIndirect = function (bufId, offset, drawCount) {
    const dv = indirectBytes(bufId, offset, drawCount * 16);
    if (!dv) return;
    for (let i = 0; i < drawCount; i++) {
      const o = i * 16;
      const n = dv.getUint32(o, true);
      if (n) W.draw(n, dv.getUint32(o + 4, true), dv.getUint32(o + 8, true), dv.getUint32(o + 12, true));
    }
  };

  // ------------------------------------------------------------------ submit, fences, surface
  W.submit = function () {
    endPass();
    recycleTransient();
    W.stats.submits++;
    pollReadbacks();
  };

  W.createFence = function () {
    const gl = W.gl;
    W.submit();
    const f = { kind: 'fence', done: false, sync: null };
    if (W.lost) { f.done = true; return put(f); }
    f.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return put(f);
  };
  W.fenceDone = function (id) {
    const f = W.obj[id];
    if (!f || f.done) return true;
    if (W.lost) { f.done = true; return true; }
    const gl = W.gl;
    if (gl.getSyncParameter(f.sync, gl.SYNC_STATUS) === gl.SIGNALED) {
      gl.deleteSync(f.sync);
      f.sync = null;
      f.done = true;
    }
    return f.done;
  };
  W.fencePromise = function (id) {
    return new Promise((resolve) => {
      const tick = () => (W.fenceDone(id) ? resolve() : setTimeout(tick, 1));
      tick();
    });
  };
  W.destroyFence = function (id) {
    const f = W.obj[id];
    if (f && f.sync) W.gl.deleteSync(f.sync);
    release(id);
  };

  W.configureSurface = function (w, h, vsync) {
    W.vsync = vsync;
    return true;
  };

  W.blitToSurface = function (viewId) {
    const v = W.obj[viewId];
    if (!v || W.lost) return;
    endPass();
    const gl = W.gl, t = v.t;
    const e = fboFor([[t, v.baseMip, 0]], null);
    bindReadFbo(e.fbo);
    bindDrawFbo(null);
    setScissorTest(false);
    setMask(15);
    const sw = Math.max(1, t.w >> v.baseMip), sh = Math.max(1, t.h >> v.baseMip);
    const dw = gl.drawingBufferWidth, dh = gl.drawingBufferHeight;
    gl.blitFramebuffer(0, 0, sw, sh, 0, 0, dw, dh, gl.COLOR_BUFFER_BIT, sw === dw && sh === dh ? gl.NEAREST : gl.LINEAR);
    W.lastBlit = { t, level: v.baseMip, w: sw, h: sh };
    if (CAP.want.length) captureNow();
  };

  // exact-frame capture (screenshots): read the canvas in the same task that drew it
  const CAP = { want: [] };
  /** The last frame Java presented, read from its color texture (it stays intact, unlike the canvas). */
  W.captureFrame = function () {
    return new Promise((resolve, reject) => {
      if (!W.gl || W.lost) { reject(new Error('no WebGL2 context')); return; }
      const b = W.lastBlit;
      if (b && !b.t.dead) {
        try { resolve(readFrame(b)); } catch (e) { reject(e); }
        return;
      }
      CAP.want.push({ resolve, reject });
    });
  };
  function readFrame(b) {
    const gl = W.gl;
    endPass();
    bindReadFbo(fboFor([[b.t, b.level, 0]], null).fbo);
    bindPack(null);
    const w = b.w, h = b.h;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
    return { width: w, height: h, data: out };
  }
  function captureNow() {
    const gl = W.gl;
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    bindReadFbo(null);
    bindPack(null);
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
    for (const r of CAP.want.splice(0)) r.resolve({ width: w, height: h, data: out });
  }
  W.captureImage = async function (type, quality) {
    const f = await W.captureFrame();
    const c = document.createElement('canvas');
    c.width = f.width; c.height = f.height;
    c.getContext('2d').putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
    return c.toDataURL(type || 'image/jpeg', quality == null ? 0.92 : quality);
  };
  W.setShaders = function () { W.shaders = false; return false; };

  W.snapshot = function () {
    const s = W.stats;
    return {
      backend: 'webgl2', frame: W.frame, draws: s.draws, passes: s.passes, submits: s.submits,
      pipelines: s.pipelines, programs: s.programs, programErrors: s.programErrors, livePipelines: s.livePipelines,
      liveBuffers: s.liveBuffers, liveTextures: s.liveTextures, liveViews: s.liveViews, liveSamplers: s.liveSamplers,
      transientBytes: s.transientBytes, transientChunks: W.transient.length, objSlots: W.obj.length, freeSlots: W.free.length,
      fbos: FBOS.size, presentAvg: +W.presentAvg.toFixed(2), intervalAvg: +W.intervalAvg.toFixed(2), gpuAvg: +W.gpuAvg.toFixed(2),
      adapter: W.adapterName, fallback: W.isFallback,
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1,
      heapTotalMB: performance.memory ? Math.round(performance.memory.totalJSHeapSize / 1048576) : -1,
      nativeHeapMB: H() ? Math.round(H().inUse / 1048576) : -1, nativeHeapSizeMB: H() ? Math.round(H().size / 1048576) : -1,
      bufferWrites: s.bufferWrites, bufferWriteMB: +(s.bufferWriteBytes / 1048576).toFixed(1),
      textureWrites: s.textureWrites, textureWriteMB: +(s.textureWriteBytes / 1048576).toFixed(1), textureCopies: s.textureCopies,
      readbacks: s.readbacks, indexStreamMB: +(s.indexStreamBytes / 1048576).toFixed(1), attribSets: s.attribSets,
      cpuCopies: s.cpuCopies, syncReads: s.syncReads, shaderMs: +s.shaderMs.toFixed(1),
      segments: s.segments, segmentMB: +(s.segmentBytes / 1048576).toFixed(1), repaired: s.repaired, retired: RETIRED.length / 3,
      levelChanges: s.levelChanges, fboBinds: s.fboBinds, gpuCopies: s.gpuCopies, blits: s.blits, texUploads: s.texUploads,
      perFrame: perFrame(),
      pooled: POOL.other.length + POOL.elem.length,
      sched: (function (q) { return q ? { off: q.off, target: q.target, pauses: q.pauses, pausedMs: Math.round(q.pausedMs), ran: q.ran } : null; })(globalThis.__mcSched),
      lost: W.lost ? W.lost.message : '', errors: W.errors.slice(-3),
    };
  };

  // counters per frame over the last 60 presented frames
  let pfBase = null;
  const PF_KEYS = ['draws', 'passes', 'submits', 'segments', 'segmentBytes', 'levelChanges', 'fboBinds', 'gpuCopies', 'blits',
    'texUploads', 'bufferWrites', 'bufferWriteBytes', 'attribSets', 'indexStreamBytes', 'readbacks', 'glMs', 'vaosCreated'];
  let pfLast = null;
  function perFrame() { return pfLast; }
  function sampleFrameCounters() {
    const now = performance.now();
    if (pfBase) {
      const n = W.frame - pfBase.frame;
      if (n < 60) return;
      const o = { frameMs: +((now - pfBase.t) / n).toFixed(1) };
      for (const k of PF_KEYS) o[k] = +(((W.stats[k] || 0) - pfBase[k]) / n).toFixed(1);
      if (W.glCalls && pfBase.calls) {
        const per = [];
        let total = 0;
        for (const k in W.glCalls) { const d = W.glCalls[k] - (pfBase.calls[k] || 0); if (d) { per.push([k, d / n]); total += d / n; } }
        per.sort((a, b) => b[1] - a[1]);
        o.glCallsPerFrame = Math.round(total);
        o.topGl = per.slice(0, 12).map(([k, v]) => k + ':' + v.toFixed(1)).join(' ');
      }
      pfLast = o;
    }
    pfBase = { frame: W.frame, t: now };
    for (const k of PF_KEYS) pfBase[k] = W.stats[k] || 0;
    if (W.glCalls) pfBase.calls = Object.assign({}, W.glCalls);
  }
  let gpuProbe = null;
  W.present = function () {
    const t0 = performance.now();
    W.submit();
    const gl = W.gl;
    const t1 = performance.now();
    W.frame++;
    W.terrainDraws = W.terrainDrawsCur;
    W.terrainDrawsCur = 0;
    W.presentMs = t1 - t0;
    W.presentAvg = W.presentAvg ? W.presentAvg * 0.9 + W.presentMs * 0.1 : W.presentMs;
    if (W.lastPresentAt) {
      W.intervalMs = t1 - W.lastPresentAt;
      W.intervalAvg = W.intervalAvg ? W.intervalAvg * 0.9 + W.intervalMs * 0.1 : W.intervalMs;
    }
    W.lastPresentAt = t1;
    if (globalThis.__mcSched) globalThis.__mcSched.onPresent();
    recycleRetired();
    sampleFrameCounters();
    warmPrograms();
    if ((W.frame & 63) === 0) trimUniformWrites();
    if ((W.frame & 255) === 0 && gl && !W.lost) { trimTransient(); trimPool(); }
    // GPU latency, sampled every 15th frame: one fence, polled until it signals. getSyncParameter is a
    // round trip to the GPU process in Safari, so it is not polled every frame.
    if (gl && !W.lost && !gpuProbe && W.frame % 15 === 0) {
      gpuProbe = { sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), at: t1 };
      gl.flush();
      const poll = () => {
        if (!gpuProbe || W.lost) { gpuProbe = null; return; }
        const now = performance.now();
        if (gl.getSyncParameter(gpuProbe.sync, gl.SYNC_STATUS) === gl.SIGNALED || now - gpuProbe.at > 2000) {
          const ms = now - gpuProbe.at;
          W.gpuAvg = W.gpuAvg ? W.gpuAvg * 0.9 + ms * 0.1 : ms;
          gl.deleteSync(gpuProbe.sync);
          gpuProbe = null;
          return;
        }
        setTimeout(poll, 2);
      };
      setTimeout(poll, 2);
    }
    if (GL_DEBUG && (W.frame & 255) === 0 && gl) {
      const err = gl.getError();
      if (err && W.errors.length < 50) { W.errors.push('GL error 0x' + err.toString(16) + ' at frame ' + W.frame); console.warn('[WebGL2] GL error 0x' + err.toString(16)); }
    }
  };
  W._test = { repairES, castInts, floatLits, intDecls, toES };
  W.drainErrors = function () { return W.errors.splice(0).join('\n'); };
  W.errorsList = W.errors;
  void resetStateCache;
})();
