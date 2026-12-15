import fs from 'node:fs'
import path from 'node:path'

type Speed = { prompt: number; decode: number; input: number; output: number }
type Profile = { baseline: Speed; trial?: Speed | null }

function valid(speed?: Speed | null): speed is Speed {
  return !!speed && [speed.prompt,speed.decode,speed.input,speed.output].every(x=>Number.isFinite(x) && x>0)
}

function median(values: number[]) {
  const sorted = values.slice().sort((a,b)=>a-b)
  const middle = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle-1] + sorted[middle]) / 2
  return Number(value.toFixed(2))
}

export type TuningPlan = {
  parameter: 'batch' | 'threads'
  initial: number
  disk: boolean
}

// Compare the same representative agent turn for both launches. Reject
// improvements in one phase that push the other phase too far backwards.
function better(a: Speed, b: Speed) {
  // Normalize both measurements to the original workload. Large shifts
  // in prompt or answer length make even normalized rates unreliable.
  if (b.input < a.input / 2 || b.input > a.input * 2 ||
      b.output < a.output / 2 || b.output > a.output * 2) return false
  const seconds = (s: Speed) => a.input / s.prompt + a.output / s.decode
  return b.decode >= a.decode * 0.90 && b.prompt >= a.prompt * 0.90 &&
    seconds(b) <= seconds(a) * 0.92
}

/** One smaller setting on a subsequent ordinary launch. Never increase
 * the planner's memory budget, reload a model or issue synthetic requests. */
export function inferenceCalibration(root: string, key: string, plan: TuningPlan) {
  const file = path.join(root,'inference-profiles',key+'.json')
  let profile: Profile | undefined
  try {
    const saved = JSON.parse(fs.readFileSync(file,'utf8'))
    if (valid(saved?.baseline)) profile = saved
  } catch { /* Missing/unreadable tuning data must never block inference. */ }

  const cpu = plan.parameter === 'threads'
  const smaller = cpu ? Math.max(1, Math.floor(plan.initial * 0.75)) : plan.initial / 2
  // Leave fast configurations alone. The 128 t/s SSD cutoff comes from
  // local Q3 results. Elsewhere try tuning if 4K prefill takes >10s or
  // CPU generation of a 128-token answer takes >16s.
  const trying = !!profile && profile.trial === undefined && smaller < plan.initial &&
    (cpu ? profile.baseline.decode < 8 : profile.baseline.prompt < (plan.disk ? 128 : 409.6))
  const faster = !!profile && valid(profile.trial) && better(profile.baseline, profile.trial)
  const value = trying || faster ? smaller : plan.initial
  // Cached agent turns often evaluate only a few hundred new tokens. Compare
  // like-sized workloads across launches instead of mixing them with full prompts.
  const samples: Speed[] = []
  const cached: Speed[] = []
  let pending = 0, input = 0
  let cold = true
  return {
    value,
    reason: trying ? 'trial' : faster ? 'measured' : 'default',
    observe(line: string) {
      if ((profile && !trying) || (samples.length >= 15 && cached.length >= 15)) return
      const match = line.match(/\b(prompt +)?eval time\s*=\s*([\d.]+) ms\s*\/\s*(\d+) tokens?\b/i)
      if (!match) return
      const n = Number(match[3]), rate = 1000*n/Number(match[2])
      if (match[1]) {
        input = n
        pending = !cold && n >= 512 && n <= 16384 ? rate : 0
        cold = false
      } else {
        const sample = {prompt:pending,decode:rate,input,output:n}
        pending = 0
        const bucket = input < 2048 ? cached : samples
        if (bucket.length < 15 && n >= 64 && valid(sample)) bucket.push(sample)
      }
    },
    finish() {
      if (profile && !trying) return
      const useCached = profile ? profile.baseline.input < 2048 : samples.length < 5
      const selected = useCached ? cached : samples
      const speed = selected.length >= 5 ? {
        prompt:median(selected.map(s=>s.prompt)),decode:median(selected.map(s=>s.decode)),
        input:median(selected.map(s=>s.input)),output:median(selected.map(s=>s.output)),
      } : null
      if (!profile && !speed) return
      // An inconclusive trial returns to the default instead of repeatedly
      // experimenting during short sessions.
      const next = profile ? {...profile,trial:speed} : {baseline:speed}
      try {
        fs.mkdirSync(path.dirname(file),{recursive:true})
        const temp = file+'.'+process.pid+'.tmp'
        fs.writeFileSync(temp, JSON.stringify(next))
        fs.renameSync(temp,file)
      } catch { /* Calibration is optional, including on read-only installs. */ }
    },
  }
}
