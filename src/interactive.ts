import {Transcript} from './output.js'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import fs from 'node:fs'
import {type Store,type Session} from './store/index.js'
import {Terminal,help,suggest} from './tui/index.js'
import {Broker} from './broker.js'
import {type Goal,type Mode} from './core/index.js'
import {Config,fail,hash} from './config.js'
import {parseProfiles,capabilities,presets,createAdapter,type Profile,type Probe} from './providers/index.js'
import {run,windowOf,estimate,ensureFits,type Limits,type Budget} from './runner.js'
import {sandboxStatus,type Permission,safePath} from './security/index.js'
import {discover,rules,template} from './extensions/index.js'
import type {Mcp} from './mcp/index.js'

interface Options{db:Store,session:Session,config:Config,permission:Permission,limits:Limits,overrides?:Partial<Limits>,budget?:Budget,plain?:boolean,cmd?:string,probe?:boolean,provider?:string}
function split(s:string){const [,first='',rest='']=s.match(/^(\S+)(?:\s+([\s\S]*))?$/)||[];return [first,rest]}
const fmt=(x:unknown)=>typeof x==='string'?x:JSON.stringify(x,null,2)
const yes=(value:string)=>/^(yes|y|да|д)$/i.test(value.trim())
export async function interactive(o:Options){
 const {db,config:c}=o,{home,root}=c
 let s=o.session,limits=o.limits,budget=o.budget,step='idle',isolation='shell: off',size=0,calls=0
 let mcp:Mcp|undefined,background='',turn=randomUUID()
 const attached=new Set<string>(),steering:string[]=[],routes=new Map<string,string>()
 const tty=!!process.stdin.isTTY&&!!process.stdout.isTTY
 const ui:Terminal=new Terminal({plain:o.plain,lang:c.settings.lang,bindings:c.settings.bindings,clean:t=>c.clean(t),
 steer:t=>steering.push(t),complete:q=>canRead()?broker.files.complete(q):Promise.resolve([]),
 unavailable:name=>!c.trusted&&['build','goal','test','run','mcp','add','init','compare','delegate'].includes(name)?'/trust on':undefined,
 status:()=>({model:s.profile,mode:s.mode,step,isolation,context:size+' B',usage:calls+' calls',background,warning:s.readOnly?'read only':c.trusted?'':'/trust'})})
 function show(x:unknown){ui.write(c.clean(fmt(x)??''))}
 async function approve(text:string){
 if(!tty)return false
 show(text)
 return yes(await ui.ask('Разрешить один раз? [y/N] '))
 }
 const output=new Transcript(t=>c.clean(t),show)
 let broker=new Broker(c,db,s.id,approve,o.permission)
 function record(type:string,data:Record<string,unknown>){
 if(type==='text.delta')return output.push(String(data.text))
 db.append(s.id,type,data,turn)
 if(type==='state.changed'){step=data.state+' '+data.step;ui.refresh()}
 if(type==='message.assistant')output.finish(String(data.content))
 if(type==='tool.result')show((data.ok?'✓ ':'× ')+data.name+' '+fmt(data.check??data.paths??(!data.ok?data.content:'')))
 }
 function latest(type:string){const events=db.events(s.id);const start=events.findLastIndex(e=>e.type==='context.reset')
 return events.slice(type==='goal.updated'?start+1:0).findLast(e=>e.type===type)?.data}
 function canRead(){return c.trusted&&(broker.permission!=='custom'||c.settings.custom?.read==='allow')}
 function trusted(){if(!canRead())fail(c.trusted?'Read blocked by custom policy':'Сначала /trust on',3)}
 function writer(){if(s.readOnly)fail('Read-only session • /fork',3)}
 function profile(){return c.profile(s.profile)}
 function status(){show({root,session:s,model:profile()?.model||'offline demo',recipient:profile()?.baseURL||'offline',trusted:c.trusted,permission:broker.permission,isolation,limits,budget,unknown:db.unknown(s.id)})}
 async function reset(next:Session){
 await mcp?.close();mcp=undefined
 if(s.id!==next.id)db.release(s.id)
 s=next;attached.clear();steering.length=0;routes.clear()
 broker=new Broker(c,db,s.id,approve,broker.permission==='workspace'?'ask':broker.permission)
 limits={...(latest('limits')||o.limits),...o.overrides}
 budget=db.budget(s.id)||o.budget
 if(o.budget&&budget){
 if(o.budget.currency!==budget.currency)fail('Conflicting budget currencies',4)
 if(o.budget.maxCost<budget.maxCost)budget=o.budget
 }
 if(canRead()&&!s.readOnly&&broker.permission==='ask'&&s.mode==='build'){const report=broker.files.recover();if(report)show(report)}
 size=estimate(db.context(s.id));calls=db.usage(s.id).calls
 status()
 if(size)show(db.context(s.id).slice(-2000))
 }
 function attachment(ref:string){
 trusted()
 const [,path,start,end]=ref.match(/^(.*?)(?::(\d+)(?:-(\d+))?)?$/)||[]
 return broker.files.read('read_file',{path,start:start?+start:undefined,end:end?+end:start?+start:undefined})
 }
 function context(){
 let history=db.context(s.id)
 const fragments=[...attached].map(attachment)
 const project=canRead()?rules(root,fragments.map(x=>JSON.parse(x).path)):''
 const memory=db.memory()
 const compose=()=>[history,project,...memory,...fragments].filter(Boolean).join('\n')
 if(!s.readOnly){
 const available=Math.max(0,Math.floor(windowOf(profile())*.75)-estimate(compose())+estimate(history)-estimate(JSON.stringify(broker.tools(s.mode as Mode,!profile())))-512)
 const fit=db.fit(s.id,available)
 history=fit.text
 if(fit.compacted)show('Контекст сжат • '+fit.originalBytes+' → '+fit.bytes+' B')
 }
 const text=compose()
 size=estimate(text)
 return {text,bytes:{history:estimate(history),rules:estimate(project),memory:estimate(memory.join('\n')),attachments:fragments.map(estimate),total:size}}
 }
 async function switchProfile(id:string,save?:()=>void){
 writer()
 if(!id){show(['demo',...Object.keys(c.profiles?.profiles||{})]);return}
 const p=c.profile(id)
 const original=db.context(s.id)
 let text='',carry:Goal|undefined
 if(original){
 const choice=await ui.ask('empty | edit | summary | select 1,2 | cancel ')
 const [method,ids]=split(choice)
 if(method==='edit')text=await ui.editor(db.summary(s.id)?.text||original)
 else if(method==='summary'){
 const summary=db.summary(s.id)||fail('Use /compact or edit')
 text=summary.text
 const goal=latest('goal.updated')
 if(goal)carry={...goal,doneEvidence:[],artifacts:[]}
 }
 else if(method==='select')text=db.events(s.id).filter(e=>ids.split(',').includes(String(e.seq))&&e.type.startsWith('message.')).map(e=>e.data.content).join('\n')
 else if(method!=='empty')return
 }
 text=c.clean(text)
 if(p)ensureFits(p,{messages:[{role:'system',content:' '.repeat(1100)},{role:'user',content:[text,carry?fmt(carry):'',...db.memory(),canRead()?rules(root,[]):''].join('\n')}],tools:capabilities(p).tools==='no'?[]:broker.tools(s.mode as Mode,false)})
 if(!await approve([id,p?.baseURL||'offline',p?.model,estimate(text)+' bytes',text,carry?fmt(carry):''].join('\n')))return
 if(db.unknown(s.id).length)fail('Reconcile unresolved effects first')
 save?.()
 await reset(db.transfer(s.id,id,text,carry))
 }
 async function connect(arg:string){
 const key=arg||await ui.ask(Object.keys(presets).join(' | ')+' ')
 if(!Object.hasOwn(presets,key))fail('Unknown provider')
 const p={...presets[key]}
 if(['custom','ollama'].includes(key))p.baseURL=await ui.ask('URL ['+p.baseURL+'] ')||p.baseURL
 const env=await ui.ask('API key ENV ['+(p.apiKeyEnv||'none')+'] ')
 if(env)p.apiKeyEnv=env
 p.model=await ui.ask('Model ['+p.model+'] ')||p.model
 const id=await ui.ask('Profile ['+key+'] ')||key
 if(c.profiles&&Object.hasOwn(c.profiles.profiles,id))fail('Choose a new profile ID')
 const prior=c.profiles
 c.profiles=parseProfiles({version:1,defaultProfile:id,profiles:{...prior?.profiles,[id]:p}})
 try{await switchProfile(id,()=>c.save(id,p))
 if(s.profile!==id)c.profiles=prior}
 catch(e){c.profiles=prior;throw e}
 }
 async function catalog(provider:string,signal:AbortSignal){
 const profiles=c.profiles?.profiles||{}
 const p=provider?profiles[provider]||Object.values(profiles).find(x=>x.provider===provider):profile()
 if(!p){show(['demo',...Object.keys(profiles)]);return}
 show({recipient:p.baseURL,models:await createAdapter(p).listModels(signal),time:new Date().toISOString()})
 }
 async function doctor(probe:boolean,signal:AbortSignal){
 const p=profile()
 status();show({node:process.version,home,credential:p?.apiKeyEnv?!!process.env[p.apiKeyEnv]:'none',sandbox:await sandboxStatus()})
 if(probe&&p){
 if(!await approve('Проба может быть платной • '+p.baseURL+' '+p.model))fail('Probe requires explicit consent',3)
 const key=db.reserve(s.id,s.profile,{input:2*windowOf(p),output:2*windowOf(p)},p.tariff,budget)
 const result=await createAdapter(p).probe(p.model,signal) as Probe
 if(result.usage)db.settle(key,result.usage,{probe:true,model:p.model,durationMs:result.durationMs})
 record('probe',{...result});show(result)
 }
 }
 async function task(text:string,signal:AbortSignal,goal?:Partial<Goal>,mode=s.mode as Mode,extra=''){
 writer()
 if(!text.trim())fail('Task required')
 const p=profile()
 if(canRead()){
 try{record('workspace.initial',{status:broker.files.read('git_status',{})})}catch{record('workspace.initial',{git:false})}
 }
 const side=mode==='review'||(mode!=='build'&&latest('goal.updated')?.mode==='build')
 const out=await run({broker,profile:p,profileId:s.profile,mode,task:text,signal,emit:(type,data)=>record(side&&type==='goal.updated'?mode+'.updated':type,data),steer:()=>steering.shift(),goal,limits,budget,context:[context().text,extra].filter(Boolean).join('\n')})
 calls=db.usage(s.id).calls
 show({status:out.status,paths:out.paths,checks:out.checks,next:out.next,usage:db.usage(s.id),budget})
 }
 async function processCommand(arg:string,signal:AbortSignal,test:boolean){
 trusted();writer()
 const words=(arg||'npm test').match(/(?:[^\s"]+|"[^"]*")+/g)?.map(x=>x.replace(/^"|"$/g,''))||[]
 if(!words.length)fail('Command required')
 const result=await broker.execute({name:test?'test':'run_process',arguments:{executable:words[0],argv:words.slice(1)},id:randomUUID()},s.mode as Mode,signal)
 record('tool.result',{...result,name:test?'test':'run_process',untrusted:true})
 show(result.content)
 return result
 }
 async function dispatch(line:string,signal:AbortSignal){
 turn=randomUUID()
 const [name,arg]=split(line.slice(1).trim())
 const [first,rest]=split(arg)
 const id=s.id
 if(!line.startsWith('/')||line.startsWith('//')){
 if(line.startsWith('@')){const ref=line.slice(1).trim();const data=attachment(ref);show(data);show(estimate(data)+" B");attached.add(ref);return}
 if(line.trim())await task(line.startsWith('//')?line.slice(1):line,signal)
 return
 }
 if(s.readOnly&&!['fork','resume','sessions','log','diff','exit','help','status','usage','cost','profile','tasks','clear'].includes(name))fail('Read-only session • /fork',3)
 switch(name){
 case 'exit':return false
 case 'help':case '':show(help(arg,profile()?.baseURL||'demo',c.settings.lang));break
 case 'status':status();break
 case 'doctor':await doctor(arg==='--probe',signal);break
 case 'connect':await connect(arg);break
 case 'providers':show({presets:Object.keys(presets),profiles:Object.keys(c.profiles?.profiles||{})});break
 case 'models':await catalog(arg,signal);break
 case 'model':await switchProfile(arg);break
 case 'profile':show(profile()||'offline demo');break
 case 'effort':{
 const p=profile()||fail('Demo does not support effort')
 if(!arg)show(capabilities(p).effort)
 else if(capabilities(p).effort.includes(arg)){p.effort=arg;show(arg)}else fail('Unsupported effort')
 break}
 case 'trust':
 if(arg==='off'||arg==='on'&&await approve('Доверять каталогу '+root+'?')){
 c.trust(arg==='on');await reset(s)
 }else status()
 break
 case 'permissions':
 if(arg){if(!['ask','workspace','read-only','custom'].includes(arg))fail('Invalid permissions')
 broker.permission=arg as Permission}
 status();break
 case 'sandbox':{const info=await sandboxStatus();isolation=info.available?'Docker':'no sandbox';show(info);break}
 case 'ask':case 'plan':case 'build':
 s=db.update(id,{mode:name});if(arg)await task(arg,signal);else status();break
 case 'init':{
 trusted();const content='# Project instructions\n\nPreserve existing changes. Run the project tests after edits.\n'
 show(content)
 if(await approve('Создать AGENTS.md?'))show(await broker.execute({name:'create_file',arguments:{path:'AGENTS.md',content},id:turn},s.mode as Mode,signal))
 break}
 case 'add':{const data=attachment(arg);attached.add(arg);show(data);show(estimate(data)+' B');break}
 case 'drop':if(arg)attached.delete(arg);else attached.clear();show([...attached]);break
 case 'context':show({attachments:[...attached],bytes:context().bytes,window:windowOf(profile()),estimate:'UTF-8 upper estimate before protocol overhead'});break
 case 'editor':{const text=await ui.editor(arg);if(text)await task(text,signal);break}
 case 'diff':trusted();if(latest('workspace.initial'))show(latest('workspace.initial'));show(broker.files.diff(arg||undefined)||'Нет правок агента');break
 case 'checkpoint':trusted();writer();record('checkpoint',{name:arg,id:broker.files.checkpoint()});show('✓ '+arg);break
 case 'undo':case 'redo':
 trusted();writer()
 if(!['workspace','ask'].includes(broker.permission)||s.mode!=='build')fail('/build required',3)
 if(await approve(name+'\n'+broker.files.previewHistory(name)))show(await broker.effect({name},async()=>broker.files[name]()))
 break
 case 'run':case 'test':if(name==='run'&&!arg)fail('Command required');await processCommand(arg,signal,name==='test');break
 case 'review':trusted();await task('Independent review of the supplied diff',signal,undefined,'review',broker.files.diff(arg||undefined));break
 case 'pause':case 'stop':record('paused',{reason:'user'});show('/continue');break
 case 'log':show(db.events(id).slice(-10));break
 case 'sessions':show(db.list().filter(x=>fmt(x).includes(arg)));break
 case 'resume':await reset(db.resume(arg||'--last'));break
 case 'rename':if(!arg)fail('Name required');s=db.update(id,{name:arg});show(s);break
 case 'fork':await reset(db.fork(id));break
 case 'compact':show(db.compact(id,arg));break
 case 'clear':{
 const next=db.create(s.profile)
 if(budget)db.append(next.id,'budget',budget)
 db.append(next.id,'limits',limits)
 await reset(next);break}
 case 'forget':{
 const target=arg?db.resume(arg):s
 try{
 const path=join(home,'patches',hash(root),hash(target.id))
 if(await approve(fmt(db.previewForget(target.id))+'\n'+path)){
 db.forget(target.id);fs.rmSync(path,{recursive:true,force:true})
 if(target.id===id)await reset(db.create(s.profile))
 }
 }finally{if(target.id!==id)db.release(target.id)}
 break}
 case 'export':{
 const text=db.export(id)
 if(!arg)show(text)
 else{trusted();const path=safePath(root,arg,true)
 if(await approve(path+' '+estimate(text)+' bytes'))fs.writeFileSync(safePath(root,arg,true),text,{flag:'wx',mode:0o600})}
 break}
 case 'usage':show(db.usage(id));break
 case 'cost':show(db.charges(id));break
 case 'budget':
 if(arg){if(!/^[A-Z]{3}$/.test(rest)||!(Number(first)>=0&&isFinite(Number(first))))fail('/budget 2 EUR')
 const newBudget={maxCost:Number(first),currency:rest};record('budget',newBudget);budget=newBudget}
 show(budget||'No monetary limit');break
 case 'limits':
 if(arg){const [maxSteps,maxActions,minutes]=arg.split(/\s+/).map(Number)
 if(![maxSteps,maxActions,minutes].every(n=>Number.isSafeInteger(n)&&n>0))fail('/limits steps actions minutes')
 limits={maxSteps,maxActions,timeoutMs:minutes*60000};record('limits',{...limits})}
 show(limits);break
 case 'tasks':show(latest('goal.updated')||[]);break
 case 'goal':{
 if(s.mode!=='build')s=db.update(id,{mode:'build'})
 if(!arg)fail('/goal task')
 const constraints=await ui.ask('Ограничения (|) ')
 const checks=await ui.ask('Проверки (|), human:… или Enter для тестов ')
 const goal={objective:arg,constraints:constraints.split('|').filter(Boolean),acceptanceChecks:checks.split('|').filter(Boolean)}
 record('goal.updated',goal)
 if(await approve(fmt({goal,limits,budget})))await task(arg,signal,goal,'build')
 break}
 case 'continue':{
 const goal=latest('goal.updated') as Goal|undefined
 for(const op of db.unknown(id)){
 if(!await approve(fmt(op)+'\nЭффект проверен вручную? Закрыть без повтора?'))return
 db.finish(id,op.operationId,{reconciled:'manual; do not retry'})
 }
 if(goal&&(goal.mode==='build'||!goal.mode&&goal.plan?.length!==1)&&s.mode!=='build')fail('/build required',3)
 if(!goal){show("No current goal");break}
 await task('Continue after rechecking current state. Do not duplicate prior effects.\n'+goal.objective,signal,goal,goal.mode==='build'?'build':s.mode==='build'&&goal.mode?goal.mode:s.mode as Mode)
 break}
 case 'memory':
 if(first==='add'&&rest&&await approve(rest))db.remember(rest)
 else if(first==='forget'&&rest)db.forgetMemory(rest)
 show(db.memory());break
 case 'skills':case 'commands':{
 trusted();const result=await template(home,root,name,arg,approve)
 if(result.run)await task(result.text,signal);else show(result.text)
 break}
 case 'mcp':{
 trusted();writer()
 mcp??=new (await import('./mcp/index.js')).Mcp(home,approve)
 broker.extension=mcp
 show(await mcp.command(arg,signal));break}
 case 'agents':case 'route':
 if(name==='route'&&arg){c.profile(rest);routes.set(first,rest)}
 show({roles:['plan','research','build','review'],routes:Object.fromEntries(routes),background});break
 case 'delegate':case 'compare':
 await workers(name,first,rest,signal);break
 default:show('Unknown command • '+suggest(name).join(' '))
 }
 }

 async function workers(kind:string,role:string,text:string,signal:AbortSignal){
 trusted();writer()
 if(!text)fail('Worker task required')
 const profiles=kind==='compare'?role.split(','):[routes.get(role)||s.profile]
 const mode:Mode=kind==='compare'||role==='build'?'build':role==='review'?'review':'plan'
 if(mode==='build'&&(s.mode!=='build'||broker.permission!=='workspace'))fail('/build + /permissions workspace required',3)
 if(s.mode==='ask'||broker.permission==='custom')fail('Workers disabled by current policy',3)
 const recipients=profiles.map(id=>({id,model:c.profile(id)?.model,url:c.profile(id)?.baseURL}))
 if(!await approve(fmt({recipients,mode,text,root,budget:budget||'unlimited',limits,send:'workspace files and tool results, no prior history'})))return
 const {compare}=await import('./parallel/index.js')

 background=profiles.length+' workers'
 try{
 const result=await compare({profiles,root,home,signal,
 async run(path,id){
 const {Store}=await import('./store/index.js')
 const child=new Config(home,path)
 child.trust(true)
 const store=new Store(path,':memory:',t=>c.clean(t))
 const session=store.create(id,mode)
 try{
 const worker=new Broker(child,store,session.id,async()=>false,mode==='build'?'workspace':'read-only')
 const start=performance.now();const steps=new Set<unknown>()
 const out=await run({broker:worker,profile:c.profile(id),profileId:id,mode,task:text,signal,emit:(type,data)=>{if(type==='request.reserved')steps.add(data.stepId);if(type!=='text.delta')store.append(session.id,type,data,turn)},limits,budget,send:'workspace',context:'',ledger:{db,id:s.id}})
 return {...out,metrics:{durationMs:performance.now()-start,requests:db.charges(s.id).filter(r=>steps.has(r.meta?.stepId)).map(r=>({actual:r.actual,costMicros:(r as any).cost,currency:(r as any).currency}))}}
 }finally{child.trust(false);store.close();fs.rmSync(child.trustFile,{force:true});fs.rmSync(join(home,'patches',hash(path),hash(session.id)),{recursive:true,force:true})}
 },
 async choose(previews){show(previews);if(mode!=='build')return -1
 const n=Number(await ui.ask('Выбрать патч по номеру или Enter для отмены '))
 return Number.isInteger(n)?n-1:-1},
 async apply(changes){
 const patch=broker.files.prepareMerge(changes)
 if(!await approve(patch.diff))fail('Merge declined',3)
 signal.throwIfAborted()
 trusted()
 await broker.effect({name:'merge',paths:patch.paths,hash:hash(patch.diff)},async()=>patch.apply())
 },
 async verify(){
 if(profiles.every(p=>p==='demo'))return fmt(await broker.execute({name:'demo_test',arguments:{},id:turn},'build',signal))
 const command=await ui.ask('Команда повторной проверки ')
 if(!command)fail('Verification missing',6)
 const r=await processCommand(command,signal,true)
 if(!r.ok||!r.check)fail('Verification failed or unavailable',6)
 return fmt(r.check)
 }})
 show(result);record('worker.result',{result})
 }finally{background=''}
 }
 try{
 if(o.cmd==='doctor'){await doctor(!!o.probe,new AbortController().signal);return}
 if(o.cmd==='models'){await catalog(o.provider||'',new AbortController().signal);return}
 show('Dovetail   '+root+' • '+s.profile+' • '+s.mode+' • '+broker.permission+' • '+isolation)
 show(c.trusted?'Проект доверен':'Нет доверия • /trust on для чтения и правок')
 show('Отправка данных по согласованию • /connect • /model • /help • /build для офлайн-демо в профиле demo')
 const found=discover(root);if(found.length)show(found)
 if(o.cmd==='resume')await reset(s)
 if(canRead()){try{show(broker.files.gitSummary())}catch{show('Без Git')}}
 await ui.run(async(line,signal)=>{
 try{return await dispatch(line,signal)}
 catch(e){show(String(e))}
 finally{step='idle';steering.length=0;output.reset()}
 })
 }finally{ui.close();await mcp?.close()}
}