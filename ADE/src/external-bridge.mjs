import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {defaultSelection,requireSelection} from './connections.mjs';
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const atomic=(file,value)=>{const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,file);};
const receipt=(c,kind,id)=>path.join(c.directory,kind,hash(id)+'.json');
const remember=(set,id)=>{set.add(id);if(set.size>256)set.delete(set.values().next().value);};

const busy = new Set(['running', 'starting', 'waiting_tool', 'cancelling']);
const allowed = new Set(['session_ready','user_message','run_started','run_finished','run_failed','cancelled','output','usage','native_session','message_received','message_queued','tool_start','tool_update','tool_end','tool_event','tool_error','terminal_output','preview','progress','work_summary','request','request_audit_updated','provider_waiting','provider_activity','files_changed','triad','purpose','triad_mode']);
const problem = (message, status = 409) => Object.assign(Error(message), { status });

/** External Pi sessions use the same Workers event reducer and Team state writer. */
export class ExternalBridge {
  constructor({ workers, store, library, team, isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } } }) { Object.assign(this, { workers, store, library, team, isAlive }); this.connections = new Map(); this.connecting = Promise.resolve(); this.liveness = setInterval(() => { void this.checkConnections().catch(error => this.store.event('bridge_error', { error: error.message })); }, 5000); this.liveness.unref(); }
  connect(args = {}) { const next = this.connecting.then(() => this.attach(args)); this.connecting = next.then(() => {}, () => {}); return next; }
  async attach({ projectId, provider, sessionId, model, thinkingLevel, pid, surfaceId } = {}) {
    if (surfaceId !== undefined && (typeof surfaceId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(surfaceId))) throw problem('Invalid surface id', 400);
    if (thinkingLevel !== undefined && !['off','minimal','low','medium','high','xhigh','max'].includes(thinkingLevel)) throw problem('Invalid thinking level', 400);
    if (pid != null && (!Number.isInteger(pid) || pid <= 0)) throw problem('Invalid Pi process id', 400);
    if (!projectId) {
      const projects = this.library.list().map(({ id, name, path }) => ({ id, name, path }));
      if (projects.length !== 1) return { requiresProject: true, projects };
      projectId = projects[0].id;
    }
    const project = this.library.get(projectId);
    const attached = [...this.connections.values()].find(c => c.project.id === projectId && c.surfaceId === surfaceId);
    if (attached) {
      if (sessionId && attached.sessionId === sessionId && (!attached.pid || attached.pid===pid) && (!provider || attached.worker.provider === provider)) return this.description(attached);
      throw problem('이 프로젝트의 Pi 지시 창이 이미 연결되어 있습니다.');
    }
    const current = this.store.state.workers.find(w => surfaceId ? w.projectId === projectId && w.surfaceId === surfaceId && w.role === 'main' : w.id === project.mainWorkerId);
    // 기록의 연결이 지금 설정에 없으면(이름을 바꿨거나 지웠으면) 기본 연결로 연다.
    const kept = current && this.workers.providers.some(p => p.id === current.provider) ? current.provider : undefined;
    const defaultMain = defaultSelection('main', this.workers.providers);
    const spec = provider || kept ? null : requireSelection('main', this.workers.providers), selected = provider || kept || spec.connection;
    const defaultThinking = selected === defaultMain?.connection ? defaultMain?.thinkingLevel : undefined;
    const initialThinking = thinkingLevel ?? spec?.thinkingLevel ?? defaultThinking ?? 'medium';
    const worker = surfaceId ? current || await this.workers.create({ projectId, provider: selected, model: model ?? spec?.model, thinkingLevel: initialThinking, role: 'main', name: 'Main '+surfaceId }) : await this.team.main(projectId, selected);
    const existing = [...this.connections.values()].find(c => c.worker.id === worker.id);
    if (existing) {
      if (sessionId && existing.sessionId === sessionId && (!existing.pid || existing.pid===pid)) return this.description(existing);
      throw problem('이 프로젝트의 Pi 지시 창이 이미 연결되어 있습니다.');
    }
    if (this.workers.children.has(worker.id) || this.workers.launching.has(worker.id) || busy.has(worker.status)) throw problem('이미 실행 중인 메인 워커에 Pi를 중복 연결할 수 없습니다.');
    if (surfaceId) this.workers.update(worker, { surfaceId, provider: selected });
    const connection = { id: crypto.randomBytes(24).toString('hex'), worker, project, sessionId, pid, surfaceId, seq: 0, events: new Set(), lastSourceEventSeq:0, requests: new Map(), response: null };
    connection.directory=path.join(this.workers.runtimeDir,'external-bridge',connection.id);for(const name of ['commands','events','requests','cancelled'])fs.mkdirSync(path.join(connection.directory,name),{recursive:true});
    const transport = { send: message => this.enqueue(connection, message), isAlive: () => this.connections.get(connection.id) === connection, forceStop() {}, close: async () => {} };
    const state = { transport, external: true, teamControllers: new Map(), resolve() {}, reject() {} }; state.ready = Promise.resolve(state); connection.state = state;
    this.connections.set(connection.id, connection); this.workers.children.set(worker.id, state);
    const effectiveThinking = thinkingLevel ?? defaultThinking ?? worker.thinkingLevel ?? 'medium';
    this.workers.update(worker, { external: true, externalConnected: true, status: 'idle', retry: null, thinkingLevel: effectiveThinking, ...(model ? { model } : {}) });
    return this.description(connection);
  }
  // capabilities.triad: 이 서버가 협의 이벤트(triad, purpose)와 주목도·모델 선택을 받는다는 표시.
  // capabilities.requestParts: 이 서버가 조각으로 나눠 쓴 요청 기록을 읽을 수 있다는 표시. Pi 콘솔은 이 표시가 있을 때만 그 형식으로 쓴다.
  description(c) { return { capabilities: { triad: 1, requestParts: 1 }, surfaceId: c.surfaceId, connectionId: c.id, workerId: c.worker.id, worker: c.worker, project: c.project, libraryRoot: this.library.root, runtimeDir:this.workers.runtimeDir, sessionFile: c.worker.sessionFile, peers: this.workers.peers(c.project.id, c.worker.id) }; }
  get(id) { const connection = this.connections.get(id); if (!connection) throw problem('Pi 연결이 없습니다. 다시 연결하세요.', 404); return connection; }
  enqueue(c, message) {
    this.store.debug?.write('bridge.command',{message},{context:{workerId:c.worker.id,projectId:c.project.id,runId:c.worker.runId,taskId:c.worker.taskId}});
    const packet = { seq: c.seq+1, message };
    atomic(path.join(c.directory,'commands',packet.seq+'.json'),packet);c.seq=packet.seq;c.pump?.();return true;
  }
  stream(id, res, after = 0) {
    const c=this.get(id),cursor=Number(after);
    if(!Number.isInteger(cursor)||cursor<0||cursor>c.seq)throw problem('Invalid command cursor',400);
    c.response?.end();res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',connection:'keep-alive'});res.write(': connected\n\n');
    c.response=res;let next=cursor+1,blocked=false,scheduled,ended=false;
    const pump=()=>{if(ended||blocked||scheduled)return;let count=0;while(next<=c.seq&&count++<128){const packet=JSON.parse(fs.readFileSync(path.join(c.directory,'commands',next+'.json'),'utf8'));next++;if(res.write(`id: ${packet.seq}\ndata: ${JSON.stringify(packet.message)}\n\n`)===false){blocked=true;return;}}if(next<=c.seq)scheduled=setImmediate(()=>{scheduled=undefined;pump();});};
    const drain=()=>{blocked=false;pump();};res.on('drain',drain);c.pump=pump;
    const heartbeat=setInterval(()=>{if(ended||blocked||res.destroyed||res.writableEnded||res.writableNeedDrain)return;try{if(res.write(': heartbeat\n\n')===false)blocked=true;}catch(error){this.store.debug?.write('bridge.heartbeat_error',{error},{level:'warn',context:{workerId:c.worker.id}});res.end();}},15000);heartbeat.unref();
    res.on('close',()=>{ended=true;clearInterval(heartbeat);clearImmediate(scheduled);res.off('drain',drain);if(c.response===res){c.response=null;c.pump=null;}this.store.debug?.write('bridge.stream_closed',{seq:c.seq,delivered:next-1},{context:{workerId:c.worker.id}});});pump();
  }
  ingest(id, input) {
    const c = this.get(id), events = input.events || [input.event];
    if (!Array.isArray(events)) throw problem('events must be an array', 400);
    for (const e of events) {
      if (!e || !allowed.has(e.type)) throw problem('Unsupported Pi event', 400);
      const eventId = e.sourceEventId || e.eventId;const sequenced=e.sourceEventSeq!==undefined;
      if(sequenced&&(!Number.isSafeInteger(e.sourceEventSeq)||e.sourceEventSeq<1))throw problem('Invalid source event sequence',400);
      if(sequenced&&e.sourceEventSeq<=c.lastSourceEventSeq)continue;
      if (eventId && (c.events.has(hash(eventId))||(!sequenced&&fs.existsSync(receipt(c,'events',eventId))))) {this.store.debug?.write('bridge.duplicate_event',{eventId,type:e.type},{context:{workerId:c.worker.id}});continue;}
      if (e.type === 'session_ready') {
        this.workers.update(c.worker, { ...(e.capabilities ? { capabilities: e.capabilities } : {}), ...(e.sessionFile ? { sessionFile: e.sessionFile } : {}), ...(e.systemPrompt ? { systemPrompt: e.systemPrompt } : {}), externalConnected: true });
      }
      if (e.type === 'user_message' || e.type === 'run_started') {
        if (!e.runId) throw problem('run start requires runId', 400);
        if (busy.has(c.worker.status) && c.worker.runId !== e.runId) throw problem('현재 실행이 끝나기 전에 새 실행을 시작할 수 없습니다.');
        if (c.worker.runId !== e.runId) this.workers.update(c.worker, { runId: e.runId, status: 'starting', output: '', error: null });
      }
      if (e.runId && c.worker.runId && e.runId !== c.worker.runId) throw problem('Stale Pi run event', 409);
      this.workers.applyExecutionEvent(c.worker, c.state, e);
      if(sequenced)c.lastSourceEventSeq=e.sourceEventSeq;
      if(eventId){if(!sequenced)atomic(receipt(c,'events',eventId),{received:true});remember(c.events,hash(eventId));}
    }
    return { received: true, workerId: c.worker.id };
  }
  request(id, { id: requestId, name, args = {} } = {}) {
    const c = this.get(id); if (!requestId) throw problem('request id is required', 400);
    const fingerprint=hash(JSON.stringify({name,args})),file=receipt(c,'requests',requestId),prior=c.requests.get(requestId);
    if(prior){if(prior.fingerprint!==fingerprint)throw problem('Request id was already used for different arguments');return prior.promise;}
    if(fs.existsSync(file)){const saved=JSON.parse(fs.readFileSync(file,'utf8'));if(saved.fingerprint!==fingerprint)throw problem('Request id was already used for different arguments');if(saved.state==='completed')return Promise.resolve(saved.result);if(saved.state==='failed')return Promise.reject(Object.assign(Error(saved.error.message),saved.error));throw problem('Previous request outcome is uncertain; automatic redispatch is forbidden.');}
    const controller=new AbortController();if(fs.existsSync(receipt(c,'cancelled',requestId)))controller.abort();
    atomic(file,{fingerprint,state:'pending'});
    const request={fingerprint,controller,settled:false};
    const promise=Promise.resolve().then(()=>{
      if(controller.signal.aborted)throw Object.assign(Error('Pi request cancelled'),{name:'AbortError'});
      if(name==='inbox')return {messages:(c.worker.inbox||[]).map(message=>({...message}))};
      if(name==='inbox_ack'){const ids=new Set(Array.isArray(args.ids)?args.ids:[]);c.worker.inbox=(c.worker.inbox||[]).filter(message=>!ids.has(message.id));this.store.save({worker:c.worker});return {acknowledged:true};}
      if(name==='peer_message')return this.workers.message({from:c.worker.id,to:args.recipient,text:args.message});
      return this.team.request(c.worker.id,name,args,{signal:controller.signal,onUpdate:result=>this.enqueue(c,{type:'team_progress',id:requestId,result})});
    }).then(result=>{atomic(file,{fingerprint,state:'completed',result});return result;},error=>{atomic(file,{fingerprint,state:'failed',error:{name:error.name,message:error.message,status:error.status}});throw error;}).finally(()=>{request.settled=true;c.requests.delete(requestId);});
    request.promise=promise;c.requests.set(requestId,request);return promise;
  }
  cancelRequest(id,requestId){const c=this.get(id);atomic(receipt(c,'cancelled',requestId),{cancelled:true});c.requests.get(requestId)?.controller.abort();return {cancelled:true};}
  async disconnect(id, { cancel = false } = {}) {
    const c = this.get(id);
    if (cancel) { for (const r of c.requests.values()) r.controller.abort(); await this.workers.cancel(c.worker.id); }
    c.response?.end();
    if (this.workers.children.get(c.worker.id) === c.state) this.workers.children.delete(c.worker.id);
    this.connections.delete(id);c.events.clear();c.pump=null;c.response=null;
    this.workers.update(c.worker, { externalConnected: false, ...(busy.has(c.worker.status) ? { status: 'interrupted', error: 'Pi 지시 창 연결이 종료되었습니다. 작업 기록은 보존됩니다.' } : {}) });
    return { disconnected: true };
  }
  async checkConnections() { for (const c of [...this.connections.values()]) if (c.pid && !this.isAlive(c.pid)) await this.disconnect(c.id); }
  async close() { clearInterval(this.liveness); for (const id of [...this.connections.keys()]) await this.disconnect(id); }
  stats(){const summary={connections:this.connections.size,openStreams:0,activeRequests:0,eventCacheEntries:0,commandsRecorded:0,sourceEventsThrough:0};for(const c of this.connections.values()){summary.openStreams+=c.response&&!c.response.destroyed?1:0;summary.activeRequests+=c.requests.size;summary.eventCacheEntries+=c.events.size;summary.commandsRecorded+=c.seq;summary.sourceEventsThrough+=c.lastSourceEventSeq;}return summary;}
  get busy() { return [...this.connections.values()].some(c => [...c.requests.values()].some(r => !r.settled)); }
}
