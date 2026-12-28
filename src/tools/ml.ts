/**
 * Built-in machine-learning tools (local, deterministic, no dependencies):
 *   ml_metrics — classification (accuracy, confusion matrix, per-class P/R/F1, macro/weighted F1, binary ROC AUC, log loss, Brier) and regression metrics (MAE, MSE, RMSE, R², MAPE, bias)
 *   ml_split   — seeded train/validation/test split or stratified k-fold assignment
 *   ml_guide   — curated ML engineering reference (framing, leakage, evaluation, imbalance, CV, calibration, MLOps, LLM evals)
 */
import { ToolError, type ToolDef } from './types.ts';

// ===========================================================================
// ml_metrics
// ===========================================================================

function numArray(v: unknown, name: string): number[] {
  if (!Array.isArray(v) || v.length === 0) throw new ToolError(`${name} must be a non-empty array.`);
  return v.map((x, i) => {
    // Number(null), Number('') and Number(true) would turn missing values into numbers.
    const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN;
    if (!Number.isFinite(n)) throw new ToolError(`${name}[${i}] is not a finite number.`);
    return n;
  });
}

/** Labels as text, so that 1 and "1" are the same class. */
function labelArray(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.length === 0) throw new ToolError(`${name} must be a non-empty array.`);
  return v.map((x, i) => {
    if (x === null || x === undefined || x === '' || typeof x === 'object') throw new ToolError(`${name}[${i}] is missing or not a label. Remove those rows from both lists first.`);
    return String(x);
  });
}

function round(n: number, d = 4): string {
  if (!Number.isFinite(n)) return String(n);
  return String(Number(n.toFixed(d)));
}

export function rocAuc(yTrue: number[], yScore: number[]): number {
  // Rank-based AUC (Mann-Whitney U); ties get average ranks.
  const idx = yScore.map((s, i) => ({ s, y: yTrue[i] })).sort((a, b) => a.s - b.s);
  const n = idx.length;
  const ranks = new Array<number>(n).fill(0);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && idx[j + 1].s === idx[i].s) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = avgRank;
    i = j + 1;
  }
  let sumPos = 0;
  let nPos = 0;
  let nNeg = 0;
  for (let i = 0; i < n; i++) {
    if (idx[i].y === 1) {
      sumPos += ranks[i];
      nPos++;
    } else nNeg++;
  }
  if (nPos === 0 || nNeg === 0) return NaN;
  return (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

function classification(args: Record<string, unknown>): string {
  const yTrue = labelArray(args.y_true, 'y_true');
  const yPred = labelArray(args.y_pred, 'y_pred');
  if (yTrue.length !== yPred.length) throw new ToolError(`y_true (${yTrue.length}) and y_pred (${yPred.length}) must have the same length.`);
  const n = yTrue.length;
  const labels = [...new Set([...yTrue, ...yPred])].sort((a, b) => a.localeCompare(b));
  if (labels.every((l) => l.trim() && Number.isFinite(Number(l)))) labels.sort((a, b) => Number(a) - Number(b));
  const pos = new Map(labels.map((l, i) => [l, i]));
  const k = labels.length;
  const cm: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  let correct = 0;
  for (let i = 0; i < n; i++) {
    const a = pos.get(yTrue[i])!;
    const b = pos.get(yPred[i])!;
    cm[a][b]++;
    if (a === b) correct++;
  }
  const lines: string[] = [`Classification metrics (n = ${n}, ${k} class${k === 1 ? '' : 'es'})`, `Accuracy: ${round(correct / n)} (${correct}/${n})`, ''];
  if (k <= 12) {
    lines.push('Confusion matrix (rows = actual, cols = predicted):');
    const w = Math.max(...labels.map((l) => String(l).length), 4) + 2;
    lines.push('  ' + 'actual\\pred'.padEnd(w) + labels.map((l) => String(l).padStart(6)).join(''));
    labels.forEach((l, i) => lines.push('  ' + String(l).padEnd(w) + cm[i].map((x) => String(x).padStart(6)).join('')));
    lines.push('');
  } else lines.push(`(confusion matrix omitted: ${k} classes)`, '');
  lines.push('Per-class: precision  recall  f1  support');
  let macroP = 0;
  let macroR = 0;
  let macroF = 0;
  let weightedF = 0;
  let considered = 0;
  for (let c = 0; c < k; c++) {
    const tp = cm[c][c];
    let fp = 0;
    let fn = 0;
    for (let r = 0; r < k; r++) {
      if (r !== c) {
        fp += cm[r][c];
        fn += cm[c][r];
      }
    }
    const support = tp + fn;
    if (support === 0 && tp + fp === 0) continue; // predicted-only classes are still shown below
    const p = tp + fp === 0 ? 0 : tp / (tp + fp);
    const r = support === 0 ? 0 : tp / support;
    const f = p + r === 0 ? 0 : (2 * p * r) / (p + r);
    macroP += p;
    macroR += r;
    macroF += f;
    weightedF += f * support;
    considered++;
    lines.push(`  ${String(labels[c]).padEnd(14)} ${round(p).padEnd(10)} ${round(r).padEnd(7)} ${round(f).padEnd(5)} ${support}`);
  }
  if (considered === 0) considered = 1;
  lines.push('', `Macro avg:    precision ${round(macroP / considered)}  recall ${round(macroR / considered)}  f1 ${round(macroF / considered)}`);
  lines.push(`Weighted avg: f1 ${round(weightedF / n)}`);

  if (Array.isArray(args.y_score) && args.y_score.length) {
    const score = numArray(args.y_score, 'y_score');
    if (score.length !== n) throw new ToolError('y_score must have the same length as y_true.');
    if (k !== 2) {
      lines.push('', `(ROC AUC / log loss need binary labels; found ${k} classes.)`);
    } else {
      const positive = args.positive_label !== undefined ? String(args.positive_label) : labels[1];
      if (!labels.includes(positive)) throw new ToolError(`positive_label "${positive}" is not one of the labels: ${labels.join(', ')}.`);
      const probabilities = score.every((s) => s >= 0 && s <= 1);
      const yb = yTrue.map((y) => (y === positive ? 1 : 0));
      const auc = rocAuc(yb, score);
      let logLoss = 0;
      let brier = 0;
      for (let i = 0; i < n; i++) {
        const p = Math.min(1 - 1e-15, Math.max(1e-15, score[i]));
        logLoss += -(yb[i] * Math.log(p) + (1 - yb[i]) * Math.log(1 - p));
        brier += (p - yb[i]) ** 2;
      }
      lines.push('', `Binary scores (positive label = ${String(positive)}):`, `  ROC AUC: ${Number.isNaN(auc) ? 'n/a (one class missing)' : round(auc)}`, ...(probabilities ? [`  Log loss: ${round(logLoss / n)}`, `  Brier score: ${round(brier / n)}`] : ['  Log loss, Brier score: n/a (the scores are not probabilities between 0 and 1)']));
    }
  }
  return lines.join('\n');
}

function regression(args: Record<string, unknown>): string {
  const y = numArray(args.y_true, 'y_true');
  const p = numArray(args.y_pred, 'y_pred');
  if (y.length !== p.length) throw new ToolError(`y_true (${y.length}) and y_pred (${p.length}) must have the same length.`);
  const n = y.length;
  let mae = 0;
  let mse = 0;
  let bias = 0;
  let maxErr = 0;
  let mapeSum = 0;
  let mapeN = 0;
  let mean = 0;
  for (let i = 0; i < n; i++) {
    const e = p[i] - y[i];
    const ae = Math.abs(e);
    mae += ae;
    mse += e * e;
    bias += e;
    if (ae > maxErr) maxErr = ae;
    if (Math.abs(y[i]) > 1e-12) {
      mapeSum += ae / Math.abs(y[i]);
      mapeN++;
    }
    mean += y[i];
  }
  mean /= n;
  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    ssTot += (y[i] - mean) ** 2;
    ssRes += (p[i] - y[i]) ** 2;
  }
  const r2 = ssTot === 0 ? NaN : 1 - ssRes / ssTot;
  const lines = [
    `Regression metrics (n = ${n})`,
    `MAE:   ${round(mae / n, 6)}`,
    `MSE:   ${round(mse / n, 6)}`,
    `RMSE:  ${round(Math.sqrt(mse / n), 6)}`,
    `R²:    ${Number.isNaN(r2) ? 'n/a (constant y_true)' : round(r2, 6)}`,
    `Bias (mean error, pred − true): ${round(bias / n, 6)}`,
    `Max absolute error: ${round(maxErr, 6)}`,
    `MAPE:  ${mapeN ? round((mapeSum / mapeN) * 100, 3) + '%' : 'n/a (no non-zero targets)'}`,
  ];
  return lines.join('\n');
}

interface MetricsArgs {
  task: 'classification' | 'regression';
  y_true: unknown[];
  y_pred: unknown[];
  y_score?: number[];
  positive_label?: string | number;
}

export const mlMetricsTool: ToolDef<MetricsArgs> = {
  name: 'ml_metrics',
  description:
    'Compute machine-learning evaluation metrics locally. task "classification": y_true and y_pred label arrays → accuracy, confusion matrix, per-class precision/recall/F1/support, macro and weighted F1; with optional y_score (probability of the positive class) and positive_label (default: second label in number or alphabetical order) also ROC AUC, log loss and Brier score. task "regression": numeric y_true and y_pred → MAE, MSE, RMSE, R², bias, max error, MAPE. Deterministic, no network.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', enum: ['classification', 'regression'] },
      y_true: { type: 'array', items: {}, description: 'True labels (classification) or numbers (regression).' },
      y_pred: { type: 'array', items: {}, description: 'Predicted labels (classification) or numbers (regression).' },
      y_score: { type: 'array', items: { type: 'number' }, description: 'Classification only: predicted probability of the positive class.' },
      positive_label: { type: 'string', description: 'Classification only: which label y_score refers to (default: second label in number or alphabetical order).' },
    },
    required: ['task', 'y_true', 'y_pred'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.task} · n=${Array.isArray(a.y_true) ? a.y_true.length : 0}`,
  async execute(args) {
    if (args.task !== 'classification' && args.task !== 'regression') throw new ToolError('task must be "classification" or "regression".');
    const content = args.task === 'classification' ? classification(args as unknown as Record<string, unknown>) : regression(args as unknown as Record<string, unknown>);
    const n = Array.isArray(args.y_true) ? args.y_true.length : 0;
    return { content, display: `ml_metrics ${args.task} · n=${n}`, ok: true };
  },
};

// ===========================================================================
// ml_split
// ===========================================================================

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function fmtIndexList(xs: number[], cap = 120): string {
  if (xs.length <= cap) return `[${xs.join(', ')}]`;
  return `[${xs.slice(0, cap).join(', ')}, … ${xs.length - cap} more]`;
}

interface SplitArgs {
  n?: number;
  labels?: Array<string | number>;
  test?: number;
  val?: number;
  seed?: number;
  k_folds?: number;
}

export const mlSplitTool: ToolDef<SplitArgs> = {
  name: 'ml_split',
  description:
    'Deterministic, seeded data splitting for experiments. Without k_folds: split indices 0..n-1 into train/validation/test with fractions test (default 0.2) and val (default 0). With k_folds: assign every index to one of k folds (round-robin within each label group when labels are given → stratified k-fold). Provide labels (one per index) to stratify train/val/test splits by class. Same seed → same split. Returns index lists and counts. Local, no network.',
  parameters: {
    type: 'object',
    properties: {
      n: { type: 'integer', description: 'Number of items (used when labels is omitted).' },
      labels: { type: 'array', items: {}, description: 'Optional label per item (enables stratification; n = labels.length).' },
      test: { type: 'number', description: 'Test fraction (default 0.2).' },
      val: { type: 'number', description: 'Validation fraction (default 0).' },
      seed: { type: 'integer', description: 'Random seed (default 42).' },
      k_folds: { type: 'integer', description: 'If set (≥2), return k-fold assignments instead of train/val/test.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => (a.k_folds ? `${a.k_folds}-fold${a.labels ? ' stratified' : ''}` : `split n=${a.labels?.length ?? a.n ?? '?'}`),
  async execute(args) {
    const labels = Array.isArray(args.labels) ? args.labels.map((x) => (typeof x === 'number' ? x : String(x))) : null;
    const n = labels ? labels.length : Math.floor(Number(args.n));
    if (!Number.isFinite(n) || n < 2) throw new ToolError('Provide n >= 2 or a labels array with at least 2 items.');
    if (n > 200_000) throw new ToolError('n is too large (max 200000).');
    const seed = Number.isFinite(Number(args.seed)) ? Math.floor(Number(args.seed)) : 42;
    const rng = mulberry32(seed);
    const all = Array.from({ length: n }, (_, i) => i);

    if (args.k_folds !== undefined && args.k_folds !== null) {
      const k = Math.floor(Number(args.k_folds));
      if (!Number.isFinite(k) || k < 2 || k > n) throw new ToolError('k_folds must be an integer between 2 and n.');
      const folds: number[][] = Array.from({ length: k }, () => []);
      if (labels) {
        const groups = new Map<string, number[]>();
        labels.forEach((l, i) => {
          const g = groups.get(String(l)) ?? [];
          g.push(i);
          groups.set(String(l), g);
        });
        let offset = 0;
        for (const g of groups.values()) {
          const sh = shuffle(g, rng);
          sh.forEach((idx, j) => folds[(offset + j) % k].push(idx));
          offset = (offset + sh.length) % k;
        }
      } else {
        shuffle(all, rng).forEach((idx, j) => folds[j % k].push(idx));
      }
      folds.forEach((f) => f.sort((a, b) => a - b));
      const lines = [`${k}-fold assignment (seed ${seed}${labels ? ', stratified by label' : ''}, n = ${n}):`];
      folds.forEach((f, j) => lines.push(`  fold ${j}: ${f.length} items ${fmtIndexList(f)}`));
      lines.push('', `For fold j: validation = fold j, training = all indices not in fold j.`);
      return { content: lines.join('\n'), display: `ml_split · ${k}-fold · seed ${seed}`, ok: true };
    }

    const test = Math.max(0, Math.min(1, Number.isFinite(Number(args.test)) ? Number(args.test) : 0.2));
    const val = Math.max(0, Math.min(1 - test, Number.isFinite(Number(args.val)) ? Number(args.val) : 0));
    const nTest = Math.max(test > 0 ? 1 : 0, Math.round(n * test));
    const nVal = Math.max(val > 0 ? 1 : 0, Math.round(n * val));
    const train: number[] = [];
    const valIdx: number[] = [];
    const testIdx: number[] = [];

    if (labels) {
      const groups = new Map<string, number[]>();
      labels.forEach((l, i) => {
        const g = groups.get(String(l)) ?? [];
        g.push(i);
        groups.set(String(l), g);
      });
      for (const g of [...groups.values()].sort((a, b) => b.length - a.length)) {
        const sh = shuffle(g, rng);
        const t = Math.max(1, Math.min(sh.length, Math.round((sh.length * test) / Math.max(1e-9, test + val) * (test + val > 0 ? 1 : 0)) || 0));
        // Simpler proportional allocation: test share, then val share of the rest.
        const gt = test + val > 0 ? Math.max(1, Math.min(sh.length - (val > 0 ? 1 : 0), Math.round(sh.length * test))) : 0;
        const gv = val > 0 ? Math.max(1, Math.min(sh.length - gt, Math.round(sh.length * val))) : 0;
        void t;
        let p = 0;
        for (let j = 0; j < gt && p < sh.length; j++) testIdx.push(sh[p++]);
        for (let j = 0; j < gv && p < sh.length; j++) valIdx.push(sh[p++]);
        while (p < sh.length) train.push(sh[p++]);
      }
    } else {
      const sh = shuffle(all, rng);
      testIdx.push(...sh.slice(0, nTest));
      valIdx.push(...sh.slice(nTest, nTest + nVal));
      train.push(...sh.slice(nTest + nVal));
    }
    train.sort((a, b) => a - b);
    valIdx.sort((a, b) => a - b);
    testIdx.sort((a, b) => a - b);
    const lines = [
      `Split of ${n} items (seed ${seed}${labels ? ', stratified by label' : ''}; test=${test}, val=${val}):`,
      `  train (${train.length}): ${fmtIndexList(train)}`,
      `  val   (${valIdx.length}): ${fmtIndexList(valIdx)}`,
    ];
    if (test > 0) lines.push(`  test  (${testIdx.length}): ${fmtIndexList(testIdx)}`);
    if (labels) {
      const dist = (idx: number[]): string => {
        const m = new Map<string, number>();
        for (const i of idx) m.set(String(labels[i]), (m.get(String(labels[i])) ?? 0) + 1);
        return [...m.entries()].sort().map(([k, v]) => `${k}:${v}`).join(' ');
      };
      lines.push('', `Label distribution — train: ${dist(train)}${valIdx.length ? ` · val: ${dist(valIdx)}` : ''}${testIdx.length ? ` · test: ${dist(testIdx)}` : ''}`);
    }
    return { content: lines.join('\n'), display: `ml_split · ${train.length}/${valIdx.length}/${testIdx.length} train/val/test · seed ${seed}`, ok: true };
  },
};

// ===========================================================================
// ml_guide
// ===========================================================================

const ML: Record<string, { title: string; body: string }> = {
  overview: {
    title: 'ML engineering: the short version',
    body: `1. Frame the decision, not the model: what action changes if the prediction is better, what error costs more (false positive vs false negative), what data is available at prediction time. Define a numeric success metric and a baseline (majority class / simple heuristic) before modelling.
2. Split before you look: hold out a test set (never touched during model selection), validation set / cross-validation for tuning. Group by entity (patient, user, document) and split by time for temporal data to avoid leakage.
3. Start simple: logistic/linear regression or gradient-boosted trees (XGBoost/LightGBM/CatBoost) on clean tabular features. Deep learning when the data is unstructured (images, text, audio) or scale demands it; use pretrained/foundation models instead of training from scratch.
4. Measure the right thing: accuracy is misleading under imbalance → precision/recall/F1, PR-AUC vs ROC-AUC, confusion matrix, calibration, expected cost; regression → MAE/RMSE/R² plus residual analysis. Report confidence intervals or multiple seeds.
5. Iterate on errors and data quality: inspect misclassified examples, fix labels, add features, check leakage; keep an experiment log (config, data version, seed, metrics).
6. Deploy with guardrails: versioned data + model + code, training/serving feature parity, monitoring for drift and quality, human review for high-stakes decisions, documented limitations and intended use.`,
  },
  leakage: {
    title: 'Data leakage and evaluation pitfalls',
    body: `Leakage = information in training that will not be available at prediction time, or that encodes the answer: target leakage features (e.g. "collection_status" predicting default), using future data (temporal leakage), fitting scalers/imputers/feature selection/encoders on the full dataset before splitting (fit on train only, inside each CV fold), duplicate/near-duplicate rows across splits, group leakage (same patient/user in train and test), target encoding without out-of-fold computation, leakage through IDs or timestamps.
Other pitfalls: optimising on the test set (peeking), repeated tuning on the same validation set (use nested CV or a fresh holdout), accuracy under class imbalance, data drift between development and deployment, survivorship bias, label noise, comparing models trained on different data snapshots, cherry-picked seeds. Always: audit features for availability at prediction time, build a data pipeline that computes transforms inside CV folds, check overlap between splits (exact + fuzzy duplicate detection), keep an untouched final test set, and do a "leakage review" of the top features/importances (suspiciously perfect features are usually leakage).`,
  },
  evaluation: {
    title: 'Metrics, thresholding and calibration',
    body: `Classification: confusion matrix first, then precision (TP/(TP+FP)), recall/sensitivity (TP/(TP+FN)), specificity, F1, balanced accuracy; macro average (equal weight per class) vs weighted vs micro. ROC-AUC measures ranking across thresholds (optimistic under heavy imbalance); PR-AUC / average precision is more informative for rare positives. Choose the operating threshold from the business cost (cost matrix, capacity limits), not the default 0.5; report the confusion matrix at the chosen threshold.
Multiclass: per-class metrics + macro/micro/weighted; top-k accuracy; confusion matrix. Calibration: predicted probabilities should match observed frequencies — reliability diagram, Brier score, ECE; fix with Platt scaling / isotonic regression (fit on a calibration split). Log loss penalises confident wrong probabilities.
Regression: MAE (robust, same units), RMSE (penalises large errors), R² (variance explained, can be negative), MAPE (careful with near-zero targets), bias, quantile loss for interval forecasts. Also report error distributions and worst-error cases.
Uncertainty: bootstrap confidence intervals, multiple seeds, statistical tests (McNemar for paired classifiers, bootstrap for deltas); always report the test-set size and variance, not just a single number.`,
  },
  imbalance: {
    title: 'Class imbalance and rare events',
    body: `Imbalanced data (fraud, disease, churn): accuracy is useless. Report precision/recall/PR-AUC and the decision threshold.
Options: choose the right metric + threshold; class weights (class_weight='balanced', scale_pos_weight in XGBoost); oversampling the minority (random oversampling, SMOTE — only on the training folds, validation stays original distribution); undersampling the majority; collect more minority data or better labels; cost-sensitive learning; anomaly detection approach when positives are extremely rare and labels noisy.
Focal loss for neural nets; ensemble with balanced bags. Always evaluate on the original (un-resampled, natural-prevalence) validation/test distribution — resampled validation distorts precision/recall. Prefer ranking quality (PR-AUC) for triage use cases; set thresholds to meet a required recall (e.g. screen at 95% recall) and accept the resulting review volume.`,
  },
  cv: {
    title: 'Cross-validation and model selection',
    body: `K-fold CV (k=5 or 10): estimate generalisation, then refit on all training data. Stratified KFold for classification (keeps class ratios per fold); GroupKFold / StratifiedGroupKFold when rows share entities; TimeSeriesSplit (expanding or sliding window, always train on the past, validate on the future) for temporal data; repeated CV or multiple seeds for small datasets / variance estimates; nested CV when tuning hyperparameters (inner loop tunes, outer loop estimates unbiased score).
Pipelines: put preprocessing (imputation, scaling, encoding, feature selection) inside a Pipeline so it is fitted within each fold. Keep a validation set for early stopping (neural nets, boosting rounds) and model/threshold selection.
Leakage-safe preprocessing: impute medians from the training fold; fit encoders on train fold; target encoding out-of-fold. Hyperparameter search with a recorded search space and budget (random/grid/Bayesian — Optuna). Log everything (config, seed, git hash, data version, metric per fold) and compare models by mean ± std on the same folds, not by single-split luck.`,
  },
  features: {
    title: 'Feature engineering and tabular models',
    body: `Tabular data: gradient-boosted trees (XGBoost, LightGBM, CatBoost) are the default strong baseline — handle categoricals natively (CatBoost, LightGBM categorical), tune learning rate (~0.03–0.1) with early stopping, tree depth/num_leaves, min_child_samples, subsample/colsample, L1/L2. Linear models need scaling and one-hot/target encoding (regularisation: Ridge/Lasso/ElasticNet; logistic regression for classification); neural nets need more data and tuning; k-NN and naive Bayes rarely win.
Feature ideas: ratios, differences, aggregates per entity/window (counts, sums, means, recency — careful with leakage), time since/until events, frequency encodings, missing-value indicators (missingness is a signal), text embeddings/TF-IDF, date-part features, interaction terms for linear models. Feature selection: drop constants, near-zero variance, highly correlated/duplicated, leakage suspects; use permutation importance / SHAP on validation for interpretation (gain importance is biased).
Data quality: consistent units/types, deduplicate, fix label errors, handle outliers deliberately (winsorize/clip for linear models; trees are robust), monitor train/serving skew.`,
  },
  deeplearning: {
    title: 'Deep learning & LLM-era practices',
    body: `Deep learning: start from pretrained models (Hugging Face transformers, timm vision, sentence-transformers) and fine-tune with a small learning rate rather than training from scratch; use LoRA/QLoRA for LLM fine-tuning. Regularisation: dropout, weight decay, early stopping on validation, data augmentation (images/text), batch norm/layer norm, gradient clipping. Tuning priorities: learning rate schedule (cosine/warmup), batch size, capacity, data quality and quantity, label noise. Track experiments (seed, config, metrics), use mixed precision and gradient accumulation for memory.
LLM applications: prefer prompting + retrieval (RAG: chunk documents, embed with a good embedding model — e.g. BGE/E5/OpenAI/embeddings — store in a vector index, retrieve top-k, rerank with a cross-encoder, then generate with citations) over fine-tuning first. Evaluate with a task-specific eval set (exact match, F1, LLM-as-judge with a rubric and human spot checks, regression tests), measure latency/cost/tokens. Guard against prompt injection (treat retrieved/tool content as untrusted), hallucination (cite sources, refuse when evidence is missing), and PII leakage. Structured outputs via JSON schema/function calling; cheap model routing; cache repeated calls.`,
  },
  mlops: {
    title: 'MLOps, deployment and monitoring',
    body: `Reproducibility: version data (DVC/LakeFS/warehouse snapshots), features (feature store or shared transformation code), code (git), environment (lockfiles/containers), config and seeds; model registry with metadata (metrics, data hash, owner, intended use). CI: unit tests for pipelines/features, data validation (schema/expectations), model tests (metric thresholds on a fixed eval set), packaging; CD: staged rollout (shadow → canary → full), rollback plan.
Serving: batch scoring vs real-time API (latency budget, batching, autoscaling, concurrency); ensure training/serving feature parity (same code path or feature store); validate inputs; log predictions + model version for audit. Monitoring: input drift (PSI/KS, distribution of top features), prediction drift, performance where labels arrive (delayed labels → proxy metrics), data quality checks, latency/error rates, alerts, retraining triggers with human approval. Governance: model cards/documentation, bias/fairness checks, privacy (PII minimisation, access controls), human-in-the-loop for consequential decisions.`,
  },
};

const ML_ALIASES: Record<string, string> = {
  metrics: 'evaluation', metric: 'evaluation', roc: 'evaluation', auc: 'evaluation', confusion: 'evaluation', calibration: 'evaluation', accuracy: 'evaluation', regression: 'evaluation',
  leak: 'leakage', leakage: 'leakage', pitfalls: 'leakage', bias: 'leakage',
  imbalanced: 'imbalance', rare: 'imbalance', smote: 'imbalance', classweight: 'imbalance',
  crossvalidation: 'cv', kfold: 'cv', validation: 'cv', tuning: 'cv', hyperparameters: 'cv',
  feature: 'features', tabular: 'features', xgboost: 'features', trees: 'features', boosting: 'features',
  deep: 'deeplearning', llm: 'deeplearning', rag: 'deeplearning', transformers: 'deeplearning', neural: 'deeplearning', fine: 'deeplearning', prompting: 'deeplearning',
  deployment: 'mlops', monitoring: 'mlops', drift: 'mlops', registry: 'mlops', serving: 'mlops', production: 'mlops',
  framing: 'overview', problem: 'overview', workflow: 'overview',
};

interface MLGuideArgs {
  topic?: string;
  query?: string;
}

export const mlGuideTool: ToolDef<MLGuideArgs> = {
  name: 'ml_guide',
  description:
    'Curated machine-learning engineering reference. Pass "topic" — overview, leakage, evaluation (metrics, thresholding, calibration), imbalance, cv (cross-validation, nested CV), features (feature engineering, tabular models), deeplearning (fine-tuning, LLM/RAG/eval practices), mlops (reproducibility, deployment, monitoring) — or "query" to search all topics. Local, no network.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic: overview, leakage, evaluation, imbalance, cv, features, deeplearning, mlops.' },
      query: { type: 'string', description: 'Keywords to search across all ML topics.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 40),
  async execute(args) {
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(ML);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || ML[k].title.toLowerCase().includes(n));
      if (!key) key = ML_ALIASES[n];
      if (key && ML[key]) return { content: `${ML[key].title} [topic: ${key}]\n\n${ML[key].body}`, display: `ml_guide · ${key}`, ok: true };
      if (!(typeof args.query === 'string' && args.query.trim())) return { content: `Unknown topic "${args.topic}". Available: ${keys.join(', ')}.`, display: 'ml_guide · unknown topic', ok: false };
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(ML)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 10).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No ML topics match "${args.query}". Topics: ${Object.keys(ML).join(', ')}.`, display: 'ml_guide · 0 matches', ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `ML reference matches for "${args.query}":\n\n${body}`, display: `ml_guide · "${args.query.slice(0, 40)}"`, ok: true };
    }
    return { content: `${ML.overview.title}\n\n${ML.overview.body}`, display: 'ml_guide · overview', ok: true };
  },
};
