import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

it.each(['baseline', 'dflash2'])('passes tuning flags and aborts %s on device loss without launching another profile', async (profile) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval safety #-'))
  try {
    const model = path.join(dir, 'model.gguf'), loader = path.join(dir, 'transport.mjs'), output = path.join(dir, 'output')
    const header = Buffer.alloc(24); header.writeUInt32LE(0x46554747); header.writeUInt32LE(3, 4)
    await fs.writeFile(model, header)
    await fs.writeFile(loader, `
      import cp from 'node:child_process';
      import net from 'node:net';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      import { promisify } from 'node:util';
      const originalExec=cp.execFile, originalSpawn=cp.spawn;
      cp.execFile=function(file,args,opts,callback){
        if(typeof opts==='function')callback=opts;
        if(file.endsWith('fixture-server')) { queueMicrotask(()=>callback(null,'fixture version','')); return new EventEmitter(); }
        if(file==='nvidia-smi') {
          const text=args[0].includes('uuid')?'0, GPU-fixture, 60, 200, 350, 23000, 1576, 50':'0, NVIDIA GeForce RTX 3090, 24576 MiB, 23000 MiB, 570.211.01';
          queueMicrotask(()=>callback(null,text,''));return new EventEmitter();
        }
        return originalExec.apply(this,arguments);
      };
      cp.execFile[promisify.custom]=(file,args,opts)=>new Promise((resolve,reject)=>cp.execFile(file,args,opts,(err,stdout,stderr)=>err?reject(err):resolve({stdout,stderr})));
      cp.spawn=function(file,args,opts){
        if(!file.endsWith('fixture-server'))return originalSpawn.apply(this,arguments);
        const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.exitCode=null;c.signalCode=null;
        c.kill=signal=>{setImmediate(()=>{c.signalCode=signal;c.stdout.end();c.stderr.end();c.emit('exit',null,signal);c.emit('close',null,signal)});return true};
        setImmediate(()=>{c.stderr.write('vk::Queue::submit: ErrorDev');c.stderr.write('iceLost\\n')});
        return c;
      };
      net.createServer=()=>{const s=new EventEmitter();s.listen=(...a)=>a.at(-1)();s.address=()=>({port:18763});s.close=cb=>cb();return s};
      syncBuiltinESMExports();
      globalThis.fetch=async(url)=>{
        if(url.endsWith('/health'))return Response.json({status:'ok'});
        if(url.endsWith('/props'))return Response.json({default_generation_settings:{n_ctx:8192}});
        await new Promise(r=>setTimeout(r,100));throw new Error('fixture transport stopped');
      };
    `)
    let failed = false, failure = ''
    try {
      await promisify(execFile)(process.execPath, ['--import', pathToFileURL(loader).href, 'scripts/eval-engine.mjs',
        '--binary', path.join(dir, 'fixture-server'), '--model', model, '--output', output,
        '--profiles', `${profile},mtp`, '--ctx', '8192', '--long-tokens', '1000', '--repeat', '1',
        '--cache-k', 'q8_0', '--cache-v', 'q4_0', '--warm-retrieval',
        ...(profile === 'dflash2' ? ['--draft', model, '--draft-cache', 'q8_0', '--draft-ubatch', '128'] : [])], { timeout: 15000 })
    } catch (e: any) { failed = true; failure = String(e.stderr || e) }
    expect(failed).toBe(true)
    const raw = await fs.readFile(path.join(output, 'results.json'), 'utf8').catch(() => { throw new Error(failure) })
    const report = JSON.parse(raw)
    expect(report.profiles).toHaveLength(1)
    expect(report.profiles[0].status).toBe('failed')
    expect(report.profiles[0].safetyFailure.kind).toBe('device_lost')
    const launch = report.profiles[0].launch
    expect(launch[launch.indexOf('--cache-type-v') + 1]).toBe('q4_0')
    if (profile === 'dflash2') {
      expect(launch[launch.indexOf('--cache-type-k-draft') + 1]).toBe('q8_0')
      expect(launch[launch.indexOf('--cache-type-v-draft') + 1]).toBe('q8_0')
      expect(launch[launch.indexOf('--spec-draft-n-ubatch') + 1]).toBe('128')
    }
    expect(await fs.readFile(path.join(output, profile, 'gpu-telemetry.jsonl'), 'utf8')).toContain('GPU-fixture')
    expect(await fs.readFile(path.join(output, profile, 'server.log'), 'utf8')).toContain('ErrorDeviceLost')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}, 20000)
