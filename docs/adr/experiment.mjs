// Install the three pinned packages in an isolated folder and copy this file there.
import {createOpencodeClient} from '@opencode-ai/sdk/client'
import {getModel,stream} from '@earendil-works/pi-ai'
import {visibleWidth} from '@earendil-works/pi-tui'
import assert from 'node:assert/strict'
const task='Read dovetail-demo.json and correct the student rate to 10'
const calls=[]
const oc=createOpencodeClient({baseUrl:'http://127.0.0.1:1',fetch:async r=>{
 calls.push(new URL(r.url).pathname)
 assert.match(await r.text(),/student/)
 return Response.json({parts:[]})
}})
await oc.session.prompt({path:{id:'local'},body:{parts:[{type:'text',text:task}]}})
console.log('OpenCode',calls,visibleWidth('Тест 🎵'))
const controller=new AbortController()
controller.abort()
globalThis.fetch=async()=>{throw Error('offline')}
const events=stream({...getModel('openai','gpt-4o'),baseUrl:'http://127.0.0.1:1'},{messages:[{role:'user',content:task,timestamp:Date.now()}]},{apiKey:'local-dummy',signal:controller.signal})
console.log('Pi cancelled', (await events.result()).stopReason)