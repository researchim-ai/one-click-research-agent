import {it,expect,afterEach} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const beforeBuild=require('../build/beforeBuild.cjs')
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
function fixture(arch:string){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'windows-prebuild-'));roots.push(root)
 const pty=path.join(root,'node_modules/node-pty'),folder=path.join(pty,'prebuilds','win32-'+arch)
 fs.mkdirSync(path.dirname(folder),{recursive:true})
 fs.writeFileSync(path.join(pty,'package.json'),JSON.stringify({version:'1.1.0'}))
 fs.cpSync(path.resolve('node_modules/node-pty/prebuilds','win32-'+arch),folder,{recursive:true})
 return {root,pty,folder}
}
it.each(['x64','arm64'])('uses the shipped ABI-stable Windows %s modules without a compiler',async arch=>{
 const f=fixture(arch)
 expect(await beforeBuild({appDir:f.root,platform:{nodeName:'win32'},arch,electronVersion:'45.6.1'})).toBe(true)
 expect(fs.readFileSync(path.join(f.pty,'build/Release/.forge-meta'),'utf8')).toMatch(new RegExp(`^win32--${arch}--[0-9]+$`))
 expect(fs.readFileSync(path.join(f.pty,'build/Release/conpty.node'))).toEqual(fs.readFileSync(path.join(f.folder,'conpty.node')))
 const other=path.join(f.root,'node_modules/new-native');fs.mkdirSync(other);fs.writeFileSync(path.join(other,'binding.gyp'),'{}')
 expect(await beforeBuild({appDir:f.root,platform:'win32',arch})).toBe(true)
},30000)
it('rejects a wrong-architecture binary and a non-Node-API binary before packaging',async()=>{
 const f=fixture('x64'),file=path.join(f.folder,'conpty.node'),original=fs.readFileSync(file)
 const wrong=Buffer.from(original);wrong.writeUInt16LE(0xaa64,wrong.readUInt32LE(60)+4);fs.writeFileSync(file,wrong)
 await expect(beforeBuild({appDir:f.root,platform:'win32',arch:'x64'})).rejects.toThrow('Invalid x64 Node-API')
 const notNapi=Buffer.from(original);notNapi[notNapi.indexOf(Buffer.from('napi_register_module_v1'))]=0
 fs.writeFileSync(file,notNapi)
 await expect(beforeBuild({appDir:f.root,platform:'win32',arch:'x64'})).rejects.toThrow('Invalid x64 Node-API')
})
it('retains the normal rebuild on Linux/macOS, a new module version or missing prebuild',async()=>{
 for(const platform of ['linux','darwin'])expect(await beforeBuild({appDir:'/not-needed',platform,arch:'x64'})).toBe(true)
 const f=fixture('x64');fs.unlinkSync(path.join(f.folder,'conpty.node'))
 expect(await beforeBuild({appDir:f.root,platform:'win32',arch:'x64'})).toBe(true)
 fs.writeFileSync(path.join(f.pty,'package.json'),JSON.stringify({version:'2.0.0'}))
 expect(await beforeBuild({appDir:f.root,platform:'win32',arch:'x64'})).toBe(true)
})
