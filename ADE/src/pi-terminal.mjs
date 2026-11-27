import {ProcessTerminal} from '@earendil-works/pi-tui';
const clean=value=>String(value).replace(/[\x00-\x1f\x7f]/g,'');
export const piWindowTitlePrefix=pid=>`ADE Pi [${pid}]`;
export class AdePiTerminal extends ProcessTerminal{
 constructor({projectName,pid=process.pid,titleWriter}={}){super();this.projectName=clean(projectName||'');this.pid=pid;this.titleWriter=titleWriter;}
 setTitle(title){const value=`${piWindowTitlePrefix(this.pid)} · ${this.projectName} · ${clean(title)}`;if(this.titleWriter)this.titleWriter(value);else super.setTitle(value);}
}
