import {t,applyI18n} from './i18n.js';
import {positionAtTime} from './music.js';
const names=['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
export const noteName=m=>`${names[m%12]}${Math.floor(m/12)-1}`;

export class SheetView {
 constructor(root,{onPreview,onError,onMeasureClick,onLiveReset,onLiveJump}={}){
  this.root=root;
  this.onError=onError;
  this.onPreview=onPreview;
  this.onMeasureClick=onMeasureClick;
  this.onLiveReset=onLiveReset;
  this.onLiveJump=onLiveJump;
  this.visible=false;
  this.version=0;
  this.queue=Promise.resolve();
  this.lastTime=0;
  this.follow=true;
  this.liveActive=false;
  this.liveState=null;
  this.liveError=null;
  this.measureBoxes=new Map();
  this.lastLiveSystemKey=null;
  this.lastLiveSourceIndex=null;
  this.lastCommittedPos=null;
  this.lastLiveBeatRect=null;
  this.lastLiveKeysSignature=null;
  this.keyboardUpdateCount=0;
  this.liveOverlay=null;
  this.liveBeatOverlay=null;
  this.liveHoverOverlay=null;
  this.hoveredSourceIndex=null;

  root.innerHTML=`<div class="sheet-heading"><div><span class="sheet-eyebrow" data-i18n="sheetEyebrow">循谱听音</span><span class="sheet-position" id="sheet-position" data-i18n="sheetPosition">五线谱 · 跟随演奏</span></div><button class="follow-button selected" id="sheet-follow" data-i18n="follow" aria-pressed="true">自动跟随</button></div>
<div class="live-hud" id="live-hud" hidden role="region" data-i18n-aria="liveHudAria" aria-label="实时跟谱状态栏">
 <div class="live-hud-main">
  <div class="live-hud-status" id="live-hud-status" data-state="idle"><span class="live-hud-dot" aria-hidden="true"></span><span id="live-hud-state" data-i18n="liveStatusListening">正在聆听</span></div>
  <div class="live-hud-measure"><strong id="live-hud-bar">第 1 / 94 小节</strong><span class="live-hud-sep" aria-hidden="true">·</span><span id="live-hud-beat">第 1 拍</span></div>
  <div class="live-hud-meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-i18n-aria="liveLevelAria" aria-label="麦克风输入电平">
   <span class="live-hud-label" data-i18n="liveLevelLabel">输入</span>
   <span class="live-level-track"><span class="live-level-fill" id="live-level-fill"></span></span>
  </div>
  <div class="live-hud-confidence">
   <span class="live-hud-label" data-i18n="liveConfidence">匹配</span>
   <span class="live-conf-bars" id="live-conf-bars" data-level="low" aria-hidden="true"><i></i><i></i><i></i></span>
   <span class="live-conf-text" id="live-conf-text" data-i18n="liveConfLow">寻音中</span>
  </div>
 </div>
 <div class="live-hud-controls">
  <button type="button" class="live-hud-btn" id="live-reset" data-i18n="liveReset" data-i18n-title="liveResetTitle" title="回到第 1 小节重新跟谱">第 1 小节</button>
  <form class="live-jump-form" id="live-jump-form">
   <input type="number" id="live-jump-input" min="1" max="94" value="1" inputmode="numeric" data-i18n-aria="liveJumpAria" aria-label="输入小节号跳转">
   <button type="submit" class="live-hud-btn" id="live-jump-btn" data-i18n="liveJumpLabel">跳转</button>
  </form>
  <span class="live-click-hint" id="live-click-hint" data-i18n="liveClickHint">点击谱面任意小节可定位</span>
 </div>
 <div class="live-hud-error" id="live-hud-error" role="alert" hidden></div>
</div>
<div class="sheet-scroll" tabindex="0" aria-label="五线谱，可上下滚动" data-i18n-aria="sheetScroll"><div class="sheet-message" role="status">正在准备五线谱…</div><div class="notation-paper"><div id="notation"></div></div></div>
<div class="study-panel"><div class="study-notes"><div class="hand-readout left"><span data-i18n="left">左手</span><output id="left-notes">—</output></div><div class="hand-readout right"><span data-i18n="right">右手</span><output id="right-notes">—</output></div><span class="study-label" data-i18n="middleC">C4 中央 C · 点击琴键试听</span></div><div class="study-keyboard-scroll"><div class="study-keyboard" aria-label="跟随乐谱的钢琴键盘" data-i18n-aria="keyboardAria"></div></div><p class="fingering-hint"></p></div>`;

  this.host=root.querySelector('#notation');
  this.scroller=root.querySelector('.sheet-scroll');
  this.message=root.querySelector('.sheet-message');
  this.liveHud=root.querySelector('#live-hud');

  root.querySelector('#sheet-follow').onclick=()=>{
   this.follow=!this.follow;
   const b=root.querySelector('#sheet-follow');
   b.classList.toggle('selected',this.follow);
   b.setAttribute('aria-pressed',String(this.follow));
   b.textContent=t(this.follow?'follow':'browse');
   b.setAttribute('data-i18n',this.follow?'follow':'browse');
   if(this.follow){
    if(this.liveActive&&this.liveState)this.renderLiveHighlight({forceScroll:true,smooth:true});
    else this.sync(this.lastTime,true);
   }
  };

  root.querySelector('#live-reset').onclick=()=>this.onLiveReset?.();
  root.querySelector('#live-jump-form').onsubmit=e=>{
   e.preventDefault();
   const input=root.querySelector('#live-jump-input');
   const val=parseInt(input.value,10);
   if(Number.isFinite(val))this.onLiveJump?.(val);
  };

  this.host.addEventListener('mousemove',e=>this.handleNotationHover(e));
  this.host.addEventListener('mouseleave',()=>this.clearHoverOverlay());
  this.host.addEventListener('click',e=>this.handleNotationClick(e));

  let width=0;
  this.resizeObserver=new ResizeObserver(entries=>{
   const w=Math.round(entries[0].contentRect.width);
   if(Math.abs(w-width)<4)return;
   width=w;
   clearTimeout(this.resizeTimer);
   this.resizeTimer=setTimeout(()=>{
    if(this.visible&&this.osmd&&this.renderedScore===this.score)this.renderAgain();
   },180);
  });
  this.resizeObserver.observe(this.scroller);
 }

 setScore(score){
  this.score=score;
  this.version++;
  this.root.dataset.ready='loading';
  this.renderedScore=null;
  this.entries=null;
  this.measureBoxes=new Map();
  this.lastCursorKey=null;
  this.lastNotesKey=null;
  this.lastOccurrence=-1;
  this.lastLiveSystemKey=null;
  this.lastLiveSourceIndex=null;
  this.lastCommittedPos=null;
  this.lastLiveBeatRect=null;
  this.lastLiveKeysSignature=null;
  this.liveOverlay=null;
  this.liveBeatOverlay=null;
  this.liveHoverOverlay=null;
  this.host.replaceChildren();
  this.buildKeyboard();
  this.renderHint();
  const total=score?.measures?.length||1;
  const jumpInput=this.root.querySelector('#live-jump-input');
  if(jumpInput){jumpInput.max=String(total);jumpInput.value='1';}
  if(this.visible)return this.prepare();
 }

 renderHint(){
  if(this.score)this.root.querySelector('.fingering-hint').textContent=t(this.score.kind==='midi'?'fingersMidi':this.score.hasFingerings?'fingersWritten':'fingersAbsent');
 }

 localize(){
  applyI18n(this.root);
  this.renderHint();
  this.message.textContent=t(this.root.dataset.ready==='error'?'sheetError':'sheetLoading');
  this.root.querySelectorAll('[data-study-key]').forEach(b=>b.setAttribute('aria-label',t('preview',{note:noteName(Number(b.dataset.studyKey))})));
  this.lastNotesKey=null;
  this.lastCursorKey=null;
  this.lastLiveKeysSignature=null;
  if(this.liveActive||this.liveError)this.updateLiveHud();
  if(this.score){
   if(this.liveActive&&this.liveState){
    this.renderLiveHighlight({forceScroll:false,smooth:false});
    this.updateLiveKeys(this.liveState,{force:true});
   }else{
    this.sync(this.lastTime,true);
   }
  }
 }

 async show(){
  this.visible=true;
  if(this.renderedScore!==this.score)await this.prepare();
  if(this.liveActive&&this.liveState){
   this.renderLiveHighlight({forceScroll:true,smooth:false});
   this.updateLiveKeys(this.liveState,{force:true});
  }else{
   this.sync(this.lastTime,true);
  }
 }

 hide(){this.visible=false;}

 prepare(){
  const version=this.version;
  this.message.hidden=false;
  this.message.textContent=t('sheetLoading');
  this.scroller.setAttribute('aria-busy','true');
  this.queue=this.queue.catch(()=>{}).then(async()=>{
   if(version!==this.version||!this.visible)return;
   if(!this.score.notationXML)throw Error(this.score.notationUnavailable||'这份乐谱暂时无法显示五线谱。');
   if(!this.osmd){
    const module=await import('opensheetmusicdisplay');
    const lib=module.OpenSheetMusicDisplay?module:module.default;
    this.lib=lib;
    this.osmd=new lib.OpenSheetMusicDisplay(this.host,{
     backend:'svg',autoResize:false,drawTitle:false,drawSubtitle:false,drawComposer:false,
     drawCredits:false,drawPartNames:false,drawPartAbbreviations:false,drawFingerings:true,
     drawMeasureNumbers:true,useXMLMeasureNumbers:true,drawSlurs:true,newPageFromXML:false,
     newSystemFromXML:false,newSystemFromNewPageInXML:false,followCursor:false,
     defaultColorMusic:'#444337',defaultColorLabel:'#726a54',defaultColorTitle:'#444337',
     cursorsOptions:[{type:0,color:'#b49860',alpha:.32,follow:false}]
    });
    this.osmd.Zoom=.95;
   }
   if(version!==this.version||!this.visible)return;
   this.host.style.width=`${Math.max(600,this.scroller.clientWidth-40)}px`;
   await this.osmd.load(new DOMParser().parseFromString(this.score.notationXML,'application/xml'));
   if(version!==this.version)return;
   this.osmd.render();
   this.indexPositions();
   this.indexMeasureBoxes();
   this.renderedScore=this.score;
   this.message.hidden=true;
   this.root.dataset.ready='true';
   this.scroller.setAttribute('aria-busy','false');
   if(this.liveActive&&this.liveState){
    this.renderLiveHighlight({forceScroll:true,smooth:false});
    this.updateLiveKeys(this.liveState,{force:true});
   }else{
    this.sync(this.lastTime,true);
   }
  }).catch(error=>{
   if(version!==this.version)return;
   this.message.hidden=false;
   this.message.textContent=t('sheetError');
   this.scroller.setAttribute('aria-busy','false');
   this.root.dataset.ready='error';
   this.onError?.(error);
  });
  return this.queue;
 }

 renderAgain(){
  try{
   this.host.style.width=`${Math.max(600,this.scroller.clientWidth-40)}px`;
   this.osmd.render();
   this.indexPositions();
   this.indexMeasureBoxes();
   if(this.liveActive&&this.liveState){
    this.renderLiveHighlight({forceScroll:true,smooth:false});
   }else{
    this.sync(this.lastTime,true);
   }
  }catch(error){
   this.onError?.(error);
  }
 }

 indexPositions(){
  const cursor=this.osmd.cursor;cursor.reset();this.entries=new Map();const it=cursor.Iterator;let count=0;
  while(!it.EndReached&&count++<150000){
   const sourceIndex=it.CurrentMeasureIndex,relativeBeat=it.CurrentRelativeInMeasureTimestamp?.RealValue*4;
   if(Number.isFinite(relativeBeat)&&sourceIndex>=0&&!it.FrontReached){
    if(!this.entries.has(sourceIndex))this.entries.set(sourceIndex,[]);
    const entries=this.entries.get(sourceIndex);
    if(!entries.some(e=>Math.abs(e.beat-relativeBeat)<1e-7))entries.push({beat:relativeBeat,iterator:it.clone()});
   }
   it.moveToNext();
  }
  for(const entries of this.entries.values())entries.sort((a,b)=>a.beat-b.beat);
  cursor.reset();cursor.show();cursor.cursorElement.classList.add('sheet-cursor');this.lastCursorKey=null;
 }

 indexMeasureBoxes(){
  this.measureBoxes=new Map();
  this.liveOverlay?.remove();
  this.liveBeatOverlay?.remove();
  this.liveHoverOverlay?.remove();
  this.liveOverlay=null;
  this.liveBeatOverlay=null;
  this.liveHoverOverlay=null;
  const graphic=this.osmd?.GraphicSheet;
  const measureList=graphic?.MeasureList;
  if(!measureList?.length)return;
  const zoom=this.osmd.Zoom||this.osmd.zoom||1;
  const scale=10*zoom;
  const padY=Math.round(0.55*scale);

  for(let sourceIndex=0;sourceIndex<measureList.length;sourceIndex++){
   const staffMeasures=(measureList[sourceIndex]||[]).filter(m=>m&&m.ParentMusicSystem&&m.PositionAndShape&&m.PositionAndShape.Size?.width>0);
   if(!staffMeasures.length)continue;
   const first=staffMeasures[0];
   const system=first.ParentMusicSystem;
   const pageNumber=system.Parent?.PageNumber||1;
   const pageEl=this.osmd.Drawer?.Backends?.[pageNumber-1]?.getInnerElement()||this.host.querySelector(`#osmdCanvasPage${pageNumber}`)||this.host.firstElementChild||this.host;

   let minX=Infinity,maxX=-Infinity;
   let maxBeginInst=0,maxEndInst=0;
   for(const gm of staffMeasures){
    const x=gm.PositionAndShape.AbsolutePosition.x;
    const w=gm.PositionAndShape.Size.width;
    if(Number.isFinite(x)&&Number.isFinite(w)&&w>0){
     minX=Math.min(minX,x);
     maxX=Math.max(maxX,x+w);
    }
    if(Number.isFinite(gm.beginInstructionsWidth)&&gm.beginInstructionsWidth>0){
     maxBeginInst=Math.max(maxBeginInst,gm.beginInstructionsWidth);
    }
    if(Number.isFinite(gm.endInstructionsWidth)&&gm.endInstructionsWidth>0){
     maxEndInst=Math.max(maxEndInst,gm.endInstructionsWidth);
    }
   }
   if(!Number.isFinite(minX)||!Number.isFinite(maxX))continue;

   const staffLines=system.StaffLines||[];
   let topUnit,bottomUnit;
   if(staffLines.length){
    topUnit=system.PositionAndShape.AbsolutePosition.y+staffLines[0].PositionAndShape.RelativePosition.y;
    const lastStaff=staffLines[staffLines.length-1];
    bottomUnit=system.PositionAndShape.AbsolutePosition.y+lastStaff.PositionAndShape.RelativePosition.y+lastStaff.StaffHeight;
   }else{
    topUnit=Math.min(...staffMeasures.map(m=>m.PositionAndShape.AbsolutePosition.y));
    bottomUnit=Math.max(...staffMeasures.map(m=>m.PositionAndShape.AbsolutePosition.y+m.PositionAndShape.Size.height));
   }

   const left=minX*scale;
   const width=Math.max(12,(maxX-minX)*scale);
   const top=Math.max(0,topUnit*scale-padY);
   const height=Math.max(24,(bottomUnit-topUnit)*scale+padY*2);

   // Musical content region excluding clef/key/time-signature prefix and end barline instructions
   let contentLeft=(minX+maxBeginInst)*scale;
   let contentRight=(maxX-maxEndInst)*scale;
   if(contentRight-contentLeft<16){
    contentLeft=left+4;
    contentRight=left+width-4;
   }

   // Extract exact OSMD GraphicalStaffEntry X anchors per relative beat in quarter notes
   const anchorMap=new Map();
   for(const gm of staffMeasures){
    for(const se of (gm.staffEntries||[])){
     const relBeat=se?.relInMeasureTimestamp?.RealValue*4;
     const pos=se?.PositionAndShape;
     const xUnit=pos?.AbsolutePosition?.x;
     if(!Number.isFinite(relBeat)||!Number.isFinite(xUnit))continue;
     if(xUnit<minX-0.5||xUnit>maxX+0.5)continue;
     const xPx=xUnit*scale;
     const bLeft=Number.isFinite(pos.BorderLeft)?pos.BorderLeft:-0.7;
     const bRight=Number.isFinite(pos.BorderRight)?pos.BorderRight:1.2;
     const leftPx=(xUnit+Math.min(-0.4,bLeft))*scale;
     const rightPx=(xUnit+Math.max(0.9,bRight))*scale;
     const beatKey=Math.round(relBeat*1000);
     const prev=anchorMap.get(beatKey);
     if(!prev){
      anchorMap.set(beatKey,{beat:relBeat,x:xPx,left:leftPx,right:rightPx});
     }else{
      prev.x=Math.min(prev.x,xPx);
      prev.left=Math.min(prev.left,leftPx);
      prev.right=Math.max(prev.right,rightPx);
     }
    }
   }
   const anchors=[...anchorMap.values()].sort((a,b)=>a.beat-b.beat);
   // On system-start measures where OSMD may pack clef/key/time-sig slightly wider than beginInstructionsWidth,
   // ensure contentLeft respects the first actual staff entry if beginInstructionsWidth was absent.
   if(anchors.length&&maxBeginInst>0){
    contentLeft=Math.max(contentLeft,Math.min(anchors[0].left-6,contentRight-16));
   }

   const scoreMeasure=this.score?.measures?.find(m=>m.sourceIndex===sourceIndex);
   const measureNumber=scoreMeasure?Number(scoreMeasure.number):(first.MeasureNumber||sourceIndex+1);
   const measureLabel=scoreMeasure?String(scoreMeasure.number):String(measureNumber);
   const totalBeats=scoreMeasure?Math.max(0.5,scoreMeasure.endBeat-scoreMeasure.startBeat):((first.parentSourceMeasure?.Duration?.RealValue*4)||4);
   const systemId=system.Id??Math.round(topUnit*10);

   this.measureBoxes.set(sourceIndex,{
    sourceIndex,measureNumber,measureLabel,pageNumber,pageEl,systemId,
    left,top,width,height,
    contentLeft,contentRight,totalBeats,anchors
   });
  }
 }

 ensureOverlay(kind,pageEl){
  const prop=kind==='hover'?'liveHoverOverlay':kind==='beat'?'liveBeatOverlay':'liveOverlay';
  let el=this[prop];
  if(!el){
   el=document.createElement('div');
   if(kind==='hover'){
    el.className='live-measure-hover';
   }else if(kind==='beat'){
    el.className='live-beat-highlight';
   }else{
    el.className='live-measure-highlight';
    el.innerHTML='<span class="live-measure-badge"></span>';
   }
   this[prop]=el;
  }
  if(pageEl&&el.parentElement!==pageEl){
   if(getComputedStyle(pageEl).position==='static')pageEl.style.position='relative';
   el.classList.add('no-motion');
   pageEl.appendChild(el);
   void el.offsetWidth;
   el.classList.remove('no-motion');
  }
  return el;
 }

 setLiveMode(active,{error=null}={}){
  this.liveActive=Boolean(active);
  this.liveError=error;
  this.root.classList.toggle('live-active',this.liveActive);
  this.root.dataset.liveActive=String(this.liveActive);
  this.liveHud.hidden=!(this.liveActive||this.liveError);
  if(!this.liveActive){
   this.clearHoverOverlay();
   if(this.liveOverlay)this.liveOverlay.hidden=true;
   if(this.liveBeatOverlay)this.liveBeatOverlay.hidden=true;
   this.lastLiveSystemKey=null;
   this.lastLiveSourceIndex=null;
   this.lastCommittedPos=null;
   this.lastLiveBeatRect=null;
   this.lastLiveKeysSignature=null;
   delete this.root.dataset.liveMeasure;
   delete this.root.dataset.liveSourceMeasure;
   delete this.root.dataset.liveSystem;
   delete this.root.dataset.liveBeatWindow;
   if(this.score&&this.visible)this.sync(this.lastTime,true);
  }else if(this.liveState){
   this.lastCommittedPos=null;
   this.lastLiveKeysSignature=null;
   this.renderLiveHighlight({forceScroll:true,smooth:true});
   this.updateLiveKeys(this.liveState,{force:true});
  }
  this.updateLiveHud();
 }

 setLiveError(message){
  this.liveError=message||null;
  this.liveHud.hidden=!(this.liveActive||this.liveError);
  this.updateLiveHud();
 }

 extractBeatWindow(state,box){
  const totalBeats=Math.max(0.5,box?.totalBeats||state?.measureBeats||4);
  const measureObj=this.score?.measures?.[state?.measureIndex]??this.score?.measures?.find(m=>m.sourceIndex===box?.sourceIndex);
  const beatScale=measureObj?.beatType?(4/measureObj.beatType):1;
  let relStart,relEnd;
  if(Array.isArray(state?.relativeBeatWindow)&&state.relativeBeatWindow.length===2&&Number.isFinite(state.relativeBeatWindow[0])&&Number.isFinite(state.relativeBeatWindow[1])){
   relStart=state.relativeBeatWindow[0];
   relEnd=state.relativeBeatWindow[1];
  }else if(Array.isArray(state?.beatWindow)&&state.beatWindow.length===2&&Number.isFinite(state.beatWindow[0])&&Number.isFinite(state.beatWindow[1])){
   relStart=(state.beatWindow[0]-1)*beatScale;
   relEnd=(state.beatWindow[1]-1)*beatScale;
  }else if(Number.isFinite(state?.activeBeatStart)&&Number.isFinite(state?.activeBeatEnd)){
   relStart=(state.activeBeatStart-1)*beatScale;
   relEnd=(state.activeBeatEnd-1)*beatScale;
  }else{
   const relBeat=Number.isFinite(state?.relativeBeat)?state.relativeBeat:Math.max(0,((state?.beat||1)-1)*beatScale);
   const span=Math.min(totalBeats,Math.max(1.0,1.5*beatScale));
   relStart=Math.max(0,Math.min(totalBeats-0.5,relBeat));
   relEnd=Math.min(totalBeats,relStart+span);
  }
  relStart=Math.max(0,Math.min(totalBeats-0.25,relStart));
  relEnd=Math.max(relStart+0.5,Math.min(totalBeats,relEnd));
  const beatStart=1+relStart/beatScale;
  const beatEnd=1+relEnd/beatScale;
  return {relStart,relEnd,beatStart,beatEnd,measureBeats:Math.max(1,Math.round(totalBeats/beatScale))};
 }

 computeBeatFocusRect(box,relStart,relEnd){
  const totalBeats=Math.max(0.5,box.totalBeats||4);
  const cLeft=box.contentLeft;
  const cRight=box.contentRight;
  const cWidth=Math.max(16,cRight-cLeft);
  const wStart=Math.max(0,Math.min(totalBeats-0.25,Number.isFinite(relStart)?relStart:0));
  const wEnd=Math.max(wStart+0.5,Math.min(totalBeats,Number.isFinite(relEnd)?relEnd:wStart+Math.min(1.5,totalBeats)));

  const pts=[];
  const anchors=box.anchors||[];
  if(anchors.length){
   if(anchors[0].beat>0.05)pts.push({beat:0,x:cLeft});
   for(const a of anchors){
    const clampedX=Math.max(cLeft,Math.min(cRight-4,a.x));
    if(!pts.length||(a.beat>pts[pts.length-1].beat+1e-4&&clampedX>=pts[pts.length-1].x-1)){
     pts.push({beat:a.beat,x:Math.max(pts.length?pts[pts.length-1].x:cLeft,clampedX)});
    }
   }
   if(pts[pts.length-1].beat<totalBeats-1e-4)pts.push({beat:totalBeats,x:cRight});
  }else{
   pts.push({beat:0,x:cLeft},{beat:totalBeats,x:cRight});
  }

  const beatToX=b=>{
   if(b<=pts[0].beat)return pts[0].x;
   if(b>=pts[pts.length-1].beat)return pts[pts.length-1].x;
   for(let i=0;i<pts.length-1;i++){
    const p0=pts[i],p1=pts[i+1];
    if(b>=p0.beat&&b<=p1.beat){
     const span=Math.max(1e-6,p1.beat-p0.beat);
     return p0.x+((b-p0.beat)/span)*(p1.x-p0.x);
    }
   }
   return cRight;
  };

  let x1=beatToX(wStart);
  let x2=beatToX(wEnd);

  const inWindow=anchors.filter(a=>a.beat>=wStart-0.06&&a.beat<wEnd-0.06);
  const nextAfter=anchors.find(a=>a.beat>=wEnd-0.06);
  if(inWindow.length){
   const firstEntry=inWindow[0];
   const lastEntry=inWindow[inWindow.length-1];
   x1=Math.min(x1,firstEntry.left-4);
   x2=Math.max(x2,lastEntry.right+5);
   if(nextAfter&&nextAfter.left-3>x1+18){
    x2=Math.min(x2,nextAfter.left-3);
   }
  }else{
   x1-=4;
   x2+=4;
  }

  const minLeft=Math.max(box.left+2,cLeft-2);
  const maxRight=Math.min(box.left+box.width-2,cRight+1);
  x1=Math.max(minLeft,Math.min(maxRight-16,x1));
  x2=Math.max(x1+16,Math.min(maxRight,x2));

  const minBandW=Math.min(maxRight-minLeft,Math.max(24,cWidth*0.22));
  if(x2-x1<minBandW){
   const extra=minBandW-(x2-x1);
   x2=Math.min(maxRight,x2+extra);
   if(x2-x1<minBandW)x1=Math.max(minLeft,x2-minBandW);
  }

  return {
   left:x1,
   top:box.top+1,
   width:Math.max(16,x2-x1),
   height:Math.max(22,box.height-2),
   relStart:wStart,
   relEnd:wEnd
  };
 }

 setLiveState(state,{forceScroll=false,smooth=true,allowBackward=false}={}){
  if(!state)return;
  if(state.error)this.liveError=state.errorMessage||state.error.message||null;
  else if(this.liveActive)this.liveError=null;

  // Monotonic forward-only UI guard during live following (explicit seeks pass allowBackward: true)
  const incomingMeasureIdx=Number.isInteger(state.measureIndex)?state.measureIndex:null;
  const incomingRelBeat=Number.isFinite(state.relativeBeat)?state.relativeBeat:Math.max(0,(state.beat||1)-1);
  let effectiveState=state;
  if(this.liveActive&&!allowBackward&&this.lastCommittedPos&&incomingMeasureIdx!==null){
   const prev=this.lastCommittedPos;
   const movedBackward=incomingMeasureIdx<prev.measureIndex||(incomingMeasureIdx===prev.measureIndex&&incomingRelBeat<prev.relativeBeat-1e-4);
   if(movedBackward){
    // Keep HUD meter/status responsive, but NEVER regress measure/beat position backward!
    effectiveState={
     ...(this.liveState||state),
     level:state.level,
     levelDb:state.levelDb,
     isPlaying:state.isPlaying,
     confidence:state.confidence,
     state:state.state,
     error:state.error
    };
   }else{
    this.lastCommittedPos={measureIndex:incomingMeasureIdx,relativeBeat:incomingRelBeat};
   }
  }else if(incomingMeasureIdx!==null){
   this.lastCommittedPos={measureIndex:incomingMeasureIdx,relativeBeat:incomingRelBeat};
  }

  this.liveState=effectiveState;
  this.updateLiveHud();
  if(!this.liveActive)return;
  if(this.visible&&this.renderedScore===this.score){
   this.renderLiveHighlight({forceScroll,smooth});
  }
  this.updateLiveKeys(effectiveState,{force:allowBackward});
 }

 resolveSourceMeasureIndex(state){
  if(!state)return 0;
  if(Number.isInteger(state.sourceMeasureIndex)&&this.measureBoxes.has(state.sourceMeasureIndex)){
   return state.sourceMeasureIndex;
  }
  const measures=this.score?.measures||[];
  if(Number.isInteger(state.measureIndex)&&measures[state.measureIndex]){
   return measures[state.measureIndex].sourceIndex;
  }
  if(Number.isFinite(state.measureNumber)){
   const targetNum=String(state.measureNumber);
   const found=measures.find(m=>String(m.number)===targetNum);
   if(found)return found.sourceIndex;
  }
  return 0;
 }

 formatBeatWindowLabel(win){
  const startInt=Math.max(1,Math.min(win.measureBeats,Math.floor(win.beatStart+1e-6)));
  const endInt=Math.max(startInt,Math.min(win.measureBeats,Math.floor(win.beatEnd-1e-6)));
  if(endInt>startInt)return t('beatRange',{start:startInt,end:endInt});
  return t('beat',{number:startInt});
 }

 renderLiveHighlight({forceScroll=false,smooth=true}={}){
  if(!this.liveActive||!this.liveState||this.renderedScore!==this.score||!this.measureBoxes.size)return;
  const sourceIndex=this.resolveSourceMeasureIndex(this.liveState);
  const box=this.measureBoxes.get(sourceIndex)||this.measureBoxes.values().next().value;
  if(!box)return;

  const systemKey=`${box.pageNumber}:${box.systemId}`;
  const systemChanged=this.lastLiveSystemKey!==null&&systemKey!==this.lastLiveSystemKey;
  const measureChanged=box.sourceIndex!==this.lastLiveSourceIndex;

  // 1. Subtle measure context frame
  const el=this.ensureOverlay('active',box.pageEl);
  const beatEl=this.ensureOverlay('beat',box.pageEl);
  if(systemChanged){
   el.classList.add('no-motion');
   beatEl.classList.add('no-motion');
  }

  el.hidden=false;
  el.style.left=`${box.left}px`;
  el.style.top=`${box.top}px`;
  el.style.width=`${box.width}px`;
  el.style.height=`${box.height}px`;
  el.dataset.sourceMeasure=String(box.sourceIndex);
  el.dataset.measureNumber=String(box.measureNumber);

  const st=this.liveState.state||'listening';
  el.dataset.liveState=st;
  el.classList.toggle('is-waiting',st==='waiting'||st==='listening');
  el.classList.toggle('is-paused',st==='paused');
  el.classList.toggle('is-following',st==='following');

  const badge=el.querySelector('.live-measure-badge');
  const displayNum=this.liveState.measureLabel??box.measureLabel;
  if(badge){
   badge.textContent=displayNum==='0'?t('pickup'):`#${displayNum}`;
  }

  // 2. Crisp 1–2 beat focus band spanning treble & bass staves
  const win=this.extractBeatWindow(this.liveState,box);
  const beatRect=this.computeBeatFocusRect(box,win.relStart,win.relEnd);
  this.lastLiveBeatRect={
   ...beatRect,
   sourceMeasure:box.sourceIndex,
   measureNumber:box.measureNumber,
   measureWidth:box.width,
   contentWidth:Math.max(1,box.contentRight-box.contentLeft),
   beatWindow:[win.beatStart,win.beatEnd],
   relativeBeatWindow:[win.relStart,win.relEnd]
  };

  beatEl.hidden=false;
  beatEl.style.left=`${beatRect.left}px`;
  beatEl.style.top=`${beatRect.top}px`;
  beatEl.style.width=`${beatRect.width}px`;
  beatEl.style.height=`${beatRect.height}px`;
  beatEl.dataset.sourceMeasure=String(box.sourceIndex);
  beatEl.dataset.measureNumber=String(box.measureNumber);
  beatEl.dataset.beatStart=String(Number(win.beatStart.toFixed(2)));
  beatEl.dataset.beatEnd=String(Number(win.beatEnd.toFixed(2)));
  beatEl.dataset.liveState=st;
  beatEl.classList.toggle('is-waiting',st==='waiting'||st==='listening');
  beatEl.classList.toggle('is-paused',st==='paused');
  beatEl.classList.toggle('is-following',st==='following');

  if(systemChanged){
   void beatEl.offsetWidth;
   el.classList.remove('no-motion');
   beatEl.classList.remove('no-motion');
  }

  this.root.dataset.liveMeasure=String(this.liveState.measureNumber??box.measureNumber);
  this.root.dataset.liveSourceMeasure=String(box.sourceIndex);
  this.root.dataset.liveSystem=systemKey;
  this.root.dataset.liveBeatWindow=`${win.beatStart.toFixed(2)}-${win.beatEnd.toFixed(2)}`;

  const position=this.root.querySelector('#sheet-position');
  const total=this.liveState.totalMeasures||this.score?.measures?.length||this.measureBoxes.size;
  const beatText=this.formatBeatWindowLabel(win);
  const posLabel=t('livePositionLabel',{current:displayNum,total,beatText});
  if(position&&position.textContent!==posLabel)position.textContent=posLabel;

  this.lastLiveSourceIndex=box.sourceIndex;
  const firstSystem=this.lastLiveSystemKey===null;

  if(this.follow&&(forceScroll||systemChanged||firstSystem||measureChanged)){
   this.scrollToBox(box,el,{smooth,force:forceScroll||systemChanged||firstSystem});
  }
  this.lastLiveSystemKey=systemKey;
 }

 scrollToBox(box,overlayEl,{smooth=true,force=false}={}){
  if(!this.scroller||!box?.pageEl)return;
  const pageRect=box.pageEl.getBoundingClientRect();
  const boxRect={
   left:pageRect.left+box.left,
   top:pageRect.top+box.top,
   right:pageRect.left+box.left+box.width,
   bottom:pageRect.top+box.top+box.height,
   width:box.width,
   height:box.height
  };
  const viewRect=this.scroller.getBoundingClientRect();
  if(!boxRect.height||!viewRect.height)return;
  const reduceMotion=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const behavior=(smooth&&!reduceMotion)?'smooth':'auto';

  const outOfBand=boxRect.top<viewRect.top+24||boxRect.bottom>viewRect.bottom-36;
  if(force||outOfBand){
   const desiredTopOffset=Math.max(24,(viewRect.height-boxRect.height)*0.26);
   const targetTop=Math.max(0,this.scroller.scrollTop+(boxRect.top-viewRect.top)-desiredTopOffset);
   if(Math.abs(targetTop-this.scroller.scrollTop)>6){
    this.scroller.scrollTo({top:targetTop,behavior});
   }
  }
  if(boxRect.left<viewRect.left+12||boxRect.right>viewRect.right-12){
   const targetLeft=Math.max(0,this.scroller.scrollLeft+(boxRect.left-viewRect.left)-(viewRect.width-boxRect.width)/2);
   this.scroller.scrollTo({left:targetLeft,behavior});
  }
 }

 updateLiveHud(){
  const hud=this.liveHud;
  if(!hud)return;
  const s=this.liveState||{};
  const total=s.totalMeasures||this.score?.measures?.length||0;
  const curLabel=s.measureLabel??String(s.measureNumber??1);
  const sourceIndex=this.resolveSourceMeasureIndex(s);
  const box=this.measureBoxes.get(sourceIndex);
  const win=this.extractBeatWindow(s,box);

  const stateKey=this.liveError?'error':(s.state||(this.liveActive?'listening':'idle'));
  const statusWrap=hud.querySelector('#live-hud-status');
  const stateEl=hud.querySelector('#live-hud-state');
  statusWrap.dataset.state=stateKey;
  const stateMap={
   idle:'liveStatusIdle',
   listening:'liveStatusListening',
   waiting:'liveStatusWaiting',
   following:'liveStatusFollowing',
   paused:'liveStatusPaused',
   error:'liveStatusError'
  };
  stateEl.textContent=t(stateMap[stateKey]||'liveStatusListening');

  const barEl=hud.querySelector('#live-hud-bar');
  barEl.textContent=curLabel==='0'?t('livePickupProgress',{total}):t('liveBarProgress',{current:curLabel,total});
  hud.querySelector('#live-hud-beat').textContent=this.formatBeatWindowLabel(win);

  const level=Math.max(0,Math.min(1,Number(s.level)||0));
  const levelPct=Math.round(level*100);
  const meterEl=hud.querySelector('.live-hud-meter');
  meterEl.setAttribute('aria-valuenow',String(levelPct));
  const fillEl=hud.querySelector('#live-level-fill');
  fillEl.style.width=`${levelPct}%`;
  fillEl.classList.toggle('hot',level>0.75);

  const conf=Math.max(0,Math.min(1,Number(s.confidence)||0));
  const confTier=conf>=0.65?'high':conf>=0.32?'mid':'low';
  hud.querySelector('#live-conf-bars').dataset.level=confTier;
  hud.querySelector('#live-conf-text').textContent=t(confTier==='high'?'liveConfHigh':confTier==='mid'?'liveConfMid':'liveConfLow');

  const jumpInput=hud.querySelector('#live-jump-input');
  if(jumpInput&&document.activeElement!==jumpInput){
   jumpInput.max=String(Math.max(1,total));
   if(Number.isFinite(s.measureNumber)&&s.measureNumber>0)jumpInput.value=String(s.measureNumber);
  }

  const errEl=hud.querySelector('#live-hud-error');
  if(this.liveError){
   errEl.textContent=this.liveError;
   errEl.hidden=false;
  }else{
   errEl.hidden=true;
   errEl.textContent='';
  }
 }

 // Calm, flicker-free keyboard display synced strictly to the locked score beat (never raw mic FFT peaks).
 updateLiveKeys(state,{force=false}={}){
  if(!this.visible||!this.score||!state)return;
  if(!force&&state.state==='paused'&&this.lastLiveKeysSignature)return;

  const sourceIndex=this.resolveSourceMeasureIndex(state);
  const box=this.measureBoxes.get(sourceIndex);
  const win=this.extractBeatWindow(state,box);
  const lockedBeatSlot=Math.floor(win.relStart+1e-6);
  const measureObj=this.score.measures?.[state.measureIndex]??this.score.measures?.find(m=>m.sourceIndex===sourceIndex);

  let activeNotes=[];
  if(Array.isArray(state.expectedNotes)&&state.expectedNotes.length){
   const expectedSet=new Set(state.expectedNotes.filter(m=>m>=21&&m<=108));
   const barNotes=measureObj
    ? this.score.notes.filter(n=>n.time>=measureObj.startTime-0.05&&n.time<=measureObj.endTime+0.05)
    : [];
   const noteByMidi=new Map();
   for(const n of barNotes){
    if(expectedSet.has(n.midi)&&!noteByMidi.has(n.midi))noteByMidi.set(n.midi,n);
   }
   activeNotes=[...expectedSet].sort((a,b)=>a-b).map(midi=>{
    const matched=noteByMidi.get(midi);
    return matched||{midi,hand:midi<60?'left':'right',fingering:''};
   });
  }else if(measureObj){
   const totalBeats=Math.max(0.5,measureObj.endBeat-measureObj.startBeat);
   const barDur=Math.max(0.1,measureObj.endTime-measureObj.startTime);
   const slotStartSec=measureObj.startTime+(lockedBeatSlot/totalBeats)*barDur;
   const slotEndSec=measureObj.startTime+(Math.min(totalBeats,lockedBeatSlot+1)/totalBeats)*barDur;
   const seen=new Map();
   for(const n of this.score.notes){
    if(n.time>=slotEndSec-1e-4)break;
    if(n.time+n.duration>slotStartSec+1e-4&&n.time<slotEndSec-1e-4){
     if(!seen.has(n.midi))seen.set(n.midi,n);
    }
   }
   activeNotes=[...seen.values()].sort((a,b)=>a.midi-b.midi);
  }

  const sig=`live-locked:${sourceIndex}:${lockedBeatSlot}:${activeNotes.map(n=>`${n.midi}:${n.hand||'r'}`).join(',')}`;
  if(!force&&sig===this.lastLiveKeysSignature)return;
  this.lastLiveKeysSignature=sig;
  this.keyboardUpdateCount++;

  for(const hand of ['left','right']){
   const notes=activeNotes.filter(n=>(n.hand||'right')===hand);
   this.root.querySelector(`#${hand}-notes`).textContent=notes.length
    ? [...new Set(notes.map(n=>`${noteName(n.midi)}${n.fingering?t('finger',{number:n.fingering}):''}`))].join('  ')
    : '—';
  }
  const byMidi=new Map(activeNotes.map(n=>[n.midi,n]));
  this.root.querySelectorAll('[data-study-key]').forEach(button=>{
   const n=byMidi.get(Number(button.dataset.studyKey));
   button.classList.toggle('active',!!n);
   button.classList.toggle('left-hand',n?.hand==='left');
   button.classList.toggle('right-hand',!!n&&n.hand!=='left');
   button.querySelector('b').textContent=n?.fingering||'';
   button.setAttribute('aria-pressed',String(!!n));
  });
 }

 findMeasureAtClientPoint(clientX,clientY){
  if(!this.measureBoxes.size)return null;
  const pageRects=new Map();
  for(const box of this.measureBoxes.values()){
   let rect=pageRects.get(box.pageEl);
   if(!rect){
    rect=box.pageEl.getBoundingClientRect();
    pageRects.set(box.pageEl,rect);
   }
   const x=clientX-rect.left;
   const y=clientY-rect.top;
   if(x>=box.left-2&&x<=box.left+box.width+2&&y>=box.top-4&&y<=box.top+box.height+4){
    return box;
   }
  }
  return null;
 }

 handleNotationHover(e){
  if(!this.liveActive||!this.measureBoxes.size)return;
  const box=this.findMeasureAtClientPoint(e.clientX,e.clientY);
  if(!box||box.sourceIndex===this.lastLiveSourceIndex){
   this.clearHoverOverlay();
   return;
  }
  if(this.hoveredSourceIndex===box.sourceIndex)return;
  this.hoveredSourceIndex=box.sourceIndex;
  const el=this.ensureOverlay('hover',box.pageEl);
  el.hidden=false;
  el.style.left=`${box.left}px`;
  el.style.top=`${box.top}px`;
  el.style.width=`${box.width}px`;
  el.style.height=`${box.height}px`;
 }

 clearHoverOverlay(){
  this.hoveredSourceIndex=null;
  if(this.liveHoverOverlay)this.liveHoverOverlay.hidden=true;
 }

 handleNotationClick(e){
  if(!this.liveActive||!this.measureBoxes.size)return;
  const box=this.findMeasureAtClientPoint(e.clientX,e.clientY);
  if(!box)return;
  this.clearHoverOverlay();
  this.onMeasureClick?.(box.sourceIndex,box.measureNumber,box);
 }

 getMeasureBox(sourceIndex){
  const box=this.measureBoxes.get(sourceIndex);
  if(!box)return null;
  const pageRect=box.pageEl.getBoundingClientRect();
  return {
   sourceIndex:box.sourceIndex,
   measureNumber:box.measureNumber,
   measureLabel:box.measureLabel,
   pageNumber:box.pageNumber,
   systemId:box.systemId,
   left:box.left,
   top:box.top,
   width:box.width,
   height:box.height,
   contentLeft:box.contentLeft,
   contentRight:box.contentRight,
   contentWidth:Math.max(0,box.contentRight-box.contentLeft),
   totalBeats:box.totalBeats,
   anchorCount:box.anchors?.length||0,
   clientRect:{
    left:pageRect.left+box.left,
    top:pageRect.top+box.top,
    right:pageRect.left+box.left+box.width,
    bottom:pageRect.top+box.top+box.height,
    width:box.width,
    height:box.height
   }
  };
 }

 getAllMeasureBoxes(){
  return [...this.measureBoxes.keys()].sort((a,b)=>a-b).map(i=>this.getMeasureBox(i));
 }

 getBeatHighlightRect(){
  if(!this.liveBeatOverlay||this.liveBeatOverlay.hidden)return null;
  const r=this.liveBeatOverlay.getBoundingClientRect();
  const styleWidth=parseFloat(this.liveBeatOverlay.style.width)||0;
  const measureWidth=this.lastLiveBeatRect?.measureWidth||0;
  const contentWidth=this.lastLiveBeatRect?.contentWidth||0;
  return {
   sourceMeasure:Number(this.liveBeatOverlay.dataset.sourceMeasure),
   measureNumber:Number(this.liveBeatOverlay.dataset.measureNumber),
   beatWindow:this.lastLiveBeatRect?.beatWindow||null,
   relativeBeatWindow:this.lastLiveBeatRect?.relativeBeatWindow||null,
   styleLeft:parseFloat(this.liveBeatOverlay.style.left)||0,
   styleTop:parseFloat(this.liveBeatOverlay.style.top)||0,
   styleWidth,
   styleHeight:parseFloat(this.liveBeatOverlay.style.height)||0,
   measureWidth,
   contentWidth,
   widthRatio:contentWidth>0?styleWidth/contentWidth:0,
   clientRect:{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}
  };
 }

 getLiveHighlightRect(){
  if(!this.liveOverlay||this.liveOverlay.hidden)return null;
  const r=this.liveOverlay.getBoundingClientRect();
  return {
   sourceMeasure:Number(this.liveOverlay.dataset.sourceMeasure),
   measureNumber:Number(this.liveOverlay.dataset.measureNumber),
   styleLeft:parseFloat(this.liveOverlay.style.left)||0,
   styleTop:parseFloat(this.liveOverlay.style.top)||0,
   styleWidth:parseFloat(this.liveOverlay.style.width)||0,
   styleHeight:parseFloat(this.liveOverlay.style.height)||0,
   clientRect:{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height},
   beatHighlight:this.getBeatHighlightRect()
  };
 }

 getKeyboardState(){
  const activeKeys=[...this.root.querySelectorAll('[data-study-key].active')].map(b=>Number(b.dataset.studyKey)).sort((a,b)=>a-b);
  return {
   activeKeys,
   leftText:this.root.querySelector('#left-notes')?.textContent||'',
   rightText:this.root.querySelector('#right-notes')?.textContent||'',
   updateCount:this.keyboardUpdateCount
  };
 }

 sync(time,force=false){
  this.lastTime=time;
  if(!this.visible||this.liveActive)return;
  this.updateKeys(time,force);
  const p=positionAtTime(this.score,time);if(!p)return;
  const beat=Math.floor(p.relativeBeat*p.beatType/4+1e-6)+1;
  const label=`${p.number==='0'?t('pickup'):t('measure',{number:p.number})} · ${t('beat',{number:beat})}`;
  const position=this.root.querySelector('#sheet-position');
  if(position.textContent!==label)position.textContent=label;
  this.root.dataset.sourceMeasure=String(p.sourceIndex);
  this.root.dataset.occurrence=String(p.occurrence);
  this.root.dataset.relativeBeat=String(p.relativeBeat);
  if(this.renderedScore!==this.score||!this.entries)return;
  const entries=this.entries.get(p.sourceIndex);if(!entries?.length)return;
  let target=entries[0],index=0;
  for(let i=0;i<entries.length;i++){if(entries[i].beat>p.relativeBeat+1e-6)break;target=entries[i];index=i;}
  const key=`${p.sourceIndex}:${index}:${p.occurrence}`;if(!force&&key===this.lastCursorKey)return;
  this.lastCursorKey=key;
  const cursor=this.osmd.cursor;cursor.iterator=target.iterator.clone();cursor.show();cursor.update();cursor.cursorElement.classList.add('sheet-cursor');
  const el=cursor.cursorElement;
  this.root.dataset.cursorMeasure=String(cursor.Iterator.CurrentMeasureIndex);
  this.root.dataset.cursorBeat=String(target.beat);
  // Scroll only the paper viewport, never the whole page or the transport bar.
  if(this.follow){
   const box=el.getBoundingClientRect(),view=this.scroller.getBoundingClientRect();
   if(force||box.top<view.top+18||box.bottom>view.bottom-18){
    this.scroller.scrollTop+=box.top-view.top-Math.max(22,(view.height-box.height)/3);
   }
   if(box.left<view.left+12||box.right>view.right-12){
    this.scroller.scrollLeft+=box.left-view.left-view.width/2;
   }
  }
 }

 buildKeyboard(){
  const notes=this.score.notes,min=notes.reduce((a,n)=>Math.min(a,n.midi),60),max=notes.reduce((a,n)=>Math.max(a,n.midi),72);
  this.first=Math.max(21,Math.min(48,Math.floor(min/12)*12));
  this.last=Math.min(108,Math.max(83,Math.ceil((max+1)/12)*12-1));
  const white=[];for(let m=this.first;m<=this.last;m++)if(![1,3,6,8,10].includes(m%12))white.push(m);
  const keyboard=this.root.querySelector('.study-keyboard');
  keyboard.style.minWidth=`${white.length*23}px`;
  keyboard.innerHTML=white.map(m=>`<button class="study-key white${m===60?' middle-c':''}" data-study-key="${m}" aria-label="${t('preview',{note:noteName(m)})}" title="${noteName(m)}"><span>${noteName(m)}</span><b></b></button>`).join('')+white.flatMap((m,i)=>[0,2,5,7,9].includes(m%12)&&m<this.last?[`<button class="study-key black" data-study-key="${m+1}" aria-label="${t('preview',{note:noteName(m+1)})}" title="${noteName(m+1)}" style="left:${(i+1)/white.length*100}%;width:${.62/white.length*100}%"><b></b></button>`]:[]).join('');
  keyboard.querySelectorAll('[data-study-key]').forEach(button=>button.onclick=()=>this.onPreview?.(Number(button.dataset.studyKey)));
 }

 updateKeys(time,force){
  const active=this.score.notes.filter(n=>n.time<=time+1e-6&&n.time+n.duration>time+1e-6);
  const key=active.map(n=>`${n.midi}:${n.hand}:${n.fingering||''}`).join(',');
  if(!force&&key===this.lastNotesKey)return;
  this.lastNotesKey=key;
  for(const hand of ['left','right']){
   const notes=active.filter(n=>(n.hand||'right')===hand);
   this.root.querySelector(`#${hand}-notes`).textContent=notes.length?[...new Set(notes.map(n=>`${noteName(n.midi)}${n.fingering?t('finger',{number:n.fingering}):''}`))].join('  '):'—';
  }
  this.root.querySelectorAll('[data-study-key]').forEach(button=>{
   const n=active.find(n=>n.midi===Number(button.dataset.studyKey));
   button.classList.toggle('active',!!n);
   button.classList.toggle('left-hand',n?.hand==='left');
   button.classList.toggle('right-hand',!!n&&n.hand!=='left');
   button.querySelector('b').textContent=n?.fingering||'';
   button.setAttribute('aria-pressed',String(!!n));
  });
  if(this.follow&&active.length){
   const center=active.reduce((sum,n)=>sum+n.midi,0)/active.length;
   const target=this.root.querySelector(`[data-study-key="${Math.round(center)}"]`)||this.root.querySelector(`[data-study-key="${active[0].midi}"]`);
   const scroller=this.root.querySelector('.study-keyboard-scroll');
   if(target){
    const box=target.getBoundingClientRect(),parent=scroller.getBoundingClientRect();
    if(box.left<parent.left+30||box.right>parent.right-30)scroller.scrollLeft+=box.left-parent.left-parent.width/2;
   }
  }
 }
}
