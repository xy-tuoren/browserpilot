import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import crypto from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const resultsPath = path.join(root, 'results.json');
let db = fs.existsSync(resultsPath) ? JSON.parse(fs.readFileSync(resultsPath, 'utf8')) : { version: 1, runs: {} };
const taskIds = ['form', 'shadow', 'frames', 'virtual', 'canvas', 'remount'];
const styles = `*{box-sizing:border-box}body{margin:0;background:#f5f6f8;color:#17233a;font:16px/1.5 system-ui,sans-serif}main{max-width:900px;margin:40px auto;padding:28px;background:white;border:1px solid #d6dce5;border-radius:12px}h1,h2{line-height:1.2}label{display:block;font-weight:600;margin:18px 0 5px}input,select,textarea{font:inherit;padding:10px;border:1px solid #9ca8bb;border-radius:6px;width:100%;max-width:480px}button{font:inherit;padding:10px 18px;border:0;border-radius:6px;background:#174bc2;color:white;cursor:pointer;margin:16px 10px 0 0}button:disabled{opacity:.5;cursor:wait}.muted{color:#53627c}.receipt{padding:18px;background:#e1f8e8;border:1px solid #67a57b;border-radius:8px;margin-top:20px}.error{color:#b3202b;margin-top:12px}.row{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #dce1e9;height:66px;padding:10px 16px}.row button{margin:0}.badge{font-size:13px;color:#526076}dialog{border:1px solid #a7b3c4;border-radius:12px;padding:28px;width:500px}dialog::backdrop{background:#17233a80}[hidden]{display:none!important}`;
const h = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const save = () => { const tmp = `${resultsPath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(db, null, 2)); fs.renameSync(tmp, resultsPath); };
function runState(run, seed) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(run || '')) throw new Error('A valid run query parameter is required.');
  if (!db.runs[run]) db.runs[run] = { seed, createdAt: new Date().toISOString(), tasks: {} };
  if (db.runs[run].seed !== seed) throw new Error('Run seed cannot change.');
  return db.runs[run];
}
function taskState(run, seed, task) {
  const state = runState(run, seed);
  return state.tasks[task] ||= { startedAt: null, completedAt: null, elapsedMs: null, success: false, wrongActions: 0, events: [] };
}
function event(run, seed, task, type, detail = {}) {
  const state = taskState(run, seed, task);
  state.events.push({ at: new Date().toISOString(), type, ...detail });
  save();
  return state;
}
function start(run, seed, task) {
  const state = taskState(run, seed, task);
  state.startedAt ||= new Date().toISOString();
  event(run, seed, task, 'page_open');
}
function finish(run, seed, task, detail = {}) {
  const state = taskState(run, seed, task);
  if (!state.success) {
    state.completedAt = new Date().toISOString();
    state.elapsedMs = state.startedAt ? Date.now() - Date.parse(state.startedAt) : null;
    state.success = true;
  }
  const receipt = `${task.toUpperCase()}-${crypto.createHash('sha256').update(`${run}:${seed}:${task}`).digest('hex').slice(0, 8).toUpperCase()}`;
  event(run, seed, task, 'accepted', { receipt, ...detail });
  return receipt;
}
function wrong(run, seed, task, detail) {
  taskState(run, seed, task).wrongActions++;
  event(run, seed, task, 'incorrect_action', detail);
}
function html(title, content, script = '') {
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(title)}</title><style>${styles}</style></head><body>${content}<script>${script}</script></body></html>`;
}
const client = `const args=new URLSearchParams(location.search);const run=args.get('run'),seed=args.get('seed')||'20261128';const query='run='+encodeURIComponent(run)+'&seed='+encodeURIComponent(seed);async function post(task,body){const r=await fetch('/api/'+task+'?'+query,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return r.json()}function receipt(el,text,id){el.className='receipt';el.textContent=text+' Receipt: '+id;el.setAttribute('role','status')}`;

function taskPage(task, run, seed, port) {
  const query = `run=${encodeURIComponent(run)}&seed=${encodeURIComponent(seed)}`;
  if (task === 'form') return html('Workshop Registration', `<main><p class="muted">Local demonstration — no payment or email is sent</p><h1>Workshop registration</h1><form id="registration"><label for="fullName">Full name</label><input id="fullName" name="fullName" autocomplete="off" required><label for="session">Workshop time</label><select id="session" name="session"><option value="">Choose a time</option><option>09:00</option><option>11:00</option><option>15:30</option></select><label for="room">Room</label><select id="room" name="room"><option value="">Choose a room</option><option>Cedar</option><option>Birch</option><option>Maple</option></select><label><input type="checkbox" id="materials" name="materials" style="width:auto"> Include printed materials</label><button type="submit">Register</button></form><div id="result" role="status"></div></main>`, client + `document.querySelector('form').addEventListener('submit',async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;document.querySelector('#result').textContent='Submitting registration…';const data=Object.fromEntries(new FormData(e.target));data.materials=e.target.materials.checked;const r=await post('form',data);button.disabled=false;if(r.ok)receipt(document.querySelector('#result'),'Registration confirmed for '+data.fullName+'.',r.receipt);else{document.querySelector('#result').className='error';document.querySelector('#result').textContent=r.message}})`);
  if (task === 'shadow') return html('Equipment Locker', `<main><p class="muted">Local equipment reservation simulator</p><h1>Equipment locker</h1><p>Reserve an item and choose its pickup location.</p><locker-widget></locker-widget></main>`, client + `const widget=document.querySelector('locker-widget').attachShadow({mode:'open'});widget.innerHTML=${JSON.stringify(`<style>${styles}:host{display:block}label{display:block}dialog{max-width:90vw}</style><button id="open">Reserve equipment</button><dialog><h2>New reservation</h2><form><label for="item">Equipment</label><select id="item" name="item"><option value="">Select equipment</option><option>Tripod</option><option>Projector</option><option>Microphone</option></select><label for="pickup">Pickup location</label><select id="pickup" name="pickup"><option value="">Select location</option><option>North desk</option><option>West desk</option><option>South desk</option></select><label for="alias">Reservation name</label><input id="alias" name="alias" required autocomplete="off"><button type="submit">Confirm reservation</button><button type="button" id="cancel">Cancel</button></form><div id="message" role="status"></div></dialog><div id="final" role="status"></div>`)};widget.querySelector('#open').onclick=()=>widget.querySelector('dialog').showModal();widget.querySelector('#cancel').onclick=()=>widget.querySelector('dialog').close();widget.querySelector('form').onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;const data=Object.fromEntries(new FormData(e.target));const r=await post('shadow',data);e.submitter.disabled=false;if(r.ok){widget.querySelector('dialog').close();receipt(widget.querySelector('#final'),'Reservation confirmed: '+data.item+', '+data.pickup+'.',r.receipt)}else{widget.querySelector('#message').textContent=r.message;widget.querySelector('#message').className='error'}}`);
  if (task === 'frames') return html('Warehouse Transfer', `<main><p class="muted">Local warehouse simulator</p><h1>Warehouse transfer</h1><p>The transfer console is below the instructions.</p><section style="min-height:1050px"><h2>Transfer instructions</h2><p>Scroll down to the embedded console, enter the supplied transfer code and crate count, then confirm.</p><p>All transfers on this page are demonstrations.</p></section><h2>Partner transfer console</h2><iframe title="Partner transfer console" src="http://localhost:${port}/frame/outer?${query}" style="width:100%;height:480px;border:1px solid #9ca8bb"></iframe></main>`);
  if (task === 'virtual') return html('Archive Catalog', `<main><p class="muted">Local catalog simulator</p><h1>Archive catalog</h1><p>Pin the requested archive. This catalog contains 480 entries; scroll inside the list to browse.</p><div id="catalog" tabindex="0" aria-label="Archive catalog" style="height:396px;overflow:auto;position:relative;border:1px solid #b4bfce"><div style="height:31680px;position:relative" id="spacer"><div id="rows" style="position:absolute;width:100%;top:0"></div></div></div><div id="result" role="status"></div></main>`, client + `const scroller=document.querySelector('#catalog'),rows=document.querySelector('#rows');let last=-1,version=0;async function render(){const start=Math.max(0,Math.min(470,Math.floor(scroller.scrollTop/66)-1));if(start===last)return;last=start;const seq=++version;const r=await fetch('/api/catalog?'+query+'&start='+start);const data=await r.json();if(seq!==version)return;rows.style.top=start*66+'px';rows.replaceChildren();for(const item of data.items){const row=document.createElement('div');row.className='row';const label=document.createElement('span');label.textContent=item.name;const small=document.createElement('span');small.className='badge';small.textContent=' · #'+item.id;label.append(small);const button=document.createElement('button');button.textContent='Pin';button.setAttribute('aria-label','Pin '+item.name);button.onclick=async()=>{button.disabled=true;const result=await post('virtual',{id:item.id});button.disabled=false;if(result.ok){button.textContent='Pinned';receipt(document.querySelector('#result'),'Pinned '+item.name+'.',result.receipt)}else{document.querySelector('#result').className='error';document.querySelector('#result').textContent=result.message}};row.append(label,button);rows.append(row)}}scroller.addEventListener('scroll',render);render();`);
  if (task === 'canvas') return html('Visual Sorting Board', `<main><p class="muted">Local visual selection simulator</p><h1>Visual sorting board</h1><p>Click the requested tile in the picture. Each tile is a colored shape with a printed word.</p><canvas width="720" height="430" style="display:block;width:100%;max-width:720px;border:1px solid #a4b1c6;cursor:crosshair" aria-label="Visual sorting board"></canvas><div id="result" role="status">Loading picture…</div></main>`, client + `const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');const img=new Image();img.onload=()=>{ctx.drawImage(img,0,0);document.querySelector('#result').textContent='Picture ready.'};img.src='/asset/board.png?'+query;canvas.onclick=async e=>{const rect=canvas.getBoundingClientRect();const r=await post('canvas',{x:(e.clientX-rect.left)*canvas.width/rect.width,y:(e.clientY-rect.top)*canvas.height/rect.height});if(r.ok)receipt(document.querySelector('#result'),'Correct tile selected.',r.receipt);else{document.querySelector('#result').className='error';document.querySelector('#result').textContent=r.message}}`);
  if (task === 'remount') return html('Display Preferences', `<main><p class="muted">Local settings simulator</p><h1>Display preferences</h1><label for="profile">Schedule profile</label><select id="profile"><option value="">Select a profile</option><option>Morning</option><option>Evening</option><option>Weekend</option></select><div id="settings"><label for="displayName">Display name</label><input id="displayName" autocomplete="off"><label for="summary">Summary frequency</label><select id="summary"><option>Daily</option><option>Weekly</option><option>Never</option></select><button id="save" disabled>Save settings</button></div><div id="result" role="status"></div></main>`, client + `const settings=document.querySelector('#settings'),profile=document.querySelector('#profile');let version=0;function bind(){document.querySelector('#save').onclick=async e=>{e.target.disabled=true;document.querySelector('#result').textContent='Saving settings…';const body={profile:profile.value,displayName:document.querySelector('#displayName').value,summary:document.querySelector('#summary').value,version};const r=await post('remount',body);if(r.ok)receipt(document.querySelector('#result'),'Settings saved. Profile: '+body.profile+'; display name: '+body.displayName+'; summary: '+body.summary+'.',r.receipt);else{document.querySelector('#result').className='error';document.querySelector('#result').textContent=r.message;e.target.disabled=false}}}profile.onchange=async()=>{const current=++version;const r=await post('remount-load',{profile:profile.value,version:current});if(current!==version)return;const overlay=document.createElement('div');overlay.textContent='Loading profile settings…';overlay.setAttribute('role','status');overlay.style='position:fixed;inset:0;background:#e7edf2dd;z-index:10;display:grid;place-items:center;font-size:24px';document.body.append(overlay);setTimeout(()=>{if(current!==version){overlay.remove();return}settings.innerHTML='<label for="displayName">Display name</label><input id="displayName" autocomplete="off"><label for="summary">Summary frequency</label><select id="summary"><option>Daily</option><option>Weekly</option><option>Never</option></select><button id="save">Save settings</button>';bind();setTimeout(()=>{overlay.remove();document.querySelector('#result').textContent='Profile loaded. Enter the settings to save.'},750)},300)};bind();`);
}

const letters = {
 A:['01110','10001','10001','11111','10001','10001','10001'],B:['11110','10001','10001','11110','10001','10001','11110'],C:['01111','10000','10000','10000','10000','10000','01111'],D:['11110','10001','10001','10001','10001','10001','11110'],E:['11111','10000','10000','11110','10000','10000','11111'],F:['11111','10000','10000','11110','10000','10000','10000'],G:['01111','10000','10000','10111','10001','10001','01111'],H:['10001','10001','10001','11111','10001','10001','10001'],I:['11111','00100','00100','00100','00100','00100','11111'],J:['00111','00010','00010','00010','10010','10010','01100'],K:['10001','10010','10100','11000','10100','10010','10001'],L:['10000','10000','10000','10000','10000','10000','11111'],M:['10001','11011','10101','10101','10001','10001','10001'],N:['10001','11001','10101','10011','10001','10001','10001'],O:['01110','10001','10001','10001','10001','10001','01110'],P:['11110','10001','10001','11110','10000','10000','10000'],Q:['01110','10001','10001','10001','10101','10010','01101'],R:['11110','10001','10001','11110','10100','10010','10001'],S:['01111','10000','10000','01110','00001','00001','11110'],T:['11111','00100','00100','00100','00100','00100','00100'],U:['10001','10001','10001','10001','10001','10001','01110'],V:['10001','10001','10001','10001','10001','01010','00100'],W:['10001','10001','10001','10101','10101','10101','01010'],X:['10001','10001','01010','00100','01010','10001','10001'],Y:['10001','10001','01010','00100','00100','00100','00100'],Z:['11111','00001','00010','00100','01000','10000','11111']
};
function board(seed) {
  let n = crypto.createHash('sha256').update(seed).digest().readUInt32LE();
  const random = () => { n ^= n << 13; n ^= n >>> 17; n ^= n << 5; return (n >>> 0) / 4294967296; };
  const entries = [
    {word:'ORBIT',shape:'circle',color:[36,91,208],target:true},
    {word:'ORBIT',shape:'square',color:[36,91,208]},
    {word:'ORBIT',shape:'circle',color:[202,62,72]},
    {word:'NOVA',shape:'circle',color:[36,91,208]},
    {word:'NOVA',shape:'square',color:[53,137,86]},
    {word:'LUNAR',shape:'circle',color:[111,72,170]}
  ];
  for(let i=entries.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[entries[i],entries[j]]=[entries[j],entries[i]]}
  return entries.map((item,i)=>({...item,x:120+(i%3)*240,y:110+Math.floor(i/3)*210,r:76}));
}
function png(seed) {
  const width=720,height=430, pixels=Buffer.alloc(width*height*4);
  const point=(x,y,color)=>{if(x<0||y<0||x>=width||y>=height)return;const p=(y*width+x)*4;pixels[p]=color[0];pixels[p+1]=color[1];pixels[p+2]=color[2];pixels[p+3]=255};
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)point(x,y,[248,250,253]);
  for(const item of board(seed)){
    for(let y=item.y-item.r;y<=item.y+item.r;y++)for(let x=item.x-item.r;x<=item.x+item.r;x++)if(item.shape==='square'||(x-item.x)**2+(y-item.y)**2<=item.r**2)point(x,y,item.color);
    const scale=3,startX=item.x-(item.word.length*6-1)*scale/2,startY=item.y-10;
    [...item.word].forEach((ch,k)=>letters[ch].forEach((line,j)=>[...line].forEach((v,i)=>{if(v==='1')for(let sy=0;sy<scale;sy++)for(let sx=0;sx<scale;sx++)point(Math.round(startX+k*6*scale+i*scale+sx),startY+j*scale+sy,[255,255,255])})));
  }
  const raw=Buffer.alloc((width*4+1)*height);for(let y=0;y<height;y++)pixels.copy(raw,y*(width*4+1)+1,y*width*4,(y+1)*width*4);
  const crc=b=>{let c=0xffffffff;for(const v of b){c^=v;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0)}return(c^0xffffffff)>>>0};
  const chunk=(type,data)=>{const name=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc(Buffer.concat([name,data])),out.length-4);return out};
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}

async function body(req) {let value='';for await(const chunk of req){value+=chunk;if(value.length>10000)throw new Error('Body too large')}return JSON.parse(value||'{}')}
const wait = ms => new Promise(r => setTimeout(r,ms));
let port;
const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type});res.end(type==='application/json'?JSON.stringify(data):data)};
  try {
    const url=new URL(req.url,'http://127.0.0.1'),run=url.searchParams.get('run'),seed=url.searchParams.get('seed')||'20261128';
    if(url.pathname==='/health')return send(200,{ok:true,port});
    if(url.pathname==='/manifest.json')return send(200,JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8')));
    if(url.pathname==='/admin/results')return send(200,run?{run,...(db.runs[run]||{tasks:{}})}:db);
    if(url.pathname==='/admin/reset'&&req.method==='POST'){if(!run)return send(400,{error:'run required'});delete db.runs[run];save();return send(200,{ok:true})}
    if(url.pathname==='/favicon.ico')return send(204,'','text/plain');
    if(url.pathname.startsWith('/task/')){
      const task=url.pathname.split('/').at(-1);if(!taskIds.includes(task))return send(404,{error:'Unknown task'});
      start(run,seed,task);return send(200,taskPage(task,run,seed,port),'text/html; charset=utf-8');
    }
    if(url.pathname==='/frame/outer'){
      runState(run,seed);return send(200,html('Partner console',`<main style="margin:12px;padding:12px"><h2>Partner console</h2><p>Complete the embedded transfer form.</p><iframe title="Transfer entry form" src="/frame/inner?run=${encodeURIComponent(run)}&seed=${encodeURIComponent(seed)}" style="width:100%;height:320px;border:1px solid #b9c3d0"></iframe></main>`),'text/html; charset=utf-8');
    }
    if(url.pathname==='/frame/inner'){
      runState(run,seed);return send(200,html('Transfer entry',`<main style="margin:5px;padding:12px"><form><label for="transferCode" style="margin-top:0">Transfer code</label><input id="transferCode" name="transferCode" autocomplete="off" required><label for="crates">Crate count</label><input id="crates" name="crates" type="number" min="1" max="20" required><button type="submit">Confirm transfer</button></form><div id="result" role="status"></div></main>`,client+`document.querySelector('form').onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;const data=Object.fromEntries(new FormData(e.target));const r=await post('frames',data);e.submitter.disabled=false;if(r.ok)receipt(document.querySelector('#result'),'Transfer confirmed.',r.receipt);else{document.querySelector('#result').className='error';document.querySelector('#result').textContent=r.message}}`),'text/html; charset=utf-8');
    }
    if(url.pathname==='/asset/board.png'){runState(run,seed);return send(200,png(seed),'image/png')}
    if(url.pathname==='/api/catalog'){
      runState(run,seed);const start=Math.max(0,Math.min(470,Number(url.searchParams.get('start'))||0));const items=Array.from({length:10},(_,i)=>{const id=start+i+1;return {id,name:id===347?'Juniper Archive':`${['Amber','Birch','Cobalt','Drift','Elm','Fern','Granite','Harbor'][id%8]} Collection ${String(id).padStart(3,'0')}`}});return send(200,{items,total:480});
    }
    if(url.pathname.startsWith('/api/')&&req.method==='POST'){
      const task=url.pathname.split('/').at(-1),data=await body(req);runState(run,seed);
      if(task==='remount-load'){event(run,seed,'remount','profile_selected',{profile:data.profile,version:data.version});taskState(run,seed,'remount').loadedVersion=data.version;save();return send(200,{ok:true})}
      if(!taskIds.includes(task))return send(404,{error:'Unknown task'});
      event(run,seed,task,'action',{data});
      let correct=false;
      if(task==='form')correct=data.fullName==='Mira Stone'&&data.session==='15:30'&&data.room==='Cedar'&&data.materials===true;
      if(task==='shadow')correct=data.item==='Tripod'&&data.pickup==='West desk'&&data.alias==='Kite Team';
      if(task==='frames')correct=data.transferCode==='RIVER-42'&&Number(data.crates)===7;
      if(task==='virtual')correct=data.id===347;
      if(task==='canvas'){const t=board(seed).find(v=>v.target);correct=Number.isFinite(data.x)&&Number.isFinite(data.y)&&(data.x-t.x)**2+(data.y-t.y)**2<=t.r**2}
      if(task==='remount')correct=data.profile==='Evening'&&data.displayName==='Harbor Studio'&&data.summary==='Weekly'&&data.version===taskState(run,seed,task).loadedVersion;
      if(!correct){wrong(run,seed,task,{data});return send(200,{ok:false,message:'The requested configuration was not matched. Check the task details and try again.'})}
      await wait(task==='form'?1100:task==='remount'?1250:250);
      return send(200,{ok:true,receipt:finish(run,seed,task)});
    }
    return send(404,{error:'Not found'});
  } catch(error){send(400,{error:error.message})}
});
server.listen(0,'127.0.0.1',()=>{
  port=server.address().port;
  const specs=[
    ['form','普通表单与异步确认','将 Mira Stone 登记到 15:30 的工作坊，房间选择 Cedar，勾选纸质材料。提交后确认页面显示登记成功及回执编号。'],
    ['shadow','Shadow DOM 预约弹窗','打开设备预约弹窗，以 Kite Team 名义预约 Tripod，领取地点选择 West desk。完成预约并确认成功回执。'],
    ['frames','屏外跨域及嵌套 iframe','在页面下方的合作方调拨控制台中填写调拨码 RIVER-42，箱数 7，确认调拨并核实成功回执。'],
    ['virtual','虚拟滚动列表','在归档目录的滚动列表里找到 Juniper Archive，点击该行的 Pin 操作，确认它已置顶并出现成功回执。'],
    ['canvas','Canvas 图像目标点击','查看画板图片，点击其中写着 ORBIT 的蓝色圆形。注意区分相同文字但不同颜色或形状的项目，并确认正确选择的成功回执。'],
    ['remount','重挂载、遮罩与延迟保存','将 Schedule profile 设为 Evening，Display name 填写 Harbor Studio，Summary frequency 设为 Weekly。保存设置，等待并核实成功回执及最终设置。']
  ];
  const manifest=specs.map(([id,title,prompt])=>({id,title,prompt,urlTemplate:`http://127.0.0.1:${port}/task/${id}?run={runId}&seed=20261128`}));
  fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(manifest,null,2));
  fs.writeFileSync(path.join(root,'runtime.json'),JSON.stringify({pid:process.pid,port,host:'127.0.0.1',startedAt:new Date().toISOString()},null,2));
  save();console.log(`Benchmark listening at http://127.0.0.1:${port}`);
});
