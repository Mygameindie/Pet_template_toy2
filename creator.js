// Template-local artwork provider. Keep the pinned shared engine unchanged.
(() => {
  const pets = GAME_CONFIG.pets;
  const key = 'pet-studio-v1:' + location.pathname.replace(/index\.html$/, '') + ':' + pets.length;
  const styles = {
    Hair: ['Bob','Buns','Pixie','Puffs'],
    Eyes: ['Round','Sparkle','Joy','Sleepy'],
    Mouth: ['Smile','Cat','Oops','Grin'],
    Ears: ['None','Kitty','Bunny','Bear'],
    Extra: ['Plain','Glasses','Flower','Crown']
  };
  const palette = ['#7c5292','#318d91','#523949','#de717a','#386398','#cd7946','#9c4770'];
  const initial = {Hair:0,Eyes:1,Mouth:0,Ears:1,Extra:2,hair:'#318d91',iris:'#634794',accent:'#ffb942'};
  const valid = d => d && typeof d==='object' && Object.entries(styles).every(([k,a])=>Number.isInteger(d[k]) && a[d[k]]) &&
    ['hair','iris','accent'].every(k=>typeof d[k]==='string' && /^#[0-9a-f]{6}$/i.test(d[k]));
  function readLook(value){
    if(!valid(value))return null;
    return Object.fromEntries(Object.keys(initial).map(k=>[k,value[k]]));
  }
  let data;
  try { data = JSON.parse(localStorage.getItem(key)); } catch {}
  const records = pets.map((_,i)=>{
    const r=data?.[i];
    return {look: readLook(r?.look),
      slots:Array.from({length:3},(_,j)=>readLook(r?.slots?.[j]))};
  });
  function sheet() {
    const c=document.createElement('canvas');
    c.width=851; c.height=1134;
    return c;
  }
  // All shapes are original, drawn around the existing head anchor.
  function portrait(d,pose='') {
    const c=sheet(), x=c.getContext('2d');
    x.translate(425,485);
    const ink='#362538', skin='#ffe0c6', hair=d.hair, accent=d.accent;
    x.lineCap=x.lineJoin='round';
    function paint(p,fill,line=ink,w=5) {
      if(fill){x.fillStyle=fill;x.fill(p)}
      if(line){x.lineWidth=w;x.strokeStyle=line;x.stroke(p)}
    }
    function oval(a,b,w,h,fill,line,angle=0) {
      const p=new Path2D();p.ellipse(a,b,w,h,angle,0,Math.PI*2);paint(p,fill,line);
    }
    const path=(s,...args)=>paint(new Path2D(s),...args);
    function pair(fn){for(const s of [-1,1]){x.save();x.scale(s,1);fn(s);x.restore()}}
    pair(()=>{
      if(d.Hair===1 || d.Hair===3) {
        const y=d.Hair===1?-96:22;
        oval(119,y,49,51,hair);oval(118,y-27,20,6,'#ffffff44',null);
      }
      if(d.Ears===1){
        path('M39 -101 Q106 -178 116 -152 L121 -39Z',hair);
        path('M71 -101 L104 -137 L109 -79Z',accent,null);
      }
      if(d.Ears===2){oval(62,-154,30,81,hair,ink,.22);oval(62,-154,14,58,accent,null,.22)}
      if(d.Ears===3){oval(95,-100,43,43,hair);oval(95,-100,25,25,accent,null)}
    });
    oval(0,-6,136,121,hair);
    pair(()=>oval(109,41,23,24,skin));
    oval(0,19,111,100,skin);
    if(d.Hair===0) pair(()=>path('M112 -61 Q172 28 130 108 Q104 110 89 89 Q112 37 89 -35',hair));
    path(d.Hair===2?'M-116 9 Q-142 -100 -19 -115 Q109 -125 121 4 L77 -38 L75 -4 L19 -44 L8 -15 L-29 -47 Q-46 -10 -116 9':
      'M-117 24 Q-154 -112 -8 -124 Q121 -128 120 16 Q77 1 55 -49 Q50 -6 21 0 L-4 -45 Q-43 13 -80 6 L-65 -26 Q-83 12 -117 24',hair);
    path('M-87 -64 Q-48 -101 5 -98',null,'#ffffff55',12);
    const happy=/happy|heal|music|^1$/.test(pose), sad=/disgust|sick|spicy|freeze/.test(pose);
    pair(s=>{
      oval(72,66,/shy/.test(pose)?28:18,9,'#f28e8e99',null);
      const e=happy?2:/shower|bath|sleep/.test(pose)?3:d.Eyes;
      if(sad) path('M30 9 L59 0',null);
      if(e>=2) path(e===2?'M23 45 Q43 14 63 45':'M23 36 Q43 58 63 36',null,ink,7);
      else {
        oval(44,38,15,22,d.iris);
        oval(44,43,8,12,ink,null);
        oval(40-s*3,28,6,7,'white',null);
        if(e===1) path('M50 39 l3 6 6 3 -6 3 -3 6 -3 -6 -6 -3 6 -3Z','white',null);
      }
      if(d.Extra===1) oval(46,41,38,33,'#ffffff18',accent);
    });
    if(d.Extra===1)path('M-8 40 Q0 35 8 40',null,accent);
    if(sad)path('M-13 84 Q0 68 13 84',null);
    else switch(happy?3:d.Mouth){
      case 0:path('M-13 77 Q0 91 13 77',null);break;
      case 1:path('M-19 76 Q-10 90 0 77 Q10 90 19 76',null);break;
      case 2:oval(0,80,8,10,'#de6574');break;
      case 3:path('M-17 72 Q0 77 17 72 Q14 96 0 96 Q-14 96 -17 72Z','#ed7780');
    }
    if(d.Extra===2){
      for(let j=0;j<5;j++)oval(90+17*Math.cos(j*1.257),-54+17*Math.sin(j*1.257),12,12,accent);
      oval(90,-54,10,10,'#fff7d3');
    }
    if(d.Extra===3)path('M-44 -113 L-55 -164 L-20 -143 L0 -180 L22 -143 L55 -164 L44 -113Z',accent);
    x.resetTransform();
    return c;
  }
  const OriginalImage=window.Image;
  // A permanent base outfit under all wardrobe layers, even during mode changes.
  function romper(){
    const c=sheet(),x=c.getContext('2d');
    x.lineJoin='round';x.lineWidth=5;x.strokeStyle='#362538';
    const shape=new Path2D('M394 591H456V610L487 618Q507 630 495 663L484 773L502 873L436 885L425 854L414 885L348 873L366 773L355 663Q343 630 363 618L394 610Z');
    x.fillStyle='#384370';x.fill(shape);x.stroke(shape);
    x.fillStyle='#ffce68';x.fill(new Path2D('M425 663L432 678L449 681L437 693L440 710L425 701L410 710L413 693L401 681L418 678Z'));
    return c;
  }
  const suit=romper();
  const suitURL=suit.toDataURL();
  let bodyReady;
  function body(){
    if(!bodyReady) bodyReady=Promise.all(['leg_L','leg_R','arm_L','arm_R'].map(name=>new Promise(resolve=>{
      const im=new OriginalImage();
      im.onload=()=>resolve(im);
      im.onerror=()=>resolve(null);
      im.src='images/parts/'+name+'.png';
    }))).then(parts=>{
      const c=sheet();
      parts.concat(suit).forEach(im=>{if(im)c.getContext('2d').drawImage(im,0,0,851,1134)});
      return c;
    });
    return bodyReady;
  }
  const cache=new Map();
  const blank=sheet().toDataURL();
  // Only intercept this template's named pet assets. Delegate all other paths
  // (including the player's original characters) to the engine loader.
  const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
  window.Image=new Proxy(OriginalImage,{
    construct(target,args){
      const image=Reflect.construct(target,args);
      Object.defineProperty(image,'src',{configurable:true,get:src.get,set:assignSource});
      return image;
    }
  });
  function assignSource(value){
      const assign=url=>src.set.call(this,url);
      const token=this.requestId=Symbol();
      const m=typeof value==='string' && value.match(/^(?:\.\/)?(?:images\/)?(parts\/)?(head|back_hair|back_tail|chest_L|chest_R|body|base)((?:_\w+)?)\.png(?:\?.*)?$/i);
      if(!m || Boolean(m[1])===(m[2]==='base')){assign(value);return}
      const [, ,type,tail]=m;
      const second=/(^|_)2($|_)/.test(tail);
      const i=pets.findIndex(p=>(p.artSuffix||'')===(second?'_2':''));
      const d=records[i]?.look;
      if(!d){assign(value);return}
      if(type==='body'){assign(suitURL);return}
      if(type!=='head' && type!=='base'){assign(blank);return}
      const pose=tail.replace(/_2(?=_|$)/,'').replace(/^_/,'');
      const id=[i,type,pose].join('/');
      const draw=base=>{
        if(this.requestId!==token)return;
        if(!cache.has(id)){
          const h=portrait(d,pose);
          if(base){
            const x=h.getContext('2d');
            x.globalCompositeOperation='destination-over';x.drawImage(base,0,0);
          }
          cache.set(id,h.toDataURL());
        }
        assign(cache.get(id));
      };
      if(type==='base'&&!cache.has(id))body().then(draw);
      else draw();
  }
  const ui=document.createElement('dialog');
  ui.id='studio';
  ui.setAttribute('aria-label','Character creator');
  ui.innerHTML=`<header><h2>Pet studio</h2><span></span><button aria-label="Close">✕</button></header>
    <main><figure><canvas width="410" height="410"></canvas></figure><div></div></main>
    <nav></nav><aside><button id="export-look">Export look</button>
    <button id="import-look">Import look</button><input hidden type="file" accept=".json,application/json"></aside>
    <small role="status"></small>
    <footer><button id="original-look">Restore original</button><button id="shuffle-look">🎲 Shuffle</button><button class="go">Use look</button></footer>`;
  document.body.append(ui);
  const find=s=>ui.querySelector(s);
  const status=find('small');
  let current=0,draft,slots,locks;
  const btn=(parent,text,run,pressed)=>{
    const b=document.createElement('button');
    b.textContent=text;b.onclick=run;
    if(pressed!==undefined)b.setAttribute('aria-pressed',pressed);
    parent.append(b);return b;
  };
  function preview(){
    const x=find('canvas').getContext('2d');
    x.clearRect(0,0,410,410);
    x.drawImage(portrait(draft),220,249,410,410,0,0,410,410);
  }
  function paint(){
    const field=find('main div');
    field.replaceChildren();
    for(const [k,options] of Object.entries(styles)){
      const row=document.createElement('section');
      field.append(row);
      const title=document.createElement('strong');
      title.textContent=k;row.append(title);
      options.forEach((name,n)=>btn(row,name,()=>{draft[k]=n;paint()},draft[k]===n));
      const lock=btn(row,locks.has(k)?'🔒':'🔓',()=>{
        if(locks.has(k))locks.delete(k);else locks.add(k);
        paint();
      },locks.has(k));
      lock.setAttribute('aria-label','Lock '+k+' when shuffling');
    }
    const colors=document.createElement('section');
    for(const [k,label] of Object.entries({hair:'Hair',iris:'Eyes',accent:'Trim'})){
      const l=document.createElement('label'),input=document.createElement('input');
      input.type='color';input.value=draft[k];input.oninput=()=>{draft[k]=input.value;preview()};
      l.append(label,input);colors.append(l);
    }
    field.append(colors);
    const nav=find('nav');
    nav.replaceChildren();
    slots.forEach((slot,j)=>{
      if(slot)btn(nav,'Look '+(j+1),()=>{draft={...slot};paint()});
      btn(nav,(slot?'Replace ':'+ Save ')+(j+1),()=>{
        slots[j]={...draft};paint();status.textContent='Tap Use look to keep your changes on this device.';
      });
    });
    preview();
  }
  function select(i){
    current=i;draft={...(records[i].look||initial)};slots=records[i].slots.slice();locks=new Set();
    const strip=find('header span');strip.replaceChildren();
    if(pets.length>1)pets.forEach((_,j)=>btn(strip,'Pet '+(j+1),()=>select(j),i===j));
    status.textContent='Use look saves this pet and its slots. Change clothes in Dress Up.';
    paint();
  }
  find('#export-look').onclick=()=>{
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([JSON.stringify({studio:1,look:draft})],{type:'application/json'}));
    a.download='pet-look.json';a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  };
  const file=find('aside input');
  find('#import-look').onclick=()=>file.click();
  file.onchange=async()=>{
    const f=file.files[0];file.value='';
    if(!f)return;
    try{
      if(f.size>4096)throw Error();
      const obj=JSON.parse(await f.text());
      const look=readLook(obj.look);
      if(obj.studio!==1 || !look)throw Error();
      draft=look;paint();status.textContent='Previewing imported look. Tap Use look to keep it.';
    }catch{status.textContent='Choose a valid Pet studio JSON look file.'}
  };
  function apply(look){
    records[current]={look,slots};
    try{localStorage.setItem(key,JSON.stringify(records))}
    catch{window.alert('Storage unavailable. This look will last until you reload.')}
    cache.clear();ui.close();
    window.setActivePet?.(current);
    document.getElementById('normal-btn').click();
  }
  find('header button').onclick=()=>ui.close();
  find('.go').onclick=()=>apply(draft);
  find('#original-look').onclick=()=>apply(null);
  find('#shuffle-look').onclick=()=>{
    const pick=a=>Math.floor(Math.random()*a.length);
    for(const [k,options] of Object.entries(styles))if(!locks.has(k))draft[k]=pick(options);
    for(const [k,group] of Object.entries({hair:'Hair',iris:'Eyes',accent:'Extra'})){
      if(!locks.has(group))draft[k]=palette[pick(palette)];
    }
    paint();
  };
  for(const e of ['pointerdown','pointerup','touchstart','touchend','mousedown','mouseup','click','dblclick'])ui.addEventListener(e,ev=>ev.stopPropagation());
  document.getElementById('make-pet').onclick=()=>{
    select(window.activePetIndex||0);
    ui.showModal();
  };
})();
