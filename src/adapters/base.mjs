import { canonicalModel, dayKey, nonNeg, toMs } from '../core/normalize.mjs';
import { coveringSubscription, estimateCost, loadPricing } from '../core/pricing.mjs';

// 统一 UsageEvent 构造：所有适配器只负责按各自口径算好 inputFresh 等字段，其余在此归一化。
// 费用按事件发生日匹配价格版本；credit（真实计费）优先于价格估算。
export function buildEvent(input) {
  const ts = toMs(input.ts) ?? 0;
  const day = dayKey(ts);
  const modelRaw = input.modelRaw ? String(input.modelRaw) : '';
  const model = canonicalModel(modelRaw);

  const inputFresh = nonNeg(input.inputFresh);
  const output = nonNeg(input.output);
  const cacheRead = nonNeg(input.cacheRead);
  const cacheWrite = nonNeg(input.cacheWrite);
  const totalTokens =
    nonNeg(input.totalTokens) || inputFresh + output + cacheRead + cacheWrite;

  let costUsd = null;
  let costCny = null;
  let costEstimated = 1;
  let priceId = null;
  let priceConfidence = null;

  if (typeof input.costUsd === 'number' || typeof input.costCny === 'number') {
    costUsd = input.costUsd ?? null;
    costCny = input.costCny ?? null;
    costEstimated = input.costEstimated ?? 0;
    priceConfidence = input.priceConfidence ?? 'contract';
    priceId = input.priceId ?? null;
  } else if (input.credit == null) {
    const est = estimateCost(model, { inputFresh, output, cacheRead, cacheWrite }, day, ts);
    if (est.priced) {
      costUsd = est.usd;
      costCny = est.cny;
      costEstimated = est.estimated;
      priceId = est.priceId;
      priceConfidence = est.confidence;
      // 订阅覆盖月份：等价按量参考入估算层，实付在订阅月费层
      if (coveringSubscription(input.provider, day)) {
        costEstimated = 1;
        priceConfidence = 'reference';
      }
    } else if (typeof input.selfCostUsd === 'number' && input.selfCostUsd > 0) {
      // 工具自算成本（如 OpenClaw usage.cost）：价格表缺条目时的兜底，标官方价估算
      costUsd = input.selfCostUsd;
      costEstimated = 1;
      priceId = 'tool-self-cost';
      priceConfidence = 'official';
    } else if (coveringSubscription(input.provider, day)) {
      // 订阅覆盖但无官价条目：标「订阅已覆盖」而非待确认
      costEstimated = 1;
      priceId = 'sub-covered';
      priceConfidence = 'covered';
    }
  } else {
    // credit 事件：被订阅覆盖（含免费档）= 实付在月费层，token 层按官价折等价参考；
    // 无官价条目保持配额内零成本；未覆盖才按加量包系数折 CNY
    const sub = coveringSubscription(input.provider, day);
    if (sub) {
      const est = estimateCost(model, { inputFresh, output, cacheRead, cacheWrite }, day, ts);
      if (est.priced) {
        costUsd = est.usd;
        costCny = est.cny;
        costEstimated = 1;
        priceConfidence = 'reference';
        priceId = est.priceId;
      } else {
        costEstimated = 0;
        priceConfidence = 'credit';
        priceId = 'credit-quota';
      }
    } else if (typeof loadPricing().settings.creditToCny === 'number' && loadPricing().settings.creditToCny > 0) {
      costCny = Number(input.credit) * loadPricing().settings.creditToCny;
      costEstimated = 0;
      priceConfidence = 'credit';
      priceId = 'credit';
    } else {
      costEstimated = 0;
      priceConfidence = 'credit';
      priceId = 'credit';
    }
  }

  return {
    dedupeKey: input.dedupeKey,
    provider: input.provider,
    ts,
    day,
    model,
    modelRaw,
    inputFresh,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    credit: input.credit ?? null,
    thinking: nonNeg(input.thinking),
    costUsd,
    costCny,
    costEstimated,
    priceId,
    priceConfidence,
    sessionId: input.sessionId ?? null,
    projectPath: input.projectPath ?? null,
    source: input.source ?? null,
  };
}