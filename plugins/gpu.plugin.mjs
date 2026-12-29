/**
 * deepcode bundled plugin: gpu
 *   gpu_status — detect local GPUs (NVIDIA nvidia-smi, AMD rocm-smi, or OS fallback) with memory/utilisation/temperature
 *   gpu_fit    — deterministic GPU memory budget estimate for training/serving a model (weights, gradients, optimizer states, activations)
 *   skill gpu-tuning — practical GPU training guidance (memory math, OOM fixes, throughput, multi-GPU)
 * Zero dependencies. Pure ESM for Node 22.18+.
 */
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';

function run(bin, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, cwd: homedir(), windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, code: err.code, error: err.code === 'ENOENT' ? 'not found' : String(err.message || err), stdout: String(stdout || ''), stderr: String(stderr || '') });
      else resolve({ ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function nvidiaSmi() {
  const q = await run('nvidia-smi', ['--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,power.draw,driver_version', '--format=csv,noheader,nounits']);
  if (!q.ok) return null;
  const rows = q.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (!rows.length) return null;
  const gpus = rows.map((line) => {
    const p = line.split(',').map((s) => s.trim());
    return { index: p[0], name: p[1], memTotal: p[2], memUsed: p[3], memFree: p[4], util: p[5], temp: p[6], power: p[7], driver: p[8] };
  });
  const smi = await run('nvidia-smi', []);
  const cuda = /CUDA Version:\s*([\d.]+)/.exec(smi.stdout || '')?.[1] || '';
  return { gpus, cuda };
}

async function otherGpus() {
  if (process.platform === 'win32') {
    const r = await run('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion | ConvertTo-Json -Compress"], 12000);
    if (r.ok && r.stdout.trim()) {
      try {
        const parsed = JSON.parse(r.stdout);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        return arr.map((g) => `${g.Name ?? 'GPU'}${g.AdapterRAM ? ` · ~${Math.round(Number(g.AdapterRAM) / 1024 ** 3)} GB reported` : ''}${g.DriverVersion ? ` · driver ${g.DriverVersion}` : ''}`);
      } catch {
        return [];
      }
    }
  }
  if (process.platform === 'linux') {
    const r = await run('lspci', []);
    if (r.ok) return r.stdout.split(/\r?\n/).filter((l) => /vga|3d|display/i.test(l)).map((l) => l.split(':').slice(2).join(':').trim());
  }
  if (process.platform === 'darwin') {
    const r = await run('system_profiler', ['SPDisplaysDataType'], 15000);
    if (r.ok) {
      const out = [];
      const re = /Chipset Model:\s*(.+)/g;
      let m;
      while ((m = re.exec(r.stdout)) !== null) out.push(m[1].trim());
      return out;
    }
  }
  return [];
}

const gpuStatusTool = {
  name: 'gpu_status',
  description:
    'Show the local GPUs. Tries NVIDIA (nvidia-smi: name, total/used/free memory, utilisation, temperature, power, driver and CUDA version), then AMD rocm-smi if present, then an OS-level listing (Windows Get-CimInstance Win32_VideoController, Linux lspci, macOS system_profiler). Reports clearly when no GPU tooling is found. Read-only, local.',
  parameters: {
    type: 'object',
    properties: {
      verbose: { type: 'boolean', description: 'Include raw nvidia-smi output.' },
    },
  },
  confirm: false,
  kind: 'read',
  summarize: () => 'local GPUs',
  async execute(args) {
    const nv = await nvidiaSmi();
    if (nv) {
      const lines = [`NVIDIA GPUs (${nv.gpus.length})${nv.cuda ? ` · CUDA ${nv.cuda}` : ''}`];
      for (const g of nv.gpus) {
        lines.push(`  GPU ${g.index}: ${g.name} · ${g.memUsed}/${g.memTotal} MiB used · ${g.util}% util · ${g.temp}°C · ${g.power} W · driver ${g.driver}`);
      }
      const totalFree = nv.gpus.reduce((a, g) => a + Number(g.memFree || 0), 0);
      lines.push(`  Free VRAM total: ${totalFree.toLocaleString('en-US')} MiB`);
      if (args.verbose) {
        const raw = await run('nvidia-smi', ['-q']);
        if (raw.ok) lines.push('', raw.stdout.slice(0, 3000));
      }
      return { content: lines.join('\n'), display: `gpu_status · ${nv.gpus.length} NVIDIA GPU${nv.gpus.length === 1 ? '' : 's'} · ${totalFree.toLocaleString('en-US')} MiB free`, ok: true };
    }
    const rocm = await run('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--showuse']);
    if (rocm.ok) return { content: `AMD GPUs (rocm-smi):\n${rocm.stdout.slice(0, 3000)}`, display: 'gpu_status · AMD GPU(s)', ok: true };
    const other = await otherGpus();
    if (other.length) {
      return {
        content: `No NVIDIA/AMD compute CLI found, but the OS reports display adapters:\n${other.map((l) => `  - ${l}`).join('\n')}\n\nFor NVIDIA CUDA details install/update the driver so nvidia-smi is on PATH; for AMD ROCm install rocm-smi.`,
        display: `gpu_status · ${other.length} adapter(s) (no compute CLI)`,
        ok: true,
      };
    }
    return { content: 'No GPU detected (nvidia-smi, rocm-smi and OS adapter queries all failed or returned nothing). On a CPU-only machine, plan small models or use a remote GPU.', display: 'gpu_status · no GPU found', ok: false };
  },
};

const PRECISION_BYTES = { fp32: 4, fp16: 2, bf16: 2, tf32: 4, fp8: 1, int8: 1, int4: 0.5 };

/** Rough transformer layer/hidden defaults when the caller does not give them, by model size (B params). */
function defaultDims(paramsB) {
  const table = [
    [30, 64, 8192], [13, 40, 5120], [6.5, 32, 4096], [3, 28, 3072], [1.3, 24, 2048], [0.6, 16, 1536], [0.25, 12, 768], [0, 6, 512],
  ];
  for (const [min, layers, hidden] of table) if (paramsB >= min) return { layers, hidden };
  return { layers: 6, hidden: 512 };
}

function gpuFit(args) {
  const P = Number(args.params_b);
  if (!Number.isFinite(P) || P <= 0) throw new Error('params_b must be a positive number (billions of parameters)');
  const prec = String(args.precision ?? 'bf16').toLowerCase();
  const bytes = PRECISION_BYTES[prec];
  if (!bytes) throw new Error(`Unknown precision "${args.precision}". Use fp32, fp16, bf16, fp8, int8, int4.`);
  const params = P * 1e9;
  const mode = String(args.mode ?? 'finetune').toLowerCase(); // inference | finetune | full
  const optimizer = String(args.optimizer ?? 'adamw').toLowerCase();
  const lora = args.lora === true || String(args.lora) === 'true' || mode === 'lora';
  const loraRank = Math.max(1, Number(args.lora_rank) || 16);
  const gb = args.gpu_memory_gb ? Number(args.gpu_memory_gb) : null;
  const overhead = 1.15; // CUDA context, fragmentation, allocator slack

  const lines = [];
  let weightsGB;
  if (lora) {
    // Frozen base weights in `bytes`, LoRA adapters trainable (~0.5-1% of params for rank 16 on attention projections)
    const adapterFrac = Math.min(0.05, (loraRank / 4096) * 0.35);
    weightsGB = (params * bytes) / 1024 ** 3;
    const adaptersGB = (params * adapterFrac * 4) / 1024 ** 3; // fp32 master + grads + adam states approx
    const optimGB = (params * adapterFrac * 16) / 1024 ** 3;
    lines.push(`LoRA fine-tune (rank ${loraRank})`);
    lines.push(`  base weights (${prec}): ${weightsGB.toFixed(1)} GB (frozen)`);
    lines.push(`  LoRA adapters (~${(adapterFrac * 100).toFixed(2)}% of params, fp32 master + grads + Adam states): ${(adaptersGB + optimGB).toFixed(2)} GB`);
    weightsGB = weightsGB + adaptersGB + optimGB;
  } else if (mode === 'inference') {
    weightsGB = (params * bytes) / 1024 ** 3;
    const kv = estimateKvCache(args, params);
    lines.push(`Inference (${prec})`);
    lines.push(`  weights: ${weightsGB.toFixed(1)} GB`);
    lines.push(`  KV cache${kv.assumed ? ' (rough estimate for a transformer)' : ''}: ${kv.gb.toFixed(2)} GB`);
    weightsGB += kv.gb;
  } else {
    // Full training or fine-tuning of all parameters
    const w = (params * bytes) / 1024 ** 3;
    const grads = (params * Math.min(bytes, 4)) / 1024 ** 3;
    let optimPerParam = 0;
    let optimLabel = 'none';
    if (optimizer.startsWith('adam')) {
      optimPerParam = args.optimizer_8bit ? 4 : 8; // 2 fp32 moments (or 8-bit approximations)
      optimLabel = args.optimizer_8bit ? 'Adam 8-bit (approx 4 bytes/param)' : 'Adam/AdamW (2 fp32 moments = 8 bytes/param)';
    } else if (optimizer === 'sgd') {
      optimPerParam = 4;
      optimLabel = 'SGD with momentum (4 bytes/param)';
    }
    const optim = (params * optimPerParam) / 1024 ** 3;
    lines.push(`${args.mode === 'full' ? 'Full training' : 'Full fine-tune'} (${prec}${mode === 'inference' ? '' : ''})`);
    lines.push(`  weights: ${w.toFixed(1)} GB`);
    lines.push(`  gradients: ${grads.toFixed(1)} GB`);
    lines.push(`  optimizer (${optimLabel}): ${optim.toFixed(1)} GB`);
    weightsGB = w + grads + optim;
  }

  // Activations estimate (transformer) — very rough.
  const batch = Math.max(1, Number(args.batch_size) || 1);
  const seq = Math.max(1, Number(args.seq_len) || 2048);
  const ckpt = args.gradient_checkpointing === true || String(args.gradient_checkpointing) === 'true';
  let actGB = 0;
  let actAssumed = false;
  if (mode !== 'inference' || args.seq_len) {
    // Estimate layers & hidden from model size if not provided.
    const dims = defaultDims(P);
    const layers = Math.max(1, Number(args.layers) || dims.layers);
    const hidden = Math.max(128, Number(args.hidden) || dims.hidden);
    const actPerLayerPerToken = (ckpt ? 2 : 10) * hidden * 2; // bytes (bf16) × factor
    actGB = (layers * actPerLayerPerToken * batch * seq) / 1024 ** 3;
    actAssumed = !args.layers || !args.hidden;
    lines.push(`  activations (batch ${batch}, seq ${seq}${ckpt ? ', gradient checkpointing' : ''}, ${layers} layers, hidden ${hidden}${actAssumed ? ' — assumed from params, rough' : ''}): ${actGB.toFixed(2)} GB`);
  }
  const core = weightsGB + actGB;
  const total = core * overhead;
  lines.push('');
  lines.push(`Estimated peak VRAM: ~${total.toFixed(1)} GB (core ${core.toFixed(1)} GB × ${overhead} overhead)`);
  if (gb) {
    const headroom = gb - total;
    lines.push(`GPU memory: ${gb} GB → ${headroom >= 0 ? `FITS with ~${headroom.toFixed(1)} GB headroom` : `does NOT fit (short by ~${Math.abs(headroom).toFixed(1)} GB)`}`);
    if (headroom < 0) {
      lines.push('Options if it does not fit:');
      if (!lora && mode !== 'inference') lines.push('  - LoRA / QLoRA (train adapters only; base weights frozen)');
      if (prec === 'fp32') lines.push('  - bf16/fp16 mixed precision (weights and grads halve)');
      if (!ckpt && mode !== 'inference') lines.push('  - gradient checkpointing (recompute activations, big savings)');
      if (!args.optimizer_8bit && mode !== 'inference') lines.push('  - 8-bit optimizer (bitsandbytes) or SGD');
      lines.push('  - smaller micro-batch + gradient accumulation; shorter sequences');
      lines.push('  - ZeRO-2/3 (DeepSpeed) or FSDP across multiple GPUs; CPU/NVMe offload');
      if (mode === 'inference') lines.push('  - quantise weights (int8/int4) and use paged attention / smaller context');
    }
  }
  lines.push('');
  lines.push('Rules of thumb: full AdamW training needs ~16–20 bytes/param plus activations; LoRA needs the frozen weights + small adapter state; inference needs weights + KV cache. Treat the activation figure as an order-of-magnitude estimate and measure with torch.cuda.max_memory_allocated().');
  return lines.join('\n');
}

function estimateKvCache(args, params) {
  if (!args.seq_len) return { gb: 0, assumed: false };
  const batch = Math.max(1, Number(args.batch_size) || 1);
  const seq = Math.max(1, Number(args.seq_len));
  const dims = defaultDims(params / 1e9);
  const layers = Math.max(1, Number(args.layers) || dims.layers);
  const hidden = Math.max(128, Number(args.hidden) || dims.hidden);
  const heads = Math.max(1, Math.round(hidden / 128));
  const headDim = hidden / heads;
  // 2 (K and V) × layers × heads × headDim × seq × batch × 2 bytes (bf16)
  const gb = (2 * layers * heads * headDim * seq * batch * 2) / 1024 ** 3;
  return { gb, assumed: !args.layers || !args.hidden };
}

const gpuFitTool = {
  name: 'gpu_fit',
  description:
    'Estimate whether a model fits in GPU memory. Inputs: params_b (billions), mode ("inference" | "finetune" | "full" | "lora"), precision (fp32/fp16/bf16/fp8/int8/int4), optimizer (adamw/adam/sgd/none), lora (+lora_rank), optimizer_8bit, gradient_checkpointing, batch_size, seq_len, layers, hidden, gpu_memory_gb. Returns a breakdown of weights, gradients, optimizer states and rough activation memory, the estimated peak, a fit verdict and targeted options when it does not fit. Deterministic, local.',
  parameters: {
    type: 'object',
    properties: {
      params_b: { type: 'number', description: 'Model size in billions of parameters (e.g. 7 for a 7B model).' },
      mode: { type: 'string', enum: ['inference', 'finetune', 'full', 'lora'] },
      precision: { type: 'string', enum: ['fp32', 'fp16', 'bf16', 'fp8', 'int8', 'int4'] },
      optimizer: { type: 'string', enum: ['adamw', 'adam', 'sgd', 'none'] },
      optimizer_8bit: { type: 'boolean' },
      lora: { type: 'boolean' },
      lora_rank: { type: 'number' },
      gradient_checkpointing: { type: 'boolean' },
      batch_size: { type: 'number' },
      seq_len: { type: 'number' },
      layers: { type: 'number' },
      hidden: { type: 'number' },
      gpu_memory_gb: { type: 'number' },
    },
    required: ['params_b'],
  },
  confirm: false,
  kind: 'read',
  summarize: (a) => `${a.params_b}B · ${a.mode ?? 'finetune'} · ${a.precision ?? 'bf16'}${a.gpu_memory_gb ? ` · ${a.gpu_memory_gb} GB GPU` : ''}`,
  async execute(args) {
    try {
      return { content: gpuFit(args), display: `gpu_fit · ${args.params_b}B ${args.mode ?? 'finetune'} ${args.precision ?? 'bf16'}`, ok: true };
    } catch (e) {
      return { content: `Error: ${e.message}`, display: 'gpu_fit failed', ok: false };
    }
  },
};

const GPU_SKILL = `# GPU training tuning

Memory budget (per GPU): weights + gradients + optimizer states + activations + CUDA context/fragmentation (~0.5–1.5 GB).
- Mixed precision: bf16 (Ampere+) is stable; fp16 needs a GradScaler. Weights and grads halve vs fp32.
- Full AdamW fine-tuning: weights (2 B/param in bf16) + grads (2 B) + fp32 master weights (4 B) + two fp32 moments (8 B) ≈ 16 bytes/param → ~112 GB for a 7B model before activations. Use LoRA/QLoRA for single-GPU fine-tuning: frozen base weights (bf16/int4) + tiny adapter state.
- Activations scale with batch × seq_len × layers × hidden; gradient checkpointing trades ~30% compute for a large activation reduction. Measure with torch.cuda.max_memory_allocated(), not guesses.
- OOM checklist: lower micro-batch (raise gradient accumulation), shorten sequences (curriculum or bucketing), enable gradient checkpointing, use bf16, move optimizer states to 8-bit, LoRA instead of full FT, flash-attention / SDPA, clear cache between steps, del tensors + gc.collect(), ZeRO-2/3 or FSDP for multi-GPU, CPU/NVMe offload.
- Throughput: keep the GPU fed (DataLoader num_workers 4–8, pin_memory, prefetch, pre-tokenised/cached datasets, GPU augmentations), find the largest batch that fits with the highest stable LR, use torch.compile / FlashAttention / fused optimizers, avoid per-step .item()/logging syncs, use gradient accumulation for effective batch instead of tiny steps.
- Multi-GPU: DDP for models that fit per GPU (scale LR with global batch, shuffle without duplication); FSDP/ZeRO for models that do not. Watch NCCL timeouts (network/IB), stragglers and per-rank memory.
- Profiling: torch.profiler (CPU vs CUDA time, kernel names), nvidia-smi dmon / nvtop (utilisation, memory bandwidth, power throttle), nsys for traces. If GPU utilisation is low, fix the input pipeline first.
- Serving: quantise (int8/int4, AWQ/GPTQ/FP8), use continuous batching (vLLM/TGI/TensorRT-LLM), cap max context to real needs, monitor KV-cache memory and p95 latency.`;

export default {
  name: 'gpu',
  description: 'GPU tools: local GPU status (nvidia-smi / rocm-smi / OS fallback), a deterministic GPU-memory fit estimator, and a gpu-tuning skill.',
  tools: [gpuStatusTool, gpuFitTool],
  skills: [
    {
      name: 'gpu-tuning',
      description: 'GPU memory budgeting, OOM fixes, throughput tuning and multi-GPU guidance',
      body: GPU_SKILL,
    },
  ],
};
