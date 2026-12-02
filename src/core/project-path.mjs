// project_path 归一化与分类（v1.13.0）
//
// 各 provider 记录的 project_path 语义不同，不能一锅端地当"项目"：
//   claude-code / codex-cli → 真实工作目录（cwd）           ✅ 有项目意义
//   workbuddy               → 会话快照目录（…\WorkBuddy\<时间戳>）❌ 非项目
//   kimi-code               → 混合（部分真实路径 / 部分 Open Design UUID 命名空间）
//   deepseek-harness/openclaw/minimax-code/trae → 空（未记录）
//
// 故把「不像项目」的路径折叠成独立档位，避免统计被会话目录淹没，
// 同时保证卡片里的数字能和总览对得上（各档位之和 = 全量）。

const SEP = '\\';

/** 路径归一化：统一分隔符、压缩重复、去掉尾部分隔符 */
export function normalizePath(p) {
  if (!p) return '';
  let s = String(p).trim().replace(/\//g, SEP);
  s = s.replace(/\\+/g, SEP);
  if (s.length > 1 && s.endsWith(SEP)) s = s.slice(0, -1);
  return s;
}

// 日期段：2026-09-12 / 2026-10-17-15-50-00 / 2026-10（年-月）
const DATE_SEG = /^\d{4}-\d{2}(-\d{2})?(-\d{2}-\d{2}-\d{2})?$/;
// 时间戳出现在段内（WorkBuddy 的 automation-2026-09-29-14-08-36）
const DATE_IN_SEG = /\d{4}-\d{2}-\d{2}/;
// UUID 段（Open Design 命名空间 / zcode draft）
const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 工具内部目录（非项目）
const TOOL_DIR = ['.claude', '.zcode', '.workbuddy', '.openclaw', '.minimax', '.dsh', 'node_modules', 'appdata', 'xwechat_files'];

export const KIND_PROJECT = 'project';
export const KIND_HOME = 'home';
export const KIND_OTHER = 'other';   // 会话 / 临时 / 工具内部目录
export const KIND_NOPATH = 'nopath'; // provider 未记录路径

/**
 * 分类单个 project_path
 * @param {string} p 原始 project_path
 * @param {string} home 用户主目录（用于识别"在主目录工作"）
 * @returns {{key:string,label:string,kind:string}}
 */
export function classifyPath(p, home) {
  const s = normalizePath(p);
  if (!s) return { key: '', label: '(未提供路径)', kind: KIND_NOPATH };
  const low = s.toLowerCase();
  const segs = low.split(SEP).filter(Boolean);
  const homeNorm = normalizePath(home || '').toLowerCase();

  if (homeNorm && low === homeNorm) {
    return { key: 'home', label: '(用户主目录)', kind: KIND_HOME };
  }
  const hasDate = segs.some((sg) => DATE_SEG.test(sg) || DATE_IN_SEG.test(sg));
  const hasUuid = segs.some((sg) => UUID_SEG.test(sg));
  const hasToolDir = segs.some((sg) => TOOL_DIR.includes(sg));
  const isTemp = segs.includes('temp') || segs.includes('tmp');
  if (hasDate || hasUuid || hasToolDir || isTemp) {
    return { key: 'other', label: '(其他 · 会话/临时目录)', kind: KIND_OTHER };
  }
  return { key: low, label: s, kind: KIND_PROJECT };
}

/** 展示用路径：主目录前缀换成 ~，更短好读 */
export function displayPath(p, home) {
  const s = normalizePath(p);
  const h = normalizePath(home || '');
  if (h && s.toLowerCase().startsWith(h.toLowerCase())) {
    const rest = s.slice(h.length);
    return '~' + (rest.startsWith(SEP) ? rest.slice(1) : rest);
  }
  return s;
}
