import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
const shared=await readFile(new URL('../shared.js',import.meta.url),'utf8');
const source=await readFile(new URL('../content.js',import.meta.url),'utf8');

function harness(send, timer=setTimeout) {
  const nodes=new Map(), listeners=new Map(), requests=[], frames=[];
  let storageCallback, storageChange, receive, mutationCallback, observedTarget, mountWrites=0;
  const motion={matches:false,addEventListener(type,fn){listeners.set('motion:'+type,fn);}};
  function node(id='') {
    const attributes=new Map(),classes=new Set();
    return {id,dataset:{},style:{},hidden:false,disabled:false,textContent:'',parentNode:null,children:[],
      classList:{toggle(key,value){if(value??!classes.has(key))classes.add(key);else classes.delete(key);},add(key){classes.add(key);},remove(key){classes.delete(key);}},
      setAttribute(key,value){attributes.set(key,value);},getAttribute(key){return attributes.get(key)??null;},removeAttribute(key){attributes.delete(key);},
      addEventListener(type,listener){listeners.set(`${id}:${type}`,listener);},
      append(child){child.remove();child.parentNode=this;this.children.push(child);mountWrites++;},
      remove(){if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(child=>child!==this);this.parentNode=null;},contains(){return false;},
      attachShadow(){return shadow;}
    };
  }
  const get=id=>{if(!nodes.has(id))nodes.set(id,node(id));return nodes.get(id);};
  const quality=['original','high','light'].map(value=>{const n=node();n.dataset.quality=value;return n;});
  const shadow={getElementById:get,querySelector:()=>get('panel'),querySelectorAll:()=>quality};
  const context={URL,console,CSS:{escape:String},requestAnimationFrame:fn=>frames.push(fn),MutationObserver:class{constructor(callback){mutationCallback=callback;}observe(target){observedTarget=target;}disconnect(){}},
    setTimeout:timer,clearTimeout,
    location:{href:'https://www.pinterest.com/test/board/',pathname:'/test/board/'},
    getComputedStyle:()=>({borderTopLeftRadius:'12px',padding:'12px',opacity:'1',marginTop:'0px',rowGap:'0px'}),
    window:{scrollY:0,innerWidth:1200,innerHeight:800,scrollTo(){},matchMedia:()=>motion},
    document:{getElementById:()=>null,createElement:()=>node(),documentElement:node(),head:node(),body:node(),querySelectorAll:()=>[],addEventListener(){}},
    chrome:{runtime:{id:'test-extension',lastError:null,getURL(path){return 'chrome-extension://test-extension/'+path;},onMessage:{addListener(listener){receive=listener;}},sendMessage(message,callback){requests.push(message);send(message,callback);}},storage:{local:{get(_keys,callback){storageCallback=callback;},set(){}}}}
  };
  context.chrome.storage.onChanged={addListener(fn){storageChange=fn;}};
  runInNewContext(shared,context);
  runInNewContext(source.replace(/\}\)\(\);\s*$/,`globalThis.collector={selected,enqueueAssets,setQuality,root,pageStyle,pinStates,savedPins,currentJobs,collectWholeBoard,getJob:()=>currentJobId};})();`),context);
  return {...context.collector,chrome:context.chrome,nodes,requests,document:context.document,observedTarget,
    mutate:(...records)=>mutationCallback(records),newNode:node,mountWrites:()=>mountWrites,
    frame:()=>frames.splice(0).forEach(fn=>fn()),history:(value,oldValue)=>storageChange({savedPins:{newValue:value,oldValue}},'local'),
    motion,window:context.window,location:context.location,fire:(id,type,event)=>listeners.get(id+':'+type)?.(event),
    click:id=>listeners.get(`${id}:click`)(),receive:message=>receive(message),loadPreferences:values=>storageCallback(values)};
}
const asset={pinId:'1',boardSlug:'board',title:'test',imageUrl:'https://i.pinimg.com/736x/test.jpg'};
const status=(jobId,overrides={})=>({jobId,total:1,pending:1,success:0,skipped:0,failed:0,processingFailed:0,originalUnavailable:0,cancelled:false,done:false,...overrides});

test('failed or unconfirmed submission preserves selected images and allows retry',async()=>{
 for(const response of [undefined,{ok:false,error:'offline'}]){
  const h=harness((_message,callback)=>callback(response));h.selected.set('1',asset);
  await h.enqueueAssets([asset],0,true);
  assert.equal(h.selected.size,1);assert.equal(h.getJob(),null);
  assert.equal(h.nodes.get('downloadSelected').disabled,false);
  assert.match(h.nodes.get('status').textContent,/无法启动下载/);
 }
});

test('selection clears only after the matching queue acknowledgement',async()=>{
 let finish;
 const h=harness((message,callback)=>{finish=()=>callback({ok:true,status:status(message.jobId)});});
 h.selected.set('1',asset);
 const request=h.enqueueAssets([asset],0,true);
 assert.equal(h.selected.size,1);assert.equal(h.nodes.get('downloadSelected').disabled,true);
 await h.enqueueAssets([asset]);assert.equal(h.requests.length,1);
 finish();await request;assert.equal(h.selected.size,0);
});

test('cancellation stays busy until the current download reports done',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await h.enqueueAssets([asset]);const jobId=h.getJob();
 h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId,{cancelled:true})});
 assert.equal(h.getJob(),jobId);assert.equal(h.nodes.get('downloadBoard').disabled,true);
 assert.equal(h.nodes.get('progressPhase').textContent,'取消中');
 h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId,{cancelled:true,pending:0,skipped:1,done:true})});
 assert.equal(h.getJob(),null);assert.equal(h.nodes.get('downloadBoard').disabled,false);
});

test('a delayed preference read cannot overwrite a quality chosen by the user',()=>{
 const h=harness(()=>{});h.setQuality('original');
 h.loadPreferences({downloadQuality:'light',downloadQualityVersion:1});
 assert.match(h.nodes.get('qualitySummary').textContent,/原图/);
});

test('old-job updates cannot change the new job progress',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await h.enqueueAssets([asset]);const first=h.getJob();
 h.receive({type:'pinterestInboxDownloadProgress',status:status(first,{pending:0,success:1,done:true})});
 await h.enqueueAssets([asset]);const second=h.getJob();
 h.receive({type:'pinterestInboxDownloadProgress',status:status(first,{pending:0,success:1,done:true})});
 assert.equal(h.getJob(),second);assert.equal(h.nodes.get('progressPhase').textContent,'下载中');
});

test('removed panel and stylesheet remount as the same instance without resetting selection or collapse',()=>{
 const h=harness(()=>{});h.selected.set('1',asset);h.click('collapse');
 h.root.remove();h.pageStyle.remove();h.mutate();
 assert.equal(h.root.parentNode,h.document.body);assert.equal(h.pageStyle.parentNode,h.document.head);
 assert.equal(h.selected.get('1'),asset);assert.equal(h.nodes.get('body').hidden,true);
 assert.equal(h.requests.length,0);
 const writes=h.mountWrites();for(let i=0;i<10;i++)h.mutate();
 assert.equal(h.mountWrites(),writes,'unrelated mutations must not repeatedly append extension nodes');
});

test('document-level observation survives body and entire document-element replacement',()=>{
 const h=harness(()=>{});assert.equal(h.observedTarget,h.document);
 h.document.body=h.newNode();h.mutate();assert.equal(h.root.parentNode,h.document.body);
 h.document.documentElement=null;h.document.head=null;h.document.body=null;
 assert.doesNotThrow(()=>h.mutate());
 h.document.documentElement=h.newNode();h.document.head=h.newNode();h.document.body=h.newNode();h.mutate();
 assert.equal(h.root.parentNode,h.document.body);assert.equal(h.pageStyle.parentNode,h.document.head);
 assert.equal(h.document.documentElement.getAttribute('data-pinterest-inbox-enabled'),'true');
});

test('remount keeps a paused collector paused and retains the running job',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await h.enqueueAssets([asset]);const jobId=h.getJob();
 h.root.remove();h.mutate();assert.equal(h.getJob(),jobId);assert.equal(h.requests.length,1);
 h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId,{pending:0,success:1,done:true})});
 assert.equal(h.nodes.get('successCount').textContent,'1');
 h.click('toggleEnabled');h.root.remove();h.document.documentElement.removeAttribute('data-pinterest-inbox-enabled');h.mutate();
 assert.equal(h.root.parentNode,h.document.body);
 assert.equal(h.document.documentElement.getAttribute('data-pinterest-inbox-enabled'),'false');
 assert.equal(h.nodes.get('toggleEnabled').textContent,'启用');
});

const quick = (h, pinId) => h.enqueueAssets([{...asset,pinId,title:`image ${pinId}`}],0,false,'',true);
const finishJob = (h, jobId, changes={}) => h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId,{pending:0,success:1,done:true,...changes})});

test('single-image clicks enqueue immediately and aggregate progress until all three finish',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await Promise.all([quick(h,'1'),quick(h,'2'),quick(h,'3')]);
 assert.equal(h.requests.length,3);assert.equal(new Set(h.requests.map(r=>r.jobId)).size,3);
 assert.equal(h.nodes.get('progressCount').textContent,'0 / 3');
 const group=h.getJob();finishJob(h,h.requests[0].jobId);
 assert.equal(h.getJob(),group);assert.equal(h.nodes.get('progressCount').textContent,'1 / 3');
 finishJob(h,h.requests[1].jobId);assert.equal(h.nodes.get('successCount').textContent,'2');
 finishJob(h,h.requests[2].jobId);assert.equal(h.getJob(),null);
 assert.equal(h.nodes.get('progressCount').textContent,'3 / 3');assert.equal(h.nodes.get('successCount').textContent,'3');
});

test('duplicate clicks during submission or download do not create duplicate requests',async()=>{
 let reply;const h=harness((message,callback)=>{reply=()=>callback({ok:true,status:status(message.jobId)});});
 const first=quick(h,'1');await quick(h,'1');assert.equal(h.requests.length,1);
 reply();await first;await quick(h,'1');assert.equal(h.requests.length,1);
 finishJob(h,h.requests[0].jobId);
 const again=quick(h,'1');assert.equal(h.requests.length,2);reply();await again;
});

test('one failed submission does not drop the remaining queued jobs',async()=>{
 const h=harness((message,callback)=>callback(message.assets[0].pinId==='2'?{ok:false,error:'offline'}:{ok:true,status:status(message.jobId)}));
 await Promise.all([quick(h,'1'),quick(h,'2'),quick(h,'3')]);
 assert.ok(h.getJob());assert.equal(h.nodes.get('failedCount').textContent,'1');
 finishJob(h,h.requests[0].jobId);assert.ok(h.getJob());
 finishJob(h,h.requests[2].jobId);assert.equal(h.getJob(),null);
 assert.equal(h.nodes.get('successCount').textContent,'2');assert.match(h.nodes.get('status').textContent,/未加入的图片可重试/);
});

test('cancel covers every queued job and waits for the active download to finish cancelling',async()=>{
 let active;
 const h=harness((message,callback)=>{
  if(message.type==='pinterestInboxEnqueue')active??=message.jobId;
  callback({ok:true,status:status(message.jobId,message.type==='pinterestInboxCancel'?{cancelled:true,...(message.jobId!==active?{pending:0,skipped:1,done:true}:{})}:{})});
 });
 await Promise.all([quick(h,'1'),quick(h,'2'),quick(h,'3')]);
 await h.click('cancel');
 assert.equal(h.requests.filter(r=>r.type==='pinterestInboxCancel').length,3);
 assert.ok(h.getJob());assert.equal(h.nodes.get('progressPhase').textContent,'取消中');
 await quick(h,'4');assert.equal(h.requests.filter(r=>r.type==='pinterestInboxEnqueue').length,3);
 finishJob(h,active,{success:0,cancelled:true,skipped:1});
 assert.equal(h.getJob(),null);assert.equal(h.nodes.get('progressPhase').textContent,'已取消');
});

test('pause cancels late-acknowledged submissions and prevents new clicks from enqueueing',async()=>{
 const replies=[];
 const h=harness((message,callback)=>{
  if(message.type==='pinterestInboxEnqueue')replies.push(()=>callback({ok:true,status:status(message.jobId)}));
  else callback({ok:true,status:status(message.jobId,{pending:0,skipped:1,cancelled:true,done:true})});
 });
 const submissions=[quick(h,'1'),quick(h,'2')];await h.click('toggleEnabled');
 assert.equal(h.requests.length,2);await quick(h,'3');assert.equal(h.requests.length,2);
 replies.forEach(reply=>reply());await Promise.all(submissions);
 assert.equal(h.requests.filter(r=>r.type==='pinterestInboxCancel').length,2);
 assert.equal(h.getJob(),null);assert.equal(h.nodes.get('status').textContent,'');
});

test('a delayed enqueue acknowledgement cannot regress already-completed progress',async()=>{
 let reply;const h=harness((message,callback)=>{reply=()=>callback({ok:true,status:status(message.jobId)});});
 const request=quick(h,'1');finishJob(h,h.requests[0].jobId);
 assert.ok(h.getJob(),'keep tracking until the submission is acknowledged');
 reply();await request;
 assert.equal(h.getJob(),null);assert.equal(h.nodes.get('successCount').textContent,'1');
 assert.equal(h.nodes.get('progressCount').textContent,'1 / 1');
});

test('remount preserves all pending single-image jobs and combined progress',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await Promise.all([quick(h,'1'),quick(h,'2')]);h.root.remove();h.mutate();
 finishJob(h,h.requests[0].jobId);assert.equal(h.nodes.get('progressCount').textContent,'1 / 2');
 assert.equal(h.root.parentNode,h.document.body);
 finishJob(h,h.requests[1].jobId);assert.equal(h.nodes.get('successCount').textContent,'2');
});

test('queued pins get a badge state that follows background item reports',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await quick(h,'7');
 const jobId=h.requests[0].jobId;
 h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId),item:{pinId:'7',state:'downloading'}});
 assert.equal(h.pinStates.get('7'),'downloading');
 h.receive({type:'pinterestInboxDownloadProgress',status:status(jobId,{pending:0,success:1,done:true}),item:{pinId:'7',state:'saved'}});
 assert.equal(h.pinStates.get('7'),'saved');assert.ok(h.savedPins.has('7'));
});

test('cancelled pins drop their in-flight badge when the group finishes',async()=>{
 const h=harness((message,callback)=>callback({ok:true,status:status(message.jobId)}));
 await quick(h,'8');assert.equal(h.pinStates.get('8'),'queued');
 finishJob(h,h.requests[0].jobId,{success:0,skipped:1,cancelled:true});
 assert.equal(h.pinStates.has('8'),false);
 h.receive({type:'pinterestInboxDownloadProgress',status:status(h.requests[0].jobId),item:{pinId:'8',state:'downloading'}});
 assert.equal(h.pinStates.has('8'),false);
 assert.equal(h.nodes.get('progressPhase').textContent,'已取消');
});

test('toolbar toggle hides the panel and stops intercepting pin clicks',()=>{
 const h=harness(()=>{});
 h.receive({type:'pinterestInboxTogglePanel'});
 assert.equal(h.root.style.display,'none');
 assert.equal(h.document.documentElement.getAttribute('data-pinterest-inbox-enabled'),'false');
 h.receive({type:'pinterestInboxTogglePanel'});
 assert.equal(h.root.style.display,'');
 assert.equal(h.document.documentElement.getAttribute('data-pinterest-inbox-enabled'),'true');
});

test('saved history, position and collapse load from storage; board button only on board pages',()=>{
 const h=harness(()=>{});
 h.loadPreferences({downloadQuality:'light',downloadQualityVersion:2,savedPins:{'5':1},panelCollapsed:true});
 assert.ok(h.savedPins.has('5'));assert.equal(h.nodes.get('body').hidden,true);
 assert.equal(h.nodes.get('downloadBoard').hidden,false);assert.equal(h.nodes.get('downloadPin').hidden,true);
});

test('an orphaned script after extension reload unmounts and stops intercepting clicks',()=>{
 const h=harness(()=>{});
 assert.equal(h.root.parentNode,h.document.body);
 delete h.chrome.runtime.id;h.mutate();
 assert.equal(h.root.parentNode,null);assert.equal(h.pageStyle.parentNode,null);
 assert.equal(h.document.documentElement.getAttribute('data-pinterest-inbox-enabled'),null);
});

function pin(h, id) {
  const link=h.newNode();
  const image={src:asset.imageUrl, getAttribute:()=>null};
  Object.assign(link,{localName:'a',nodeType:1,isConnected:true,hasImage:true,
    closest:selector=>selector==='a'?link:null,
    querySelector:selector=>selector==='img'&&link.hasImage?image:selector==='h2'?{textContent:'Title '+id}:null
  });
  link.setAttribute('href','/pin/'+id+'/');
  Object.defineProperty(link,'href',{get:()=>link.getAttribute('href')??''});
  return link;
}

test('unrelated DOM changes do not rescan the page and recycled links get the right badge',()=>{
  const h=harness(()=>{});
  const a=pin(h,'1'), b=pin(h,'2');
  let queries=0;
  h.document.querySelectorAll=()=>{queries++;return [a,b];};
  h.loadPreferences({savedPins:{'1':1}});
  h.frame();
  assert.equal(a.getAttribute('data-pinterest-inbox-state'),'history');
  queries=0;
  h.mutate({type:'childList',target:h.document.body,addedNodes:[{nodeType:3}]});
  h.frame();
  assert.equal(queries,0);
  a.setAttribute('href','/pin/2/');
  h.mutate({type:'attributes',target:a,attributeName:'href'});
  h.frame();
  assert.equal(a.getAttribute('data-pinterest-inbox-state'),null);
  h.selected.set('1',asset);
  b.setAttribute('href','/pin/1/');
  h.mutate({type:'attributes',target:b,attributeName:'href'});
  h.frame();
  assert.equal(b.getAttribute('data-pinterest-inbox-selected'),'true');
  assert.equal(b.getAttribute('data-pinterest-inbox-state'),'history');
  b.hasImage=false;
  h.mutate({type:'childList',target:b,addedNodes:[]});h.frame();
  assert.equal(b.getAttribute('data-pinterest-inbox-state'),null);
  b.hasImage=true;
  h.mutate({type:'childList',target:b,addedNodes:[{nodeType:1,localName:'img'}]});h.frame();
  assert.equal(b.getAttribute('data-pinterest-inbox-state'),'history');
  assert.equal(queries,0);
  h.history({});h.frame();
  assert.equal(b.getAttribute('data-pinterest-inbox-state'),null);
});

test('whole-board scan picks up late images and new cards without rescanning unchanged pins',async()=>{
  let round=0, reads=0, queries=0;
  const h=harness((msg,cb)=>cb({ok:true,status:status(msg.jobId,{total:3,pending:3})}),resolve=>{
    round++;
    if(round===1)late.hasImage=true;
    if(round===2){
      links.push(extra);
      h.mutate({type:'childList',target:h.document.body,addedNodes:[extra]});
    }
    resolve();
  });
  const ready=pin(h,'1'),late=pin(h,'2'),extra=pin(h,'3'),links=[ready,late];
  Object.defineProperty(ready,'innerText',{get:()=>{reads++;return 'visible';}});
  late.hasImage=false;
  h.document.documentElement.scrollHeight=750;
  h.document.querySelectorAll=()=>{queries++;return links;};
  await h.collectWholeBoard();
  assert.deepEqual(Array.from(h.requests[0].assets,a=>a.pinId),['1','2','3']);
  assert.equal(h.requests[0].skipped,0);
  assert.equal(h.requests[0].assets[0].title,'Title 1');
  assert.equal(queries,1);
  assert.equal(reads,0);
  assert.equal(round,7);
});

test('detached cards do not bring back cleared selection and history badges when reinserted',()=>{
  const h=harness(()=>{});
  const a=pin(h,'1');
  h.selected.set('1',asset);
  h.document.querySelectorAll=()=>[a];
  h.loadPreferences({savedPins:{'1':1}});h.frame();
  assert.equal(a.getAttribute('data-pinterest-inbox-selected'),'true');
  assert.equal(a.getAttribute('data-pinterest-inbox-state'),'history');
  h.document.querySelectorAll=()=>[];
  h.click('clearSelected');
  h.history({});h.frame();
  h.mutate({type:'childList',target:h.document.body,addedNodes:[a]});
  assert.equal(a.getAttribute('data-pinterest-inbox-selected'),null);
  assert.equal(a.getAttribute('data-pinterest-inbox-state'),null);
});

test('an interrupted scan sends nothing and only restores scroll on the original board',async()=>{
  for(const cause of ['reload','navigation','cancel']){
    const h=harness(()=>assert.fail('scan submitted'),resolve=>{
      if(cause==='reload'){delete h.chrome.runtime.id;h.mutate();}
      if(cause==='navigation')h.location.pathname='/other/board/';
      if(cause==='cancel')h.click('cancel');
      resolve();
    });
    const scrolls=[];
    h.window.scrollY=50;
    h.window.scrollTo=({top})=>scrolls.push(top);
    h.document.documentElement.scrollHeight=800;
    h.document.querySelectorAll=()=>[pin(h,'1')];
    await h.collectWholeBoard();
    assert.equal(h.requests.length,0);
    assert.deepEqual(scrolls,cause==='navigation'?[730]:[730,50]);
  }
});

test('a finished group releases the asset arrays and ignores a delayed progress event',async()=>{
  const h=harness((msg,cb)=>cb({ok:true,status:status(msg.jobId)}));
  await quick(h,'1');const id=h.getJob();
  finishJob(h,id);
  assert.equal(h.currentJobs.size,0);
  h.receive({type:'pinterestInboxDownloadProgress',status:status(id),item:{pinId:'1',state:'downloading'}});
  assert.equal(h.getJob(),null);
  assert.equal(h.pinStates.has('1'),false);
  assert.equal(h.nodes.get('successCount').textContent,'1');
});

test('a delayed item cannot overwrite a completed pin while a sibling job still runs',async()=>{
  const h=harness((msg,cb)=>cb({ok:true,status:status(msg.jobId)}));
  await quick(h,'1');await quick(h,'2');
  const id=h.requests[0].jobId;
  h.receive({type:'pinterestInboxDownloadProgress',status:status(id,{pending:0,success:1,done:true}),item:{pinId:'1',state:'saved'}});
  h.receive({type:'pinterestInboxDownloadProgress',status:status(id),item:{pinId:'1',state:'downloading'}});
  assert.equal(h.pinStates.get('1'),'saved');
  assert.equal(h.nodes.get('progressCount').textContent,'1 / 2');
});

test('a background save after reload updates history without masking a new download of the same pin',async()=>{
  const h=harness((msg,cb)=>cb({ok:true,status:status(msg.jobId)}));
  const saved=pinId=>h.receive({type:'pinterestInboxDownloadProgress',status:status('old',{pending:0,success:1,done:true}),item:{pinId,state:'saved'}});
  saved('1');
  assert.equal(h.pinStates.get('1'),'saved');assert.ok(h.savedPins.has('1'));
  await quick(h,'2');saved('2');
  assert.ok(h.savedPins.has('2'));assert.equal(h.pinStates.get('2'),'queued');
});

test('only confirmed history evictions remove the saved badge from this session',async()=>{
  const h=harness((msg,cb)=>cb({ok:true,status:status(msg.jobId)}));
  const item=(pinId,state)=>h.receive({type:'pinterestInboxDownloadProgress',status:status(h.getJob()??'job'),item:{pinId,state}});
  item('1','saved');item('2','saved');item('3','saved');
  h.history({'1':1,'2':2},{});
  assert.equal(h.pinStates.get('3'),'saved','a delayed storage event must not erase a new success');
  await quick(h,'2');item('2','downloading');
  h.history({'3':3},{'1':1,'2':2});
  assert.equal(h.pinStates.get('2'),'downloading');
  assert.equal(h.pinStates.get('3'),'saved');
  assert.equal(h.pinStates.has('1'),false);
});

test('a second click reverses a live panel collapse and reduced motion settles immediately',()=>{
  const h=harness(()=>{});
  const active=new Set();
  for(const node of h.nodes.values()){
    node.getClientRects=()=>[{}];
    node.getBoundingClientRect=()=>({width:250,height:180});
    node.animate=()=>{
      let done;
      const finished=new Promise(resolve=>{done=resolve;});
      const cancel=()=>{active.delete(cancel);done();};
      active.add(cancel);
      return {finished,cancel,finish:cancel};
    };
  }
  h.click('collapse');assert.ok(active.size>0);
  h.click('collapse');
  assert.equal(h.nodes.get('collapse').getAttribute('aria-expanded'),'true');
  h.motion.matches=true;h.fire('motion','change',{matches:true});
  assert.equal(active.size,0);
  assert.equal(h.nodes.get('body').hidden,false);
  h.click('collapse');
  assert.equal(active.size,0);
  assert.equal(h.nodes.get('body').hidden,true);
});

test('dragging moves the panel without measuring layout for every pointer event',()=>{
  const h=harness(()=>{});
  let reads=0;
  h.root.getBoundingClientRect=()=>({right:1186,top:78,width:272,height:200});
  Object.defineProperty(h.nodes.get('panel'),'offsetWidth',{get:()=>{reads++;return 272;}});
  h.fire('head','pointerdown',{button:0,clientX:1000,clientY:100,pointerId:1});
  for(let i=1;i<=120;i++)h.fire('head','pointermove',{clientX:1000-i,clientY:100+i/2,pointerId:1});
  h.frame();
  h.fire('head','pointerup',{type:'pointerup',pointerId:1});
  assert.ok(reads<=2);
  assert.equal(h.root.style.right,'134px');
  assert.equal(h.root.style.top,'138px');
  assert.ok(!h.root.style.transform);
});
