// Quality presets and request validation shared by REST and WebSocket layers.
// Contract (section 5.2): low q45/960x600/n3, normal q70/1280x800/n1,
// high q88/1440x900/n1, custom q10-100 with the current preset dimensions.
export const QUALITY_NAMES = Object.freeze(['low', 'normal', 'high', 'custom']);

export const QUALITY_PRESETS = Object.freeze({
  low: Object.freeze({ jpegQuality: 45, width: 960, height: 600, everyNthFrame: 3 }),
  normal: Object.freeze({ jpegQuality: 70, width: 1280, height: 800, everyNthFrame: 1 }),
  high: Object.freeze({ jpegQuality: 88, width: 1440, height: 900, everyNthFrame: 1 }),
});

export const VIEWPORT_LIMITS = Object.freeze({
  minWidth: 640,
  maxWidth: 1920,
  minHeight: 480,
  maxHeight: 1200,
});

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateViewport(input) {
  if (input === undefined || input === null) {
    return { ok: true, viewport: { ...DEFAULT_VIEWPORT } };
  }
  if (!isPlainObject(input)) {
    return { ok: false, message: 'viewport 必须是 { width, height } 对象' };
  }
  const { width, height } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    return { ok: false, message: 'viewport.width 与 viewport.height 必须是整数' };
  }
  if (
    width < VIEWPORT_LIMITS.minWidth ||
    width > VIEWPORT_LIMITS.maxWidth ||
    height < VIEWPORT_LIMITS.minHeight ||
    height > VIEWPORT_LIMITS.maxHeight
  ) {
    return {
      ok: false,
      message: `viewport 超出范围：宽 ${VIEWPORT_LIMITS.minWidth}-${VIEWPORT_LIMITS.maxWidth}，高 ${VIEWPORT_LIMITS.minHeight}-${VIEWPORT_LIMITS.maxHeight}`,
    };
  }
  return { ok: true, viewport: { width, height } };
}

// Returns { ok:true, quality, customQuality } or { ok:false, message }.
export function validateQuality(quality, customQuality, { requireCustomQuality = true } = {}) {
  if (quality === undefined || quality === null) {
    return { ok: true, quality: 'normal', customQuality: null };
  }
  if (typeof quality !== 'string' || !QUALITY_NAMES.includes(quality)) {
    return { ok: false, message: 'quality 只能是 low、normal、high 或 custom' };
  }
  if (quality === 'custom') {
    if (!Number.isInteger(customQuality) || customQuality < 10 || customQuality > 100) {
      if (requireCustomQuality) {
        return { ok: false, message: 'custom 质量必须提供 10-100 的整数 customQuality' };
      }
      return { ok: true, quality: 'custom', customQuality: 70 };
    }
    return { ok: true, quality: 'custom', customQuality };
  }
  return { ok: true, quality, customQuality: null };
}

// Resolve the effective screencast/device-metrics profile.
// `baseViewport` is the viewport requested at session creation. normal keeps it
// (default 1280x800) so the REST viewport option stays meaningful; low/high use
// the frozen contract dimensions; custom inherits the current preset dimensions.
export function resolveStreamProfile({ quality, customQuality, baseViewport, current }) {
  const base = baseViewport && baseViewport.width && baseViewport.height
    ? { width: baseViewport.width, height: baseViewport.height }
    : { ...DEFAULT_VIEWPORT };
  const previous = current || {
    width: base.width,
    height: base.height,
    everyNthFrame: QUALITY_PRESETS.normal.everyNthFrame,
  };

  switch (quality) {
    case 'low':
      return {
        quality: 'low',
        customQuality: null,
        width: QUALITY_PRESETS.low.width,
        height: QUALITY_PRESETS.low.height,
        jpegQuality: QUALITY_PRESETS.low.jpegQuality,
        everyNthFrame: QUALITY_PRESETS.low.everyNthFrame,
      };
    case 'high':
      return {
        quality: 'high',
        customQuality: null,
        width: QUALITY_PRESETS.high.width,
        height: QUALITY_PRESETS.high.height,
        jpegQuality: QUALITY_PRESETS.high.jpegQuality,
        everyNthFrame: QUALITY_PRESETS.high.everyNthFrame,
      };
    case 'custom':
      return {
        quality: 'custom',
        customQuality,
        width: previous.width,
        height: previous.height,
        jpegQuality: customQuality,
        everyNthFrame: previous.everyNthFrame,
      };
    case 'normal':
    default:
      return {
        quality: 'normal',
        customQuality: null,
        width: base.width,
        height: base.height,
        jpegQuality: QUALITY_PRESETS.normal.jpegQuality,
        everyNthFrame: QUALITY_PRESETS.normal.everyNthFrame,
      };
  }
}
