// WebGPU side of the renderpearl WebGPU backend (Java: mcport.gpu.webgpu.*).
// Java holds integer handles into G.obj; every renderpearl backend operation maps to one function here.
//
// Conventions (match Mojang's OpenGL/Vulkan backends so render targets have the same memory layout):
//  * vertex shaders negate gl_Position.y and pipelines use frontFace 'cw' (as the Vulkan backend does);
//    the surface blit flips back, so texture rows, gl_FragCoord, scissor rectangles and readbacks agree with GL.
//  * depth is zero-to-one (RENDERPEARL_DEPTH_IS_ZERO_TO_ONE); renderpearl uses reversed-Z compare ops.
//  * uniform i of a pipeline is @group(0) @binding(i); the sampler split off a combined sampler i is
//    @group(1) @binding(i) (see web/native/shaders.js).
'use strict';
(function () {
  const H = () => globalThis.__mcHeap;
  const GU = globalThis.GPUBufferUsage, TU = globalThis.GPUTextureUsage, SS = globalThis.GPUShaderStage;

  const G = {
    adapter: null, device: null, queue: null, context: null, canvasFormat: null,
    obj: [null], free: [],
    nextSerial: 0,
    pipelines: new Set(),
    planTotal: 0,
    presentMs: 0, presentAvg: 0, intervalMs: 0, intervalAvg: 0,
    gpuAvg: 0, gpuProbe: false,
    lastPresentAt: 0,
    encoder: null,               // current GPUCommandEncoder (lazily created)
    pass: null,                  // current GPURenderPassEncoder
    passState: null,
    transient: [],               // [{buf, shadow, size, used}] uploaded at submit
    fanIndexBuffers: new Map(),  // vertexCount -> index buffer for GL_TRIANGLE_FAN emulation
    pendingReadbacks: [],        // completed async readbacks to report to Java: callback ids
    readbacksInFlight: 0,
    frame: 0,
    errors: [],
    stats: { draws: 0, passes: 0, submits: 0, bindGroups: 0, pipelines: 0,
      liveBuffers: 0, liveTextures: 0, liveViews: 0, liveSamplers: 0, livePipelines: 0,
      transientBytes: 0, transientChunks: 0,
      // Hot-path counters. They are cheap integers, unlike timing every call,
      // and make a soak report show which port layer is actually doing work.
      bufferWrites: 0, bufferWriteBytes: 0, textureWrites: 0, textureWriteBytes: 0,
      textureCopies: 0, readbacks: 0, planMisses: 0, planEvictions: 0,
      bindSkips: 0, pipelineSkips: 0, vertexSkips: 0, indexSkips: 0, scissorSkips: 0,
      pipelineMs: 0, shaderMs: 0, pipelineCount: 0, beginPassHits: 0, beginPassMisses: 0,
      transientUploads: 0, transientUploadBytes: 0 },
  };
  globalThis.__mcWebGPU = G;

  function countLive(kind, delta) {
    if (kind === 'buffer') G.stats.liveBuffers += delta;
    else if (kind === 'texture') G.stats.liveTextures += delta;
    else if (kind === 'view') G.stats.liveViews += delta;
    else if (kind === 'sampler') G.stats.liveSamplers += delta;
    else if (kind === 'pipeline') G.stats.livePipelines += delta;
  }
  function put(o) {
    o.serial = ++G.nextSerial;
    countLive(o.kind, 1);
    // With ?noreuse=1 a freed handle slot is never handed out again, so a stale
    // Java handle shows up as a dead-handle use instead of addressing a newer object.
    if (G.free.length && !CHECK.noReuse) { const i = G.free.pop(); G.obj[i] = o; return i; }
    G.obj.push(o);
    return G.obj.length - 1;
  }
  function release(i) {
    if (i > 0 && G.obj[i]) { countLive(G.obj[i].kind, -1); G.obj[i] = null; G.free.push(i); }
  }

  /** Rejects if `promise` does not settle in `ms`; the timer is always cleared. */
  function withTimeout(promise, ms, label) {
    let timer = 0;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out after ' + Math.round(ms / 1000) + 's')), ms);
    });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
  }

  /** Called by the host page before Java starts; resolves to false when WebGPU is unavailable. */
  G.init = async function () {
    if (!navigator.gpu) { G.error = 'navigator.gpu is missing'; return false; }
    const params = new URLSearchParams(location.search);
    if (params.get('gpu') === 'webgl2') { G.error = 'WebGPU disabled by ?gpu=webgl2'; return false; }
    try {
      // Two WebGPU contexts on one page (the Rust body plus this Java brain) can
      // leave requestAdapter pending forever on some drivers. Never let that
      // stall the boot screen: hang up and fall back to WebGL2 instead. 30s is
      // the ceiling: hardware GPUs answer in well under a second, while
      // software rasterizers (SwiftShader) can take ~20s on a busy machine.
      G.adapter = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }),
        30000, 'WebGPU adapter request');
      if (!G.adapter) {
        // Dual-GPU laptops (notably Intel Macs) can reject the high-performance
        // request when the discrete GPU is unavailable. Try the system default
        // and the integrated GPU before declaring WebGPU unavailable.
        G.error = 'requestAdapter(high-performance) returned null';
        G.adapter = await withTimeout(navigator.gpu.requestAdapter(), 10000, 'WebGPU adapter request');
      }
      if (!G.adapter) {
        G.error = 'requestAdapter(default) returned null';
        G.adapter = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: 'low-power' }),
          10000, 'WebGPU low-power adapter request');
      }
      if (!G.adapter) {
        G.error = G.error + '; requestAdapter(low-power) returned null';
        return false;
      }
      const want = ['depth32float-stencil8', 'float32-filterable', 'rg11b10ufloat-renderable', 'indirect-first-instance'];
      const requiredFeatures = want.filter((f) => G.adapter.features.has(f));
      const L = G.adapter.limits;
      G.device = await withTimeout(G.adapter.requestDevice({
        requiredFeatures,
        requiredLimits: {
          maxTextureDimension2D: L.maxTextureDimension2D,
          maxBufferSize: L.maxBufferSize,
          maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
          maxUniformBufferBindingSize: L.maxUniformBufferBindingSize,
          maxBindGroups: Math.min(L.maxBindGroups, 4),
          maxSampledTexturesPerShaderStage: L.maxSampledTexturesPerShaderStage,
          maxSamplersPerShaderStage: L.maxSamplersPerShaderStage,
          maxDynamicUniformBuffersPerPipelineLayout: L.maxDynamicUniformBuffersPerPipelineLayout,
          maxUniformBuffersPerShaderStage: L.maxUniformBuffersPerShaderStage,
          maxVertexAttributes: L.maxVertexAttributes,
          maxVertexBuffers: L.maxVertexBuffers,
          maxColorAttachments: L.maxColorAttachments,
        },
      }), 20000, 'WebGPU device request');
      G.features = new Set(requiredFeatures);
      // Draw checks are diagnostics for QA runs (?gpucheck=1); never on by default.
      CHECK.on = /[?&]gpucheck=1/.test(location.search) || !!globalThis.__mcGpuCheck;
      CHECK.noReuse = /[?&]noreuse=1/.test(location.search);
      ORDER.split = /[?&]gpuorder=split/.test(location.search);
      if (ORDER.split) console.log('[GPUCHECK] write ordering: split passes around geometry writes');
      TV.verify = CHECK.on && /[?&]gpuverify=1/.test(location.search);
      // Metal (every WebGPU adapter on macOS/iOS) read the wrong vertices for
      // drawIndexed with a large baseVertex: terrain came out stretched and
      // striped although each draw's buffer bytes and ranges were verified
      // exact. Folding baseVertex into the vertex buffer offset renders it
      // correctly (perf-mac round 4, same seed). ?basevertex=driver|offset
      // forces either path anywhere.
      const bvForce = (location.search.match(/[?&]basevertex=(driver|offset)/) || [])[1];
      BV.on = bvForce ? bvForce === 'offset' : isApplePlatform();
      SUB.keep = /[?&]transient=keep/.test(location.search);
      if (TV.verify) console.log('[GPUCHECK] terrain readback verification on');
      console.log('[WebGPU] baseVertex: ' + (BV.on ? 'folded into vertex buffer offsets' : 'passed to the driver'));
      if (SUB.keep) console.log('[GPUCHECK] transient chunks kept across internal submits');
      CHECK.idxBudget = 3000000;
      if (CHECK.on) console.log('[GPUCHECK] enabled; features=' + requiredFeatures.join(','));
      G.queue = G.device.queue;
      G.fanIndexBuffers.clear();
      G.device.lost.then((info) => {
        G.lost = info;
        G.lostAt = performance.now();
        console.error('WebGPU device lost: ' + info.message);
      });
      G.device.addEventListener('uncapturederror', (e) => {
        if (G.errors.length < 50) G.errors.push(e.error.message);
        if (G.errors.length <= 20) console.error('WebGPU: ' + e.error.message);
      });
      const info = G.adapter.info || {};
      G.adapterName = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ') || 'WebGPU adapter';
      G.vendor = info.vendor || 'unknown';
      G.isFallback = !!(G.adapter.isFallbackAdapter || (info && info.isFallbackAdapter));
      G.ready = true;
      G.api = 'WebGPU';
      // Keep every WebGPU handle reachable from the global scope. Chromium can
      // collect a GPUAdapter/GPUDevice that only the Rust or TeaVM heap points
      // at, which surfaces as "A valid external Instance reference no longer
      // exists" during a long world load.
      globalThis.__mcGPU = G;
      globalThis.__mcGpuApi = navigator.gpu;
      globalThis.__mcGpuAdapter = G.adapter;
      globalThis.__mcGpuDevice = G.device;
      globalThis.__mcGpuQueue = G.queue;
      return true;
    } catch (e) {
      G.error = String(e && e.message || e);
      console.warn('WebGPU unavailable: ' + e);
      return false;
    }
  };

  // ------------------------------------------------------------------ formats
  // GpuFormat ordinal order (com.mojang.renderpearl.api.GpuFormat)
  const FORMATS = ['R8_UNORM', 'R8_SNORM', 'RG8_UNORM', 'RG8_SNORM', 'RGB8_UNORM', 'RGB8_SNORM', 'RGBA8_UNORM', 'RGBA8_SNORM',
    'R16_UNORM', 'R16_SNORM', 'RG16_UNORM', 'RG16_SNORM', 'RGB16_UNORM', 'RGB16_SNORM', 'RGBA16_UNORM', 'RGBA16_SNORM',
    'R8_UINT', 'R8_SINT', 'RG8_UINT', 'RG8_SINT', 'RGB8_UINT', 'RGB8_SINT', 'RGBA8_UINT', 'RGBA8_SINT',
    'R16_UINT', 'R16_SINT', 'RG16_UINT', 'RG16_SINT', 'RGB16_UINT', 'RGB16_SINT', 'RGBA16_UINT', 'RGBA16_SINT',
    'R32_UINT', 'R32_SINT', 'RG32_UINT', 'RG32_SINT', 'RGB32_UINT', 'RGB32_SINT', 'RGBA32_UINT', 'RGBA32_SINT',
    'R16_FLOAT', 'RG16_FLOAT', 'RGB16_FLOAT', 'RGBA16_FLOAT', 'R32_FLOAT', 'RG32_FLOAT', 'RGB32_FLOAT', 'RGBA32_FLOAT',
    'RGB10A2_UNORM', 'RGB10A2_UINT', 'RG11B10_FLOAT', 'D32_FLOAT', 'D32_FLOAT_S8_UINT', 'D24_UNORM_S8_UINT', 'D16_UNORM', 'S8_UINT'];
  const TEX_FORMAT = {
    R8_UNORM: 'r8unorm', R8_SNORM: 'r8snorm', RG8_UNORM: 'rg8unorm', RG8_SNORM: 'rg8snorm', RGBA8_UNORM: 'rgba8unorm',
    RGBA8_SNORM: 'rgba8snorm', R8_UINT: 'r8uint', R8_SINT: 'r8sint', RG8_UINT: 'rg8uint', RG8_SINT: 'rg8sint',
    RGBA8_UINT: 'rgba8uint', RGBA8_SINT: 'rgba8sint', R16_UINT: 'r16uint', R16_SINT: 'r16sint', RG16_UINT: 'rg16uint',
    RG16_SINT: 'rg16sint', RGBA16_UINT: 'rgba16uint', RGBA16_SINT: 'rgba16sint', R32_UINT: 'r32uint', R32_SINT: 'r32sint',
    RG32_UINT: 'rg32uint', RG32_SINT: 'rg32sint', RGBA32_UINT: 'rgba32uint', RGBA32_SINT: 'rgba32sint',
    R16_FLOAT: 'r16float', RG16_FLOAT: 'rg16float', RGBA16_FLOAT: 'rgba16float', R32_FLOAT: 'r32float',
    RG32_FLOAT: 'rg32float', RGBA32_FLOAT: 'rgba32float', RGB10A2_UNORM: 'rgb10a2unorm', RGB10A2_UINT: 'rgb10a2uint',
    RG11B10_FLOAT: 'rg11b10ufloat', D32_FLOAT: 'depth32float', D32_FLOAT_S8_UINT: 'depth32float-stencil8',
    D24_UNORM_S8_UINT: 'depth24plus-stencil8', D16_UNORM: 'depth16unorm', S8_UINT: 'stencil8',
    // 16-bit normalized and 3-component formats have no WebGPU texture equivalent: nearest wider format
    R16_UNORM: 'r16float', RG16_UNORM: 'rg16float', RGBA16_UNORM: 'rgba16float', RGB8_UNORM: 'rgba8unorm',
    RGB16_FLOAT: 'rgba16float', RGB32_FLOAT: 'rgba32float',
  };
  const VERTEX_FORMAT = {
    R8_UNORM: 'unorm8', R8_SNORM: 'snorm8', RG8_UNORM: 'unorm8x2', RG8_SNORM: 'snorm8x2', RGB8_UNORM: 'unorm8x4',
    RGB8_SNORM: 'snorm8x4', RGBA8_UNORM: 'unorm8x4', RGBA8_SNORM: 'snorm8x4', R16_UNORM: 'unorm16', R16_SNORM: 'snorm16',
    RG16_UNORM: 'unorm16x2', RG16_SNORM: 'snorm16x2', RGB16_UNORM: 'unorm16x4', RGB16_SNORM: 'snorm16x4',
    RGBA16_UNORM: 'unorm16x4', RGBA16_SNORM: 'snorm16x4', R8_UINT: 'uint8', R8_SINT: 'sint8', RG8_UINT: 'uint8x2',
    RG8_SINT: 'sint8x2', RGB8_UINT: 'uint8x4', RGB8_SINT: 'sint8x4', RGBA8_UINT: 'uint8x4', RGBA8_SINT: 'sint8x4',
    R16_UINT: 'uint16', R16_SINT: 'sint16', RG16_UINT: 'uint16x2', RG16_SINT: 'sint16x2', RGB16_UINT: 'uint16x4',
    RGB16_SINT: 'sint16x4', RGBA16_UINT: 'uint16x4', RGBA16_SINT: 'sint16x4', R32_UINT: 'uint32', R32_SINT: 'sint32',
    RG32_UINT: 'uint32x2', RG32_SINT: 'sint32x2', RGB32_UINT: 'uint32x3', RGB32_SINT: 'sint32x3', RGBA32_UINT: 'uint32x4',
    RGBA32_SINT: 'sint32x4', R16_FLOAT: 'float16', RG16_FLOAT: 'float16x2', RGB16_FLOAT: 'float16x4',
    RGBA16_FLOAT: 'float16x4', R32_FLOAT: 'float32', RG32_FLOAT: 'float32x2', RGB32_FLOAT: 'float32x3',
    RGBA32_FLOAT: 'float32x4', RGB10A2_UNORM: 'unorm10-10-10-2',
  };
  const BYTES_PER_TEXEL = {
    r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2, rgba8unorm: 4,
    rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4, bgra8unorm: 4, r16uint: 2, r16sint: 2, r16float: 2, rg16uint: 4,
    rg16sint: 4, rg16float: 4, rgba16uint: 8, rgba16sint: 8, rgba16float: 8, r32uint: 4, r32sint: 4, r32float: 4,
    rg32uint: 8, rg32sint: 8, rg32float: 8, rgba32uint: 16, rgba32sint: 16, rgba32float: 16, rgb10a2unorm: 4,
    rgb10a2uint: 4, rg11b10ufloat: 4, depth32float: 4, depth16unorm: 2, stencil8: 1,
    'depth32float-stencil8': 4, 'depth24plus-stencil8': 4,
  };
  const isDepth = (f) => f.startsWith('depth') || f === 'stencil8';
  const hasStencil = (f) => f.includes('stencil');
  function texFormat(ordinal) {
    const name = FORMATS[ordinal];
    let f = TEX_FORMAT[name];
    if (f === 'depth32float-stencil8' && !G.features.has('depth32float-stencil8')) f = 'depth24plus-stencil8';
    if (!f) throw new Error('unsupported texture format ' + name);
    return f;
  }

  // ------------------------------------------------------------------ device info
  G.info = function () {
    const L = G.device.limits;
    return JSON.stringify({
      name: G.adapterName, vendor: G.vendor, maxTextureSize: L.maxTextureDimension2D,
      minUniformOffsetAlignment: L.minUniformBufferOffsetAlignment, maxBufferSize: L.maxBufferSize,
      maxColorAttachments: L.maxColorAttachments, fallback: G.isFallback,
      features: Array.from(G.features),
    });
  };

  // ------------------------------------------------------------------ buffers
  // renderpearl GpuBuffer usage bits
  const B_MAP_READ = 1, B_MAP_WRITE = 2, B_COPY_DST = 8, B_COPY_SRC = 16, B_VERTEX = 32, B_INDEX = 64, B_UNIFORM = 128,
    B_TEXEL = 256, B_INDIRECT = 512;

  G.createBuffer = function (size, usage, label) {
    let u = GU.COPY_DST | GU.COPY_SRC;
    if (usage & B_VERTEX) u |= GU.VERTEX;
    if (usage & B_INDEX) u |= GU.INDEX;
    if (usage & B_UNIFORM) u |= GU.UNIFORM;
    if (usage & B_TEXEL) u |= GU.STORAGE;
    if (usage & B_INDIRECT) u |= GU.INDIRECT;
    // WebGPU uniform bindings must be padded to 16-byte WGSL struct alignment.
    // Keep storage/copy buffers at 4-byte alignment; only uniform buffers need 16.
    const alignment = (usage & B_UNIFORM) ? 16 : 4;
    const padded = Math.max(alignment, Math.ceil(size / alignment) * alignment);
    const buf = G.device.createBuffer({ size: padded, usage: u, label: label || undefined });
    const b = { kind: 'buffer', buf, size, usage, shadow: 0, label: label || '' };
    buf.__mw = b;
    return put(b);
  };

  // GPU objects closed mid-frame may still be referenced by recorded, unsubmitted commands: destroy after submit.
  G.deferred = [];
  G.destroyBuffer = function (id) {
    const b = G.obj[id];
    if (!b) return;
    release(id);
    G.deferred.push(() => { if (b.shadow) H().free(b.shadow); b.buf.destroy(); });
  };

  /** CPU-side copy for map(): readable buffers keep it current through readbacks; writes are flushed on unmap. */
  G.mapBuffer = function (id) {
    const b = G.obj[id];
    if (!b.shadow) b.shadow = H().calloc(Math.max(4, b.size));
    return b.shadow;
  };

  G.unmapBuffer = function (id, offset, length, written) {
    const b = G.obj[id];
    if (written && length > 0) G.writeBufferStaged(id, offset, b.shadow + offset, length);
  };

  // ------------------------------------------------------------------ transient memory (ring of upload chunks)
  const CHUNK = 4 << 20;
  G.transientAlloc = function (size, alignment) {
    // 16-byte rounding keeps uniform slices valid when a later dynamic offset
    // reuses the same bind-group plan: the plan rounds the WGSL struct size up
    // to 16, so every allocation must reserve at least that much.
    alignment = Math.max(16, alignment | 0);
    size = Math.max(16, Math.ceil(size / 16) * 16);
    let chunk = null;
    for (const c of G.transient) {
      const off = Math.ceil(c.used / alignment) * alignment;
      if (off + size <= c.size) { chunk = c; break; }
    }
    if (!chunk) {
      const csize = Math.max(CHUNK, Math.ceil(size / CHUNK) * CHUNK);
      const buf = G.device.createBuffer({ size: csize, label: 'transient',
        usage: GU.COPY_DST | GU.COPY_SRC | GU.VERTEX | GU.INDEX | GU.UNIFORM | GU.INDIRECT | GU.STORAGE });
      chunk = { buf, size: csize, used: 0, dirtyFrom: 0, shadow: H().malloc(csize, 256), lastUsed: G.frame,
        periodHigh: 0, hiddenReset: false };
      chunk.id = put({ kind: 'buffer', buf, size: csize, usage: -1, shadow: chunk.shadow, transient: true, chunk });
      G.transient.push(chunk);
      G.stats.transientBytes += csize;
      G.stats.transientChunks = G.transient.length;
    }
    const off = Math.ceil(chunk.used / alignment) * alignment;
    chunk.used = off + size;
    chunk.lastUsed = G.frame;
    G.lastTransient = chunk;
    if (CHECK.on) {
      // Which submit each slice belongs to, and whether this allocation lands on
      // bytes handed out earlier in the same Java submit period (only possible
      // after an internal submit recycled the chunk).
      if (!chunk.genAt) chunk.genAt = new Uint32Array(Math.ceil(chunk.size / 16));
      chunk.genAt.fill(SUB.serial, off >> 4, Math.min(chunk.genAt.length, (off + size + 15) >> 4));
      if (chunk.hiddenReset && off < chunk.periodHigh) {
        SUB.reuse++;
        SUB.reuseBytes += Math.min(off + size, chunk.periodHigh) - off;
      }
      if (off + size > chunk.periodHigh) chunk.periodHigh = off + size;
    }
    return off;   // with G.lastTransient: Java reads id and address next
  };
  G.lastTransientId = () => G.lastTransient.id;
  G.lastTransientAddress = () => G.lastTransient.shadow;

  /**
   * Uploads every chunk's CPU copy ahead of the command buffer being submitted.
   * hidden: an internal submit (fence, unaligned write) that Java does not know
   * about. With ?transient=keep those leave the chunks allocated, so slices Java
   * obtained earlier in the same submit period are not handed out again.
   */
  function flushTransient(hidden) {
    const keep = hidden && SUB.keep;
    for (const c of G.transient) {
      const from = keep ? 0 : c.dirtyFrom;
      if (c.used > from) {
        const n = c.used - from;
        G.queue.writeBuffer(c.buf, from, H().buffer, c.shadow + from, n);
        G.stats.transientUploads++;
        G.stats.transientUploadBytes += n;
      }
      if (!keep) c.used = 0;
      c.dirtyFrom = 0;
      if (CHECK.on) {
        if (hidden) c.hiddenReset = !keep;
        else { c.periodHigh = 0; c.hiddenReset = false; }
      }
    }
  }

  // ------------------------------------------------------------------ draw checks (?gpucheck=1, diagnostics only)
  // Mirrors what the GPU actually receives for index and indirect buffers and
  // validates every draw's index/vertex ranges against the bound buffers. It
  // also flags write-ordering hazards between immediate queue writes and copies
  // still recorded in the unsubmitted encoder. Nothing here runs in production.
  const CHECK = { on: false, pipes: new Map(), samples: [], hazards: { overlap: 0, afterBind: 0, samples: [] },
    lastReport: 0, frames: 0, idxBudget: 0, wgsl: new Set(), epoch: 1 };
  G.check = CHECK;
  function mirrorOf(b) {
    if (!(b.usage & (B_INDEX | B_INDIRECT))) return null;
    if (!b.mirror) b.mirror = new Uint8Array(Math.ceil(b.size / 4) * 4 + 4);
    return b.mirror;
  }
  function checkPending(b, start, end, how) {
    // An immediate queue write lands before every copy recorded in the open
    // encoder, so if one of those copies targets the same bytes it will later
    // overwrite the newer data with older data.
    const list = b.pending;
    if (list && list.epoch === CHECK.epoch) {
      for (let i = 0; i < list.length; i += 2) {
        if (start < list[i + 1] && list[i] < end) {
          CHECK.hazards.overlap++;
          if (CHECK.hazards.samples.length < 8) {
            CHECK.hazards.samples.push({ kind: 'immediate-write-under-pending-copy', how, label: b.label, usage: b.usage,
              size: b.size, write: [start, end], pending: [list[i], list[i + 1]], frame: G.frame });
          }
          break;
        }
      }
    }
    if (b.boundEpoch === CHECK.epoch && (b.usage & (B_INDEX | B_VERTEX))) {
      CHECK.hazards.afterBind++;
      if (CHECK.hazards.samples.length < 8) {
        CHECK.hazards.samples.push({ kind: 'immediate-write-after-bind', how, label: b.label, usage: b.usage,
          size: b.size, write: [start, end], frame: G.frame });
      }
    }
    // Same hazard for uniform slices: a draw recorded earlier in this encoder
    // would read the new values instead of the ones it was recorded with.
    if (b.ubEpoch === CHECK.epoch && b.ubR) {
      const R = b.ubR;
      for (let i = 0; i < R.length; i += 2) {
        if (start < R[i + 1] && R[i] < end) {
          SUB.uniformAfterBind++;
          if (CHECK.hazards.samples.length < 8) {
            CHECK.hazards.samples.push({ kind: 'uniform-write-after-bind', how, label: b.label, size: b.size,
              write: [start, end], bound: [R[i], R[i + 1]], frame: G.frame });
          }
          break;
        }
      }
    }
  }
  function notePending(b, start, end) {
    let list = b.pending;
    if (!list || list.epoch !== CHECK.epoch) { list = b.pending = []; list.epoch = CHECK.epoch; }
    if (list.length < 512) list.push(start, end);
  }
  function pipeStats(p) {
    const name = (p && p.desc && p.desc.name) || '?';
    let st = CHECK.pipes.get(name);
    if (!st) {
      st = { draws: 0, sub: 0, invalid: 0, ibOob: 0, vOob: 0, noop: 0, unchecked: 0, skipped: 0, kinds: {} };
      CHECK.pipes.set(name, st);
      logPipelineOnce(p, name);
    }
    return st;
  }
  function logPipelineOnce(p, name) {
    if (CHECK.wgsl.has(name) || !p || !p.desc) return;
    CHECK.wgsl.add(name);
    if (!/terrain|solid|cutout|translucent|tripwire|section|block|multidraw/i.test(name)) return;
    const d = p.desc;
    const code = (p.modules && p.modules.vertex && p.modules.vertex.code) || '';
    // Interface only (bindings, inputs, builtins): enough to see how a draw
    // finds its section transform, without dumping shader bodies.
    const iface = code.split('\n').filter((l) => /@location|@binding|@builtin|^\s*struct\s/.test(l))
      .map((l) => l.trim()).slice(0, 40);
    console.log('[GPUCHECK-PIPE] ' + name + ' ' + JSON.stringify({ vertexBuffers: d.vertexBuffers, attribs: d.attribs,
      uniforms: d.uniforms.map((u) => u.name + ':' + u.type), topology: d.topology, iface }));
  }
  function vertexCapacity(s) {
    const d = s.pipeline && s.pipeline.desc;
    if (!d) return Infinity;
    let cap = Infinity;
    for (const vb of d.vertexBuffers) {
      if (vb.step || !vb.stride) continue;
      const bound = s.vertex[vb.slot];
      if (!bound) return -1;
      const size = bound[0].__mw ? bound[0].__mw.size : bound[0].size;
      cap = Math.min(cap, Math.floor((size - bound[1]) / vb.stride));
    }
    return cap;
  }
  function checkSample(st, sample) {
    if (CHECK.samples.length < 16) CHECK.samples.push(sample);
  }
  function checkIndexed(kind, firstIndex, count, baseVertex, firstInstance) {
    const s = G.passState;
    const st = pipeStats(s.pipeline);
    if (!st.first) {
      // Which buffers this pipeline draws from (labels come from Java), once.
      st.first = { kind, fmt: s.indexFormat, index: s.index && s.index.__mw ? [s.index.__mw.label, s.index.__mw.size] : null,
        vertex: s.vertex.map((v) => (v ? [v[0].__mw ? v[0].__mw.label : '', v[0].__mw ? v[0].__mw.size : v[0].size, v[1]] : null)),
        firstIndex, count, baseVertex, firstInstance };
    }
    st.sub++;
    st.kinds[kind] = (st.kinds[kind] || 0) + 1;
    if (kind === 'indirect' && firstInstance !== 0 && !G.features.has('indirect-first-instance')) st.noop++;
    const ib = s.index && s.index.__mw;
    if (!ib || count <= 0) return;
    const bpi = s.indexFormat === 'uint32' ? 4 : 2;
    const ibCount = Math.floor(ib.size / bpi);
    const name = (s.pipeline && s.pipeline.desc && s.pipeline.desc.name) || '?';
    if (firstIndex < 0 || firstIndex + count > ibCount) {
      st.ibOob++;
      checkSample(st, { problem: 'index-range', pipe: name, kind, fmt: s.indexFormat, firstIndex, count, baseVertex,
        ibSize: ib.size, ibLabel: ib.label, frame: G.frame });
      return;
    }
    // Terrain uber-buffer draws are always checked against their uploads,
    // independent of the per-frame index budget below.
    const v0 = s.vertex[0];
    if ((v0 && isHeap(v0[0].__mw)) || isHeap(ib)) {
      let tmx;
      if (ib.label === 'Auto Storage index buffer') {
        tmx = sequentialMaxIndex(firstIndex, count);
      } else if (ib.mirror && !ib.mirrorBad) {
        const tv = bpi === 4 ? new Uint32Array(ib.mirror.buffer, firstIndex * 4, count)
          : new Uint16Array(ib.mirror.buffer, firstIndex * 2, count);
        tmx = -1;
        for (let i = 0; i < count; i++) if (tv[i] > tmx && tv[i] !== (bpi === 4 ? 0xFFFFFFFF : 0xFFFF)) tmx = tv[i];
      }
      if (tmx !== undefined && tmx >= 0) checkTerrainDraw(firstIndex, count, baseVertex, tmx);
    }
    if (!ib.mirror || ib.mirrorBad) { st.unchecked++; return; }
    if (CHECK.idxBudget < count) { st.skipped++; return; }
    CHECK.idxBudget -= count;
    const view = bpi === 4 ? new Uint32Array(ib.mirror.buffer, firstIndex * 4, count)
      : new Uint16Array(ib.mirror.buffer, firstIndex * 2, count);
    const restart = bpi === 4 ? 0xFFFFFFFF : 0xFFFF;
    let mn = Infinity, mx = -1;
    for (let i = 0; i < count; i++) {
      const v = view[i];
      if (v === restart) continue;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mx < 0) return;
    const cap = vertexCapacity(s);
    if (baseVertex + mn < 0 || baseVertex + mx >= cap) {
      st.vOob++;
      const d = s.pipeline.desc;
      const head = Array.from(view.subarray(0, Math.min(12, count)));
      checkSample(st, { problem: 'vertex-range', pipe: name, kind, fmt: s.indexFormat, firstIndex, count, baseVertex,
        minIndex: mn, maxIndex: mx, capacity: cap, head, ibSize: ib.size, ibLabel: ib.label,
        vertex: d.vertexBuffers.map((vb) => { const v = s.vertex[vb.slot];
          return v ? { slot: vb.slot, stride: vb.stride, size: v[0].__mw ? v[0].__mw.size : v[0].size, offset: v[1],
            label: v[0].__mw ? v[0].__mw.label : '' } : { slot: vb.slot, missing: true }; }),
        frame: G.frame });
    }
  }
  function deadHandle(api, id) {
    CHECK.dead = (CHECK.dead || 0) + 1;
    const s = G.passState;
    checkSample(null, { problem: 'dead-handle', api, id, pipe: (s && s.pipeline && s.pipeline.desc && s.pipeline.desc.name) || '?',
      frame: G.frame });
  }
  // ---------------------------------------------------------------- terrain verification (?gpucheck=1)
  // Root-causing the stretched/garbled cutout terrain on Metal. Each section's
  // layer is uploaded into a terrain uber buffer ("UberBuffer <layer> N") with
  // one write at its allocation offset, and drawn with baseVertex =
  // offset / stride. So every terrain draw must start exactly where one upload
  // began and end inside it; anything else means the draw reads another
  // section's bytes. ?gpuverify=1 also copies sampled draws' bytes back from the
  // GPU and compares them with what was uploaded.
  const TV = {
    stats: new Map(), samples: [], uploads: 0, uploadBytes: 0, unalignedUploads: 0, badUploadVerts: 0,
    uploadSamples: [], posMin: [Infinity, Infinity, Infinity], posMax: [-Infinity, -Infinity, -Infinity],
    verify: false, rbPending: [], rbPool: [], rbInFlight: 0, rbBudget: 0,
    rb: { copies: 0, done: 0, match: 0, mismatch: 0, unknown: 0, insaneGpu: 0, insaneCpu: 0, samples: [] },
  };
  const HEAP_PAGE = 1 << 20;
  const TERRAIN_STRIDE = 28;
  function isHeap(b) {
    return !!(b && b.label && b.label.startsWith('UberBuffer ') && (b.usage & (B_VERTEX | B_INDEX)));
  }
  let regionSerial = 0;
  /** Record that [start, end) of a terrain uber buffer now holds the bytes of one new upload. */
  function noteHeapWrite(b, start, end, src, srcOff) {
    const R = b.regions || (b.regions = []);
    let lo = 0, hi = R.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (R[m].e <= start) lo = m + 1; else hi = m; }
    const a = lo;
    let z = a;
    while (z < R.length && R[z].s < end) z++;
    const ins = [];
    // The head of a partly overwritten upload keeps its start (a draw there now
    // overruns); its tail starts mid-upload, so no valid draw can start there.
    if (z > a && R[a].s < start) ins.push({ s: R[a].s, e: start, f: R[a].f, n: R[a].n, trimmed: true, frag: !!R[a].frag });
    ins.push({ s: start, e: end, f: G.frame, n: ++regionSerial, trimmed: false, frag: false });
    if (z > a && R[z - 1].e > end) ins.push({ s: end, e: R[z - 1].e, f: R[z - 1].f, n: R[z - 1].n, trimmed: false, frag: true });
    R.splice(a, z - a, ...ins);
    TV.uploads++;
    TV.uploadBytes += end - start;
    if (b.usage & B_VERTEX) {
      if (start % TERRAIN_STRIDE) TV.unalignedUploads++;
      if (src) scanUploadVertices(b, start, end, src, srcOff);
    }
    if (TV.verify && src) mirrorWrite(b, start, src, srcOff, end - start);
  }
  function scanUploadVertices(b, start, end, src, srcOff) {
    const n = Math.floor((end - start) / TERRAIN_STRIDE);
    const dv = new DataView(src.buffer, src.byteOffset);
    let bad = 0, first = -1;
    for (let i = 0; i < n; i++) {
      const p = srcOff + i * TERRAIN_STRIDE;
      if (p + 12 > src.length) break;
      for (let k = 0; k < 3; k++) {
        const v = dv.getFloat32(p + k * 4, true);
        if (!(v > -64 && v < 80)) { bad++; if (first < 0) first = i; break; }
        if (v < TV.posMin[k]) TV.posMin[k] = v;
        if (v > TV.posMax[k]) TV.posMax[k] = v;
      }
    }
    if (bad) {
      TV.badUploadVerts += bad;
      if (TV.uploadSamples.length < 8) {
        const p = srcOff + first * TERRAIN_STRIDE;
        TV.uploadSamples.push({ label: b.label, start, end, bad, vertex: first,
          pos: [dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true)], frame: G.frame });
      }
    }
  }
  function mirrorWrite(b, start, src, srcOff, len) {
    const pages = b.pages || (b.pages = new Map());
    let done = 0;
    while (done < len) {
      const at = start + done, idx = Math.floor(at / HEAP_PAGE), inPage = at - idx * HEAP_PAGE;
      const n = Math.min(len - done, HEAP_PAGE - inPage);
      let page = pages.get(idx);
      if (!page) pages.set(idx, page = new Uint8Array(HEAP_PAGE));
      page.set(src.subarray(srcOff + done, srcOff + done + n), inPage);
      done += n;
    }
  }
  function mirrorRead(b, start, len) {
    const out = new Uint8Array(len);
    const pages = b.pages;
    if (!pages) return null;
    let done = 0;
    while (done < len) {
      const at = start + done, idx = Math.floor(at / HEAP_PAGE), inPage = at - idx * HEAP_PAGE;
      const n = Math.min(len - done, HEAP_PAGE - inPage);
      const page = pages.get(idx);
      if (!page) return null;
      out.set(page.subarray(inPage, inPage + n), done);
      done += n;
    }
    return out;
  }
  function regionAt(b, x) {
    const R = b.regions;
    if (!R) return null;
    let lo = 0, hi = R.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (R[m].e <= x) lo = m + 1; else hi = m; }
    return lo < R.length && R[lo].s <= x ? R[lo] : null;
  }
  function terrainStats(name) {
    let st = TV.stats.get(name);
    if (!st) TV.stats.set(name, st = { ok: 0, unwritten: 0, misaligned: 0, overrun: 0, freshOk: 0 });
    return st;
  }
  /** Classify one terrain draw range against the uploads of its uber buffer. */
  function classifyHeapRange(st, name, what, hb, start, end, extra) {
    const r = regionAt(hb, start);
    let cls;
    if (!r) cls = 'unwritten';
    else if (r.s !== start || r.frag) cls = 'misaligned';
    else if (end > r.e) cls = 'overrun';
    else cls = 'ok';
    st[cls]++;
    if (cls === 'ok' && r.f === G.frame) st.freshOk++;
    if (cls !== 'ok' && TV.samples.length < 24) {
      TV.samples.push(Object.assign({ problem: cls, pipe: name, what, heap: hb.label, heapSize: hb.size, start, end,
        region: r ? [r.s, r.e, r.trimmed ? 'trimmed' : (r.frag ? 'fragment' : 'whole')] : null,
        regionAge: r ? G.frame - r.f : null, frame: G.frame }, extra));
    }
    return cls;
  }
  /**
   * Terrain checks for one indexed draw: vertex range against the vertex heap's
   * uploads, index range against the index heap's uploads, and (with
   * ?gpuverify=1) a sampled GPU readback of the vertex bytes.
   */
  function checkTerrainDraw(firstIndex, count, baseVertex, maxIndex) {
    const s = G.passState;
    const d = s.pipeline && s.pipeline.desc;
    if (!d) return;
    const name = d.name || '?';
    let st = null;
    for (const vb of d.vertexBuffers) {
      if (vb.step || !vb.stride) continue;
      const v = s.vertex[vb.slot];
      const hb = v && v[0].__mw;
      if (!isHeap(hb) || !(hb.usage & B_VERTEX)) continue;
      st = st || terrainStats(name);
      const start = v[1] + baseVertex * vb.stride;
      const end = v[1] + (baseVertex + maxIndex + 1) * vb.stride;
      const cls = classifyHeapRange(st, name, 'vertex', hb, start, end, { baseVertex, firstIndex, count, stride: vb.stride });
      if (TV.verify && TV.rbBudget > 0 && TV.rbInFlight + TV.rbPending.length < 48
          && Math.random() < (cls === 'ok' ? 0.02 : 0.5)) {
        TV.rbBudget--;
        const len = Math.min(end - start, 16384) & ~3;
        if (len > 0) TV.rbPending.push({ hb, start, len, pipe: name, cls, frame: G.frame, baseVertex, count, stride: vb.stride });
      }
    }
    const ib = s.index && s.index.__mw;
    if (isHeap(ib) && (ib.usage & B_INDEX)) {
      st = st || terrainStats(name);
      const bpi = s.indexFormat === 'uint32' ? 4 : 2;
      classifyHeapRange(st, name, 'index', ib, firstIndex * bpi, (firstIndex + count) * bpi, { baseVertex, firstIndex, count });
    }
  }
  /** Max vertex index a draw reads from the sequential quad index buffer (0,1,2,2,3,0 per quad). */
  function sequentialMaxIndex(firstIndex, count) {
    return Math.floor((firstIndex + count - 1) / 6) * 4 + 3;
  }
  /** Called right after a render pass ends: copy sampled draw ranges out for comparison. */
  function recordReadbacks() {
    const list = TV.rbPending;
    TV.rbPending = [];
    for (const p of list) {
      const expected = mirrorRead(p.hb, p.start, p.len);
      let rb = TV.rbPool.pop();
      if (!rb) rb = G.device.createBuffer({ size: 16384, usage: GU.COPY_DST | GU.MAP_READ, label: 'gpuverify' });
      encoder().copyBufferToBuffer(p.hb.buf, p.start, rb, 0, p.len);
      TV.rb.copies++;
      TV.rbInFlight++;
      G.afterSubmit.push(() => rb.mapAsync(GPUMapMode.READ, 0, p.len).then(() => {
        const actual = new Uint8Array(rb.getMappedRange(0, p.len)).slice();
        rb.unmap();
        TV.rbPool.push(rb);
        TV.rbInFlight--;
        compareReadback(p, expected, actual);
      }, () => { TV.rbInFlight--; }));
    }
  }
  function insaneVerts(u8, stride) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let bad = 0;
    for (let p = 0; p + 12 <= u8.length; p += stride) {
      for (let k = 0; k < 3; k++) {
        const v = dv.getFloat32(p + k * 4, true);
        if (!(v > -64 && v < 80)) { bad++; break; }
      }
    }
    return bad;
  }
  function decodeVertex(u8, at) {
    if (!u8 || at + TERRAIN_STRIDE > u8.length) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset + at, TERRAIN_STRIDE);
    return { pos: [dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true)].map((x) => +x.toFixed(3)),
      rgba: dv.getUint32(12, true).toString(16), uv: [dv.getFloat32(16, true), dv.getFloat32(20, true)].map((x) => +x.toFixed(5)),
      light: [dv.getInt16(24, true), dv.getInt16(26, true)] };
  }
  function compareReadback(p, expected, actual) {
    TV.rb.done++;
    const gpuBad = insaneVerts(actual, p.stride);
    if (gpuBad) TV.rb.insaneGpu++;
    if (!expected) { TV.rb.unknown++; return; }
    if (insaneVerts(expected, p.stride)) TV.rb.insaneCpu++;
    let first = -1, diff = 0;
    for (let i = 0; i < actual.length; i++) {
      if (actual[i] !== expected[i]) { diff++; if (first < 0) first = i; }
    }
    if (!diff) { TV.rb.match++; return; }
    TV.rb.mismatch++;
    if (TV.rb.samples.length < 12) {
      const at = Math.floor(first / p.stride) * p.stride;
      TV.rb.samples.push({ pipe: p.pipe, heap: p.hb.label, start: p.start, len: p.len, cls: p.cls, frame: p.frame,
        firstDiff: first, diffBytes: diff, gpuInsane: gpuBad, expected: decodeVertex(expected, at), actual: decodeVertex(actual, at) });
    }
  }

  // Submit bookkeeping. Java's TransientMemory is valid until Java submits, but
  // this backend also submits internally (fences, unaligned writes). Count those
  // and what they disturb: an open render pass (later draws would be dropped)
  // and transient upload chunks that are recycled at every submit.
  const SUB = { causes: {}, passKilled: 0, noPass: 0, killSamples: [], serial: 1, keep: false,
    reuse: 0, reuseBytes: 0, crossGen: 0, crossGenSamples: [], binds: [], modified: 0, modSamples: [],
    uniformAfterBind: 0 };
  G.sub = SUB;
  function fnv(u8, start, len) {
    let h = 0x811c9dc5;
    for (let i = start, e = start + len; i < e; i++) h = Math.imul(h ^ u8[i], 0x01000193);
    return h >>> 0;
  }
  /** A draw is about to read [off, off+size) of transient chunk c: note slices from before the last internal submit. */
  function noteTransientUse(c, off, size, kind) {
    if (!c.genAt) return;
    const g = c.genAt[off >> 4];
    if (g && g !== SUB.serial) {
      SUB.crossGen++;
      if (SUB.crossGenSamples.length < 8) {
        const s = G.passState;
        SUB.crossGenSamples.push({ kind, off, size, allocSerial: g, serial: SUB.serial, frame: G.frame,
          pipe: (s && s.pipeline && s.pipeline.desc && s.pipeline.desc.name) || '?' });
      }
    }
    if (kind === 'uniform' && SUB.binds.length < 60000) SUB.binds.push(c, off, size, fnv(H().u8, c.shadow + off, size));
  }
  /** Before a flush uploads the chunks: were any bound uniform slices rewritten after their draw was recorded? */
  function verifyTransientBinds() {
    const list = SUB.binds, u8 = H().u8;
    for (let i = 0; i < list.length; i += 4) {
      const c = list[i], off = list[i + 1], size = list[i + 2];
      if (c.dead) continue;
      if (fnv(u8, c.shadow + off, size) !== list[i + 3]) {
        SUB.modified++;
        if (SUB.modSamples.length < 8) SUB.modSamples.push({ off, size, frame: G.frame, serial: SUB.serial });
      }
    }
    list.length = 0;
  }

  function checkReport() {
    const now = performance.now();
    if (now - CHECK.lastReport < 10000) return;
    CHECK.lastReport = now;
    const terrain = {};
    for (const [n, st] of TV.stats) terrain[n] = st;
    console.log('[GPUCHECK-TERRAIN] ' + JSON.stringify({ frame: G.frame, draws: terrain, uploads: TV.uploads,
      uploadMB: +(TV.uploadBytes / 1048576).toFixed(1), unalignedUploads: TV.unalignedUploads, badUploadVerts: TV.badUploadVerts,
      posMin: TV.posMin.map((x) => +x.toFixed(2)), posMax: TV.posMax.map((x) => +x.toFixed(2)),
      readback: TV.verify ? { copies: TV.rb.copies, done: TV.rb.done, match: TV.rb.match, mismatch: TV.rb.mismatch,
        unknown: TV.rb.unknown, insaneGpu: TV.rb.insaneGpu, insaneCpu: TV.rb.insaneCpu } : null }));
    if (TV.samples.length) console.log('[GPUCHECK-TERRAIN-SAMPLES] ' + JSON.stringify(TV.samples.splice(0, 12)));
    if (TV.uploadSamples.length) console.log('[GPUCHECK-UPLOAD-SAMPLES] ' + JSON.stringify(TV.uploadSamples.splice(0, 8)));
    if (TV.rb.samples.length) console.log('[GPUCHECK-READBACK-SAMPLES] ' + JSON.stringify(TV.rb.samples.splice(0, 6)));
    console.log('[GPUCHECK-SUBMITS] ' + JSON.stringify({ frame: G.frame, causes: SUB.causes, passKilled: SUB.passKilled,
      drawsWithoutPass: SUB.noPass, transientKeep: SUB.keep, transientReuse: SUB.reuse,
      transientReuseKB: Math.round(SUB.reuseBytes / 1024), crossSubmitUses: SUB.crossGen,
      uniformModifiedAfterBind: SUB.modified, uniformWriteAfterBind: SUB.uniformAfterBind }));
    if (SUB.killSamples.length) console.log('[GPUCHECK-PASSKILL] ' + JSON.stringify(SUB.killSamples.splice(0, 6)));
    if (SUB.crossGenSamples.length) console.log('[GPUCHECK-CROSSSUBMIT] ' + JSON.stringify(SUB.crossGenSamples.splice(0, 6)));
    if (SUB.modSamples.length) console.log('[GPUCHECK-MODIFIED] ' + JSON.stringify(SUB.modSamples.splice(0, 6)));
    const pipes = Array.from(CHECK.pipes.entries()).sort((a, b) => b[1].sub - a[1].sub).slice(0, 14)
      .map(([n, st]) => Object.assign({ pipe: n }, st));
    console.log('[GPUCHECK] ' + JSON.stringify({ frame: G.frame, pipes, hazards: { overlap: CHECK.hazards.overlap,
      afterBind: CHECK.hazards.afterBind }, deadHandles: CHECK.dead || 0, noReuse: !!CHECK.noReuse,
      passSplits: ORDER.splits, errors: G.errors.length,
      lastErrors: G.errors.slice(-3) }));
    if (CHECK.samples.length) console.log('[GPUCHECK-SAMPLES] ' + JSON.stringify(CHECK.samples.splice(0, 8)));
    if (CHECK.hazards.samples.length) console.log('[GPUCHECK-HAZARDS] ' + JSON.stringify(CHECK.hazards.samples.splice(0, 8)));
  }

  /** Buffer write ordered with recorded commands: data goes through a transient chunk + copyBufferToBuffer. */
  G.writeBufferStaged = function (dst, dstOffset, srcAddr, size) {
    if (size <= 0) return;
    G.stats.bufferWrites++;
    G.stats.bufferWriteBytes += size;
    const b = G.obj[dst];
    if ((b.usage & B_UNIFORM) && b.usage > 0 && size <= 65536) {
      // CPU copy of uniform data: the world shader reads the camera, sun and fog from it.
      if (!b.shadow) b.shadow = H().calloc(Math.max(4, b.size));
      if (!(srcAddr >= b.shadow && srcAddr < b.shadow + b.size)) H().u8.copyWithin(b.shadow + dstOffset, srcAddr, srcAddr + size);
    }
    if (G.passState) {
      if (ORDER.split && (b.usage & (B_VERTEX | B_INDEX | B_INDIRECT))) {
        // Geometry written while a pass is open: an immediate queue write would
        // land before every command already recorded in this encoder, so both
        // the draws recorded before it (which must see the old data) and the
        // copies recorded before it (which must not overwrite it) would be
        // wrong. Close the pass, record the copy in order, and reopen it.
        splitPass(() => writeOrdered(b, dstOffset, srcAddr, size));
        return;
      }
      // Mapped ring buffers (dynamic uniforms, cloud meshes) are flushed from
      // writeData() while a render pass is open. queue.writeBuffer is not an
      // encoder command, so writing directly keeps the pass and its recorded
      // draws alive; ending the pass here used to null passState and crash the
      // next setPipeline.
      const u8 = H().u8;
      if (!b.shadow) b.shadow = H().calloc(Math.max(4, b.size));
      if (!(srcAddr >= b.shadow && srcAddr < b.shadow + b.size)) {
        u8.copyWithin(b.shadow + dstOffset, srcAddr, srcAddr + size);
      }
      const start = dstOffset & ~3, pre = dstOffset - start;
      const n = Math.min(Math.ceil((pre + size) / 4) * 4, Math.max(4, b.buf.size - start));
      if (CHECK.on) {
        checkPending(b, start, start + n, 'in-pass');
        const mirror = mirrorOf(b);
        if (mirror) mirror.set(u8.subarray(b.shadow + start, b.shadow + start + Math.min(n, mirror.length - start)), start);
        if (isHeap(b)) noteHeapWrite(b, dstOffset, dstOffset + size, u8, b.shadow + dstOffset);
      }
      G.queue.writeBuffer(b.buf, start, u8, b.shadow + start, n);
      return;
    }
    writeOrdered(b, dstOffset, srcAddr, size);
  };

  /** The write as an encoder command (or a submit + queue write when unaligned); no pass may be open. */
  function writeOrdered(b, dstOffset, srcAddr, size) {
    const u8 = H().u8;
    const mirror = CHECK.on ? mirrorOf(b) : null;
    if (dstOffset % 4) {
      // unaligned destination: flush everything recorded so far and write directly through the queue
      G.submit('unaligned');
      const start = dstOffset & ~3, pre = dstOffset - start;
      const n = Math.ceil((pre + size) / 4) * 4;
      const tmp = new Uint8Array(n);
      if (b.shadow) tmp.set(u8.subarray(b.shadow + start, b.shadow + start + n));
      tmp.set(u8.subarray(srcAddr, srcAddr + size), pre);
      if (mirror) mirror.set(tmp.subarray(0, Math.min(n, mirror.length - start)), start);
      if (CHECK.on && isHeap(b)) noteHeapWrite(b, dstOffset, dstOffset + size, tmp, pre);
      G.queue.writeBuffer(b.buf, start, tmp);
      return;
    }
    const n = Math.ceil(size / 4) * 4;
    const off = G.transientAlloc(n, 4);
    const chunk = G.lastTransient;
    u8.copyWithin(chunk.shadow + off, srcAddr, srcAddr + size);
    if (n > size) u8.fill(0, chunk.shadow + off + size, chunk.shadow + off + n);
    if (b.shadow && b.shadow !== srcAddr + 0 && !(srcAddr >= b.shadow && srcAddr < b.shadow + b.size)) {
      u8.copyWithin(b.shadow + dstOffset, srcAddr, srcAddr + size);
    }
    endPass();
    const len = Math.min(n, b.buf.size - dstOffset);
    if (CHECK.on) {
      if (mirror) mirror.set(u8.subarray(chunk.shadow + off, chunk.shadow + off + Math.min(len, mirror.length - dstOffset)), dstOffset);
      notePending(b, dstOffset, dstOffset + len);
      if (isHeap(b)) noteHeapWrite(b, dstOffset, dstOffset + size, u8, chunk.shadow + off);
    }
    encoder().copyBufferToBuffer(chunk.buf, off, b.buf, dstOffset, len);
  }

  // Write-ordering mode. 'split' (?gpuorder=split) closes and reopens the open
  // render pass around geometry writes so they keep GL's command order.
  const ORDER = { split: false, splits: 0 };
  G.order = ORDER;

  /**
   * Close the open render pass, run recordCopy (an encoder-ordered write), then
   * reopen the pass on the same attachments with load ops and the same bound
   * state. Draws recorded before the write see the old data, draws after it the
   * new data, exactly as in the GL command stream Java issued.
   */
  function splitPass(recordCopy) {
    const s = G.passState;
    const d = s.desc;
    G.pass.end();
    G.pass = null;
    G.passState = null;
    recordCopy();
    const colorAttachments = d.colors.map((c) => (c ? { view: attachmentView(G.obj[c[0]], c[1]), loadOp: 'load', storeOp: 'store' } : null));
    let depthStencilAttachment;
    if (d.depth) {
      const v = G.obj[d.depth[0]];
      depthStencilAttachment = { view: attachmentView(v, 0), depthLoadOp: 'load', depthStoreOp: 'store' };
      if (hasStencil(v.tex.format)) Object.assign(depthStencilAttachment, { stencilLoadOp: 'load', stencilStoreOp: 'store' });
    }
    G.pass = encoder().beginRenderPass({ colorAttachments, depthStencilAttachment });
    G.pass.setViewport(0, 0, s.width, s.height, 0, 1);
    if (s.scissor) G.pass.setScissorRect(s.scissor[0], s.scissor[1], s.scissor[2], s.scissor[3]);
    if (s.variant) G.pass.setPipeline(s.variant.pipeline);
    for (let i = 0; i < s.vertex.length; i++) {
      const v = s.vertex[i];
      if (v) G.pass.setVertexBuffer(i, v[0], v[1]);
    }
    if (s.index) G.pass.setIndexBuffer(s.index, s.indexFormat);
    // Bind groups are per pass: force the next draw to set them again.
    s.lastPlan = null;
    s.lastOffsets = null;
    G.passState = s;
    G.stats.passes++;
    ORDER.splits++;
  }

  G.copyBuffer = function (src, srcOff, dst, dstOff, size) {
    endPass();
    const len = Math.ceil(size / 4) * 4;
    if (CHECK.on) {
      const s = G.obj[src], d = G.obj[dst];
      const dm = mirrorOf(d);
      if (dm) {
        if (s.mirror && !s.mirrorBad) dm.set(s.mirror.subarray(srcOff, Math.min(srcOff + len, s.mirror.length)), dstOff);
        else d.mirrorBad = true;
      }
      notePending(d, dstOff, dstOff + len);
      if (isHeap(d)) noteHeapWrite(d, dstOff, dstOff + size, s.shadow ? H().u8 : null, s.shadow ? s.shadow + srcOff : 0);
    }
    encoder().copyBufferToBuffer(G.obj[src].buf, srcOff, G.obj[dst].buf, dstOff, len);
  };

  // ------------------------------------------------------------------ textures
  // renderpearl GpuTexture usage bits
  const T_COPY_DST = 1, T_COPY_SRC = 2, T_BINDING = 4, T_ATTACHMENT = 8, T_CUBE = 16;

  G.createTexture = function (label, usage, formatOrdinal, w, h, layers, mips) {
    const format = texFormat(formatOrdinal);
    let u = TU.COPY_DST | TU.COPY_SRC | TU.TEXTURE_BINDING;
    if (usage & T_ATTACHMENT) u |= TU.RENDER_ATTACHMENT;
    const tex = G.device.createTexture({
      label: label || undefined, format, size: { width: Math.max(1, w), height: Math.max(1, h), depthOrArrayLayers: Math.max(1, layers) },
      mipLevelCount: Math.max(1, mips), usage: u, dimension: '2d',
      textureBindingViewDimension: (usage & T_CUBE) ? 'cube' : undefined,
    });
    return put({ kind: 'texture', tex, format, w, h, layers: Math.max(1, layers), mips, cube: !!(usage & T_CUBE),
      sourceFormat: FORMATS[formatOrdinal] });
  };

  G.destroyTexture = function (id) {
    const t = G.obj[id];
    if (!t) return;
    release(id);
    G.deferred.push(() => t.tex.destroy());
  };

  G.createView = function (texId, baseMip, mipCount) {
    const t = G.obj[texId];
    const dim = t.cube ? 'cube' : '2d';
    const sampleView = t.tex.createView({ dimension: dim, baseMipLevel: baseMip, mipLevelCount: mipCount,
      aspect: isDepth(t.format) && hasStencil(t.format) ? 'depth-only' : 'all' });
    return put({ kind: 'view', tex: t, texId, baseMip, mipCount, view: sampleView, attach: [] });
  };

  /** Render-attachment view of one mip level / layer. */
  function attachmentView(v, layer) {
    const key = layer | 0;
    let a = v.attach[key];
    if (!a) a = v.attach[key] = v.tex.tex.createView({ dimension: '2d', baseMipLevel: v.baseMip, mipLevelCount: 1, baseArrayLayer: key, arrayLayerCount: 1 });
    return a;
  }

  G.destroyView = function (id) { release(id); };

  const ADDRESS = ['repeat', 'clamp-to-edge'];
  const FILTER = ['nearest', 'linear'];
  G.createSampler = function (u, v, min, mag, aniso, maxLod) {
    const desc = { addressModeU: ADDRESS[u], addressModeV: ADDRESS[v], addressModeW: ADDRESS[v],
      minFilter: FILTER[min], magFilter: FILTER[mag], mipmapFilter: FILTER[min] };
    if (maxLod >= 0) desc.lodMaxClamp = maxLod;
    if (aniso > 1 && min === 1 && mag === 1) desc.maxAnisotropy = Math.min(16, aniso);
    const s = G.device.createSampler(desc);
    const nonFiltering = G.device.createSampler({ ...desc, minFilter: 'nearest', magFilter: 'nearest', mipmapFilter: 'nearest', maxAnisotropy: 1 });
    return put({ kind: 'sampler', s, nonFiltering, filtering: min === 1 || mag === 1 });
  };
  G.destroySampler = function (id) { release(id); };

  function rowLayout(t, w) {
    const bpt = BYTES_PER_TEXEL[t.format] || 4;
    return { bpt, tight: w * bpt, aligned: Math.ceil(w * bpt / 256) * 256 };
  }

  /** Source rows are tightly packed RGBA etc. in the native heap. RGB8 sources are expanded to RGBA. */
  function sourceToTexelBytes(t, srcAddr, w, h) {
    const heap = H();
    if (t.sourceFormat === 'RGB8_UNORM') {
      const out = new Uint8Array(w * h * 4);
      for (let i = 0, j = srcAddr; i < w * h; i++, j += 3) {
        out[i * 4] = heap.u8[j]; out[i * 4 + 1] = heap.u8[j + 1]; out[i * 4 + 2] = heap.u8[j + 2]; out[i * 4 + 3] = 255;
      }
      return out;
    }
    return null;
  }

  /**
   * Texture upload ordered with the recorded commands: rows are repacked to 256-byte alignment into a transient
   * chunk (uploaded at submit) and copied with copyBufferToTexture.
   */
  G.writeTexture = function (texId, srcAddr, srcBytes, mip, x, y, w, h, layer, srcStride) {
    const t = G.obj[texId];
    if (w <= 0 || h <= 0) return;
    G.stats.textureWrites++;
    G.stats.textureWriteBytes += srcBytes || (w * h * 4);
    const conv = srcStride ? null : sourceToTexelBytes(t, srcAddr, w, h);
    const { tight, aligned } = rowLayout(t, w);
    const stride = srcStride || tight;
    const off = G.transientAlloc(aligned * h, 256);
    const chunk = G.lastTransient, heap = H().u8, dst = chunk.shadow + off;
    if (conv) {
      for (let r = 0; r < h; r++) heap.set(conv.subarray(r * tight, r * tight + tight), dst + r * aligned);
    } else if (aligned === tight && stride === tight) {
      heap.copyWithin(dst, srcAddr, srcAddr + tight * h);
    } else {
      for (let r = 0; r < h; r++) heap.copyWithin(dst + r * aligned, srcAddr + r * stride, srcAddr + r * stride + tight);
    }
    endPass();
    encoder().copyBufferToTexture({ buffer: chunk.buf, offset: off, bytesPerRow: aligned, rowsPerImage: h },
      { texture: t.tex, mipLevel: mip, origin: { x, y, z: layer | 0 } }, { width: w, height: h, depthOrArrayLayers: 1 });
  };

  G.copyBufferToTexture = function (bufId, srcOffset, srcRowLength, srcRows, texId, mip, x, y, w, h, layer) {
    const t = G.obj[texId], b = G.obj[bufId];
    G.stats.textureCopies++;
    const { bpt } = rowLayout(t, w);
    const rowLen = (srcRowLength || w) * bpt;
    endPass();
    if (rowLen % 256 === 0 && srcOffset % bpt === 0) {
      encoder().copyBufferToTexture({ buffer: b.buf, offset: srcOffset, bytesPerRow: rowLen, rowsPerImage: srcRows || h },
        { texture: t.tex, mipLevel: mip, origin: { x, y, z: layer | 0 } }, { width: w, height: h, depthOrArrayLayers: 1 });
      return;
    }
    // unaligned rows: repack from the CPU copy of the buffer (transient chunks always have one)
    if (!b.shadow) throw new Error('copyBufferToTexture with unaligned rows needs a CPU-visible buffer');
    G.writeTexture(texId, b.shadow + srcOffset, rowLen * h, mip, x, y, w, h, layer, rowLen);
  };

  G.copyTextureToTexture = function (src, dst, mip, dx, dy, sx, sy, w, h) {
    endPass();
    encoder().copyTextureToTexture({ texture: G.obj[src].tex, mipLevel: mip, origin: { x: sx, y: sy } },
      { texture: G.obj[dst].tex, mipLevel: mip, origin: { x: dx, y: dy } }, { width: w, height: h });
  };

  /**
   * Texture -> GpuBuffer readback. The GPU copy uses 256-byte aligned rows into a temporary buffer; when it has
   * been mapped the rows are packed into the destination buffer's CPU copy and callbackId is reported to Java
   * (G.pollReadbacks) so the Runnable runs on the render thread.
   */
  G.copyTextureToBuffer = function (texId, bufId, dstOffset, mip, x, y, w, h, callbackId) {
    const t = G.obj[texId], b = G.obj[bufId];
    G.stats.readbacks++;
    const { bpt, tight, aligned } = rowLayout(t, w);
    const tmp = G.device.createBuffer({ size: aligned * h, usage: GU.COPY_DST | GU.MAP_READ });
    endPass();
    const aspect = isDepth(t.format) ? 'depth-only' : 'all';
    encoder().copyTextureToBuffer({ texture: t.tex, mipLevel: mip, origin: { x, y }, aspect },
      { buffer: tmp, bytesPerRow: aligned, rowsPerImage: h }, { width: w, height: h });
    const shadow = G.mapBuffer(bufId);
    G.readbacksInFlight++;
    G.afterSubmit.push(() => tmp.mapAsync(GPUMapMode.READ).then(() => {
      const src = new Uint8Array(tmp.getMappedRange());
      const heap = H().u8;
      for (let r = 0; r < h; r++) heap.set(src.subarray(r * aligned, r * aligned + tight), shadow + dstOffset + r * tight);
      tmp.unmap();
      tmp.destroy();
      G.readbacksInFlight--;
      G.pendingReadbacks.push(callbackId);
      void bpt;
    }, (e) => { G.readbacksInFlight--; G.pendingReadbacks.push(callbackId); console.error('readback failed', e); }));
  };
  G.afterSubmit = [];

  /** Next completed readback callback id, or 0. */
  G.pollReadback = function () {
    return G.pendingReadbacks.length ? G.pendingReadbacks.shift() : 0;
  };

  // ------------------------------------------------------------------ clears
  /** Cache single-layer / single-mip views used by clears instead of creating one per frame. */
  function clearView(t, layer) {
    t.clearViews ||= {};
    const key = String(layer | 0);
    let v = t.clearViews[key];
    if (!v) {
      v = t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: layer | 0, arrayLayerCount: 1 });
      t.clearViews[key] = v;
    }
    return v;
  }

  G.clearColor = function (texId, r, g, b, a) {
    const t = G.obj[texId];
    endPass();
    for (let layer = 0; layer < t.layers; layer++) {
      encoder().beginRenderPass({ colorAttachments: [{ view: clearView(t, layer), loadOp: 'clear', storeOp: 'store', clearValue: { r, g, b, a } }] }).end();
    }
  };

  G.clearDepth = function (texId, depth) {
    const t = G.obj[texId];
    endPass();
    if (G.shaders && WFX.worldFrame === G.frame && WFX.camFrame === G.frame && WFX.triedFrame !== G.frame) {
      const dv = G.obj[WFX.depthView];
      if (dv && dv.texId === texId) wfxRun();
    }
    const att = { view: clearView(t, 0), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: depth };
    if (hasStencil(t.format)) Object.assign(att, { stencilLoadOp: 'clear', stencilStoreOp: 'store', stencilClearValue: 0 });
    encoder().beginRenderPass({ colorAttachments: [], depthStencilAttachment: att }).end();
  };

  // A ring of 32-byte uniform buffers. Reusing one buffer for several clears
  // in the same frame would make every draw observe the last write, because
  // queue.writeBuffer is ordered before the whole command buffer.
  const clearUniformPool = [];
  let clearUniformUsed = 0;
  const clearBindGroupCache = new Map();
  function clearUniform() {
    const slot = clearUniformUsed++;
    let u = clearUniformPool[slot];
    if (!u) {
      u = G.device.createBuffer({ size: 32, usage: GU.UNIFORM | GU.COPY_DST });
      clearUniformPool.push(u);
    }
    return u;
  }
  function clearBindGroup(slot, colorFormat, depthFormat, buffer) {
    const key = slot + '|' + colorFormat + '|' + depthFormat;
    let bg = clearBindGroupCache.get(key);
    if (!bg) {
      bg = G.device.createBindGroup({ layout: clearPipeline(colorFormat, depthFormat).getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer } }] });
      clearBindGroupCache.set(key, bg);
    }
    return bg;
  }

  G.clearColorDepthRegion = function (colorId, r, g, b, a, depthId, depth, x, y, w, h) {
    // partial clear: a render pass that loads, with a scissored full-screen clear draw
    const c = G.obj[colorId], d = G.obj[depthId];
    endPass();
    const pass = encoder().beginRenderPass({
      colorAttachments: [{ view: clearView(c, 0), loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: Object.assign({ view: clearView(d, 0), depthLoadOp: 'load', depthStoreOp: 'store' },
        hasStencil(d.format) ? { stencilLoadOp: 'load', stencilStoreOp: 'store' } : {}),
    });
    pass.setScissorRect(x, y, w, h);
    pass.setPipeline(clearPipeline(c.format, d.format));
    const u = clearUniform();
    G.queue.writeBuffer(u, 0, new Float32Array([r, g, b, a, depth, 0, 0, 0]));
    pass.setBindGroup(0, clearBindGroup(clearUniformUsed - 1, c.format, d.format, u));
    pass.draw(3);
    pass.end();
  };

  const clearPipelines = new Map();
  function clearPipeline(colorFormat, depthFormat) {
    const key = colorFormat + '|' + depthFormat;
    let p = clearPipelines.get(key);
    if (p) return p;
    const module = G.device.createShaderModule({ code: `
      struct C { color: vec4<f32>, depth: vec4<f32> };
      @group(0) @binding(0) var<uniform> c: C;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
        let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
        return vec4<f32>(p, c.depth.x, 1.0);
      }
      @fragment fn fs() -> @location(0) vec4<f32> { return c.color; }` });
    p = G.device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: colorFormat }] },
      depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'always' }, primitive: { topology: 'triangle-list' } });
    clearPipelines.set(key, p);
    return p;
  }

  // ------------------------------------------------------------------ pipelines
  const COMPARE = ['always', 'less', 'less-equal', 'equal', 'not-equal', 'greater-equal', 'greater', 'never'];
  const BLEND_FACTOR = { CONSTANT_ALPHA: 'constant', CONSTANT_COLOR: 'constant', DST_ALPHA: 'dst-alpha', DST_COLOR: 'dst',
    ONE: 'one', ONE_MINUS_CONSTANT_ALPHA: 'one-minus-constant', ONE_MINUS_CONSTANT_COLOR: 'one-minus-constant',
    ONE_MINUS_DST_ALPHA: 'one-minus-dst-alpha', ONE_MINUS_DST_COLOR: 'one-minus-dst', ONE_MINUS_SRC_ALPHA: 'one-minus-src-alpha',
    ONE_MINUS_SRC_COLOR: 'one-minus-src', SRC_ALPHA: 'src-alpha', SRC_ALPHA_SATURATE: 'src-alpha-saturated', SRC_COLOR: 'src', ZERO: 'zero' };
  const BLEND_OP = { ADD: 'add', SUBTRACT: 'subtract', REVERSE_SUBTRACT: 'reverse-subtract', MIN: 'min', MAX: 'max' };
  const TOPOLOGY = { LINES: 'line-list', DEBUG_LINES: 'line-list', DEBUG_LINE_STRIP: 'line-strip', POINTS: 'point-list',
    TRIANGLES: 'triangle-list', TRIANGLE_STRIP: 'triangle-strip', TRIANGLE_FAN: 'triangle-list', QUADS: 'triangle-list' };

  // WebGPU has no triangle-fan topology. Java still builds the sky dome (and a
  // few debug shapes) as a fan with no index buffer, so expand the fan into a
  // cached index buffer and draw it as indexed triangles. Without this, a fan
  // of N vertices was drawn as floor(N/3) unrelated triangles, which is what
  // produced the torn blue "sky" and stray triangles across the screen.
  function fanIndexBuffer(vertexCount) {
    let buf = G.fanIndexBuffers.get(vertexCount);
    if (buf) return buf;
    const triangles = Math.max(0, vertexCount - 2);
    const indices = new Uint32Array(triangles * 3);
    for (let t = 0, o = 0; t < triangles; t++) {
      indices[o++] = 0;
      indices[o++] = t + 1;
      indices[o++] = t + 2;
    }
    buf = G.device.createBuffer({ label: 'fan-indices-' + vertexCount, size: indices.byteLength,
      usage: GU.INDEX | GU.COPY_DST });
    G.queue.writeBuffer(buf, 0, indices);
    G.fanIndexBuffers.set(vertexCount, buf);
    return buf;
  }

  function blendComponent(eq) {
    const op = BLEND_OP[eq.op];
    // min/max ignore factors and WebGPU requires them to be 'one'
    if (op === 'min' || op === 'max') return { operation: op, srcFactor: 'one', dstFactor: 'one' };
    return { operation: op, srcFactor: BLEND_FACTOR[eq.src], dstFactor: BLEND_FACTOR[eq.dst] };
  }

  /** Vertex shader WGSL from Tint: flip Y (Vulkan-style) so render targets have GL's memory layout. */
  function patchVertexWGSL(code) {
    return code.replace(/(\n[ \t]*)return main_out\(/, '$1gl_Position.y = -gl_Position.y;$1return main_out(');
  }

  /**
   * desc (JSON from Java): {name, shaders:[{stage, spv:[addr,bytes]}], vertexBuffers:[{slot,stride,step}],
   *  attribs:[{slot,location,offset,format}], uniforms:[{name,type,format}], depth:{compare,write,biasScale,biasConst}|null,
   *  cull, wireframe, targets:[{format, blend:{color:{src,dst,op},alpha:{...}}|null, mask}], topology}
   */
  G.createPipeline = function (json) {
    const desc = JSON.parse(json);
    const p = { kind: 'pipeline', desc, variants: new Map(), modules: {}, error: null, samplerBindings: new Set(), textureDimensions: {} };
    const shaderStart = performance.now();
    try {
      for (const sh of desc.shaders) {
        const words = new Uint32Array(H().buffer.slice(sh.spv[0], sh.spv[0] + sh.spv[1]));
        const r = globalThis.__mcShaders.toWGSL(words, 1);
        let code = r.code;
        // The translated WGSL is authoritative: layout dimensions must match the shader's declared texture type.
        for (const match of code.matchAll(/@group\(0\)\s*@binding\((\d+)\)[\s\S]{0,240}?var(?:<[^>]+>)?\s+[A-Za-z_]\w*\s*:\s*texture_(2d|cube)\b/g)) {
          p.textureDimensions[Number(match[1])] = match[2];
        }
        if (sh.stage === 'vertex') code = patchVertexWGSL(code);
        for (const s of r.samplers) p.samplerBindings.add(s.binding);
        const module = G.device.createShaderModule({ code, label: desc.name + ':' + sh.stage });
        p.modules[sh.stage] = { module, code };
      }
    } catch (e) {
      p.error = String(e && e.message || e);
      console.warn('pipeline ' + desc.name + ' unavailable: ' + p.error);
    }
    if (!p.error) {
      try { wfxLearn(p); } catch (e) { p.wfxKind = 0; }
    }
    G.stats.shaderMs += performance.now() - shaderStart;
    G.stats.pipelines++;
    G.pipelines.add(p);
    return put(p);
  };
  G.pipelineError = (id) => G.obj[id].error || '';
  G.destroyPipeline = function (id) {
    const p = G.obj[id];
    if (!p) return;
    // Drop the pipeline and everything it retains (shader modules, layouts,
    // bind groups) as soon as Java destroys it. Keeping destroyed pipelines in
    // a global list leaked GPU memory across resource reloads and dimensions.
    G.pipelines.delete(p);
    // Plans are released with the pipeline. Keep the global counter honest:
    // without this, every resource reload permanently inflated planTotal and
    // eventually forced a full plan-cache flush (and a bind-group rebuild
    // wave) on a live renderer that had not actually grown.
    G.planTotal -= p.planCount || 0;
    p.plans = null;
    p.planCount = 0;
    p.variants = null;
    p.modules = null;
    p.desc = null;
    release(id);
  };

  /** Pipeline variant for the bound texture sample types (depth / unfilterable textures need other layouts). */
  function pipelineVariant(p, sampleKinds, indexFormat, passDepthFormat) {
    const key = sampleKinds.join(',') + '|' + (indexFormat || '') + '|' + (passDepthFormat || '');
    let v = p.variants.get(key);
    if (v) return v;
    const d = p.desc;
    const g0 = [], g1 = [];
    d.uniforms.forEach((u, i) => {
      if (u.type === 'UNIFORM_BUFFER') {
        g0.push({ binding: i, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true } });
      } else if (u.type === 'COMBINED_IMAGE_SAMPLER') {
        const kind = sampleKinds[i] || 'float';
        g0.push({ binding: i, visibility: SS.VERTEX | SS.FRAGMENT, texture: { sampleType: kind, viewDimension: p.textureDimensions[i] || (u.cube ? 'cube' : '2d') } });
        if (p.samplerBindings.has(i)) {
          g1.push({ binding: i, visibility: SS.VERTEX | SS.FRAGMENT,
            sampler: { type: kind === 'float' ? 'filtering' : 'non-filtering' } });
        }
      } else if (u.type === 'TEXEL_BUFFER') {
        g0.push({ binding: i, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'read-only-storage', hasDynamicOffset: true } });
      }
    });
    const layouts = [G.device.createBindGroupLayout({ entries: g0 }), G.device.createBindGroupLayout({ entries: g1 })];
    const buffers = [];
    for (const vb of d.vertexBuffers) {
      buffers[vb.slot] = { arrayStride: vb.stride, stepMode: vb.step ? 'instance' : 'vertex', attributes: [] };
    }
    for (const a of d.attribs) {
      const fmt = VERTEX_FORMAT[a.format];
      if (!fmt) throw new Error('unsupported vertex format ' + a.format);
      (buffers[a.slot] || (buffers[a.slot] = { arrayStride: 0, stepMode: 'vertex', attributes: [] }))
        .attributes.push({ shaderLocation: a.location, offset: a.offset, format: fmt });
    }
    for (let i = 0; i < buffers.length; i++) if (!buffers[i]) buffers[i] = null;
    const topology = TOPOLOGY[d.topology] || 'triangle-list';
    const targets = d.targets.map((t) => t && {
      format: texFormat(t.format),
      blend: t.blend ? { color: blendComponent(t.blend.color), alpha: blendComponent(t.blend.alpha) } : undefined,
      writeMask: t.mask,
    });
    const desc = {
      label: d.name,
      layout: G.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module: p.modules.vertex.module, entryPoint: 'main', buffers },
      primitive: { topology, cullMode: d.cull ? 'back' : 'none', frontFace: 'cw',
        stripIndexFormat: topology.endsWith('strip') ? (indexFormat || undefined) : undefined },
    };
    if (p.modules.fragment) desc.fragment = { module: p.modules.fragment.module, entryPoint: 'main', targets };
    // A pipeline used in a pass with a depth attachment must declare the
    // same depth format, even when it does not test or write depth. The Java
    // descriptor does not always carry a depthFormat, so use the active pass.
    const depthFormat = passDepthFormat || (Number.isInteger(d.depthFormat) && d.depthFormat >= 0
      ? texFormat(d.depthFormat) : null);
    if (d.depth && depthFormat) {
      desc.depthStencil = {
        format: depthFormat, depthWriteEnabled: !!d.depth.write, depthCompare: COMPARE[d.depth.compare],
        depthBias: Math.round(d.depth.biasConst), depthBiasSlopeScale: d.depth.biasScale,
      };
    } else if (depthFormat) {
      desc.depthStencil = { format: depthFormat, depthWriteEnabled: false, depthCompare: 'always' };
    }
    const pipelineStart = performance.now();
    v = { pipeline: G.device.createRenderPipeline(desc), layouts };
    G.stats.pipelineMs += performance.now() - pipelineStart;
    G.stats.pipelineCount++;
    p.variants.set(key, v);
    return v;
  }

  // ------------------------------------------------------------------ command encoding
  function encoder() {
    if (!G.encoder) G.encoder = G.device.createCommandEncoder();
    return G.encoder;
  }
  function endPass() {
    if (G.pass) {
      G.pass.end();
      G.pass = null;
      G.passState = null;
      // ?gpuverify=1: copy sampled terrain ranges right after the pass that drew them.
      if (TV.rbPending.length) recordReadbacks();
    }
  }

  /**
   * colors: [[viewId, layer, clear?, r,g,b,a] | null], depth: [viewId, clear?, value] | null, area [x,y,w,h]
   */
  const beginPassCache = new Map();
  G.beginPass = function (json) {
    let d = beginPassCache.get(json);
    if (!d) {
      d = JSON.parse(json);
      G.stats.beginPassMisses++;
      if (beginPassCache.size > 512) beginPassCache.clear();
      beginPassCache.set(json, d);
    } else {
      G.stats.beginPassHits++;
    }
    endPass();
    const colorAttachments = d.colors.map((c) => {
      if (!c) return null;
      const v = G.obj[c[0]];
      return { view: attachmentView(v, c[1]), loadOp: c[2] ? 'clear' : 'load', storeOp: 'store',
        clearValue: c[2] ? { r: c[3], g: c[4], b: c[5], a: c[6] } : undefined };
    });
    let depthStencilAttachment;
    let depthFormat = null;
    if (d.depth) {
      const v = G.obj[d.depth[0]];
      depthFormat = v.tex.format;
      depthStencilAttachment = { view: attachmentView(v, 0), depthLoadOp: d.depth[1] ? 'clear' : 'load', depthStoreOp: 'store',
        depthClearValue: d.depth[1] ? d.depth[2] : undefined };
      if (hasStencil(depthFormat)) Object.assign(depthStencilAttachment, { stencilLoadOp: 'load', stencilStoreOp: 'store' });
    }
    G.pass = encoder().beginRenderPass({ colorAttachments, depthStencilAttachment });
    const first = d.colors.find((c) => c);
    const tex = first ? G.obj[first[0]].tex : G.obj[d.depth[0]].tex;
    const mip = first ? G.obj[first[0]].baseMip : 0;
    const tw = Math.max(1, tex.w >> mip), th = Math.max(1, tex.h >> mip);
    G.passState = { width: tw, height: th, pipeline: null, variant: null, vertex: [], index: null, indexFormat: 'uint32',
      area: d.area, depthFormat, lastPlan: null, lastOffsets: null, scissor: null, desc: d };
    G.pass.setViewport(0, 0, tw, th, 0, 1);
    const [x, y, w, h] = clampRect(d.area, tw, th);
    G.pass.setScissorRect(x, y, w, h);
    G.passState.scissor = [x, y, w, h];
    G.stats.passes++;
  };

  function clampRect(r, tw, th) {
    const x = Math.max(0, Math.min(r[0], tw)), y = Math.max(0, Math.min(r[1], th));
    return [x, y, Math.max(0, Math.min(r[2], tw - x)), Math.max(0, Math.min(r[3], th - y))];
  }

  G.endPass = function () { endPass(); };

  G.setPipeline = function (id) {
    const s = G.passState;
    if (!s) return;
    const p = G.obj[id];
    if (s.pipeline === p) { G.stats.pipelineSkips++; return; }
    s.pipeline = p;
    s.variant = null;
    // A new pipeline can use different bind-group layouts, so the cached
    // bindings are no longer known to match.
    s.lastPlan = null;
    s.lastOffsets = null;
  };

  G.setVertexBuffer = function (slot, bufId, offset) {
    const s = G.passState;
    if (!s) return;
    if (CHECK.on && bufId && !G.obj[bufId]) { deadHandle('setVertexBuffer', bufId); return; }
    const buf = bufId ? G.obj[bufId].buf : null;
    if (BV.on) {
      // Bound by the next draw (bindVertexBuffers), which may add baseVertex * stride.
      (s.vreq || (s.vreq = []))[slot] = buf ? [buf, offset] : null;
      if (CHECK.on && buf) {
        buf.__mw.boundEpoch = CHECK.epoch;
        const o = G.obj[bufId];
        if (o.chunk) noteTransientUse(o.chunk, offset, 16, 'vertex');
      }
      return;
    }
    const prev = s.vertex[slot];
    if (prev && prev[0] === buf && prev[1] === offset) { G.stats.vertexSkips++; return; }
    if (!prev && !buf) return;
    s.vertex[slot] = buf ? [buf, offset] : null;
    if (buf) G.pass.setVertexBuffer(slot, buf, offset);
    if (CHECK.on && buf) {
      buf.__mw.boundEpoch = CHECK.epoch;
      const o = G.obj[bufId];
      if (o.chunk) noteTransientUse(o.chunk, offset, 16, 'vertex');
    }
  };

  // baseVertex folding (default on Apple GPUs, see init): Java's requested
  // vertex buffer bindings live in passState.vreq and each draw binds them,
  // adding baseVertex * stride to every per-vertex buffer so the driver is
  // asked for baseVertex 0. Same vertices; at most one rebind per draw.
  const BV = { on: false, folded: 0 };
  function isApplePlatform() {
    try {
      const hint = navigator.userAgentData && navigator.userAgentData.platform;
      if (hint) return /mac|ios/i.test(hint);
      return /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') || /Mac OS X|iPhone|iPad/.test(navigator.userAgent || '');
    } catch (e) {
      return false;
    }
  }
  function perVertexBuffer(vbs, slot) {
    for (const vb of vbs) if (vb.slot === slot) return vb.step || !vb.stride ? null : vb;
    return null;
  }
  /** Binds Java's requested vertex buffers for one draw; returns the baseVertex to pass to the driver. */
  function bindVertexBuffers(s, baseVertex) {
    const req = s.vreq;
    if (!req) return baseVertex;
    const vbs = s.pipeline && s.pipeline.desc ? s.pipeline.desc.vertexBuffers : null;
    let fold = baseVertex !== 0 && !!vbs;
    if (fold) {
      for (const vb of vbs) {
        if (vb.step || !vb.stride) continue;
        const r = req[vb.slot];
        if (!r) continue;
        const off = r[1] + baseVertex * vb.stride;
        if (off < 0 || off > r[0].size || off % 4) { fold = false; break; }
      }
    }
    for (let i = 0; i < req.length; i++) {
      const r = req[i];
      if (!r) continue;
      let off = r[1];
      if (fold) {
        const vb = perVertexBuffer(vbs, i);
        if (vb) off += baseVertex * vb.stride;
      }
      const a = s.vertex[i];
      if (a && a[0] === r[0] && a[1] === off) { G.stats.vertexSkips++; continue; }
      G.pass.setVertexBuffer(i, r[0], off);
      s.vertex[i] = [r[0], off];
    }
    if (fold) { BV.folded++; return 0; }
    return baseVertex;
  }
  /** Draw checks read the bindings Java asked for, not the folded ones. */
  function withRequestedBindings(s, fn) {
    if (!BV.on || !s.vreq) return fn();
    const bound = s.vertex;
    s.vertex = s.vreq;
    try { return fn(); } finally { s.vertex = bound; }
  }

  G.setIndexBuffer = function (bufId, is32) {
    const s = G.passState;
    if (!s) return;
    if (CHECK.on && bufId && !G.obj[bufId]) { deadHandle('setIndexBuffer', bufId); return; }
    const format = is32 ? 'uint32' : 'uint16';
    const buf = bufId ? G.obj[bufId].buf : null;
    if (s.index === buf && s.indexFormat === format) { G.stats.indexSkips++; return; }
    s.indexFormat = format;
    s.index = buf;
    if (buf) G.pass.setIndexBuffer(buf, format);
    if (CHECK.on && buf) buf.__mw.boundEpoch = CHECK.epoch;
  };

  G.setScissor = function (enabled, x, y, w, h) {
    const s = G.passState;
    if (!s) return;
    const r = enabled ? clampRect([x, y, w, h], s.width, s.height) : clampRect(s.area, s.width, s.height);
    const prev = s.scissor;
    if (prev && prev[0] === r[0] && prev[1] === r[1] && prev[2] === r[2] && prev[3] === r[3]) {
      G.stats.scissorSkips++;
      return;
    }
    s.scissor = r;
    G.pass.setScissorRect(r[0], r[1], r[2], r[3]);
  };

  // Uniform values for the next draw. Flat typed arrays keep the hot path
  // allocation-free: kind 1 = buffer(id, offset, size), 2 = texture(viewId, samplerId).
  const MAX_UNIFORMS = 64;
  const uniformKind = new Int32Array(MAX_UNIFORMS);
  const uniformA = new Int32Array(MAX_UNIFORMS);
  const uniformB = new Float64Array(MAX_UNIFORMS);
  const uniformC = new Float64Array(MAX_UNIFORMS);
  let uniformCount = 0;
  G.setUniformBuffer = function (index, bufId, offset, size) {
    if (index < 0 || index >= MAX_UNIFORMS) return;
    uniformKind[index] = 1; uniformA[index] = bufId; uniformB[index] = offset; uniformC[index] = size;
    if (index >= uniformCount) uniformCount = index + 1;
  };
  G.setUniformTexture = function (index, viewId, samplerId) {
    if (index < 0 || index >= MAX_UNIFORMS) return;
    uniformKind[index] = 2; uniformA[index] = viewId; uniformB[index] = samplerId;
    if (index >= uniformCount) uniformCount = index + 1;
  };
  G.clearUniforms = function (count) {
    uniformCount = Math.min(MAX_UNIFORMS, count | 0);
    uniformKind.fill(0, 0, uniformCount);
  };

  function sampleKindOf(view) {
    if (view.sampleKind) return view.sampleKind;
    const f = view.tex.format;
    let kind = 'float';
    if (isDepth(f)) kind = 'depth';
    else if (/uint/.test(f)) kind = 'uint';
    else if (/sint/.test(f)) kind = 'sint';
    else if (/32float/.test(f) && !G.features.has('float32-filterable')) kind = 'unfilterable-float';
    view.sampleKind = kind;
    return kind;
  }

  function viewForShaderDimension(view, dimension) {
    const isCube = dimension === 'cube';
    if (isCube === !!view.tex.cube) return view.view;
    if (isCube) {
      throw new Error('shader requires a cube texture but bound texture is 2D');
    }
    // A cube texture is a six-layer 2D texture underneath. A 2D shader binding
    // must receive a one-layer 2D view, not the cube view used by other shaders.
    view.bindingViews ||= {};
    if (!view.bindingViews['2d']) {
      view.bindingViews['2d'] = view.tex.tex.createView({ dimension: '2d', baseMipLevel: view.baseMip,
        mipLevelCount: view.mipCount, baseArrayLayer: 0, arrayLayerCount: 1,
        aspect: isDepth(view.tex.format) && hasStencil(view.tex.format) ? 'depth-only' : 'all' });
    }
    return view.bindingViews['2d'];
  }

  /**
   * A plan is a complete bind-group set for one pipeline + resource binding.
   * Comparison uses numeric fields only: building a string key for every draw
   * allocated in the hottest path (hundreds of chunk draws per frame).
   */
  function planMatches(plan, indexed, depthFormat, obj) {
    if (plan.indexed !== indexed || plan.depthFormat !== depthFormat) return false;
    const sig = plan.sig;
    for (let i = 0, j = 0; i < sig.length; i += 4, j++) {
      const k = uniformKind[j];
      if (sig[i] !== k || sig[i + 1] !== uniformA[j]) return false;
      const o = obj[uniformA[j]];
      if (!o || sig[i + 2] !== o.serial) return false;
      if (sig[i + 3] !== (k === 1 ? uniformC[j] : uniformB[j])) return false;
    }
    return true;
  }

  function bindAndValidate() {
    const s = G.passState, p = s.pipeline;
    if (!p || p.error || !p.modules || !p.modules.vertex) return false;
    const d = p.desc;
    const obj = G.obj;
    const n = d.uniforms.length;
    const indexed = !!s.drawIndexed;
    const depthFormat = s.depthFormat || '';
    let hash = Math.imul(indexed ? 0x27d4eb2d : 0x165667b1, 31) ^ depthFormat.length;
    for (let i = 0; i < n; i++) {
      const k = uniformKind[i];
      if (!k) return false;
      const o = obj[uniformA[i]];
      if (!o) return false;
      // Include the handle serial: Java reuses freed handle slots, and a plan
      // keyed only by the slot would keep a bind group pointing at the old
      // buffer/texture after a delete.
      hash = (Math.imul(hash ^ k, 0x85ebca6b) + uniformA[i]) | 0;
      hash = (Math.imul(hash ^ o.serial, 0xc2b2ae35)
          + (k === 1 ? uniformC[i] : uniformB[i])) | 0;
    }
    let plan = null;
    let bucket = p.plans && p.plans.get(hash);
    if (bucket) {
      for (let j = 0; j < bucket.length; j++) {
        if (planMatches(bucket[j], indexed, depthFormat, obj)) {
          plan = bucket[j];
          break;
        }
      }
    }
    if (plan) {
      // The bind group's dynamic offsets are per draw. A plan is keyed by
      // buffer identity and binding size, not by the rotating ring offset, so
      // refresh the offsets before recording the bind. Keeping the first
      // draw's offsets made every later draw read whichever frame happened to
      // occupy that slot (flickering GUI colours/transforms and stale fog).
      let oi = 0;
      for (let i = 0; i < n; i++) {
        if (uniformKind[i] === 1) plan.offsets[oi++] = uniformB[i];
      }
    }
    if (!plan) {
      G.stats.planMisses++;
      const kinds = new Array(n).fill('');
      const e0 = [], e1 = [], offsets = [], sig = new Float64Array(n * 4);
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        const u = d.uniforms[i], k = uniformKind[i], id = uniformA[i];
        sig[j] = k;
        sig[j + 1] = id;
        sig[j + 2] = obj[id].serial;
        if (k === 1) {
          const b = obj[id];
          const size = Math.min(Math.ceil(uniformC[i] / 16) * 16, b.buf.size - uniformB[i]);
          e0.push({ binding: i, resource: { buffer: b.buf, offset: 0, size } });
          offsets.push(uniformB[i]);
          sig[j + 3] = uniformC[i];
        } else {
          const view = obj[id], smp = obj[uniformB[i]];
          const dimension = p.textureDimensions[i] || (u.cube ? 'cube' : '2d');
          e0.push({ binding: i, resource: viewForShaderDimension(view, dimension) });
          const kind = sampleKindOf(view);
          kinds[i] = kind;
          if (p.samplerBindings.has(i)) {
            e1.push({ binding: i, resource: kind === 'float' ? smp.s : smp.nonFiltering });
          }
          sig[j + 3] = uniformB[i];
        }
      }
      let variant;
      try {
        variant = pipelineVariant(p, kinds, s.drawIndexed ? s.indexFormat : '', s.depthFormat);
      } catch (e) {
        p.error = String(e.message || e);
        console.warn('pipeline ' + d.name + ': ' + p.error);
        return false;
      }
      plan = {
        variant,
        bg0: G.device.createBindGroup({ layout: variant.layouts[0], entries: e0 }),
        bg1: G.device.createBindGroup({ layout: variant.layouts[1], entries: e1 }),
        offsets, sig, indexed, depthFormat,
      };
      G.stats.bindGroups++;
      // Bound the bind-group cache in both dimensions. A plan references live
      // GPU objects, so clearing the whole cache is the only safe global cap;
      // the per-pipeline cap keeps one shader-heavy frame from evicting every
      // other pipeline's plans.
      if (++G.planTotal > 4096) {
        G.stats.planEvictions += G.planTotal;
        for (const q of G.pipelines) {
          if (q.plans) { q.plans.clear(); q.planCount = 0; }
        }
        G.planTotal = 0;
      }
      if (!p.plans) p.plans = new Map();
      else if (p.planCount >= 1024) {
        // The GUI's animated-sprite pipeline legitimately needs ~500 plans
        // (one per sprite view). The old 512 cap cleared the entire cache the
        // moment it filled, so the same bind groups were rebuilt every few
        // frames: 34,816 evictions in a 2,000-frame title soak. Drop only the
        // oldest bucket instead; the hot working set then stays resident.
        const oldest = p.plans.keys().next();
        if (!oldest.done) {
          const stale = p.plans.get(oldest.value);
          p.plans.delete(oldest.value);
          const staleCount = stale ? stale.length : 0;
          p.planCount -= staleCount;
          G.planTotal -= staleCount;
          G.stats.planEvictions += staleCount;
        }
      }
      bucket = p.plans.get(hash);
      if (!bucket) p.plans.set(hash, bucket = []);
      bucket.push(plan);
      p.planCount = (p.planCount || 0) + 1;
    }
    if (s.variant !== plan.variant) {
      G.pass.setPipeline(plan.variant.pipeline);
      s.variant = plan.variant;
    }
    // Re-binding an identical bind group and dynamic-offset vector is pure
    // Dawn validation overhead. GUI batches frequently draw many quads with
    // one pipeline and one uniform slice; skip those repeats.
    const samePlan = s.lastPlan === plan;
    let offsetsChanged = !samePlan;
    if (samePlan) {
      const prev = s.lastOffsets;
      if (!prev || prev.length !== plan.offsets.length) {
        offsetsChanged = true;
      } else {
        for (let i = 0; i < plan.offsets.length; i++) {
          if (prev[i] !== plan.offsets[i]) { offsetsChanged = true; break; }
        }
      }
    }
    if (!samePlan) {
      G.pass.setBindGroup(1, plan.bg1);
    }
    if (!samePlan || offsetsChanged) {
      G.pass.setBindGroup(0, plan.bg0, plan.offsets);
      const offsets = s.lastOffsets || (s.lastOffsets = []);
      offsets.length = plan.offsets.length;
      for (let i = 0; i < plan.offsets.length; i++) offsets[i] = plan.offsets[i];
    } else {
      G.stats.bindSkips++;
    }
    s.lastPlan = plan;
    if (CHECK.on) {
      // Remember which uniform bytes this draw reads, so a later write to them
      // before the encoder is submitted shows up as a hazard.
      for (let i = 0; i < n; i++) {
        if (uniformKind[i] !== 1) continue;
        const o = obj[uniformA[i]];
        if (o.chunk) {
          noteTransientUse(o.chunk, uniformB[i], uniformC[i], 'uniform');
        } else {
          if (o.ubEpoch !== CHECK.epoch) { o.ubEpoch = CHECK.epoch; o.ubR = []; }
          if (o.ubR.length < 16384) o.ubR.push(uniformB[i], uniformB[i] + uniformC[i]);
        }
      }
    }
    return true;
  }

  G.draw = function (vertexCount, instanceCount, firstVertex, firstInstance) {
    const s = G.passState;
    if (!s) { if (CHECK.on) SUB.noPass++; return; }
    if (G.shaders && s.pipeline && s.pipeline.wfxKind) wfxNote(s);
    s.drawIndexed = false;
    if (!bindAndValidate()) { if (CHECK.on) pipeStats(s.pipeline).invalid++; return; }
    if (BV.on) bindVertexBuffers(s, 0);
    if (CHECK.on) {
      const st = pipeStats(s.pipeline);
      st.sub++;
      st.kinds.array = (st.kinds.array || 0) + 1;
      const cap = vertexCapacity(s);
      if (firstVertex < 0 || firstVertex + vertexCount > cap) {
        st.vOob++;
        checkSample(st, { problem: 'array-range', pipe: s.pipeline.desc.name, firstVertex, vertexCount, capacity: cap,
          frame: G.frame });
      }
    }
    const p = s.pipeline;
    if (p && p.desc && p.desc.topology === 'TRIANGLE_FAN' && vertexCount >= 3) {
      // Expand the fan into triangles. The base vertex is passed as baseVertex
      // so vertex buffers with a first-vertex offset still resolve correctly.
      G.pass.setIndexBuffer(fanIndexBuffer(vertexCount), 'uint32');
      G.pass.drawIndexed((vertexCount - 2) * 3, instanceCount, 0, firstVertex, firstInstance);
      G.stats.draws++;
      return;
    }
    G.pass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
    G.stats.draws++;
  };

  G.drawIndexed = function (indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
    const s = G.passState;
    if (!s) { if (CHECK.on) SUB.noPass++; return; }
    if (G.shaders && s.pipeline && s.pipeline.wfxKind) wfxNote(s);
    s.drawIndexed = true;
    if (!s.index || !bindAndValidate()) { if (CHECK.on) pipeStats(s.pipeline).invalid++; return; }
    if (CHECK.on) {
      pipeStats(s.pipeline).draws++;
      withRequestedBindings(s, () => checkIndexed('direct', firstIndex, indexCount, baseVertex, firstInstance));
    }
    G.pass.drawIndexed(indexCount, instanceCount, firstIndex, BV.on ? bindVertexBuffers(s, baseVertex) : baseVertex, firstInstance);
    G.stats.draws++;
  };

  /** multiDraw: drawParams in the heap as [firstIndex/firstVertex, count, baseVertex] triples (see Java). */
  G.multiDrawIndexed = function (addr, drawCount) {
    const s = G.passState;
    if (!s) { if (CHECK.on) SUB.noPass += drawCount; return; }
    if (G.shaders && s.pipeline && s.pipeline.wfxKind) wfxNote(s);
    s.drawIndexed = true;
    if (!s.index || !bindAndValidate()) { if (CHECK.on) pipeStats(s.pipeline).invalid += drawCount; return; }
    const dv = H().dv;
    if (CHECK.on) {
      pipeStats(s.pipeline).draws++;
      withRequestedBindings(s, () => {
        for (let i = 0; i < drawCount; i++) {
          const p = addr + i * 12;
          checkIndexed('multi', dv.getInt32(p, true), dv.getInt32(p + 4, true), dv.getInt32(p + 8, true), 0);
        }
      });
    }
    for (let i = 0; i < drawCount; i++) {
      const p = addr + i * 12;
      const baseVertex = dv.getInt32(p + 8, true);
      G.pass.drawIndexed(dv.getInt32(p + 4, true), 1, dv.getInt32(p, true), BV.on ? bindVertexBuffers(s, baseVertex) : baseVertex, 0);
    }
    G.stats.draws += drawCount;
  };

  G.drawIndexedIndirect = function (bufId, offset, drawCount) {
    const s = G.passState;
    if (!s) { if (CHECK.on) SUB.noPass += drawCount; return; }
    if (G.shaders && s.pipeline && s.pipeline.wfxKind) wfxNote(s);
    s.drawIndexed = true;
    if (BV.on) bindVertexBuffers(s, 0);
    if (!s.index || !bindAndValidate()) { if (CHECK.on) pipeStats(s.pipeline).invalid += drawCount; return; }
    if (CHECK.on) {
      pipeStats(s.pipeline).draws++;
      const ind = G.obj[bufId];
      const m = ind.mirror && !ind.mirrorBad ? new DataView(ind.mirror.buffer) : null;
      for (let i = 0; i < drawCount; i++) {
        const o = offset + i * 20;
        if (!m || o + 20 > ind.mirror.length) { pipeStats(s.pipeline).unchecked++; continue; }
        // [indexCount, instanceCount, firstIndex, baseVertex, firstInstance]
        checkIndexed('indirect', m.getUint32(o + 8, true), m.getUint32(o, true), m.getInt32(o + 12, true),
          m.getUint32(o + 16, true));
      }
    }
    for (let i = 0; i < drawCount; i++) G.pass.drawIndexedIndirect(G.obj[bufId].buf, offset + i * 20);
    G.stats.draws += drawCount;
  };

  G.drawIndirect = function (bufId, offset, drawCount) {
    const s = G.passState;
    if (!s) { if (CHECK.on) SUB.noPass += drawCount; return; }
    if (G.shaders && s.pipeline && s.pipeline.wfxKind) wfxNote(s);
    s.drawIndexed = false;
    if (BV.on) bindVertexBuffers(s, 0);
    if (!bindAndValidate()) { if (CHECK.on) pipeStats(s.pipeline).invalid += drawCount; return; }
    if (CHECK.on) { const st = pipeStats(s.pipeline); st.draws++; st.sub += drawCount; st.kinds.arrayIndirect = (st.kinds.arrayIndirect || 0) + drawCount; }
    for (let i = 0; i < drawCount; i++) G.pass.drawIndirect(G.obj[bufId].buf, offset + i * 16);
    G.stats.draws += drawCount;
  };

  /**
   * cause: undefined when Java submits, 'present' at the frame end, 'fence' or
   * 'unaligned' for the backend's own internal submits.
   */
  G.submit = function (cause) {
    const hidden = cause === 'fence' || cause === 'unaligned';
    if (CHECK.on) {
      const k = cause || 'java';
      SUB.causes[k] = (SUB.causes[k] || 0) + 1;
      if (hidden && G.passState) {
        // Java still has this render pass open: every draw it records next is dropped.
        SUB.passKilled++;
        if (SUB.killSamples.length < 8) {
          const s = G.passState;
          SUB.killSamples.push({ cause: k, frame: G.frame, pipe: (s.pipeline && s.pipeline.desc && s.pipeline.desc.name) || '?',
            stack: String(new Error().stack || '').split('\n').slice(2, 9).map((l) => l.trim()).join(' | ') });
        }
      }
      verifyTransientBinds();
    }
    endPass();
    flushTransient(hidden);
    if (G.encoder) {
      G.queue.submit([G.encoder.finish()]);
      G.encoder = null;
      G.stats.submits++;
    }
    CHECK.epoch++;
    SUB.serial++;
    clearUniformUsed = 0;
    if (G.deferred.length) {
      const list = G.deferred;
      G.deferred = [];
      for (const f of list) f();
    }
    if (G.afterSubmit.length) {
      const list = G.afterSubmit;
      G.afterSubmit = [];
      for (const f of list) f();
    }
  };

  // fences: resolved when all work submitted so far has completed
  G.createFence = function () {
    G.submit('fence');
    const f = { done: false };
    if (G.lost || !G.device || !G.queue) {
      // A lost device never resolves onSubmittedWorkDone. Complete the fence
      // immediately so Java's render thread can observe the failure instead of
      // blocking forever.
      f.failed = true;
      f.error = G.lost ? String(G.lost.message || 'WebGPU device lost') : 'WebGPU device unavailable';
      f.done = true;
      return put(f);
    }
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      f.done = true;
      if (error) {
        // A rejected completion promise must not strand Java's Render thread.
        // This can happen after device loss or invalid GPU command submission.
        f.failed = true;
        f.error = String(error && error.message || error);
        console.error('WebGPU fence completion failed: ' + f.error);
      }
    };
    // Last-resort guard for a wedged GPU process. Normal frames settle in a
    // few milliseconds; a fence that takes 30 s means the device is gone.
    const timer = setTimeout(() => finish('fence timed out after 30 s'), 30000);
    G.queue.onSubmittedWorkDone().then(() => {
      clearTimeout(timer);
      finish();
    }, (error) => {
      clearTimeout(timer);
      finish(error);
    });
    return put(f);
  };
  G.fenceDone = (id) => !G.obj[id] || G.obj[id].done;
  G.fencePromise = function (id) {
    const f = G.obj[id];
    if (!f || f.done || G.lost) return Promise.resolve();
    return G.queue.onSubmittedWorkDone();
  };
  G.destroyFence = (id) => release(id);

  // ------------------------------------------------------------------ surface (canvas)
  G.configureSurface = function (w, h, vsync) {
    const canvas = globalThis.__mcSDL.canvas;
    if (!G.context) {
      G.context = canvas.getContext('webgpu');
      G.canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    }
    G.context.configure({ device: G.device, format: G.canvasFormat, alphaMode: 'opaque' });
    G.vsync = vsync;
    return true;
  };

  let blitPipeline = null, blitSampler = null;
  // ------------------------------------------------------------------ world shader (browser shaders)
  // With shaders on, the level image is reworked right before the hand and the GUI
  // are drawn: Java clears the main depth buffer at that point, which is where the
  // pass runs. Screen-space sun lighting and shadows, ambient occlusion, god rays,
  // a sky and sunset model, the End sky, haze, bloom and a filmic curve; see
  // WORLD_WGSL (original code). Camera, sun and fog values are read from the uniform
  // blocks Minecraft already uploads (member offsets come from the translated
  // WGSL), so the Java side is unchanged. Menus keep the lighter POST_WGSL grade.
  const WORLD_WGSL = `
// World shader for the browser build: applied to the level image (color + depth) right
// before the hand and GUI are drawn. Original code: screen-space sun lighting and
// shadows, ambient occlusion, god rays, sky and sunset model, End sky, haze, bloom and
// a filmic tone curve. Texture rows run bottom-up (row 0 = bottom of the image).
struct U {
  invProj: mat4x4<f32>,
  proj: mat4x4<f32>,
  invView: mat4x4<f32>,
  sun: vec4<f32>,     // xyz: direction to the sun (view space), w: 1 if known
  fog: vec4<f32>,     // vanilla fog color (sRGB)
  params: vec4<f32>,  // x: dimension (0 overworld, 1 nether, 2 end, 3 underwater), y: rain, z: render distance, w: seconds
  screen: vec4<f32>,  // x, y: size, z: camera world Y (or -1e9), w: quality (0 low, 1 high)
  tune: vec4<f32>,    // x: shadow depth, y: sun strength, z: god rays, w: ambient occlusion
  extra: vec4<f32>,   // x: opaque depth valid, y: debug view, z: water reflections, w: haze
  misc: vec4<f32>,    // x: draw the soft cloud layer (vanilla clouds are off), y: vanilla fog start,
                      // z: 1 when depth is reversed (1 near, 0 far; Minecraft 26 clears depth to 0)
};
@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var linSamp: sampler;
@group(0) @binding(3) var<uniform> u: U;
@group(0) @binding(4) var opaqueTex: texture_2d<f32>;  // depth before translucent terrain (r32float)

struct VO { @builtin(position) pos: vec4<f32> };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VO;
  o.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  return o;
}

fn toLin(c: vec3<f32>) -> vec3<f32> { return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2)); }
fn toSrgb(c: vec3<f32>) -> vec3<f32> { return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2)); }
fn luma(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)); }
fn dims() -> vec2<f32> { return u.screen.xy; }

fn depthAt(px: vec2<i32>) -> f32 {
  let d = vec2<i32>(textureDimensions(depthTex));
  return textureLoad(depthTex, clamp(px, vec2<i32>(0), d - vec2<i32>(1)), 0);
}
// Nothing drawn here (the depth clear value): sky.
fn isFar(d: f32) -> bool { return select(d >= 1.0, d <= 0.0, u.misc.z > 0.5); }
// A depth just short of the far plane, for directions toward the sky.
fn farDepth() -> f32 { return select(0.99999, 0.000001, u.misc.z > 0.5); }
fn viewPos(uv: vec2<f32>, d: f32) -> vec3<f32> {
  let v = u.invProj * vec4<f32>(uv * 2.0 - 1.0, d, 1.0);
  return v.xyz / v.w;
}
fn viewPosAt(px: vec2<i32>) -> vec3<f32> {
  return viewPos((vec2<f32>(px) + 0.5) / dims(), depthAt(px));
}
// view-space point -> (uv, depth, w)
fn project(p: vec3<f32>) -> vec4<f32> {
  let c = u.proj * vec4<f32>(p, 1.0);
  let n = c.xyz / c.w;
  return vec4<f32>(n.xy * 0.5 + 0.5, n.z, c.w);
}
fn ign(px: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(px, vec2<f32>(0.06711056, 0.00583715))));
}
fn hash13(p3i: vec3<f32>) -> f32 {
  var p3 = fract(p3i * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}
fn noise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(hash13(i), hash13(i + vec3<f32>(1.0, 0.0, 0.0)), w.x),
              mix(hash13(i + vec3<f32>(0.0, 1.0, 0.0)), hash13(i + vec3<f32>(1.0, 1.0, 0.0)), w.x), w.y);
  let b = mix(mix(hash13(i + vec3<f32>(0.0, 0.0, 1.0)), hash13(i + vec3<f32>(1.0, 0.0, 1.0)), w.x),
              mix(hash13(i + vec3<f32>(0.0, 1.0, 1.0)), hash13(i + vec3<f32>(1.0, 1.0, 1.0)), w.x), w.y);
  return mix(a, b, w.z);
}
fn fbm(p0: vec3<f32>) -> f32 {
  var p = p0;
  var s = 0.0;
  var a = 0.5;
  for (var k = 0; k < 4; k = k + 1) {
    s += noise3(p) * a;
    p = p * 2.03 + vec3<f32>(1.7, 9.2, 3.1);
    a *= 0.5;
  }
  return s;
}

// Smoothstep that also accepts falling edges (edge0 > edge1); Metal leaves those undefined.
fn sstep(e0: f32, e1: f32, x: f32) -> f32 {
  let t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// Sun light color by elevation, normalized to unit luminance (linear).
fn sunTint(sunUp: f32) -> vec3<f32> {
  let low = vec3<f32>(1.0, 0.64, 0.42);
  let high = vec3<f32>(1.0, 0.93, 0.84);
  let c = mix(low, high, smoothstep(0.0, 0.45, sunUp));
  return c / luma(c);
}

// Overworld sky (linear) for a world direction.
fn overworldSky(d: vec3<f32>, lw: vec3<f32>, rain: f32) -> vec3<f32> {
  let h = clamp(d.y, -0.3, 1.0);
  let sunUp = lw.y;
  let dayF = smoothstep(-0.04, 0.22, sunUp);
  let setF = 1.0 - smoothstep(0.03, 0.36, abs(sunUp - 0.05));
  let twF = sstep(-0.01, -0.09, sunUp) * (1.0 - sstep(-0.20, -0.34, sunUp));
  let nightF = sstep(-0.12, -0.32, sunUp);
  let dh = normalize(vec2<f32>(d.x, d.z) + vec2<f32>(1e-5, 0.0));
  let lh = normalize(vec2<f32>(lw.x, lw.z) + vec2<f32>(1e-5, 0.0));
  let toward = 0.5 + 0.5 * dot(dh, lh);
  let up = smoothstep(0.0, 1.0, max(h, 0.0));
  // Day: soft white-blue horizon, deep blue zenith.
  let day = mix(vec3<f32>(0.80, 0.88, 0.99), vec3<f32>(0.42, 0.60, 0.93), pow(up, 0.6));
  // Golden hour / sunset: peach toward the sun, pink away from it, lavender above, blue-violet zenith.
  let horiz = mix(vec3<f32>(0.97, 0.76, 0.80), vec3<f32>(1.0, 0.80, 0.62), toward * toward);
  var setc = mix(horiz, vec3<f32>(0.86, 0.70, 0.86), smoothstep(0.03, 0.32, h));
  setc = mix(setc, vec3<f32>(0.50, 0.45, 0.76), smoothstep(0.30, 0.95, h));
  // Twilight: a pink-orange band toward the set sun under a deep violet-blue sky.
  let twHor = mix(vec3<f32>(0.42, 0.36, 0.62), vec3<f32>(0.92, 0.56, 0.48), toward * toward);
  var twc = mix(twHor, vec3<f32>(0.30, 0.28, 0.54), smoothstep(0.02, 0.25, h));
  twc = mix(twc, vec3<f32>(0.11, 0.13, 0.32), smoothstep(0.22, 0.9, h));
  let night = mix(vec3<f32>(0.09, 0.12, 0.24), vec3<f32>(0.03, 0.045, 0.11), smoothstep(0.0, 0.7, h));
  var c = mix(night, day, dayF);
  c = mix(c, twc, twF * (1.0 - nightF));
  c = mix(c, setc, setF * dayF);
  c = mix(c, vec3<f32>(luma(c)) * vec3<f32>(0.93, 0.96, 1.0), rain * 0.8);
  return toLin(c);
}

// How much of the new gradient replaces vanilla's sky in a world direction. The far-terrain
// haze uses the same blend, so terrain at the fog edge meets the sky without a seam.
fn skyMix(y: f32, mu: f32, setF: f32, rain: f32, haveSun: bool) -> f32 {
  var k = mix(0.55, 0.92, setF) * (1.0 - 0.5 * rain) * select(0.35, 1.0, haveSun);
  k = max(k, sstep(0.06, -0.12, y) * 0.9);
  // Around the sun keep vanilla's own glow, fading smoothly into the new gradient.
  k *= 1.0 - 0.85 * select(0.0, smoothstep(0.93, 0.995, mu), haveSun);
  return k;
}

// Glow around the square sun (wide and warm at sunset) and a faint one around the moon (linear).
fn sunGlow(mu: f32, sunUp: f32, setF: f32, rain: f32, tint: vec3<f32>) -> vec3<f32> {
  let m = max(mu, 0.0);
  let vis = (1.0 - rain) * smoothstep(-0.10, 0.02, sunUp);
  var g = toLin(tint * 0.95) * vis
    * (pow(m, 120.0) * 0.06 + pow(m, 25.0) * (0.03 + 0.10 * setF) + pow(m, 5.0) * (0.03 + 0.12 * setF));
  let mm = max(-mu, 0.0);
  g += vec3<f32>(0.55, 0.65, 0.85) * (pow(mm, 400.0) * 0.30 + pow(mm, 30.0) * 0.03)
    * sstep(-0.02, -0.15, sunUp) * (1.0 - rain);
  return g;
}

// 2D value noise (4 hashes).
fn vnoise2(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = hash13(vec3<f32>(i, 5.0));
  let b = hash13(vec3<f32>(i + vec2<f32>(1.0, 0.0), 5.0));
  let c = hash13(vec3<f32>(i + vec2<f32>(0.0, 1.0), 5.0));
  let d = hash13(vec3<f32>(i + vec2<f32>(1.0, 1.0), 5.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}
// Cloud cells: vanilla-sized (12 blocks), grouped into separate clouds with open sky between.
fn cloudCell(c: vec2<f32>) -> bool {
  let n = vnoise2(c * 0.11 + vec2<f32>(3.7, 1.3)) * 0.90 + hash13(vec3<f32>(c, 11.0)) * 0.10;
  return n > 0.62;
}
// Horizontal distance, in cells, from q to the union of occupied cells (0 inside).
fn cloudDist(q: vec2<f32>) -> f32 {
  let c0 = floor(q);
  if (cloudCell(c0)) { return 0.0; }
  var dm = 2.0;
  for (var j = -1; j <= 1; j = j + 1) {
    for (var i = -1; i <= 1; i = i + 1) {
      if (i == 0 && j == 0) { continue; }
      let c = c0 + vec2<f32>(f32(i), f32(j));
      if (cloudCell(c)) {
        let e = max(abs(q - (c + vec2<f32>(0.5))) - vec2<f32>(0.5), vec2<f32>(0.0));
        dm = min(dm, length(e));
      }
    }
  }
  return dm;
}
// Volumetric block clouds: rounded 12x4x12 cells marched through the cloud slab (y 192-196).
// Returns (light: 0 underside shadow .. 1 lit top and thin edges, 0, 0, alpha).
fn skyClouds(d: vec3<f32>, t: f32, rain: f32, hq: bool) -> vec4<f32> {
  if (d.y < 0.02) { return vec4<f32>(0.0); }
  let camY = select(80.0, u.screen.z, u.screen.z > -1e8);
  if (camY > 186.0) { return vec4<f32>(0.0); }
  let yb = max(192.0 - camY, 10.0);
  let thick = 4.0;
  let soft = 0.22;
  let softY = 2.6;
  let t0 = (yb - softY) / d.y;
  let t1 = (yb + thick + softY) / d.y;
  let n = select(5, 10, hq);
  let dt = (t1 - t0) / f32(n);
  let drift = vec2<f32>(t * 0.35, 0.0);
  let grow = 0.08 * rain;
  var A = 0.0;
  var L = 0.0;
  for (var k = 0; k < n; k = k + 1) {
    let p = d * (t0 + (f32(k) + 0.5) * dt);
    let dh = max(cloudDist((p.xz + drift) / 12.0) - grow, 0.0);
    let dv = max(abs(p.y - (yb + thick * 0.5)) - thick * 0.5, 0.0) / 12.0;
    let dist = length(vec2<f32>(dh, dv));
    let dens = 1.0 - smoothstep(0.0, soft, dist);
    if (dens > 0.001) {
      let a = dens * (1.0 - exp(-dt * 0.46));
      let hgt = clamp((p.y - yb) / thick, 0.0, 1.0);
      let lit = clamp(0.20 + 0.80 * hgt + 0.40 * (dist / soft), 0.0, 1.0);
      L += (1.0 - A) * a * lit;
      A += (1.0 - A) * a;
      if (A > 0.97) { break; }
    }
  }
  return vec4<f32>(L / max(A, 1e-3), 0.0, 0.0, A * smoothstep(0.02, 0.18, d.y));
}

// End sky: violet gradient, nebula, vertical light beams, square stars (linear).
fn endSky(d: vec3<f32>, t: f32) -> vec3<f32> {
  let h = d.y;
  var c = mix(vec3<f32>(0.16, 0.06, 0.24), vec3<f32>(0.035, 0.012, 0.07), smoothstep(-0.15, 0.85, h));
  let n = fbm(d * 2.6 + vec3<f32>(0.0, t * 0.012, 0.0));
  c += vec3<f32>(0.24, 0.08, 0.30) * smoothstep(0.42, 0.86, n) * (1.0 - smoothstep(0.1, 0.95, h));
  let az = atan2(d.z, d.x);
  var b = pow(0.5 + 0.5 * sin(az * 7.0 + 1.3), 26.0);
  b += pow(0.5 + 0.5 * sin(az * 11.0 + 4.1 + t * 0.03), 44.0) * 0.8;
  b += pow(0.5 + 0.5 * sin(az * 19.0 + 2.2 - t * 0.02), 70.0) * 0.6;
  let beamFade = smoothstep(-0.08, 0.22, h) * (1.0 - smoothstep(0.30, 0.96, h));
  c += vec3<f32>(0.50, 0.24, 0.62) * b * beamFade * (0.55 + 0.45 * noise3(vec3<f32>(az * 3.0, h * 4.0, t * 0.1)));
  let cell = floor(d * 160.0);
  let s = hash13(cell);
  let star = step(0.9965, s) * (0.55 + 0.45 * sin(t * 1.7 + s * 91.0));
  c += vec3<f32>(0.85, 0.78, 1.0) * star * smoothstep(-0.05, 0.25, h);
  return c;
}

fn normalAt(px: vec2<i32>, pc: vec3<f32>, viewDir: vec3<f32>) -> vec3<f32> {
  let pr = viewPosAt(px + vec2<i32>(1, 0));
  let pl = viewPosAt(px - vec2<i32>(1, 0));
  let pu = viewPosAt(px + vec2<i32>(0, 1));
  let pd = viewPosAt(px - vec2<i32>(0, 1));
  let dx = select(pr - pc, pc - pl, abs(pl.z - pc.z) < abs(pr.z - pc.z));
  let dy = select(pu - pc, pc - pd, abs(pd.z - pc.z) < abs(pu.z - pc.z));
  var n = normalize(cross(dx, dy));
  if (dot(n, viewDir) > 0.0) { n = -n; }
  return n;
}

fn ambientOcclusion(p: vec3<f32>, n: vec3<f32>, jitter: f32) -> f32 {
  var kernel = array<vec3<f32>, 8>(
    vec3<f32>(0.53, 0.10, 0.35), vec3<f32>(-0.42, 0.33, 0.25), vec3<f32>(0.17, -0.51, 0.45),
    vec3<f32>(-0.12, -0.25, 0.62), vec3<f32>(0.35, 0.42, 0.15), vec3<f32>(-0.55, -0.08, 0.12),
    vec3<f32>(0.08, 0.62, 0.30), vec3<f32>(-0.30, -0.52, 0.20));
  let refv = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.9);
  let t0 = normalize(cross(n, refv));
  let b0 = cross(n, t0);
  let a = jitter * 6.2831853;
  let t = t0 * cos(a) + b0 * sin(a);
  let b = cross(n, t);
  let radius = 0.6;
  var occ = 0.0;
  for (var k = 0; k < 8; k = k + 1) {
    let kv = kernel[k];
    let q = p + (t * kv.x + b * kv.y + n * kv.z) * radius;
    let s = project(q);
    if (s.w <= 0.0) { continue; }
    let sp = vec2<i32>(s.xy * dims());
    let sd = depthAt(sp);
    if (isFar(sd)) { continue; }
    let sz = viewPos((vec2<f32>(sp) + 0.5) / dims(), sd).z;
    let range = smoothstep(0.0, 1.0, radius / max(abs(p.z - sz), 1e-3));
    occ += select(0.0, 1.0, sz > q.z + 0.04) * range;
  }
  return 1.0 - occ / 8.0;
}

// Screen-space sun shadow: march toward the light through the depth buffer.
fn sunShadow(p: vec3<f32>, l: vec3<f32>, n: vec3<f32>, jitter: f32, steps: i32) -> f32 {
  var t = 0.06 + jitter * 0.10;
  let start = p + n * (0.03 + 0.002 * abs(p.z));
  for (var k = 0; k < steps; k = k + 1) {
    let q = start + l * t;
    let s = project(q);
    if (s.w <= 0.0 || s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0) { break; }
    let sp = vec2<i32>(s.xy * dims());
    let sd = depthAt(sp);
    if (!isFar(sd)) {
      let sz = viewPos((vec2<f32>(sp) + 0.5) / dims(), sd).z;
      let diff = sz - q.z;
      let thick = 0.6 + 0.015 * abs(q.z) + t * 0.15;
      if (diff > 0.03 && diff < thick) { return 0.0; }
    }
    t = t * 1.20 + 0.06;
  }
  return 1.0;
}

// God rays: sky light near the sun smeared toward the pixel; occluders cut it into beams.
fn godRays(uv: vec2<f32>, sunUV: vec2<f32>, jitter: f32, count: i32) -> vec3<f32> {
  let delta = (sunUV - uv) * (0.95 / f32(count));
  let aspect = dims().x / dims().y;
  var q = uv + delta * jitter;
  var acc = vec3<f32>(0.0);
  for (var k = 0; k < count; k = k + 1) {
    q += delta;
    if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) { continue; }
    let sp = vec2<i32>(q * dims());
    if (isFar(depthAt(sp))) {
      let o = (q - sunUV) * vec2<f32>(aspect, 1.0);
      let near = exp(-dot(o, o) * 20.0);
      acc += toLin(textureLoad(colorTex, sp, 0).rgb) * near;
    }
  }
  return acc / f32(count);
}

// Screen-space reflection for water and other flat translucent surfaces.
fn reflection(p: vec3<f32>, r: vec3<f32>, jitter: f32) -> vec4<f32> {
  var t = 0.4 + jitter * 0.4;
  for (var k = 0; k < 28; k = k + 1) {
    let q = p + r * t;
    let s = project(q);
    if (s.w <= 0.0 || s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0) { break; }
    let sp = vec2<i32>(s.xy * dims());
    let sd = depthAt(sp);
    if (!isFar(sd)) {
      let sz = viewPos((vec2<f32>(sp) + 0.5) / dims(), sd).z;
      let diff = sz - q.z;
      if (diff > 0.0 && diff < 1.0 + t * 0.25) {
        let edge = smoothstep(0.0, 0.08, min(min(s.x, 1.0 - s.x), min(s.y, 1.0 - s.y)));
        return vec4<f32>(toLin(textureLoad(colorTex, sp, 0).rgb), edge);
      }
    }
    t = t * 1.18 + 0.15;
  }
  return vec4<f32>(0.0);
}

fn bright(c: vec3<f32>) -> vec3<f32> {
  let m = max(c.r, max(c.g, c.b));
  let sat = (m - min(c.r, min(c.g, c.b))) / max(m, 1e-4);
  // Saturated light sources (lava, torches, glowstone) bloom; plain white sky and snow mostly do not.
  return c * smoothstep(0.62, 0.95, m) * (0.25 + 0.75 * smoothstep(0.25, 0.6, sat));
}

// Soft shoulder above k: keeps mid tones as they are, rolls highlights off toward 1.
fn shoulder(x: vec3<f32>) -> vec3<f32> {
  let k = 0.72;
  let over = max(x - vec3<f32>(k), vec3<f32>(0.0));
  return min(x, vec3<f32>(k)) + over / (vec3<f32>(1.0) + over / (1.0 - k));
}

@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let px = vec2<i32>(i.pos.xy);
  let uv = (vec2<f32>(px) + 0.5) / dims();
  let base = textureLoad(colorTex, px, 0).rgb;
  let baseLin = toLin(base);
  let d = depthAt(px);
  var sky = isFar(d);
  let dim = i32(u.params.x + 0.5);
  let rain = u.params.y;
  let time = u.params.w;
  let hq = u.screen.w > 0.5;
  let debug = i32(u.extra.y + 0.5);
  let jitter = ign(i.pos.xy + vec2<f32>(fract(time * 7.0) * 37.0, 0.0));

  let haveSun = u.sun.w > 0.5 && dim == 0;
  let l = normalize(u.sun.xyz + vec3<f32>(0.0, 1e-6, 0.0));
  let lw = normalize((u.invView * vec4<f32>(l, 0.0)).xyz);
  let p0 = viewPos(uv, select(d, farDepth(), sky));
  let dir0 = normalize((u.invView * vec4<f32>(normalize(p0), 0.0)).xyz);
  // The vanilla sun and moon are big squares; where they are drawn, treat the pixel as sky
  // so they can be replaced by round ones.
  let muQ = dot(dir0, lw);
  let quad = haveSun && length(p0) > 40.0 && ((muQ > 0.945 && luma(base) > 0.80) || (muQ < -0.945 && luma(base) > 0.45));
  sky = sky || quad;
  let p = viewPos(uv, select(d, farDepth(), sky));
  let viewDir = normalize(p);
  let wdir = normalize((u.invView * vec4<f32>(viewDir, 0.0)).xyz);
  let sunUp = select(0.6, lw.y, haveSun);
  let dayAmt = smoothstep(-0.03, 0.10, sunUp);
  let setF = 1.0 - smoothstep(0.02, 0.36, abs(sunUp + 0.02));
  let tint = sunTint(sunUp);
  let rd = max(u.params.z, 32.0);

  var col = baseLin;
  var shadowOut = 1.0;
  var aoOut = 1.0;

  if (sky) {
    if (dim == 2) {
      col = endSky(wdir, time) + baseLin * 0.2;
    } else if (dim == 0) {
      let grad = overworldSky(wdir, lw, rain);
      let mu = dot(wdir, lw);
      let k = skyMix(wdir.y, mu, setF, rain, haveSun);
      // Keep what is clearly brighter than the gradient: the square sun, the moon, stars.
      let celestial = smoothstep(0.10, 0.30, luma(base) - luma(toSrgb(grad)));
      col = mix(mix(baseLin, grad, k), baseLin, celestial);
      var cloudA = 0.0;
      if (u.misc.x > 0.5) {
        let cl = skyClouds(wdir, time, rain, hq);
        cloudA = cl.a * (1.0 - select(0.0, smoothstep(0.975, 0.995, mu), haveSun));
        if (cloudA > 0.001) {
          let dh2 = normalize(vec2<f32>(wdir.x, wdir.z) + vec2<f32>(1e-5, 0.0));
          let lh2 = normalize(vec2<f32>(lw.x, lw.z) + vec2<f32>(1e-5, 0.0));
          let toward2 = 0.5 + 0.5 * dot(dh2, lh2);
          let dayL = smoothstep(-0.12, 0.10, sunUp);
          // Lit faces: white by day, pink-peach at sunset. Undersides: grey-blue, lavender at sunset.
          let litDay = mix(vec3<f32>(1.0), mix(vec3<f32>(1.0, 0.88, 0.90), vec3<f32>(1.0, 0.84, 0.70), toward2 * toward2), setF);
          let shDay = mix(vec3<f32>(0.72, 0.76, 0.86), vec3<f32>(0.70, 0.60, 0.76), setF);
          let litC = mix(vec3<f32>(0.17, 0.18, 0.25), litDay, dayL);
          let shC = mix(vec3<f32>(0.09, 0.10, 0.15), shDay, dayL);
          // Undersides in soft shadow, lit tops and thin edges; sides facing the sun are backlit.
          var cc = mix(shC, litC, cl.x);
          cc = mix(cc, mix(shC, litC, 0.55), toward2 * 0.35 * (1.0 - cl.x));
          // Aerial perspective: low clouds fade toward the sky behind them.
          cc = mix(toSrgb(grad), cc, smoothstep(0.03, 0.45, wdir.y) * 0.55 + 0.45);
          var cLin = toLin(cc);
          if (haveSun) { cLin += toLin(tint) * pow(max(mu, 0.0), 8.0) * 0.55 * dayL; }
          col = mix(col, cLin, cloudA * 0.86);
        }
      }
      if (haveSun) { col += sunGlow(mu, sunUp, setF, rain, tint) * (1.0 - 0.6 * cloudA); }
    }
  } else {
    let n = normalAt(px, p, viewDir);
    let dist = length(p);
    let wn = (u.invView * vec4<f32>(n, 0.0)).xyz;
    var cloud = false;
    if (dim == 0) {
      let wpos = (u.invView * vec4<f32>(p, 0.0)).xyz;
      let worldY = select(wpos.y + 64.0, wpos.y + u.screen.z, u.screen.z > -1e8);
      cloud = worldY > 175.0 && dist > 24.0;
    }
    if (cloud) {
      // Clouds take the sky's color at sunset and glow on the sun side.
      let skyC = overworldSky(normalize(vec3<f32>(wdir.x, max(wdir.y, 0.05), wdir.z)), lw, rain);
      col = mix(baseLin, baseLin * (skyC / max(luma(skyC), 0.05)) * 0.95, 0.35 + 0.35 * setF);
      if (haveSun) { col += toLin(tint) * pow(max(dot(viewDir, l), 0.0), 6.0) * 0.30 * dayAmt * (1.0 - rain); }
    } else {
      if (dist < rd * 0.8) {
        aoOut = ambientOcclusion(p, n, jitter);
        let fade = 1.0 - smoothstep(rd * 0.3, rd * 0.8, dist);
        col *= mix(1.0, aoOut, u.tune.w * fade);
      }
      if (dim == 0 && haveSun) {
        var lsel = l;
        var amt = dayAmt;
        var lightTint = tint;
        if (sunUp < -0.03) {
          lsel = -l;
          lightTint = vec3<f32>(0.80, 0.90, 1.25);
          amt = smoothstep(0.0, 0.2, -sunUp) * 0.5;
        }
        amt *= 1.0 - 0.8 * rain;
        let wrapW = mix(0.25, 0.55, setF);
        let ndlRaw = dot(n, lsel);
        let ndl = clamp((ndlRaw + wrapW) / (1.0 + wrapW), 0.0, 1.0);
        var sh = 1.0;
        if (ndlRaw > -wrapW && amt > 0.01 && dist < rd * 0.9) {
          sh = sunShadow(p, lsel, n, jitter, select(16, 26, hq));
        }
        shadowOut = sh * ndl;
        let lit = mix(vec3<f32>(1.0), lightTint, 0.32 + 0.40 * setF) * mix(1.12, 1.26, setF) * u.tune.y;
        let shade = mix(vec3<f32>(1.0), vec3<f32>(0.82, 0.86, 1.12), 0.6) * mix(0.78, 0.68, setF) * u.tune.x;
        // Outdoors only: dark (cave / indoor) pixels keep their light.
        let outdoor = smoothstep(0.02, 0.14, luma(baseLin));
        col = mix(col, col * mix(shade, lit, shadowOut), amt * outdoor);
      }
    }

    // Water: reflect the scene (or the sky) on flat translucent surfaces.
    if (u.extra.x > 0.5 && u.extra.z > 0.0 && wn.y > 0.85) {
      let dOpaque = textureLoad(opaqueTex, px, 0).r;
      // In front of the opaque scene: nearer means a larger depth when depth is reversed.
      let inFront = select((d < dOpaque - 1e-7), (d > dOpaque + 1e-7), u.misc.z > 0.5);
      if (inFront) {
        let nv = n;  // the depth-derived normal of a flat water surface
        let wave = vec3<f32>(noise3(vec3<f32>(p.xz * 1.7, time * 0.6)) - 0.5, 0.0, noise3(vec3<f32>(p.zx * 1.7 + 9.0, time * 0.6)) - 0.5) * 0.03;
        let r = reflect(viewDir, normalize(nv + wave));
        let rw = normalize((u.invView * vec4<f32>(r, 0.0)).xyz);
        var refl = overworldSky(rw, lw, rain);
        if (dim == 2) { refl = endSky(rw, time); }
        if (dim == 1) { refl = toLin(u.fog.rgb); }
        let hit = reflection(p, r, jitter);
        refl = mix(refl, hit.rgb, hit.a);
        if (haveSun) { refl += toLin(tint) * pow(max(dot(rw, lw), 0.0), 500.0) * 3.0 * dayAmt * (1.0 - rain); }
        let cosv = max(dot(-viewDir, nv), 0.0);
        let fres = 0.02 + 0.98 * pow(1.0 - cosv, 5.0);
        col = mix(col * 0.85, refl, clamp(fres * u.extra.z, 0.0, 0.95));
      }
    }

    // Far terrain: vanilla fades it into its own fog color at the render-distance edge; fade it
    // into this sky instead (same curve), plus a light aerial haze, warm toward the sun.
    let wofs = (u.invView * vec4<f32>(p, 0.0)).xyz;
    let cyl = max(length(wofs.xz), abs(wofs.y));
    let fogStart = select(rd * 0.9, u.misc.y, u.misc.y > 0.0);
    let edgeT = clamp((cyl - fogStart) / max(rd - fogStart, 1.0), 0.0, 1.0);
    var haze = smoothstep(rd * 0.25, rd * 1.0, dist) * u.extra.w;
    var hazeCol = toLin(u.fog.rgb);
    if (dim == 0) {
      let hd = normalize(vec3<f32>(wdir.x, max(wdir.y, 0.0), wdir.z));
      let hmu = dot(hd, lw);
      hazeCol = mix(hazeCol, overworldSky(hd, lw, rain), skyMix(hd.y, hmu, setF, rain, haveSun));
      if (haveSun) {
        hazeCol += sunGlow(hmu, sunUp, setF, rain, tint);
        // Warm sunset haze in the air toward the sun.
        haze = max(haze, setF * dayAmt * (1.0 - rain) * 0.30 * pow(max(dot(viewDir, l), 0.0), 4.0)
          * smoothstep(rd * 0.05, rd * 0.6, dist));
      }
    } else if (dim == 2) {
      hazeCol = endSky(normalize(vec3<f32>(wdir.x, max(wdir.y, 0.0), wdir.z)), time) * 1.3;
    } else if (dim == 1) {
      haze *= 0.5;
    }
    haze = max(haze, select(0.0, edgeT, dim == 0 || dim == 2));
    if (!cloud) { col = mix(col, hazeCol, clamp(haze, 0.0, 1.0)); }
  }

  // God rays from the sun (or moon) through gaps in the scenery.
  if (haveSun && u.tune.z > 0.0) {
    var lray = l;
    var rayAmt = dayAmt * (0.35 + 0.9 * setF);
    var rayTint = tint;
    if (sunUp < -0.03) { lray = -l; rayTint = vec3<f32>(0.75, 0.88, 1.3); rayAmt = smoothstep(0.0, 0.2, -sunUp) * 0.35; }
    let s = project(lray * 1000.0);
    if (s.w > 0.0) {
      let facing = smoothstep(0.0, 1.0, max(dot(viewDir, lray), 0.0));
      let rays = godRays(uv, s.xy, jitter, select(28, 44, hq));
      col += rays * rayTint * (rayAmt * facing * u.tune.z * (1.0 - 0.8 * rain) * select(0.70, 0.25, sky));
    }
  }

  // Bloom from light sources only (lava, torches, glowstone, the sun).
  var glow = vec3<f32>(0.0);
  let r = dims().y * 0.006;
  for (var k = 0; k < 12; k = k + 1) {
    let a = f32(k) * 0.5235988 + jitter * 0.52;
    let o = vec2<f32>(cos(a), sin(a)) * r / dims();
    glow += bright(toLin(textureSampleLevel(colorTex, linSamp, uv + o, 0.0).rgb)) * 0.6;
    glow += bright(toLin(textureSampleLevel(colorTex, linSamp, uv + o * 2.4, 0.0).rgb)) * 0.4;
  }
  col += glow * (select(0.30, 0.55, dim == 1) / 12.0);

  if (dim == 3) {
    let dist3 = select(length(p), 48.0, sky);
    let ft3 = 1.0 - exp(-dist3 / 40.0);
    col = mix(col * vec3<f32>(0.62, 0.88, 1.05), toLin(vec3<f32>(0.12, 0.40, 0.60)), ft3 * 0.6);
    let az = atan2(wdir.z, wdir.x);
    let shaft = pow(noise3(vec3<f32>(az * 9.0, time * 0.15, 0.0)), 3.0) * smoothstep(-0.25, 0.6, wdir.y);
    col += vec3<f32>(0.22, 0.50, 0.66) * shaft * 0.25 * ft3;
  }

  if (debug == 1) { return vec4<f32>(vec3<f32>(shadowOut), 1.0); }
  if (debug == 2) { return vec4<f32>(vec3<f32>(aoOut), 1.0); }
  if (debug == 3) {
    // r: depth cleared (1.0), g: view distance / 1024 blocks, b: (1 - depth) * 2000
    let farD = select(0.0, 1.0, isFar(d));
    return vec4<f32>(farD, clamp(length(viewPos(uv, d)) / 1024.0, 0.0, 1.0), clamp((1.0 - d) * 2000.0, 0.0, 1.0), 1.0);
  }

  // Tone: soft highlight shoulder, a touch of contrast and saturation, light vignette.
  var o = toSrgb(shoulder(col * select(1.0, 1.08, dim == 1)));
  o = mix(o, o * o * (vec3<f32>(3.0) - 2.0 * o), 0.22);
  let lo = luma(o);
  o = mix(vec3<f32>(lo), o, 1.10);
  let v = uv - vec2<f32>(0.5);
  o *= 1.0 - 0.10 * pow(clamp(length(v * vec2<f32>(dims().x / dims().y, 1.0)) * 1.05, 0.0, 1.0), 2.6);
  return vec4<f32>(clamp(o, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}
`;
  const WFX = {
    layouts: new Map(), proj: new Float32Array(16), view: new Float32Array(16), sun: [0, 1, 0],
    fog: [0.7, 0.8, 1.0, 1.0], renderDist: 192, camY: -1e9, rain: 0,
    camFrame: -1, sunFrame: -100, skyFrame: -100, endFrame: -100, worldFrame: -1, ranFrame: -1, triedFrame: -1,
    colorView: -1, depthView: -1, pipes: new Map(), pending: false, failed: false,
    ubo: null, u: new Float32Array(80), cloudFrame: -100, tmp: null, tmpView: null, tmpKey: '', bg: null, bgDeps: [],
    sampler: null, tune: [1.0, 1.0, 1.0, 0.55], quality: 1, logged: 0, lastLog: 0,
    debug: 0, water: 1.0, haze: 0.15, fogStart: 0, opaque: null, opaqueView: null, opaqueKey: '', opaqueFrame: -1,
    opaqueOk: -1, copyPipe: null, copyPending: false, copyBg: null, copyDeps: null, layout: null,
  };
  G.wfx = WFX;

  function wgslLayout(t) {
    if (t === 'f32' || t === 'i32' || t === 'u32') return { size: 4, align: 4 };
    let m = /^vec([234])(?:<(?:f32|i32|u32)>|[fiu])$/.exec(t);
    if (m) { const n = +m[1]; return { size: n * 4, align: n === 2 ? 8 : 16 }; }
    m = /^mat([234])x([234])(?:<f32>|f)$/.exec(t);
    if (m) { const ca = +m[2] === 2 ? 8 : 16; return { size: +m[1] * ca, align: ca }; }
    return null;
  }
  /** Member offsets of every host-shareable struct in a translated shader (uniform layout rules). */
  function wfxStructs(code) {
    for (const m of code.matchAll(/struct\s+(\w+)\s*\{([^}]*)\}/g)) {
      if (WFX.layouts.has(m[1])) continue;
      const members = new Map();
      let off = 0, ok = true;
      for (const mm of m[2].matchAll(/(?:\/\*\s*@offset\((\d+)\)\s*\*\/)?\s*((?:@\w+(?:\([^)]*\))?\s*)*)(\w+)\s*:\s*([^,]+?)\s*(?:,|$)/g)) {
        const type = mm[4].replace(/\s+/g, '');
        const lay = wgslLayout(type);
        if (!lay) { ok = false; break; }
        const al = (mm[2].match(/@align\((\d+)\)/) || [])[1];
        const sz = (mm[2].match(/@size\((\d+)\)/) || [])[1];
        const align = al ? +al : lay.align;
        off = mm[1] != null ? +mm[1] : Math.ceil(off / align) * align;
        members.set(mm[3], { off, type });
        off += sz ? +sz : lay.size;
      }
      if (ok && members.size) WFX.layouts.set(m[1], members);
    }
  }
  /** Tags the pipelines the world shader reads from and maps their uniform bindings to struct names. */
  function wfxLearn(p) {
    const name = (p.desc && p.desc.name) || '';
    p.wfxKind = /\/(solid|cutout)_terrain$/.test(name) ? 1 : /\/celestial$/.test(name) ? 2
      : /end_sky/.test(name) ? 3 : /\/sky$/.test(name) ? 4 : /\/translucent_terrain$/.test(name) ? 5
      : /\/(flat_)?clouds$/.test(name) ? 6 : 0;
    if (!p.wfxKind || p.wfxKind >= 5) return;
    p.wfxUbo = new Map();
    for (const stage of ['vertex', 'fragment']) {
      const code = p.modules[stage] && p.modules[stage].code;
      if (!code) continue;
      wfxStructs(code);
      for (const m of code.matchAll(/@binding\((\d+)\)\s*var<uniform>\s*\w+\s*:\s*(\w+)/g)) p.wfxUbo.set(Number(m[1]), m[2]);
    }
  }
  /** Heap address of a uniform member as bound for the current draw (CPU copies of uniform buffers). */
  function wfxField(p, member) {
    if (!p.wfxUbo) return null;
    for (const [binding, struct] of p.wfxUbo) {
      const f = WFX.layouts.has(struct) && WFX.layouts.get(struct).get(member);
      if (!f) continue;
      if (binding >= MAX_UNIFORMS || uniformKind[binding] !== 1) return null;
      const b = G.obj[uniformA[binding]];
      if (!b || !b.shadow) return null;
      return b.shadow + uniformB[binding] + f.off;
    }
    return null;
  }
  function wfxRead(addr, n, out) {
    const dv = H().dv;
    for (let k = 0; k < n; k++) out[k] = dv.getFloat32(addr + k * 4, true);
    return out;
  }
  function wfxNote(s) {
    const p = s.pipeline, f = G.frame;
    if (p.wfxKind === 1) {
      WFX.worldFrame = f;
      if (WFX.camFrame !== f) wfxCamera(p, s);
    } else if (p.wfxKind === 2) {
      if (WFX.sunFrame !== f) wfxSun(p);
    } else if (p.wfxKind === 3) {
      WFX.endFrame = f;
    } else if (p.wfxKind === 4) {
      WFX.skyFrame = f;
    } else if (p.wfxKind === 5) {
      if (WFX.opaqueFrame !== f && WFX.worldFrame === f) wfxCaptureOpaque(s);
    } else if (p.wfxKind === 6) {
      WFX.cloudFrame = f;
    }
  }

  const COPY_DEPTH_WGSL = `
    @group(0) @binding(0) var dt: texture_depth_2d;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
      let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
      return vec4<f32>(textureLoad(dt, vec2<i32>(pos.xy), 0), 0.0, 0.0, 1.0);
    }`;
  /** The opaque scene's depth (before translucent terrain), so water can be told apart for reflections. */
  function wfxCaptureOpaque(s) {
    WFX.opaqueFrame = G.frame;
    const dv = G.obj[WFX.depthView];
    if (!dv || dv.kind !== 'view' || !s.desc || !s.desc.depth || s.desc.depth[0] !== WFX.depthView) return;
    if (!WFX.copyPipe) {
      if (!WFX.copyPending) {
        WFX.copyPending = true;
        const module = G.device.createShaderModule({ code: COPY_DEPTH_WGSL, label: 'opaque depth copy' });
        G.device.createRenderPipelineAsync({ layout: 'auto', label: 'opaque depth copy', vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: 'r32float' }] }, primitive: { topology: 'triangle-list' } })
          .then((pl) => { WFX.copyPipe = pl; }, (e) => console.warn('[WFX] depth copy unavailable: ' + (e && e.message || e)));
      }
      return;
    }
    const t = dv.tex, w = Math.max(1, t.w >> dv.baseMip), h = Math.max(1, t.h >> dv.baseMip);
    wfxEnsureOpaque(w, h);
    if (WFX.copyDeps !== dv.view) {
      WFX.copyBg = G.device.createBindGroup({ layout: WFX.copyPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: dv.view }] });
      WFX.copyDeps = dv.view;
    }
    splitPass(() => {
      const pass = encoder().beginRenderPass({ colorAttachments: [{ view: WFX.opaqueView, loadOp: 'clear',
        clearValue: { r: 1, g: 0, b: 0, a: 1 }, storeOp: 'store' }] });
      pass.setPipeline(WFX.copyPipe);
      pass.setBindGroup(0, WFX.copyBg);
      pass.draw(3);
      pass.end();
    });
    WFX.opaqueOk = G.frame;
  }
  function wfxEnsureOpaque(w, h) {
    const key = w + 'x' + h;
    if (WFX.opaqueKey === key) return;
    if (WFX.opaque) { const old = WFX.opaque; G.deferred.push(() => old.destroy()); }
    WFX.opaque = G.device.createTexture({ label: 'opaque depth', size: { width: w, height: h }, format: 'r32float',
      usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
    WFX.opaqueView = WFX.opaque.createView();
    WFX.opaqueKey = key;
  }

  function wfxCamera(p, s) {
    const pm = wfxField(p, 'ProjMat'), mv = wfxField(p, 'ModelViewMat');
    if (!pm || !mv) {
      if (!(WFX.logged & 1)) {
        WFX.logged |= 1;
        console.log('[WFX] camera uniforms not found: ' + JSON.stringify([...p.wfxUbo].map(([b, n]) =>
          [b, n, uniformKind[b], [...(WFX.layouts.get(n) || new Map()).keys()]])));
      }
      return;
    }
    wfxRead(pm, 16, WFX.proj);
    wfxRead(mv, 16, WFX.view);
    WFX.camFrame = G.frame;
    const fc = wfxField(p, 'FogColor');
    if (fc) wfxRead(fc, 4, WFX.fog);
    const fe = wfxField(p, 'FogRenderDistanceEnd');
    if (fe) { const v = H().dv.getFloat32(fe, true); if (v > 8 && v < 4096) WFX.renderDist = v; }
    const fs = wfxField(p, 'FogRenderDistanceStart');
    if (fs) { const v = H().dv.getFloat32(fs, true); WFX.fogStart = v > 0 && v < 4096 ? v : 0; }
    const cb = wfxField(p, 'CameraBlockPos'), co = wfxField(p, 'CameraOffset');
    if (cb) WFX.camY = H().dv.getInt32(cb + 4, true) - (co ? H().dv.getFloat32(co + 4, true) : -0.5);
    const d = s.desc;
    if (d && d.colors && d.colors[0]) WFX.colorView = d.colors[0][0];
    if (d && d.depth) WFX.depthView = d.depth[0];
  }
  function wfxSun(p) {
    const mv = wfxField(p, 'ModelViewMat');
    if (!mv) return;
    const m = wfxRead(mv, 16, new Float32Array(16));
    const len = Math.hypot(m[4], m[5], m[6]);
    if (!(len > 1e-6)) return;
    WFX.sun = [m[4] / len, m[5] / len, m[6] / len];
    WFX.sunFrame = G.frame;
    const cm = wfxField(p, 'ColorModulator');
    if (cm) { const a = H().dv.getFloat32(cm + 12, true); if (a >= 0 && a <= 1) WFX.rain = 1 - a; }
  }
  function mat4Invert(a, out) {
    const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3], a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
    const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11], a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (!det || !isFinite(det)) return false;
    det = 1 / det;
    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det; out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det; out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det; out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det; out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det; out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det; out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det; out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det; out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return true;
  }
  /** Runs the world shader over the main color target (no pass may be open). */
  function wfxRun() {
    WFX.triedFrame = G.frame;
    const cv = G.obj[WFX.colorView], dv = G.obj[WFX.depthView];
    if (WFX.failed || !cv || !dv || cv.kind !== 'view' || dv.kind !== 'view') return false;
    const ct = cv.tex, w = Math.max(1, ct.w >> cv.baseMip), h = Math.max(1, ct.h >> cv.baseMip);
    const pipe = WFX.pipes.get(ct.format);
    if (!pipe) {
      if (!WFX.pending) {
        WFX.pending = true;
        const module = G.device.createShaderModule({ code: WORLD_WGSL, label: 'world shader' });
        const F = GPUShaderStage.FRAGMENT;
        WFX.layout = G.device.createBindGroupLayout({ label: 'world shader', entries: [
          { binding: 0, visibility: F, texture: { sampleType: 'float' } },
          { binding: 1, visibility: F, texture: { sampleType: 'depth' } },
          { binding: 2, visibility: F, sampler: { type: 'filtering' } },
          { binding: 3, visibility: F, buffer: { type: 'uniform' } },
          { binding: 4, visibility: F, texture: { sampleType: 'unfilterable-float' } }] });
        G.device.createRenderPipelineAsync({ layout: G.device.createPipelineLayout({ bindGroupLayouts: [WFX.layout] }),
          label: 'world shader', vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: ct.format }] }, primitive: { topology: 'triangle-list' } })
          .then((pl) => { WFX.pipes.set(ct.format, pl); WFX.pending = false; console.log('[WFX] world shader ready (' + ct.format + ')'); },
            (e) => { WFX.failed = true; console.warn('[WFX] world shader unavailable: ' + (e && e.message || e)); });
      }
      return false;
    }
    const key = w + 'x' + h + ':' + ct.format;
    if (WFX.tmpKey !== key) {
      if (WFX.tmp) { const old = WFX.tmp; G.deferred.push(() => old.destroy()); }
      WFX.tmp = G.device.createTexture({ label: 'world shader input', size: { width: w, height: h }, format: ct.format,
        usage: TU.COPY_DST | TU.TEXTURE_BINDING });
      WFX.tmpView = WFX.tmp.createView();
      WFX.tmpKey = key;
    }
    if (!WFX.ubo) WFX.ubo = G.device.createBuffer({ label: 'world shader uniforms', size: 320, usage: GU.UNIFORM | GU.COPY_DST });
    if (!WFX.sampler) WFX.sampler = G.device.createSampler({ minFilter: 'linear', magFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    wfxEnsureOpaque(w, h);
    const deps = WFX.bgDeps;
    if (deps[0] !== pipe || deps[1] !== WFX.tmpView || deps[2] !== dv.view || deps[3] !== WFX.opaqueView) {
      WFX.bg = G.device.createBindGroup({ layout: WFX.layout, entries: [
        { binding: 0, resource: WFX.tmpView }, { binding: 1, resource: dv.view },
        { binding: 2, resource: WFX.sampler }, { binding: 3, resource: { buffer: WFX.ubo } },
        { binding: 4, resource: WFX.opaqueView }] });
      WFX.bgDeps = [pipe, WFX.tmpView, dv.view, WFX.opaqueView];
    }
    const U = WFX.u;
    const m = new Float32Array(16);
    if (!mat4Invert(WFX.proj, m)) return false;
    U.set(m, 0);
    U.set(WFX.proj, 16);
    if (!mat4Invert(WFX.view, m)) return false;
    U.set(m, 32);
    const f = G.frame, sunOk = f - WFX.sunFrame <= 2;
    U[48] = WFX.sun[0]; U[49] = WFX.sun[1]; U[50] = WFX.sun[2]; U[51] = sunOk ? 1 : 0;
    U.set(WFX.fog, 52);
    const fg = WFX.fog;
    const endFog = fg[0] < 0.2 && Math.abs(fg[0] - fg[2]) < 0.03 && fg[1] > fg[0] * 0.55 && fg[1] < fg[0] * 0.98;
    const dim = f - WFX.endFrame <= 2 ? 2 : f - WFX.skyFrame <= 2 ? 0
      : endFog && f - WFX.sunFrame > 2 ? 2 : (fg[2] > fg[0] * 1.2 ? 3 : 1);
    U[56] = dim; U[57] = sunOk ? WFX.rain : 0; U[58] = WFX.renderDist; U[59] = (performance.now() / 1000) % 3600;
    U[60] = w; U[61] = h; U[62] = WFX.camY; U[63] = WFX.quality;
    U.set(WFX.tune, 64);
    U[68] = WFX.opaqueOk === f ? 1 : 0; U[69] = WFX.debug; U[70] = WFX.water; U[71] = WFX.haze;
    U[72] = f - WFX.cloudFrame > 2 ? 1 : 0;  // vanilla clouds off: draw the soft cloud layer
    U[73] = WFX.fogStart;
    {
      // Depth convention from the projection: compare the depth of points 1 and 100 blocks ahead.
      const P = WFX.proj;
      const dz = (z) => (P[10] * z + P[14]) / (P[11] * z + P[15]);
      U[74] = dz(-1) > dz(-100) ? 1 : 0;
    }
    G.queue.writeBuffer(WFX.ubo, 0, U);
    encoder().copyTextureToTexture({ texture: ct.tex, mipLevel: cv.baseMip }, { texture: WFX.tmp }, { width: w, height: h });
    const pass = encoder().beginRenderPass({ colorAttachments: [{ view: attachmentView(cv, 0), loadOp: 'load', storeOp: 'store' }] });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, WFX.bg);
    pass.draw(3);
    pass.end();
    WFX.ranFrame = f;
    const now = performance.now();
    if (now - WFX.lastLog > 5000) {
      WFX.lastLog = now;
      const iv = m;  // inverse view (world from view)
      const sx = WFX.sun[0], sy = WFX.sun[1], sz = WFX.sun[2];
      const sunUp = iv[1] * sx + iv[5] * sy + iv[9] * sz;
      console.log('[WFX] ' + JSON.stringify({ frame: f, dim, sun: sunOk, sunUp: +sunUp.toFixed(3),
        rain: +U[57].toFixed(2), fog: WFX.fog.map((v) => +v.toFixed(2)), rd: Math.round(WFX.renderDist),
        camY: Math.round(WFX.camY), size: [w, h], format: ct.format,
        proj: [WFX.proj[10], WFX.proj[11], WFX.proj[14], WFX.proj[15]].map((v) => +v.toFixed(5)), fogStart: +(+U[73]).toFixed(1) }));
    }
    return true;
  }

  /**
   * Browser shaders (off by default): the final blit runs a post-processing
   * pass instead of a plain copy. Bloom from a bright-pass on two tap rings,
   * a warm filmic grade (saturation, S-curve, split toning) and a soft
   * vignette. One full-screen pass of 25 taps, on the image Minecraft already
   * rendered: no extra render targets, so turning it off costs nothing.
   * Toggle: G.setShaders(on), the Shaders button, or ?shaders=1/0 (saved).
   */
  let postPipeline = null;
  G.shaders = (() => {
    try {
      const q = (location.search.match(/[?&]shaders=([01])/) || [])[1];
      if (q) { localStorage.setItem('mw_shaders', q); return q === '1'; }
      return localStorage.getItem('mw_shaders') === '1';
    } catch (e) { return false; }
  })();
  G.setShaders = function (on) {
    G.shaders = !!on;
    try { localStorage.setItem('mw_shaders', G.shaders ? '1' : '0'); } catch (e) {}
    return G.shaders;
  };
  const POST_WGSL = `
    struct O { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
    @vertex fn vs(@builtin(vertex_index) i: u32) -> O {
      let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
      var o: O;
      o.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
      o.uv = vec2<f32>(p.x, p.y);
      return o;
    }
    @group(0) @binding(0) var t: texture_2d<f32>;
    @group(0) @binding(1) var s: sampler;
    fn luma(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)); }
    fn sat(c: vec3<f32>) -> f32 {
      let mx = max(max(c.r, c.g), c.b);
      let mn = min(min(c.r, c.g), c.b);
      return (mx - mn) / max(mx, 1e-4);
    }
    // Bloom from real light (the sun and the glow around it, torches, lava),
    // not from the pale sky near the horizon, which washed the image out.
    fn brightPass(c: vec3<f32>) -> vec3<f32> {
      let l = luma(c);
      return c * smoothstep(0.80, 1.0, l) * smoothstep(0.10, 0.45, sat(c) + step(0.96, l));
    }
    @fragment fn fs(i: O) -> @location(0) vec4<f32> {
      let dims = vec2<f32>(textureDimensions(t, 0));
      let px = vec2<f32>(1.0) / dims;
      let base = textureSampleLevel(t, s, i.uv, 0.0).rgb;
      // Bloom: bright parts of two rings around the pixel (radius ~1.2% and
      // ~3% of the height), weighted toward the inner ring.
      let r = dims.y * 0.012;
      var glow = vec3<f32>(0.0);
      for (var k = 0u; k < 12u; k = k + 1u) {
        let a = f32(k) * 0.5235988 + 0.2617994;
        let d = vec2<f32>(cos(a), sin(a)) * px * r;
        glow += brightPass(textureSampleLevel(t, s, i.uv + d, 0.0).rgb) * 0.6;
        glow += brightPass(textureSampleLevel(t, s, i.uv + d * 2.5, 0.0).rgb) * 0.4;
      }
      var c = base + glow * (0.35 / 12.0);
      // Vibrance: lift muted colours more than already saturated ones.
      let l = luma(c);
      c = vec3<f32>(l) + (c - vec3<f32>(l)) * (1.0 + 0.30 * (1.0 - sat(c)));
      // Contrast S-curve on luminance only, so hues hold.
      let l2 = clamp(luma(c), 0.0, 1.0);
      let sc = l2 * l2 * (3.0 - 2.0 * l2);
      c = c * (1.0 + 0.28 * (select(1.0, sc / max(l2, 1e-4), l2 > 1e-4) - 1.0));
      // Filmic shoulder: highlights roll off instead of clipping to white.
      let over = max(c - vec3<f32>(0.8), vec3<f32>(0.0));
      c = select(c, vec3<f32>(0.8) + (vec3<f32>(1.0) - exp(-over * 2.5)) * 0.2, c > vec3<f32>(0.8));
      // Split toning: warm highlights, cool shadows.
      let l3 = luma(c);
      c += vec3<f32>(0.028, 0.012, -0.020) * smoothstep(0.5, 1.0, l3);
      c += vec3<f32>(-0.012, 0.004, 0.026) * (1.0 - smoothstep(0.0, 0.3, l3));
      // Soft vignette.
      let v = i.uv - vec2<f32>(0.5);
      c *= 1.0 - 0.22 * pow(clamp(length(v * vec2<f32>(dims.x / dims.y, 1.0)) * 1.05, 0.0, 1.0), 2.4);
      return vec4<f32>(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
    }`;
  /** Draws the game's final color texture to the canvas, flipping Y back (see the conventions above). */
  G.blitToSurface = function (viewId) {
    const v = G.obj[viewId];
    if (!G.context) return;
    endPass();
    if (!blitPipeline) {
      const module = G.device.createShaderModule({ code: `
        struct O { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
        @vertex fn vs(@builtin(vertex_index) i: u32) -> O {
          let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
          var o: O;
          o.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
          o.uv = vec2<f32>(p.x, p.y);
          return o;
        }
        @group(0) @binding(0) var t: texture_2d<f32>;
        @group(0) @binding(1) var s: sampler;
        @fragment fn fs(i: O) -> @location(0) vec4<f32> { return vec4<f32>(textureSample(t, s, i.uv).rgb, 1.0); }` });
      blitPipeline = G.device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: G.canvasFormat }] }, primitive: { topology: 'triangle-list' } });
      blitSampler = G.device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    }
    // The source view and its bind group are stable for a given Java texture
    // view; recreating them every frame showed up as a steady GPU/JS allocation.
    if (!v.blitView) {
      v.blitView = v.tex.tex.createView({ dimension: '2d', baseMipLevel: v.baseMip, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
      v.blitBindGroup = G.device.createBindGroup({ layout: blitPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: v.blitView }, { binding: 1, resource: blitSampler }] });
    }
    let pipeline = blitPipeline, bindGroup = v.blitBindGroup;
    if (G.shaders && WFX.worldFrame === G.frame && WFX.triedFrame !== G.frame && !(WFX.logged & 2)) {
      WFX.logged |= 2;
      console.log('[WFX] hook missed: the main depth buffer was not cleared after the level (depth view ' + WFX.depthView + ')');
    }
    if (G.shaders && WFX.ranFrame !== G.frame) {
      if (!postPipeline) {
        try {
          const module = G.device.createShaderModule({ code: POST_WGSL });
          postPipeline = G.device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
            fragment: { module, entryPoint: 'fs', targets: [{ format: G.canvasFormat }] }, primitive: { topology: 'triangle-list' } });
        } catch (e) {
          console.warn('[WebGPU] browser shaders unavailable: ' + (e && e.message || e));
          G.shaders = false;
        }
      }
      if (postPipeline) {
        if (!v.postBindGroup) {
          v.postBindGroup = G.device.createBindGroup({ layout: postPipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: v.blitView }, { binding: 1, resource: blitSampler }] });
        }
        pipeline = postPipeline;
        bindGroup = v.postBindGroup;
      }
    }
    const target = G.context.getCurrentTexture();
    const pass = encoder().beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  };

  G.snapshot = function () {
    const s = G.stats;
    return {
      frame: G.frame,
      draws: s.draws, passes: s.passes, submits: s.submits, bindGroups: s.bindGroups,
      pipelines: s.pipelines, livePipelines: s.livePipelines, liveBuffers: s.liveBuffers,
      liveTextures: s.liveTextures, liveViews: s.liveViews, liveSamplers: s.liveSamplers,
      transientBytes: s.transientBytes, transientChunks: G.transient.length,
      objSlots: G.obj.length, freeSlots: G.free.length, planTotal: G.planTotal,
      presentAvg: +G.presentAvg.toFixed(2), intervalAvg: +G.intervalAvg.toFixed(2),
      gpuAvg: +G.gpuAvg.toFixed(2), adapter: G.adapterName || '', fallback: !!G.isFallback,
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1,
      heapTotalMB: performance.memory ? Math.round(performance.memory.totalJSHeapSize / 1048576) : -1,
      heapLimitMB: performance.memory ? Math.round(performance.memory.jsHeapSizeLimit / 1048576) : -1,
      nativeHeapMB: H() ? Math.round(H().inUse / 1048576) : -1,
      nativeHeapPeakMB: H() ? Math.round(H().peak / 1048576) : -1,
      bufferWrites: s.bufferWrites, bufferWriteMB: +(s.bufferWriteBytes / 1048576).toFixed(1),
      textureWrites: s.textureWrites, textureWriteMB: +(s.textureWriteBytes / 1048576).toFixed(1),
      textureCopies: s.textureCopies, readbacks: s.readbacks,
      planMisses: s.planMisses, planEvictions: s.planEvictions,
      bindSkips: s.bindSkips, pipelineSkips: s.pipelineSkips,
      vertexSkips: s.vertexSkips, indexSkips: s.indexSkips, scissorSkips: s.scissorSkips,
      pipelineMs: +s.pipelineMs.toFixed(1), shaderMs: +s.shaderMs.toFixed(1),
      pipelineCount: s.pipelineCount, beginPassHits: s.beginPassHits, beginPassMisses: s.beginPassMisses,
      transientUploads: s.transientUploads, transientUploadMB: +(s.transientUploadBytes / 1048576).toFixed(1),
      topPlans: [...G.pipelines]
        .filter((p) => p.planCount)
        .sort((a, b) => b.planCount - a.planCount)
        .slice(0, 5)
        .map((p) => ({ name: (p.desc && p.desc.name) || '?', plans: p.planCount })),
      lost: G.lost ? String(G.lost.message || 'device lost') : '',
      errors: G.errors.slice(-3),
    };
  };

  /**
   * Reclaims caches at a frame boundary. Bind groups and pipeline plans are
   * pure caches; dropping them is safe and returns GPU/JS memory after a
   * resource reload. Upload chunks are only released after 120 frames so a
   * submitted command buffer can no longer reference them.
   */
  function trimCaches() {
    if (G.planTotal > 2048) {
      G.stats.planEvictions += G.planTotal;
      for (const q of G.pipelines) {
        if (q.plans) { q.plans.clear(); q.planCount = 0; }
      }
      G.planTotal = 0;
    }
    if (beginPassCache.size > 256) beginPassCache.clear();
    if (clearBindGroupCache.size > 256) clearBindGroupCache.clear();
    let bytes = 0;
    for (const c of G.transient) bytes += c.size;
    if (bytes > (64 << 20)) {
      const idle = G.transient
        .filter((c) => !c.dead && G.frame - (c.lastUsed || 0) >= 120)
        .sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0));
      for (const c of idle) {
        if (bytes <= (48 << 20)) break;
        bytes -= c.size;
        c.dead = true;
        release(c.id);
        const shadow = c.shadow;
        G.deferred.push(() => { if (shadow) H().free(shadow); c.buf.destroy(); });
        G.stats.transientBytes -= c.size;
      }
      if (idle.length) {
        G.transient = G.transient.filter((c) => !c.dead);
        G.stats.transientChunks = G.transient.length;
      }
    }
  }

  G.present = function () {
    const t0 = performance.now();
    G.submit('present');
    const t1 = performance.now();
    G.frame++;
    G.presentMs = t1 - t0;
    G.presentAvg = G.presentAvg ? G.presentAvg * 0.9 + G.presentMs * 0.1 : G.presentMs;
    if (G.lastPresentAt) {
      G.intervalMs = t1 - G.lastPresentAt;
      G.intervalAvg = G.intervalAvg ? G.intervalAvg * 0.9 + G.intervalMs * 0.1 : G.intervalMs;
    }
    G.lastPresentAt = t1;
    // Queue latency, not submit time, is the number that explains a low frame
    // rate: if this tracks intervalAvg the GPU is the bottleneck, and a large
    // gap means the Java/JS side is. One probe in flight keeps the promise
    // overhead out of the hot path.
    if (!G.gpuProbe && G.queue && G.device && !G.lost) {
      G.gpuProbe = true;
      const probeAt = t1;
      G.queue.onSubmittedWorkDone().then(() => {
        G.gpuProbe = false;
        const ms = performance.now() - probeAt;
        G.gpuAvg = G.gpuAvg ? G.gpuAvg * 0.9 + ms * 0.1 : ms;
      }, () => {
        G.gpuProbe = false;
      });
    }
    if ((G.frame & 511) === 0) trimCaches();
    if (CHECK.on) {
      CHECK.idxBudget = 3000000;
      TV.rbBudget = 6;
      checkReport();
    }
  };
})();
