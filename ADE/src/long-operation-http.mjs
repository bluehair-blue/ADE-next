import {EnvHttpProxyAgent, fetch as undiciFetch} from 'undici';

// Scope response waiting policy to ADE operations. Connection establishment and
// explicit AbortSignals still work; this transport never retries a request.
export function createLongOperationTransport({factory} = {}) {
 const noProxy=[process.env.no_proxy??process.env.NO_PROXY??'','localhost','127.0.0.1','[::1]'].filter(Boolean).join(',');
 const dispatcher = new EnvHttpProxyAgent({headersTimeout:0,bodyTimeout:0,noProxy,...(factory?{factory}:{})});
 return {
  fetch:(input,init={})=>undiciFetch(input,{...init,dispatcher}),
  close:()=>dispatcher.close(),
 };
}
const transport=createLongOperationTransport();
export const longOperationFetch=transport.fetch;
