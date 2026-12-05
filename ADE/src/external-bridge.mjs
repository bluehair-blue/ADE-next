import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {defaultSelection,requireSelection} from './connections.mjs';
import {attachResumeWorkers,findSessionOccupant,sameFilePath,validateResumeFile} from './pi-resume-guard.mjs';
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const atomic=(file,value)=>{const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,file);};
const receipt=(c,kind,id)=>path.join(c.directory,kind,hash(id)+'.json');
const remember=(set,id)=>{set.add(id);if(set.size>256)set.delete(set.values().next().value);};

const busy = new Set(['running', 'starting', 'waiting_tool', 'cancelling']);
const allowed = new Set(['session_ready','user_message','run_started','run_finished','run_failed','cancelled','output','usage','native_session','message_received','message_queued','tool_start','tool_update','tool_end','tool_event','tool_error','terminal_output','preview','progress','work_summary','request','request_audit_updated','provider_waiting','provider_activity','files_changed','triad','purpose','triad_mode']);
const problem = (message, status = 409) => Object.assign(Error(message), { status });

/** External Pi sessions use the same Workers event reducer and Team state writer. */
export class ExternalBridge {
  constructor({ workers, store, library, team, resolveConversation = null, isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } } }) { Object.assign(this, { workers, store, library, team, resolveConversation, isAlive }); this.connections = new Map(); this.connecting = Promise.resolve(); this.liveness = setInterval(() => { void this.checkConnections().catch(error => this.store.event('bridge_error', { error: error.message })); }, 5000); this.liveness.unref(); }
  connect(args = {}) { const next = this.connecting.then(() => this.attach(args)); this.connecting = next.then(() => {}, () => {}); return next; }
  findSessionConnection(sessionFile, { exceptConnectionId, exceptWorkerId } = {}) {
    if (!sessionFile) return null;
    for (const c of this.connections.values()) {
      if (c.id === exceptConnectionId || c.worker.id === exceptWorkerId) continue;
      if (c.worker.sessionFile && sameFilePath(c.worker.sessionFile, sessionFile)) return c;
    }
    return null;
  }
  isWorkerIdle(worker) {
    if (!worker) return false;
    if (this.workers.children.has(worker.id) || this.workers.launching.has(worker.id) || busy.has(worker.status)) return false;
    return ![...this.connections.values()].some(c => c.worker.id === worker.id);
  }
  async attach({ projectId, provider, sessionId, model, thinkingLevel, pid, surfaceId, resumeKey } = {}) {
    if (surfaceId !== undefined && (typeof surfaceId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(surfaceId))) throw problem('Invalid surface id', 400);
    if (resumeKey !== undefined && (typeof resumeKey !== 'string' || !/^[a-f0-9]{64}$/.test(resumeKey))) throw problem('Invalid resume key', 400);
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
    // 이어가기(resumeKey)는 워커를 만들거나 상태를 바꾸기 전에 대화 존재·안전 경계·점유를 먼저 확인한다.
    let resolvedResume = null;
    if (resumeKey) {
      if (!this.resolveConversation) throw problem('이 서버는 대화 키로 이어가기를 지원하지 않습니다.', 501);
      const target = this.resolveConversation(resumeKey, { projects: this.library.list(), workers: this.store.state.workers });
      if (!target?.file) throw problem('이어갈 Pi 대화를 찾을 수 없습니다.', 404);
      const guardedProject = attachResumeWorkers([project], this.store.state.workers)[0];
      let verified;
      try { verified = validateResumeFile({ runtimeDir: this.workers.runtimeDir, project: guardedProject, sessionFile: target.file }); }
      catch (error) { throw problem(error.message, 400); }
      const activeConn = this.findSessionConnection(verified.file);
      const occupant = activeConn ? activeConn.worker : findSessionOccupant(guardedProject.resumeWorkers, verified.file);
      if (occupant) {
        const activeSurfaceId = activeConn ? (activeConn.surfaceId || 'main') : (occupant.activeSurfaceId || occupant.surfaceId || 'main');
        throw Object.assign(problem('다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.', 409), { code: 'SESSION_ACTIVE', surfaceId: activeSurfaceId });
      }
      resolvedResume = { file: verified.file, owner: verified.owner };
    }
    const projectMains = this.store.state.workers.filter(w => w.projectId === projectId && w.role === 'main');
    const ownerCandidate = resolvedResume ? projectMains.find(w => w.id === resolvedResume.owner && this.isWorkerIdle(w)) : null;
    const surfaceCandidate = surfaceId ? projectMains.find(w => w.surfaceId === surfaceId) : null;
    const current = resolvedResume
      ? ownerCandidate
      : this.store.state.workers.find(w => surfaceId ? w.projectId === projectId && w.surfaceId === surfaceId && w.role === 'main' : w.id === project.mainWorkerId);
    // 기록의 연결이 지금 설정에 없으면(이름을 바꿨거나 지웠으면) 기본 연결로 연다.
    const kept = current && this.workers.providers.some(p => p.id === current.provider) ? current.provider : undefined;
    const defaultMain = defaultSelection('main', this.workers.providers);
    const spec = provider || kept ? null : requireSelection('main', this.workers.providers), selected = provider || kept || spec.connection;
    const defaultThinking = selected === defaultMain?.connection ? defaultMain?.thinkingLevel : undefined;
    const initialThinking = thinkingLevel ?? spec?.thinkingLevel ?? defaultThinking ?? 'medium';
    let worker;
    if (resolvedResume) {
      worker = ownerCandidate || await this.workers.create({ projectId, provider: selected, model: model ?? spec?.model, thinkingLevel: initialThinking, role: 'main', name: surfaceId ? 'Main ' + surfaceId : 'Main' });
    } else if (surfaceId) {
      worker = current || await this.workers.create({ projectId, provider: selected, model: model ?? spec?.model, thinkingLevel: initialThinking, role: 'main', name: 'Main '+surfaceId });
    } else {
      const primary = await this.team.main(projectId, selected);
      const heldByOtherSurface = [...this.connections.values()].some(c => c.worker.id === primary.id && c.surfaceId !== surfaceId);
      worker = heldByOtherSurface
        ? (projectMains.find(w => w.id !== primary.id && this.isWorkerIdle(w)) || await this.workers.create({ projectId, provider: selected, model: model ?? spec?.model, thinkingLevel: initialThinking, role: 'main', name: 'Main' }))
        : primary;
    }
    const existing = [...this.connections.values()].find(c => c.worker.id === worker.id);
    if (existing) {
      if (sessionId && existing.sessionId === sessionId && (!existing.pid || existing.pid===pid)) return this.description(existing);
      throw problem('이 프로젝트의 Pi 지시 창이 이미 연결되어 있습니다.');
    }
    if (this.workers.children.has(worker.id) || this.workers.launching.has(worker.id) || busy.has(worker.status)) throw problem('이미 실행 중인 메인 워커에 Pi를 중복 연결할 수 없습니다.');
    // 다른 Pi 창이 이미 이 워커의 이전 sessionFile을 쓰고 있으면 중복 점유를 막기 위해 비우고 새 세션으로 시작한다.
    let sessionFileUpdate;
    if (resolvedResume) sessionFileUpdate = { sessionFile: resolvedResume.file };
    else if (worker.sessionFile && (this.findSessionConnection(worker.sessionFile, { exceptWorkerId: worker.id }) || findSessionOccupant(projectMains, worker.sessionFile, { ownWorkerId: worker.id }))) {
      sessionFileUpdate = { sessionFile: null };
    }
    if (surfaceId && !resolvedResume) this.workers.update(worker, { surfaceId, provider: selected });
    const connection = { id: crypto.randomBytes(24).toString('hex'), worker, project, sessionId, pid, surfaceId, seq: 0, events: new Set(), lastSourceEventSeq:0, requests: new Map(), response: null };
    connection.directory=path.join(this.workers.runtimeDir,'external-bridge',connection.id);for(const name of ['commands','events','requests','cancelled'])fs.mkdirSync(path.join(connection.directory,name),{recursive:true});
    const transport = { send: message => this.enqueue(connection, message), isAlive: () => this.connections.get(connection.id) === connection, forceStop() {}, close: async () => {} };
    const state = { transport, external: true, teamControllers: new Map(), resolve() {}, reject() {} }; state.ready = Promise.resolve(state); connection.state = state;
    this.connections.set(connection.id, connection); this.workers.children.set(worker.id, state);
    const effectiveThinking = thinkingLevel ?? defaultThinking ?? worker.thinkingLevel ?? 'medium';
    this.workers.update(worker, { external: true, externalConnected: true, activeSurfaceId: surfaceId || 'main', status: 'idle', retry: null, thinkingLevel: effectiveThinking, ...(provider ? { provider: selected } : {}), ...(model ? { model } : {}), ...(sessionFileUpdate || {}) });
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
        if (e.sessionFile) {
          const activeConn = this.findSessionConnection(e.sessionFile, { exceptConnectionId: c.id, exceptWorkerId: c.worker.id });
          const projectMains = this.store.state.workers.filter(w => w.projectId === c.project.id && w.role === 'main');
          const occupant = activeConn ? activeConn.worker : findSessionOccupant(projectMains, e.sessionFile, { ownWorkerId: c.worker.id });
          if (occupant) throw Object.assign(problem('다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.', 409), { code: 'SESSION_ACTIVE' });
        }
        const sessionPatch = e.sessionFile ? { sessionFile: e.sessionFile } : (e.awaitingInstruction ? { sessionFile: null } : {});
        this.workers.update(c.worker, { ...(e.capabilities ? { capabilities: e.capabilities } : {}), ...sessionPatch, ...(e.systemPrompt ? { systemPrompt: e.systemPrompt } : {}), externalConnected: true });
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
  // 같은 연결 안에서 /resume으로 세션을 바꾸기 전에 attach와 동일한 직렬화 큐에서 점유를 먼저 예약한다.
  reserveSession(connection, sessionFile) {
    const run = async () => {
      if (this.connections.get(connection.id) !== connection) throw problem('Pi 연결이 없습니다. 다시 연결하세요.', 404);
      if (typeof sessionFile !== 'string' || !sessionFile) throw problem('대화 파일 경로가 필요합니다.', 400);
      const guardedProject = attachResumeWorkers([connection.project], this.store.state.workers)[0];
      let verified;
      try { verified = validateResumeFile({ runtimeDir: this.workers.runtimeDir, project: guardedProject, sessionFile }); }
      catch (error) { throw problem(error.message, 400); }
      const activeConn = this.findSessionConnection(verified.file, { exceptConnectionId: connection.id, exceptWorkerId: connection.worker.id });
      const occupant = activeConn ? activeConn.worker : findSessionOccupant(guardedProject.resumeWorkers, verified.file, { ownWorkerId: connection.worker.id });
      if (occupant) throw Object.assign(problem('다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.', 409), { code: 'SESSION_ACTIVE' });
      this.workers.update(connection.worker, { sessionFile: verified.file });
      return { reserved: true, sessionFile: verified.file };
    };
    const next = this.connecting.then(run);
    this.connecting = next.then(() => {}, () => {});
    return next;
  }
  request(id, { id: requestId, name, args = {} } = {}) {
    const c = this.get(id); if (!requestId) throw problem('request id is required', 400);
    if (name === 'reserve_session') return this.reserveSession(c, args?.sessionFile);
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
    this.workers.update(c.worker, { externalConnected: false, activeSurfaceId: null, ...(busy.has(c.worker.status) ? { status: 'interrupted', error: 'Pi 지시 창 연결이 종료되었습니다. 작업 기록은 보존됩니다.' } : {}) });
    return { disconnected: true };
  }
  async checkConnections() { for (const c of [...this.connections.values()]) if (c.pid && !this.isAlive(c.pid)) await this.disconnect(c.id); }
  async close() { clearInterval(this.liveness); for (const id of [...this.connections.keys()]) await this.disconnect(id); }
  stats(){const summary={connections:this.connections.size,openStreams:0,activeRequests:0,eventCacheEntries:0,commandsRecorded:0,sourceEventsThrough:0};for(const c of this.connections.values()){summary.openStreams+=c.response&&!c.response.destroyed?1:0;summary.activeRequests+=c.requests.size;summary.eventCacheEntries+=c.events.size;summary.commandsRecorded+=c.seq;summary.sourceEventsThrough+=c.lastSourceEventSeq;}return summary;}
  get busy() { return [...this.connections.values()].some(c => [...c.requests.values()].some(r => !r.settled)); }
}
