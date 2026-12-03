import { rgbCorrectionRuntime, rgbCorrectionShader } from "./rgb-correction-runtime.js";

const vertexSource = `
    void main() {
      vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
    }`;

const fragmentSource = `
    precision highp float;
    uniform sampler2D picture;
    uniform highp sampler3D lut;
    uniform vec3 minimum;
    uniform vec3 maximum;
    uniform float amount;
    uniform bool useLinear;
    uniform vec3 gains;
    uniform float contrast;
    uniform float pivot;
    uniform float saturation;
    out vec4 color;
    ${rgbCorrectionShader}

    vec3 sampleLut(vec3 rgb) {
      ivec3 limit = textureSize(lut, 0) - 1;
      vec3 p = clamp((rgb - minimum) / (maximum - minimum), 0.0, 1.0) * vec3(limit);
      ivec3 a = ivec3(p);
      ivec3 b = min(a + 1, limit);
      vec3 t = fract(p);
      vec3 x00 = mix(texelFetch(lut, a, 0).rgb, texelFetch(lut, ivec3(b.x, a.yz), 0).rgb, t.x);
      vec3 x10 = mix(texelFetch(lut, ivec3(a.x, b.y, a.z), 0).rgb, texelFetch(lut, ivec3(b.xy, a.z), 0).rgb, t.x);
      vec3 x01 = mix(texelFetch(lut, ivec3(a.xy, b.z), 0).rgb, texelFetch(lut, ivec3(b.x, a.y, b.z), 0).rgb, t.x);
      vec3 x11 = mix(texelFetch(lut, ivec3(a.x, b.yz), 0).rgb, texelFetch(lut, b, 0).rgb, t.x);
      return mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z);
    }

    vec3 transferLinear(vec3 rgb) {
      rgb = mix(pow((rgb + 0.055) / 1.055, vec3(2.4)), rgb / 12.92, lessThanEqual(rgb, vec3(0.04045)));
      rgb = pivot + (rgb * gains - pivot) * contrast;
      float luminance = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      rgb = clamp(luminance + (rgb - luminance) * saturation, 0.0, 1.0);
      return mix(1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, rgb * 12.92, lessThanEqual(rgb, vec3(0.0031308)));
    }

    void main() {
      ivec2 position = ivec2(gl_FragCoord.xy);
      position.y = textureSize(picture, 0).y - 1 - position.y;
      vec4 inputPixel = texelFetch(picture, position, 0);
      vec3 rgb = useCorrection ? correctSrgb(inputPixel.rgb) : (useLinear ? transferLinear(inputPixel.rgb) : inputPixel.rgb);
      if (amount > 0.0) rgb = mix(rgb, sampleLut(rgb), amount);
      color = vec4(clamp(rgb, 0.0, 1.0), inputPixel.a);
    }`;

/** One WebGL context per Programme, with a CPU path for the same RGB transfer. */
export const rgbTransferRuntime = String.raw`
${rgbCorrectionRuntime}
let pictureRgbRenderer;

function createPictureRgbRenderer() {
  const output = document.createElement('canvas');
  const gl = output.getContext('webgl2', { alpha: true, premultipliedAlpha: false, depth: false, antialias: false });
  if (!gl) return null;
  const program = gl.createProgram();
  const shader = (type, source) => {
    const result = gl.createShader(type);
    gl.shaderSource(result, '#version 300 es\n' + source);
    gl.compileShader(result);
    gl.attachShader(program, result);
    gl.deleteShader(result);
  };
  shader(gl.VERTEX_SHADER, ${JSON.stringify(vertexSource)});
  shader(gl.FRAGMENT_SHADER, ${JSON.stringify(fragmentSource)});
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'picture'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'lut'), 1);
  const minimum = gl.getUniformLocation(program, 'minimum');
  const maximum = gl.getUniformLocation(program, 'maximum');
  const amount = gl.getUniformLocation(program, 'amount');
  const useLinear = gl.getUniformLocation(program, 'useLinear');
  const gains = gl.getUniformLocation(program, 'gains');
  const contrast = gl.getUniformLocation(program, 'contrast');
  const pivot = gl.getUniformLocation(program, 'pivot');
  const saturation = gl.getUniformLocation(program, 'saturation');
  const input = gl.createTexture();
  const tables = new Map();
  const maxSide = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const maxCube = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
  const sampling = target => {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  };
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, input);
  sampling(gl.TEXTURE_2D);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.activeTexture(gl.TEXTURE1);
  const emptyLut = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, emptyLut);
  sampling(gl.TEXTURE_3D);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, 1, 1, 1, 0, gl.RGB, gl.FLOAT, null);
  const bindCorrection = createCorrectionTextures(gl, program);

  const render = (source, linear, correction, table, strength) => {
    const {width, height} = source;
    if (gl.isContextLost() || Math.max(width, height, correction?.rangeCount ?? 0) > maxSide
      || (table && table.size > maxCube)) return null;
    if (output.width !== width || output.height !== height) {
      output.width = width;
      output.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.activeTexture(gl.TEXTURE0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.activeTexture(gl.TEXTURE1);
    if (table) {
      let texture = tables.get(table);
      if (texture === undefined) {
        texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, texture);
        sampling(gl.TEXTURE_3D);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, table.size, table.size, table.size, 0, gl.RGB, gl.FLOAT, table.rgb);
        tables.set(table, texture);
      } else {
        gl.bindTexture(gl.TEXTURE_3D, texture);
      }
      gl.uniform3fv(minimum, table.minimum);
      gl.uniform3fv(maximum, table.maximum);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, emptyLut);
    }
    gl.uniform1i(useLinear, linear ? 1 : 0);
    if (linear) {
      gl.uniform3fv(gains, linear.gains);
      gl.uniform1f(contrast, linear.contrast);
      gl.uniform1f(pivot, linear.pivot);
      gl.uniform1f(saturation, linear.saturation);
    }
    gl.uniform1f(amount, strength);
    bindCorrection(correction);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return gl.getError() === gl.NO_ERROR ? output : null;
  };
  render.clearTables=()=>{for(const texture of tables.values())gl.deleteTexture(texture);tables.clear();};
  return render;
}

const decodeSrgb = Float64Array.from({length: 256}, (_, byte) => {
  const value = byte / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

function encodeSrgb(value) {
  value = Math.min(1, Math.max(0, value));
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}

function writeLutPixels(data, index, channels, lookup, strength) {
  const {size, rgb, position} = lookup;
  const limit = size - 1;
  const r = position(channels[0], 0), g = position(channels[1], 1), b = position(channels[2], 2);
  const r0 = Math.floor(r), g0 = Math.floor(g), b0 = Math.floor(b);
  const red = r0 === limit ? 0 : 3;
  const green = g0 === limit ? 0 : 3 * size;
  const blue = b0 === limit ? 0 : 3 * size * size;
  const x = r - r0, y = g - g0, z = b - b0;
  const offset = 3 * (r0 + size * (g0 + size * b0));
  const mix = (a, b, t) => (1 - t) * a + t * b;
  for (let channel = 0; channel < 3; channel++) {
    const n = offset + channel;
    const lo = mix(mix(rgb[n], rgb[n + red], x), mix(rgb[n + green], rgb[n + green + red], x), y);
    const hi = mix(mix(rgb[n + blue], rgb[n + blue + red], x), mix(rgb[n + blue + green], rgb[n + blue + green + red], x), y);
    data[index + channel] = 255 * mix(channels[channel], mix(lo, hi, z), strength);
  }
}

function transferPicturePixels(image, linear, correction, table, strength) {
  const {data} = image;
  let lookup;
  if (table) {
    const {size, minimum, maximum, rgb} = table;
    const limit = size - 1;
    const scales = minimum.map((value, channel) => limit / (maximum[channel] - value));
    lookup = {size, rgb, position: (value, channel) => Math.min(limit, Math.max(0, (value - minimum[channel]) * scales[channel]))};
  }
  const channels = [0, 0, 0];
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue;
    if (correction) {
      channels[0] = data[index] / 255;
      channels[1] = data[index + 1] / 255;
      channels[2] = data[index + 2] / 255;
      correctSrgb(channels, linear, correction);
    } else if (linear) {
      const {gains, contrast, pivot, saturation} = linear;
      const r = pivot + (decodeSrgb[data[index]] * gains[0] - pivot) * contrast;
      const g = pivot + (decodeSrgb[data[index + 1]] * gains[1] - pivot) * contrast;
      const b = pivot + (decodeSrgb[data[index + 2]] * gains[2] - pivot) * contrast;
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      channels[0] = encodeSrgb(y + (r - y) * saturation);
      channels[1] = encodeSrgb(y + (g - y) * saturation);
      channels[2] = encodeSrgb(y + (b - y) * saturation);
    } else {
      channels[0] = data[index] / 255;
      channels[1] = data[index + 1] / 255;
      channels[2] = data[index + 2] / 255;
    }
    if (lookup) {
      writeLutPixels(data, index, channels, lookup, strength);
    } else {
      data[index] = 255 * channels[0];
      data[index + 1] = 255 * channels[1];
      data[index + 2] = 255 * channels[2];
    }
  }
}

function grainNoise(x, seed) {
  let hash = Math.imul(x, 0x1f123bb5) ^ seed;
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 0xffffffff * 2 - 1;
}

function applyPictureDetail(image, detail, grainFrame, region, reference) {
  const {width, height, data} = image;
  const {sharpen, clarity, vignette, grain = 0} = detail;
  const luminance = sharpen || clarity ? Float32Array.from({length: width * height}, (_, i) => {
    const n = i * 4;
    return 0.2126 * data[n] + 0.7152 * data[n + 1] + 0.0722 * data[n + 2];
  }) : undefined;
  const sx = width / region.width, sy = height / region.height;
  const fine = Math.max(1, Math.round(Math.min(reference.width * sx, reference.height * sy) / 720));
  const vignetteAmount = 0.75 * Math.abs(vignette);
  const vignetteColor = vignette < 0 ? 255 : 0;
  const grainScale = 1080 / Math.min(reference.width, reference.height);
  const grainAmount = 16 * grain;
  const grainSeed = Math.imul(grainFrame + 1, 0x9e3779b1);
  const average = (x, y, radius, center) => {
    let total = 0, weight = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const sx = Math.max(0, Math.min(width - 1, x + dx * radius));
        const sy = Math.max(0, Math.min(height - 1, y + dy * radius));
        const pixel = sy * width + sx;
        const alpha = data[pixel * 4 + 3];
        weight += alpha;
        total += alpha * luminance[pixel];
      }
    }
    return weight === 0 ? center : total / weight;
  };
  for (let y = 0; y < height; y++) {
    const py = region.y + (y + 0.5) / sy;
    const ny = 2 * (py - reference.y) / reference.height - 1;
    const rowSeed = grainSeed ^ Math.imul(Math.floor(py * grainScale), 0x94d049bb);
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const n = pixel * 4;
      if (data[n + 3] === 0) continue;
      const value = luminance?.[pixel] ?? 0;
      const edge = sharpen === 0 ? 0 : sharpen * (value - average(x, y, fine, value));
      const local = clarity === 0 ? 0 : clarity * (value - average(x, y, 4 * fine, value));
      const px = region.x + (x + 0.5) / sx;
      const nx = 2 * (px - reference.x) / reference.width - 1;
      const blend = vignetteAmount === 0 ? 0 : vignetteAmount * smoothstep(0.4, 1, Math.hypot(nx, ny) / Math.SQRT2);
      const noise = grainAmount === 0 ? 0 : grainAmount * grainNoise(Math.floor(px * grainScale), rowSeed);
      for (let c = 0; c < 3; c++) {
        data[n + c] = (data[n + c] + edge + local) * (1 - blend) + vignetteColor * blend + noise;
      }
    }
  }
}

function applyPictureRgbTransfer(canvas, context, frame) {
  const {linear, correction, lut, detail} = rgbTransfers[Number(canvas.dataset.transfer)];
  const prepared = prepareCorrection(correction);
  const amount = lut?.amount ?? 0;
  const table = amount > 0 ? lutTables[lut.table] : undefined;
  const grainFrame = detail?.grain ? grainFrameAt(frame) : 0;
  if (typeof table?.rgb === 'string') {
    const bytes = Uint8Array.from(atob(table.rgb), character => character.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    const rgb = new Float32Array(bytes.length / 4);
    for (let index = 0; index < rgb.length; index++) rgb[index] = view.getFloat32(index * 4, true);
    table.rgb = rgb;
  }
  const {width, height} = canvas;
  if (linear || prepared || table) {
    if (pictureRgbRenderer === undefined) pictureRgbRenderer = createPictureRgbRenderer();
    const graded = pictureRgbRenderer?.(canvas, linear, prepared, table, amount);
    if (graded) {
      context.clearRect(0, 0, width, height);
      context.drawImage(graded, 0, 0);
    } else {
      const image = context.getImageData(0, 0, width, height);
      transferPicturePixels(image, linear, prepared, table, amount);
      if (detail) applyPictureDetail(image, detail, grainFrame, canvas.hypitRasterRegion ?? { x:0,y:0,width,height },
      pictureGeometry.get(canvas.id)?.geometry.reference ?? { x:0,y:0,width,height });
      context.putImageData(image, 0, 0);
      return;
    }
  }
  if (detail) {
    const image = context.getImageData(0, 0, width, height);
    applyPictureDetail(image, detail, grainFrame, canvas.hypitRasterRegion ?? { x:0,y:0,width,height },
      pictureGeometry.get(canvas.id)?.geometry.reference ?? { x:0,y:0,width,height });
    context.putImageData(image, 0, 0);
  }
}
`;
