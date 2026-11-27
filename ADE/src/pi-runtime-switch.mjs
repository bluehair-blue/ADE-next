/** Keep InteractiveMode bound to one host while replacing a prebuilt runtime.
 * The caller owns quiescing, shutdown events, persistence, and disposing runtimes.
 * Neither runtime is disposed here, so a failed UI bind can restore the old one.
 */
export function createPiRuntimeSwitch(initialRuntime) {
 let current=initialRuntime,rebind,beforeInvalidate,replacing=false;
 const lifecycle=new Set(['newSession','fork','switchSession','importFromJsonl','dispose']);
 const attach=runtime=>{runtime.setBeforeSessionInvalidate(beforeInvalidate);runtime.setRebindSession(rebind);};
 const detach=runtime=>{runtime.setBeforeSessionInvalidate(undefined);runtime.setRebindSession(undefined);};
 const controls={
  setRebindSession(callback){rebind=callback;current.setRebindSession(callback);},
  setBeforeSessionInvalidate(callback){beforeInvalidate=callback;current.setBeforeSessionInvalidate(callback);},
  async replace(nextRuntime){
   if(replacing)throw Error('Pi runtime replacement is already in progress.');
   if(nextRuntime===current)return current;
   if(!nextRuntime?.session||typeof nextRuntime.setRebindSession!=='function'||typeof nextRuntime.setBeforeSessionInvalidate!=='function')throw TypeError('A prepared Pi runtime is required.');
   replacing=true;const previous=current;let invalidated=false;
   try{
    attach(nextRuntime);
    // The SDK requires this UI teardown to remain synchronous.
    invalidated=true;beforeInvalidate?.();
    current=nextRuntime;
    await rebind?.(nextRuntime.session);
    detach(previous);
    return previous;
   }catch(error){
    current=previous;
    try{
     detach(nextRuntime);attach(previous);
     if(invalidated)await rebind?.(previous.session);
    }catch(rollbackError){
     throw new AggregateError([error,rollbackError],'Pi runtime replacement failed and the previous UI could not be rebound.',{cause:error});
    }
    throw error;
   }finally{replacing=false;}
  },
 };
 return new Proxy(controls,{
  get(target,key){
   if(Object.hasOwn(target,key))return target[key];
   const value=Reflect.get(current,key,current);
   if(typeof value!=='function')return value;
   return (...args)=>{
    if(replacing&&lifecycle.has(key))throw Error('Pi runtime replacement is in progress.');
    return Reflect.apply(Reflect.get(current,key,current),current,args);
   };
  },
  set(_target,key,value){return Reflect.set(current,key,value,current);},
  has(target,key){return Reflect.has(target,key)||Reflect.has(current,key);},
 });
}
