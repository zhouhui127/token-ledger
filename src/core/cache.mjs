// 轻量 TTL 缓存（v1.14.0）
// 用途：/api/summary 实测 1.5–2.1s（适配器 detect 目录扫描 ~280ms + DB 聚合 ~460ms），
// 但数据本身由守护进程按分钟级同步刷新 → 短 TTL 缓存即可把重复加载压到接近 0。
//
// 失效策略：
//   · TTL 到期
//   · 主动 invalidate（改价格表 / 改订阅 / 手动同步 / 重算费用后调用）

export class TtlCache {
  /**
   * @param {number} ttlMs 存活毫秒
   * @param {number} maxEntries 最大条目数（超出按插入顺序淘汰最旧的）
   */
  constructor(ttlMs, maxEntries = 64) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();   // key → { value, expireAt }
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) {
      this.misses++;
      return undefined;
    }
    if (Date.now() > hit.expireAt) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    // 命中后移到队尾（LRU）
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, expireAt: Date.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }

  /** 取或算（miss 时调用 producer） */
  fetch(key, producer) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    return this.set(key, producer());
  }

  invalidate(key) {
    if (key === undefined) this.map.clear();
    else this.map.delete(key);
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      entries: this.map.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(3)) : null,
    };
  }
}
