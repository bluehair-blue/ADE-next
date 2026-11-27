import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
const root=new URL('../',import.meta.url),dest=new URL('public/vendor/',root);
const files=[['marked','lib/marked.esm.js','marked.js'],['dompurify','dist/purify.es.mjs','purify.js'],['turndown','lib/turndown.browser.es.js','turndown.js'],['turndown-plugin-gfm','lib/turndown-plugin-gfm.browser.es.js','turndown-gfm.js']];
files.push(['@highlightjs/cdn-assets','es/highlight.min.js','highlight.js'],['@highlightjs/cdn-assets','es/languages/powershell.min.js','highlight-powershell.js']);
await fs.mkdir(dest,{recursive:true});
let index='# Markdown browser dependencies\n\nCanonical runtime assets for the shared Markdown renderer. Reproduce with `npm ci` then `npm run markdown:assets`. Pinned versions and integrity are in package-lock.json. Browser module names are kept stable for imports; no CDN is used. Source packages and licenses are retained below.\n\n';
for(const[pkg,source,target]of files){
 const base=new URL(`node_modules/${pkg}/`,root),{version}=JSON.parse(await fs.readFile(new URL('package.json',base),'utf8'));
 const bytes=await fs.readFile(new URL(source,base));await fs.writeFile(new URL(target,dest),bytes);
 const license=target.replace('.js','.LICENSE');await fs.copyFile(new URL('LICENSE',base),new URL(license,dest));
 index+=`- [${pkg} ${version}](${target}) · [license](${license}) · SHA256 ${createHash('sha256').update(bytes).digest('hex')}\n`;
}
index+='\nVerified generation/update: '+new Date().toISOString()+' (UTC). Previous versions are recoverable through Git and the package lock.\n';
await fs.writeFile(new URL('INDEX.md',dest),index);
