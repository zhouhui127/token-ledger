// 全量重算费用：token 数不动，只按当前价格表（含用户覆盖）与事件日重新计价。
// 同时重算 canonicalModel（别名规则升级后保持一致）。
import { canonicalModel } from './normalize.mjs';
import { coveringSubscription, estimateCost, loadPricing } from './pricing.mjs';

export function repriceAll(db) {
  const { settings } = loadPricing(true);
  const creditToCny = Number(settings.creditToCny);
  const rows = db.prepare(`
    SELECT dedupe_key, provider, ts, day, model_raw, input_fresh, output, cache_read, cache_write, credit,
           cost_usd, price_id
    FROM usage_event
  `).all();

  const upd = db.prepare(`
    UPDATE usage_event
    SET model = ?, cost_usd = ?, cost_cny = ?, cost_estimated = ?, price_id = ?, price_confidence = ?
    WHERE dedupe_key = ?
  `);

  const stats = { total: rows.length, priced: 0, unpriced: 0, credit: 0, byConfidence: {} };
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const model = canonicalModel(r.model_raw);
      let costUsd = null;
      let costCny = null;
      let estimated = 1;
      let priceId = null;
      let confidence = null;

      if (r.credit != null) {
        const sub = coveringSubscription(r.provider, r.day);
        stats.credit++;
        if (sub) {
          // 订阅覆盖（含免费档）：实付在订阅月费层；token 层按官价折等价参考入估算层。
          // 无官价条目时保持配额内零成本标记。真实付费加量包属一次性购买，发生时单独记账。
          const est = estimateCost(
            model,
            { inputFresh: r.input_fresh, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write },
            r.day,
            r.ts,
          );
          if (est.priced) {
            costUsd = est.usd;
            costCny = est.cny;
            estimated = 1;
            confidence = 'reference';
            priceId = est.priceId;
            stats.priced++;
          } else {
            confidence = 'credit';
            priceId = 'credit-quota';
            estimated = 0;
          }
        } else {
          confidence = 'credit';
          priceId = 'credit';
          estimated = 0;
          if (Number.isFinite(creditToCny) && creditToCny > 0) {
            costCny = Number(r.credit) * creditToCny;
          }
        }
      } else {
        const est = estimateCost(
          model,
          { inputFresh: r.input_fresh, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write },
          r.day,
          r.ts,
        );
        if (est.priced) {
          costUsd = est.usd;
          costCny = est.cny;
          estimated = est.estimated;
          priceId = est.priceId;
          confidence = est.confidence;
          // 订阅覆盖月份：token 层只是等价按量参考，实付在订阅月费层
          if (coveringSubscription(r.provider, r.day)) {
            estimated = 1;
            confidence = 'reference';
          }
          stats.priced++;
        } else if (r.price_id === 'tool-self-cost' && r.cost_usd != null) {
          // 价格表仍无条目：保留工具自算成本，不清零
          costUsd = r.cost_usd;
          estimated = 1;
          priceId = 'tool-self-cost';
          confidence = 'official';
          stats.priced++;
        } else if (coveringSubscription(r.provider, r.day)) {
          // 订阅覆盖但无官价条目：实付在月费层，标「订阅已覆盖」而非待确认
          confidence = 'covered';
          priceId = 'sub-covered';
          estimated = 1;
        } else {
          stats.unpriced++;
        }
      }
      stats.byConfidence[confidence || 'unpriced'] = (stats.byConfidence[confidence || 'unpriced'] || 0) + 1;
      upd.run(model, costUsd, costCny, estimated, priceId, confidence, r.dedupe_key);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return stats;
}