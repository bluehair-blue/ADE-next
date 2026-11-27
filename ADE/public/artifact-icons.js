// Presentation only: file classification does not change preview or execution policy.
const types={
 image:['이미지','<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/>'],
 document:['문서','<path d="M14 2H5v20h14V7zM14 2v5h5M8 12h8M8 16h8"/>'],
 pdf:['PDF','<path d="M14 2H5v20h14V7zM14 2v5h5M8 17l4-7 4 7M9 15h6"/>'],
 spreadsheet:['표','<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>'],
 presentation:['슬라이드','<path d="M3 4h18v13H3zM12 17v5M8 22l4-3 4 3M7 12V9M12 12V7M17 12v-2"/>'],
 video:['영상','<rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 6-4v12l-6-4"/>'],
 audio:['음성','<path d="M10 17V5l10-2v12M10 9l10-2"/><ellipse cx="7" cy="18" rx="3" ry="3"/><ellipse cx="17" cy="16" rx="3" ry="3"/>'],
 web:['웹','<rect x="2" y="3" width="20" height="18" rx="2"/><path d="M2 8h20M6 5.5h.1M9 5.5h.1m0 6-3 3 3 3m6-6 3 3-3 3"/>'],
 code:['코드','<path d="m8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18"/>'],
 data:['데이터','<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>'],
 archive:['압축','<path d="M14 2H5v20h14V7zM14 2v5h5M10 3v2m0 2v2m0 2v2m-1 3h3v3H9z"/>'],
 folder:['폴더','<path d="M2 6h8l2 3h10v11H2zM2 6V4h7l2 2h9v3"/>'],
 model:['3D·모델','<path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10"/>'],
 design:['디자인','<path d="m12 2 9 10-9 10L3 12zM3 12h18M12 2v20"/>'],
 font:['글꼴','<path d="m3 21 7-18 7 18M6 14h8M16 9h6M19 9v12M16 21h6"/>'],
 file:['파일','<path d="M14 2H5v20h14V7zM14 2v5h5"/>'],
};
const extensions={
 image:'png jpg jpeg gif webp avif svg bmp ico tiff tif heic heif',
 document:'txt md markdown mdx rtf doc docx odt pages tex log rst epub',pdf:'pdf',
 spreadsheet:'csv tsv xls xlsx xlsm ods numbers',presentation:'ppt pptx pps ppsx odp key',
 video:'mp4 webm mov avi mkv m4v ogv',audio:'mp3 wav ogg oga flac m4a aac opus aiff',
 web:'html htm',code:'js mjs cjs ts tsx jsx css scss sass less py pyw ps1 sh bash bat cmd c h cpp hpp cs java go rs rb php swift kt kts vue svelte ipynb',
 data:'json jsonl ndjson yaml yml toml xml sql db sqlite sqlite3 parquet arrow ini conf',
 archive:'zip 7z rar tar gz bz2 xz tgz zst',model:'glb gltf obj stl fbx blend onnx pt pth safetensors',
 design:'fig psd ai sketch xd drawio excalidraw mermaid mmd',font:'ttf otf woff woff2',
};
const byExtension=new Map(Object.entries(extensions).flatMap(([type,list])=>list.split(' ').map(ext=>[ext,type])));
const kinds={program:'web',html:'web',app:'web',text:null,table:'spreadsheet',sheet:'spreadsheet',slides:'presentation',markdown:'document',directory:'folder'};
export function artifactType(file={}){
 if(file.directory||file.isDirectory||file.type==='directory')return 'folder';
 const kind=String(file.kind||'').toLowerCase();
 if(Object.hasOwn(kinds,kind)&&kinds[kind])return kinds[kind];
 if(Object.hasOwn(types,kind)&&kind!=='file')return kind;
 const mime=String(file.mimeType||file.mime||file.contentType||'').split(';')[0].toLowerCase();
 if(mime.startsWith('image/'))return 'image';
 if(mime.startsWith('video/'))return 'video';
 if(mime.startsWith('audio/'))return 'audio';
 if(mime==='application/pdf')return 'pdf';
 if(/spreadsheet|excel|csv|tab-separated/.test(mime))return 'spreadsheet';
 if(/presentation|powerpoint/.test(mime))return 'presentation';
 if(/wordprocessing|msword|opendocument.text/.test(mime))return 'document';
 if(/html/.test(mime))return 'web';
 if(/json|yaml|toml|xml|sqlite|parquet/.test(mime))return 'data';
 if(/javascript/.test(mime))return 'code';
 if(/zip|compressed|x-tar/.test(mime))return 'archive';
 let name=file.path||file.name||'';
 if(!name&&file.url){try{name=new URL(file.url,'http://localhost').pathname;name=decodeURIComponent(name);}catch{}}
 const ext=String(name).split(/[\\/]/).pop().split('.').slice(1).pop()?.toLowerCase();
 return byExtension.get(ext)||(mime.startsWith('text/')||kind==='text'?'document':'file');
}
export function artifactLabel(file){return types[artifactType(file)][0];}
export function artifactIcon(file){const type=artifactType(file);return `<span class="artifact-icon type-${type}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false">${types[type][1]}</svg></span>`;}
export function artifactBadge(file){return `<span class="artifact-badge" title="${artifactLabel(file)}">${artifactIcon(file)}<span class="sr-only">${artifactLabel(file)}</span></span>`;}
