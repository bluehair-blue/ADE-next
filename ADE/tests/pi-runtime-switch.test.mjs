import test from 'node:test';
import assert from 'node:assert/strict';
import {createPiRuntimeSwitch} from '../src/pi-runtime-switch.mjs';

function runtime(name){return {
 session:{name},services:{cwd:name},disposed:false,
 setRebindSession(callback){this.rebind=callback;},
 setBeforeSessionInvalidate(callback){this.invalidate=callback;},
 async newSession(){this.invalidate?.();this.session={name:this.services.cwd+' new'};await this.rebind?.(this.session);return {cancelled:false};},
 dispose(){this.disposed=true;},
 identity(){return this;},
};}

test('facade forwards runtime APIs and native session changes after replacement',async()=>{
 const old=runtime('old'),next=runtime('next'),host=createPiRuntimeSwitch(old),seen=[];
 host.setBeforeSessionInvalidate(()=>seen.push('invalidate'));
 host.setRebindSession(session=>seen.push(session.name));
 const identity=host.identity;
 assert.equal(identity(),old);
 assert.equal(await host.replace(next),old);
 assert.equal(host.session,next.session);assert.equal(host.services,next.services);
 assert.equal(identity(),next);assert.equal(old.rebind,undefined);assert.equal(old.invalidate,undefined);
 assert.equal(old.disposed,false);assert.equal(next.disposed,false);
 await host.newSession();
 assert.deepEqual(seen,['invalidate','next','invalidate','next new']);
 host.dispose();assert.equal(next.disposed,true);assert.equal(old.disposed,false);
});

test('failed replacement restores previous runtime and rebinds its UI without disposing either',async()=>{
 const old=runtime('old'),next=runtime('next'),host=createPiRuntimeSwitch(old),seen=[];
 host.setRebindSession(session=>{seen.push(session.name);if(session.name==='next')throw Error('bind failed');});
 await assert.rejects(host.replace(next),/bind failed/);
 assert.equal(host.session,old.session);assert.deepEqual(seen,['next','old']);
 assert.equal(next.rebind,undefined);assert.equal(old.disposed,false);assert.equal(next.disposed,false);
 await host.newSession();assert.equal(host.session.name,'old new');
});

test('replacement prevents concurrent replacement and lifecycle mutations',async()=>{
 const host=createPiRuntimeSwitch(runtime('old'));let release;
 host.setRebindSession(()=>new Promise(resolve=>{release=resolve;}));
 const pending=host.replace(runtime('next'));
 await assert.rejects(host.replace(runtime('other')),/already in progress/);
 assert.throws(()=>host.newSession(),/in progress/);
 assert.throws(()=>host.dispose(),/in progress/);
 release();await pending;
});

test('rollback errors retain both causes and point the facade at the old runtime',async()=>{
 const old=runtime('old'),host=createPiRuntimeSwitch(old);
 host.setRebindSession(session=>{throw Error(session.name);});
 await assert.rejects(host.replace(runtime('next')),error=>error instanceof AggregateError&&error.errors.map(item=>item.message).join(',')==='next,old');
 assert.equal(host.session,old.session);
});
