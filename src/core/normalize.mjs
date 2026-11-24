export function toMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 10-digit values are seconds; 13-digit are milliseconds
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

export function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

const PROVIDER_PREFIXES = new Set([
  'kimi-code',
  'kimi',
  'openai',
  'anthropic',
  'zhipu',
  'z-ai',
  'minimax',
  'deepseek',
  'volcengine',
  'bytedance',
]);

export function canonicalModel(raw) {
  if (!raw) return 'unknown';
  let model = String(raw).trim();
  const slash = model.indexOf('/');
  if (slash > 0 && PROVIDER_PREFIXES.has(model.slice(0, slash).toLowerCase())) {
    model = model.slice(slash + 1);
  }
  model = model.toLowerCase().replace(/\[1m\]$/i, ''); // 上下文窗口后缀不是模型差异
  return model || 'unknown';
}
