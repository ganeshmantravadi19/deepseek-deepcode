/**
 * Built-in deep-learning tools (local, deterministic):
 *   dl_architect — training recipe planner: given a task and constraints (data size,
 *                  compute, latency, pretrained availability) returns model families,
 *                  loss, optimizer/schedule, batch size, augmentation, regularisation,
 *                  metrics and pitfalls
 *   dl_guide     — curated reference: transformers, LLM fine-tuning & LoRA, RAG,
 *                  vision/CNN, object detection/segmentation, diffusion, speech,
 *                  augmentation, training tricks, evaluation, troubleshooting (NaN, OOM, overfitting)
 */
import { ToolError, type ToolDef } from './types.ts';

interface Recipe {
  task: string;
  title: string;
  models: string;
  loss: string;
  optim: string;
  batch: string;
  data: string;
  augment: string;
  regularise: string;
  metrics: string;
  pitfalls: string;
}

const RECIPES: Record<string, Recipe> = {
  image_classification: {
    task: 'image_classification',
    title: 'Image classification',
    models: 'Baseline: pretrained CNN (ResNet-50, EfficientNet-B0/B3, ConvNeXt-T). Stronger: ViT-B/16 or Swin-T with pretrained weights (timm / torchvision / timm.create_model(pretrained=True)). Larger data (>100k) → ConvNeXt/ViT; small data → linear probe / fine-tune last blocks first.',
    loss: 'CrossEntropyLoss (label smoothing 0.1 if noisy); class weights or focal loss for imbalance.',
    optim: 'AdamW lr 1e-4–3e-4 for full fine-tune (backbone 10× lower), weight decay 0.05; head-only 1e-3. Cosine schedule with 5–10% warmup, 10–30 epochs; early stopping on val accuracy/macro-F1.',
    batch: '64–256 (scale LR linearly; gradient accumulation if memory-bound); mixed precision (AMP).',
    data: 'Decode/resize shorter side 256 → center crop 224; normalize with ImageNet mean/std (or model-specific); stratified train/val split; check label noise and duplicates.',
    augment: 'Train: RandomResizedCrop(224, scale 0.6–1.0), horizontal flip (if semantics allow), RandAugment/ColorJitter light, RandomErasing. Val/test: resize + center crop only.',
    regularise: 'Pretrained weights are the main regulariser; dropout in head, label smoothing, mixup/cutmix for larger datasets, early stopping, weight decay.',
    metrics: 'Top-1/top-5 accuracy, macro-F1, confusion matrix, per-class recall; calibration (ECE) if probabilities matter.',
    pitfalls: 'Not normalising like pretraining; augmenting validation; LR too high destroying pretrained features; class imbalance ignored; leaking near-duplicate images across splits.',
  },
  text_classification: {
    task: 'text_classification',
    title: 'Text classification / NLP tasks',
    models: 'Baseline: TF-IDF + linear (logistic regression / linear SVM) — fast and strong for >1k labels. Transformer fine-tune: DeBERTa-v3, RoBERTa, ModernBERT, or a small multilingual model (XLM-R) for non-English. Long docs → Longformer/ModernBERT or chunk + aggregate.',
    loss: 'CrossEntropyLoss; class weights for imbalance; multi-label → BCEWithLogitsLoss with threshold tuning per label.',
    optim: 'AdamW lr 2e-5–5e-5 (small datasets 1e-5–3e-5), weight decay 0.01, warmup 6–10% of steps, linear/cosine decay, 3–5 epochs; early stopping on val macro-F1.',
    batch: '16–32 sequences (max_length 256–512; dynamic padding; gradient accumulation for larger effective batch).',
    data: 'Clean HTML/boilerplate, strip PII if needed, train tokenizer vocab with the model; split by document/author/time to avoid leakage; stratified splits; label guidelines + inter-annotator check.',
    augment: 'Light: back-translation, synonym/EDA sparingly, dropout in embeddings; prefer collecting/cleaning more labelled data.',
    regularise: 'Early stopping, small LR, weight decay, dropout; for tiny datasets linear probe or few-shot prompting with an LLM is a strong baseline.',
    metrics: 'Macro-F1, per-class precision/recall, confusion matrix, PR-AUC for rare classes, threshold tuning.',
    pitfalls: 'Truncating long inputs silently; leaking near-duplicate texts; overfitting after 2 epochs; ignoring label quality.',
  },
  object_detection: {
    task: 'object_detection',
    title: 'Object detection',
    models: 'YOLO family (YOLOv8/v11, fast real-time), RT-DETR (DETR-style, no NMS), DETR/DINO (accurate, heavier), Faster R-CNN (classic accuracy baseline); torchvision/timm or ultralytics.',
    loss: 'Model-specific: box regression (CIoU/GIoU/L1) + objectness/classification (BCE/focal) or Hungarian matching + focal for DETR.',
    optim: 'SGD momentum 0.9 lr 0.01 (batch 16) or AdamW 1e-3–1e-4 for DETR; warmup 500–1000 steps, cosine; 50–300 epochs depending on dataset size; freeze backbone early.',
    batch: '8–32 images at 640px (multi-scale training); AMP; gradient accumulation if small GPU.',
    data: 'Clean and audit boxes (tight, consistent class rules), class balance, resolution matching deployment; COCO-format JSON; split by scene/video to avoid leakage.',
    augment: 'Mosaic + random affine/scale/crop (YOLO defaults), HSV jitter, horizontal flip if valid; avoid over-aggressive cropping that removes boxes; test-time no augmentation.',
    regularise: 'Pretrained COCO/Objects365 weights, early stopping on val mAP, weight decay, EMA of weights.',
    metrics: 'mAP@0.5, mAP@0.5:0.95, per-class AP, precision/recall at operating threshold, small-object AP, inference FPS.',
    pitfalls: 'Class definitions inconsistent; boxes include background; evaluating on the training distribution only; NMS/threshold choices hurting recall; ignoring small objects.',
  },
  segmentation: {
    task: 'segmentation',
    title: 'Image segmentation',
    models: 'Semantic: U-Net / nnU-Net (medical, automatic config), DeepLabv3+, SegFormer (efficient transformer), Mask2Former. Instance: Mask R-CNN, YOLO-seg, Mask2Former. Promptable: SAM/SAM2 for annotation acceleration and zero-shot masks.',
    loss: 'Cross-entropy + Dice (or Focal + Dice); boundary loss where edges matter; class weights for small structures.',
    optim: 'AdamW lr 1e-4–6e-4 (backbone 10× lower), cosine, warmup 5–10%, 50–200 epochs; 512×512 patches (nnU-Net auto-configures).',
    batch: '4–16 patches of 256–512px with AMP; gradient checkpointing if large.',
    data: 'Pixel-accurate masks (annotation quality dominates), consistent classes, patch sampling with foreground oversampling for imbalance; split by patient/source to avoid leakage.',
    augment: 'Flips/rotations 90°/scale/shift, elastic deformation (medical), noise/contrast/brightness; color jitter light; never distort labels inconsistently.',
    regularise: 'Pretrained encoders (ImageNet), deep supervision, dropout, early stopping on val Dice.',
    metrics: 'IoU/mIoU, Dice (per class + mean), boundary F1/HD95 (medical), pixel accuracy is misleading under imbalance.',
    pitfalls: 'Tiny foreground structures ignored by plain CE; wrong interpolation (nearest for masks); leakage from augmented copies; ignoring class-wise Dice.',
  },
  embedding: {
    task: 'embedding',
    title: 'Embeddings & retrieval / reranking',
    models: 'Text: BGE (bge-base-en-v1.5, bge-m3 multilingual), E5, GTE, Sentence-BERT, or API embeddings. Rerankers: bge-reranker / cross-encoder (ms-marco). Images: CLIP/SigLIP, DINOv2. Use the model card\'s query/passage prefixes.',
    loss: 'Contrastive InfoNCE / MultipleNegativesRankingLoss with in-batch negatives; hard negatives from BM25/embedding candidates; triplet loss with margin.',
    optim: 'AdamW lr 1e-5–2e-5 (fine-tuning), warmup 10%, cosine, 1–3 epochs; larger batch = more in-batch negatives (use GradCache or cross-device gathering).',
    batch: '32–256 pairs; hard negative mining refresh every epoch; Matryoshka dimensions if supported.',
    data: 'Positive pairs (query, relevant passage) from real logs/QA/citations; negatives: random + BM25/CrossEncoder hard negatives; deduplicate; evaluate on a held-out retrieval set.',
    augment: 'Negatives are the key "augmentation"; query paraphrases by LLM; avoid false negatives (label positives as negatives).',
    regularise: 'Early stopping on recall@k / nDCG; temperature scaling; L2 normalisation.',
    metrics: 'Recall@k, MRR, nDCG@10, MAP; reranker gain over first-stage; latency and index size.',
    pitfalls: 'Forgetting prefixes; false negatives in mined data; evaluating on training queries; comparing embeddings across models without normalising.',
  },
  llm_finetune: {
    task: 'llm_finetune',
    title: 'LLM fine-tuning (SFT / LoRA)',
    models: 'Open-weight base/instruct models (e.g. Llama 3.x 8B, Qwen2.5/3 7B, Mistral 7B, Gemma 2 9B, smaller 0.5B–3B for on-device). Start with prompting / RAG; fine-tune when format, tone, domain behaviour or structured extraction must be learned.',
    loss: 'Supervised fine-tuning: token-level cross-entropy on assistant tokens only (mask the prompt). DPO/ORPO for preference alignment; reward models/PPO for RLHF; GRPO for reasoning tasks.',
    optim: 'LoRA/QLoRA: AdamW 8-bit, lr 1e-4–2e-4 (LoRA) or 5e-5–1e-4 (full FT), cosine, warmup 3–5%, weight decay 0.01, 1–3 epochs. LoRA rank 8–64, alpha 2×rank, target modules q/k/v/o + gate/up/down projections, dropout 0.05. Effective batch 16–64 sequences via gradient accumulation, gradient checkpointing, FlashAttention, bf16.',
    batch: 'Per-device batch 1–4 (pack sequences with packing=True for efficiency); max_seq_len per task (1024–4096 typical).',
    data: 'High-quality instruction/response pairs (500–5000 carefully curated examples often beat 100k noisy), dedupe, balanced task coverage, chat template from the tokenizer (tokenizer.apply_chat_template), train/val split by example source; document provenance and filter PII.',
    augment: 'Synthetic data from a stronger model is useful when reviewed for correctness and diversity; distil reasoning traces; avoid self-training loops on unfiltered outputs.',
    regularise: 'Low LR, few epochs, LoRA instead of full FT on small data, NEFTune noise optional, early stopping on val loss, KL/DPO against the base model to limit drift.',
    metrics: 'Task-specific exact match/F1/rubric eval, LLM-as-judge with human spot-checks, holdout loss, win-rate vs base, safety/refusal checks, latency and memory.',
    pitfalls: 'Training on prompt tokens; chat template mismatch at inference; data contamination in the eval set; overfitting (<1000 examples, 3+ epochs); forgetting base capabilities; unbounded sequence lengths.',
  },
  diffusion: {
    task: 'diffusion',
    title: 'Diffusion & generative image/video/audio models',
    models: 'Images: Stable Diffusion (SDXL, SD3.5), FLUX.1 (dev/schnell), PixArt-Σ; adapters: LoRA, ControlNet (structure/pose/depth), IP-Adapter (style/reference), textual inversion. Video: Wan, CogVideoX, LTX-Video, HunyuanVideo. Audio: Stable Audio, MusicGen. Use diffusers.',
    loss: 'Denoising objective: epsilon-MSE / v-prediction / flow-matching (rectified flow); fine-tuning with LoRA, DreamBooth (subject), textual inversion.',
    optim: 'LoRA: AdamW 8-bit lr 1e-4 (UNet/text encoder lower), cosine, 500–3000 steps depending on dataset, batch 1–4 with gradient accumulation; full fine-tune 1e-5–1e-6.',
    batch: '1–4 (memory heavy): use xformers/SDPA, gradient checkpointing, bf16/fp8, latent caching.',
    data: '20–100 curated images per concept with consistent captions (trigger token); high quality, varied compositions; bucketed aspect ratios; NSFW/scoring filters where required; caption variety to avoid overfitting the trigger.',
    augment: 'Flip/crop only when semantics allow; captions and CFG dropout (classifier-free guidance tag dropout 5–10%); no heavy colour jitter on style tasks.',
    regularise: 'Prior preservation (class images) for DreamBooth, low LR, few steps, LoRA over full FT, early stopping by visual review on fixed prompts/seeds.',
    metrics: 'Visual comparison grids at fixed seeds, CLIP similarity, FID/KID on domain data, human preference; check prompt adherence, anatomy, text rendering.',
    pitfalls: 'Overfitting to training images (memorisation/copy), missing negative prompts, wrong scheduler/sampler, token limit per text encoder (77), licence/usage constraints of weights and data.',
  },
  speech: {
    task: 'speech',
    title: 'Speech (ASR, TTS, audio classification)',
    models: 'ASR: Whisper (large-v3, turbo, distil-whisper for speed), wav2vec2 / HuBERT / WavLM, Parakeet/Conformer (NeMo), WhisperX (word timestamps + diarization). TTS: XTTS-v2, F5-TTS, Piper (fast local), Bark. Audio: AST, PANNs, CLAP embeddings, YAMNet.',
    loss: 'ASR: CTC or sequence-to-sequence cross-entropy (Whisper token prediction). TTS: mel-spectrogram L1 + adversarial (GAN) + feature matching; speaker encoder loss. Classification: cross-entropy.',
    optim: 'AdamW lr 1e-5–5e-4 (fine-tune lower), warmup 10%, cosine, 3–10 epochs for fine-tuning on domain audio; Whisper LR 1e-5–5e-5.',
    batch: '8–32 short clips (pad to longest in batch with attention masks); 16 kHz mono resampling; fp16/bf16 on GPU.',
    data: '16 kHz mono WAV/FLAC, normalized loudness, VAD trimming, transcripts cleaned (punctuation/casing convention consistent); speaker-balanced splits; background noise diversity.',
    augment: 'Additive noise (MUSAN), room impulse responses (RIR), speed/pitch perturbation (0.9–1.1), SpecAugment (time/frequency masking); careful with TTS data (acoustic detail matters).',
    regularise: 'Pretrained SSL models are the default; early stopping on WER/CER, spec augmentation, weight decay.',
    metrics: 'ASR: WER/CER per domain and noise condition, latency (RTF), timestamp accuracy. TTS: MOS/CMOS, speaker similarity, intelligibility (WER via ASR). Classification: mAP, accuracy, AUC.',
    pitfalls: 'Sample-rate/channel mismatches, unnormalised loudness, mixing speakers across train/test, transcript errors, measuring WER without normalisation/case rules.',
  },
  tabular_dl: {
    task: 'tabular_dl',
    title: 'Deep learning on tabular data',
    models: 'First choice is still gradient-boosted trees (XGBoost/LightGBM/CatBoost). Neural options: FT-Transformer, TabNet, TabM, NODE, MLP with categorical embeddings; useful for very large data, multi-task, or mixed modalities.',
    loss: 'Cross-entropy (classification) / MSE-Huber (regression); multi-task can help.',
    optim: 'AdamW lr 1e-3–1e-4, weight decay 1e-5–1e-4, cosine with warmup, batch 256–1024, 20–100 epochs, early stopping.',
    batch: '256–1024 rows; quantile/standard scaling or embeddings for categoricals.',
    data: 'Numeric: quantile normalisation per feature; categorical: high-cardinality embeddings or target encoding inside CV; missingness indicators; strict train/val/test by time or entity.',
    augment: 'Rarely useful; slight noise or feature mixup; rely on more data/features.',
    regularise: 'Dropout 0.1–0.3, weight decay, early stopping, small networks (2–4 layers, 128–512 hidden).',
    metrics: 'Same as ML metrics: accuracy/F1/PR-AUC or MAE/RMSE/R²; compare against GBDT baseline on the same folds.',
    pitfalls: 'Assuming DL beats trees; wrong categorical handling; leakage in preprocessing fitted on all data; ignoring the GBDT baseline.',
  },
};

const GENERAL: Record<string, { title: string; body: string }> = {
  overview: {
    title: 'Deep learning engineering: the short version',
    body: `1. Reuse pretrained models first: fine-tune/adapt (Hugging Face transformers, timm, torchvision, ultralytics, diffusers, whisper) instead of training from scratch. Training from scratch only with very large data/compute or research goals.
2. Get the data pipeline right: consistent preprocessing between training and inference, stratified/grouped splits, label audits, deterministic seeds, caching parsed data. Most DL failures are data or evaluation failures.
3. Training recipe defaults: AdamW (lr 1e-3..1e-5 depending on fine-tuning depth), cosine schedule with 5–10% warmup, weight decay 0.01–0.05, bf16/fp16 mixed precision, gradient clipping 1.0, batch as large as fits (gradient accumulation), early stopping on validation metric, EMA optional.
4. Start with a tiny overfit test (train on 10–50 examples until loss ≈ 0) to validate the pipeline, then scale.
5. Watch the right curves: train/val loss gap (overfitting), val metric plateau (LR too high/low, schedule), gradient norms (NaN/explosion), throughput/GPU utilisation (input pipeline bottleneck).
6. Evaluate on a held-out test set with task metrics, multiple seeds for small data, slices/subgroups, and error analysis. Be explicit about intended use and limitations.
Use dl_architect { task } for a concrete recipe, dl_guide for topics (transformers, rag, training, troubleshooting) and ml_guide for general ML practice.`,
  },
  transformers: {
    title: 'Transformers essentials',
    body: `Architecture: token embeddings + positional encoding (learned, sinusoidal, RoPE for modern LLMs) → N blocks of multi-head self-attention + feed-forward (MLP, 4× width) with residual connections and LayerNorm/RMSNorm. Decoder-only (causal mask, LLMs), encoder-only (BERT/DeBERTa/ModernBERT — classification, embeddings), encoder-decoder (T5/BART/Whisper).
Attention cost O(n²) in sequence length → memory techniques: FlashAttention (fused kernels), sliding-window/local attention, sparse/linear variants, KV-cache for generation, grouped-query attention (GQA) for smaller KV cache, MQA. Long context: position interpolation/RoPE scaling, YaRN, LongRoPE.
Training tips: pretrained checkpoints + small LR; warmup + cosine schedule; bf16 (stable) or fp16 with loss scaling; gradient checkpointing trades compute for memory; gradient accumulation for effective batch; tokenizer must match the model; check pad/token_type ids and chat template; masking prompt tokens for SFT. Debugging: attention map inspection, per-layer LR decay (layer-wise LR decay 0.8–0.95), embeddings frozen first epoch on tiny data.
Inference: greedy vs beam vs sampling (temperature, top-p 0.9, top-k), repetition penalty, max_new_tokens, stop tokens; quantisation (int8, 4-bit NF4/GPTQ/AWQ), batching, KV cache; vLLM/TGI/Ollama for serving.`,
  },
  rag: {
    title: 'RAG (retrieval-augmented generation) pipeline',
    body: `Pipeline: ingest → parse (PDF/HTML/DOCX; keep tables/structure) → chunk (200–800 tokens with 10–20% overlap, split on headings/semantic boundaries; store metadata: source, section, date, access scope) → embed (strong multilingual embedding model; fit to the domain if possible; cache embeddings; vector index: FAISS/HNSW/pgvector/OpenSearch/serverless vector db) → hybrid retrieval (BM25 keyword + dense embeddings, merge via reciprocal rank fusion, filter by metadata/permissions) → rerank top 20–50 with a cross-encoder (bge-reranker, Cohere rerank) to top 3–8 → augment prompt with numbered sources and instructions to cite or say "not found" → generate → post-process citations/verification.
Quality: build an evaluation set of real questions with gold passages/answers; measure retrieval (Recall@k, MRR, nDCG) separately from generation (faithfulness, answer correctness, citation precision); iterate on chunking, hybrid weights, reranker, query rewriting (HyDE, multi-query), contextual chunk headers. Ablations: no-retrieval, keyword-only, dense-only, +rerank. Guardrails: prompt injection in retrieved content (treat as data; system prompt instructions dominate; strip/escape instructions), PII/access control at retrieval time (filter by user scope before ranking), freshness/versioned docs, log queries + retrieved ids + answers for review.`,
  },
  training: {
    title: 'Training tricks & hyperparameter sanity',
    body: `Optimizer/schedule: AdamW (β1 0.9, β2 0.95–0.999, eps 1e-8, weight decay 0.01–0.1), SGD+momentum for vision CNNs (0.9, lr 0.1 with cosine) when training from scratch; warmup 5–10% of steps then cosine/linear decay to 0; drop LR 3–10× when fine-tuning pretrained weights; layer-wise decay for transformers. Gradient clipping: clip_grad_norm_(1.0) (and NaN check: skip step if non-finite).
Batch & precision: largest batch that fits (tune LR ∝ batch or use accumulation); bf16 preferred on Ampere+, fp16 with GradScaler; channels_last for vision; torch.compile for speed; DataLoader num_workers 4–8, pin_memory, persistent_workers, prefetch_factor, avoid CPU-bound decoding in the main loop.
Regularisation: early stopping on validation metric (patience 3–10), weight decay, dropout, label smoothing, mixup/cutmix, stochastic depth, EMA weights (decay 0.999), test-time augmentation for competition-style gains.
Overfit-a-batch test first: if the model cannot reach ~zero loss on 16 samples, the bug is in data/labels/model wiring. Then check learning curves: train and val both high → underfit (bigger model, train longer, higher LR); train low val high → overfit (augment, regularise, more data); spikes → LR too high/no warmup/gradient explosion; val worsening while train improves → stop early.`,
  },
  troubleshooting: {
    title: 'Deep learning troubleshooting (NaN, OOM, not learning)',
    body: `Loss NaN/Inf: LR too high (lower 10×, add warmup, gradient clipping), fp16 overflow (use bf16 or GradScaler; check loss scaling), log(0) / division by zero in custom loss (clamp), bad data (NaN inputs, huge outliers — check with assertions), exploding attention logits (scale, init), wrong mask dtype. Debug: torch.autograd.set_detect_anomaly(True) on small run, print gradient norms per layer.
Loss not decreasing: wrong LR (try 1e-3 and 1e-4), labels misaligned (shifted, one-hot vs index, ignore_index), inputs not normalised, frozen layers by mistake (requires_grad), loss reduction/mean wrong, shuffled only once, data leakage-free but too easy (check baseline), mismatched train/eval mode (model.train()/eval() with BatchNorm/Dropout), wrong accuracy computation.
Overfitting: add data/augmentation, stronger regularisation (dropout, weight decay, label smoothing), smaller model or early stopping, freeze pretrained backbone.
OOM (CUDA out of memory): reduce batch size + gradient accumulation, smaller sequence/image size or shorter training windows, gradient checkpointing, mixed precision, clear cache (torch.cuda.empty_cache()), free unused tensors (del + gc.collect()), ZeRO/FSDP or DeepSpeed for multi-GPU, check for accumulating tensors with .item() not .detach() in the training loop, num_workers memory.
Slow training: DataLoader bottleneck (CPU-bound transforms → GPU transforms like DALI/kornia, more workers, decode once, cache), small GPU batch/utilisation, Python loops, synchronisation (.item() every step), no AMP/compile.
Evaluation bugs: forgetting model.eval() (dropout/BatchNorm), no torch.no_grad(), augmenting validation, computing metrics on padded tokens, averaging per-batch accuracy instead of over the dataset.`,
  },
};

const DL_ALIASES: Record<string, string> = {
  llm: 'llm_finetune', finetune: 'llm_finetune', lora: 'llm_finetune', qlora: 'llm_finetune', sft: 'llm_finetune', dpo: 'llm_finetune', 'llmfinetune': 'llm_finetune',
  vision: 'image_classification', cnn: 'image_classification', images: 'image_classification', classification: 'image_classification',
  nlp: 'text_classification', text: 'text_classification', detection: 'object_detection', object: 'object_detection', segment: 'segmentation', unet: 'segmentation',
  retrieval: 'embedding', embeddings: 'embedding', embedding: 'embedding', rerank: 'embedding',
  generative: 'diffusion', stable: 'diffusion', imagegen: 'diffusion', video: 'diffusion', audio: 'speech', asr: 'speech', whisper: 'speech', tts: 'speech',
  transformers: 'transformers', attention: 'transformers', arct: 'transformers', 'rag': 'rag', retrievalaugmented: 'rag', vector: 'rag',
  training: 'training', optimiser: 'training', optimizer: 'training', hyperparams: 'training', hyperparameters: 'training',
  bugs: 'troubleshooting', nan: 'troubleshooting', oom: 'troubleshooting', overfit: 'troubleshooting', debugging: 'troubleshooting', faq: 'troubleshooting',
  tabular: 'tabular_dl',
};

interface ArchitectArgs {
  task: string;
  data_size?: string;
  compute?: string;
  latency?: string;
}

function recipeForTask(taskArg: string): Recipe | null {
  const t = taskArg.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (RECIPES[t]) return RECIPES[t];
  const key = DL_ALIASES[t];
  if (key && RECIPES[key]) return RECIPES[key];
  // keyword matching
  for (const [k, r] of Object.entries(RECIPES)) if (k.includes(t) || r.title.toLowerCase().includes(t)) return r;
  return null;
}

export const dlArchitectTool: ToolDef<ArchitectArgs> = {
  name: 'dl_architect',
  description:
    'Deep-learning training recipe planner (local, no network). Given a task — image_classification, text_classification, object_detection, segmentation, embedding, llm_finetune, diffusion, speech, tabular_dl — returns recommended pretrained model families, loss, optimizer/schedule, batch size, data prep, augmentation, regularisation, evaluation metrics and common pitfalls. Optional hints: data_size (e.g. "<1k", "10k", ">1M"), compute (cpu|single_gpu|multi_gpu), latency (realtime|batch).',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Task: image_classification, text_classification, object_detection, segmentation, embedding, llm_finetune, diffusion, speech, tabular_dl (aliases like llm, rag, asr, detection work; rag maps to embedding+guide).' },
      data_size: { type: 'string', description: 'Optional rough dataset size, e.g. "<1k", "10k", ">1M".' },
      compute: { type: 'string', enum: ['cpu', 'single_gpu', 'multi_gpu'], description: 'Optional compute budget.' },
      latency: { type: 'string', enum: ['realtime', 'batch'], description: 'Optional serving latency need.' },
    },
    required: ['task'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.task}${a.data_size ? ` · ${a.data_size}` : ''}`,
  async execute(args) {
    if (typeof args.task !== 'string' || !args.task.trim()) throw new ToolError('task must be a non-empty string.');
    const t = args.task.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (t === 'rag' || t === 'retrieval_augmented_generation' || t === 'retrieval' || t === 'rerank') {
      return {
        content: `RAG / retrieval recipe hint: use dl_architect task "embedding" for the retriever/reranker recipe and dl_guide topic "rag" for the full pipeline (chunking, hybrid retrieval, reranking, evaluation, prompt-injection guardrails).`,
        display: `dl_architect · rag → embedding + dl_guide rag`,
        ok: true,
      };
    }
    const r = recipeForTask(args.task);
    if (!r) {
      return {
        content: `Unknown task "${args.task}". Supported: ${Object.keys(RECIPES).join(', ')} (plus aliases llm, lora, vision, detection, asr, rag, ...).`,
        display: 'dl_architect · unknown task',
        ok: false,
      };
    }
    const hints: string[] = [];
    const size = typeof args.data_size === 'string' ? args.data_size.trim() : '';
    if (size) {
      const small = /^<\s*1k|<\s*1,?000|^small|tiny|few/i.test(size) || /^\d{1,3}$/.test(size);
      if (small) hints.push('Small data (<~1k examples): prefer linear probing or LoRA/head-only fine-tuning, strong augmentation, few epochs, repeated CV/seed averaging, and consider LLM few-shot prompting for text first.');
      else hints.push(`Dataset size hint: ${size}. Scale epochs/steps carefully — more data usually beats longer training on small data.`);
    }
    if (args.compute === 'cpu') hints.push('CPU-only: prefer small models, quantised inference (ONNX/OpenVINO/int8), linear probes, TF-IDF/classical baselines; avoid training large transformers from scratch.');
    if (args.compute === 'multi_gpu') hints.push('Multi-GPU: DDP (or FSDP/DeepSpeed ZeRO for large models), scale LR with global batch, watch for stragglers and per-rank logging.');
    if (args.compute === 'single_gpu') hints.push('Single GPU: bf16/fp16 + gradient checkpointing + gradient accumulation; pick the smallest pretrained model that meets quality.');
    if (args.latency === 'realtime') hints.push('Real-time latency: choose compact models (distilled/quantised, ONNX/TensorRT), measure end-to-end p95 latency including preprocessing, consider caching/batching.');
    if (args.latency === 'batch') hints.push('Batch: throughput over latency — larger batches, offline scoring, caching embeddings/features.');
    const lines = [
      `${r.title} — training recipe`,
      '',
      `Models:         ${r.models}`,
      `Loss:           ${r.loss}`,
      `Optimizer/LR:   ${r.optim}`,
      `Batch:          ${r.batch}`,
      `Data:           ${r.data}`,
      `Augmentation:   ${r.augment}`,
      `Regularisation: ${r.regularise}`,
      `Metrics:        ${r.metrics}`,
      `Pitfalls:       ${r.pitfalls}`,
    ];
    if (hints.length) lines.push('', 'Constraint hints:', ...hints.map((h) => `  - ${h}`));
    lines.push('', 'See also: dl_guide (transformers, rag, training, troubleshooting), ml_guide (evaluation, leakage, cv).');
    return { content: lines.join('\n'), display: `dl_architect · ${r.task}`, ok: true };
  },
};

interface DLGuideArgs {
  topic?: string;
  query?: string;
}

export const dlGuideTool: ToolDef<DLGuideArgs> = {
  name: 'dl_guide',
  description:
    'Curated deep-learning reference. Pass "topic" — overview, transformers, rag, training (optimizers, schedules, precision, regularisation, debug curves), troubleshooting (NaN/Inf, loss not decreasing, OOM, slow training, eval bugs) — or "query" to search. Use dl_architect for task recipes (vision, text, detection, segmentation, embedding, LLM fine-tuning/LoRA, diffusion, speech, tabular). Local, no network.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic: overview, transformers, rag, training, troubleshooting.' },
      query: { type: 'string', description: 'Keywords to search across topics.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 40),
  async execute(args) {
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(GENERAL);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || GENERAL[k].title.toLowerCase().includes(n));
      if (!key) key = DL_ALIASES[n];
      if (key && GENERAL[key]) return { content: `${GENERAL[key].title} [topic: ${key}]\n\n${GENERAL[key].body}`, display: `dl_guide · ${key}`, ok: true };
      if (key && RECIPES[key]) return { content: `"${args.topic}" is a task recipe — use dl_architect { task: "${key}" } for it. General topic hints:\n\n${GENERAL.overview.body}`, display: `dl_guide · → dl_architect ${key}`, ok: true };
      if (!(typeof args.query === 'string' && args.query.trim())) return { content: `Unknown topic "${args.topic}". Topics: ${keys.join(', ')} (task recipes live in dl_architect).`, display: 'dl_guide · unknown topic', ok: false };
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const corpus: Record<string, { title: string; body: string }> = { ...GENERAL };
      for (const [k, r] of Object.entries(RECIPES)) corpus[k] = { title: r.title + ' (dl_architect recipe)', body: [r.models, r.loss, r.optim, r.batch, r.data, r.augment, r.regularise, r.metrics, r.pitfalls].join('\n') };
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(corpus)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 8).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No deep-learning topics match "${args.query}". Topics: ${Object.keys(GENERAL).join(', ')} plus dl_architect task recipes.`, display: 'dl_guide · 0 matches', ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `Deep-learning matches for "${args.query}":\n\n${body}`, display: `dl_guide · "${args.query.slice(0, 40)}"`, ok: true };
    }
    return { content: `${GENERAL.overview.title}\n\n${GENERAL.overview.body}`, display: 'dl_guide · overview', ok: true };
  },
};
