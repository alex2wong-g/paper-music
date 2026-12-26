import './style.css';
import {t,getLanguage,applyI18n,setLanguage,onLanguageChange,scoreError} from './i18n.js';
import {readScore,demo,PianoAudio} from './music.js';
import {pianoSVG,addKeys} from './piano.js';
import {SheetView} from './sheet-view.js';
import {ScoreShelf} from './score-shelf.js';
import {SCORE_CATALOG,catalogText} from './score-catalog.js';
import {LiveScoreFollower} from './score-follower/index.js';

const icons={
 play:'<path d="m9 5 11 7-11 7Z" fill="currentColor" stroke="none"/>',
 pause:'<path d="M8 5v14M16 5v14" stroke-width="4"/>',
 upload:'<path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/>',
 rewind:'<path d="M5 5v14m14-14-10 7 10 7Z"/>',
 volume:'<path d="M11 4 6 8H3v8h3l5 4ZM15 8q5 4 0 8m3-11q8 7 0 14"/>',
 expand:'<path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6"/>',
 info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
 close:'<path d="m6 6 12 12M6 18 18 6"/>',
 music:'<path d="M9 18V5l11-2v13M9 8l11-2"/><ellipse cx="6" cy="18" rx="3" ry="2"/><ellipse cx="17" cy="16" rx="3" ry="2"/>',
 mic:'<rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5m-4 0h8"/>'
};
const icon=n=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[n]}</svg>`;

document.querySelector('#app').innerHTML=`<main><section class="intro"><div><h1><span data-i18n="brandFirst">纸上</span><em data-i18n="brandLast">音符</em></h1></div><div class="intro-tools"><div class="language-switch" data-i18n-aria="language" aria-label="界面语言"><button data-language="zh" class="selected" aria-pressed="true">中文</button><span>/</span><button data-language="en" aria-pressed="false">EN</button></div><div class="intro-actions"><button class="about-button" id="about"><span data-i18n="about">关于</span> <span>↗</span></button><button class="import-button" id="import">${icon('upload')} <span data-i18n="load">载入乐谱</span> <span>↗</span></button></div></div><input id="file" type="file" accept=".mid,.midi,.xml,.musicxml,.mxl" hidden></section>
<section class="instrument" data-i18n-aria="instrument" aria-label="自动演奏钢琴"><div class="stage-top"><div class="live-label"><span id="live-dot"></span><span id="live-state"><span data-i18n="ready">静候一曲</span></span></div><div class="stage-tools"><button type="button" class="live-follow-button" id="live-follow-btn" aria-pressed="false" data-i18n-aria="liveFollowAria" aria-label="切换实时麦克风跟谱"><span class="live-btn-dot" aria-hidden="true"></span>${icon('mic')}<span class="live-btn-label" data-i18n="liveFollow">实时跟谱</span></button><div class="mode-switch" data-i18n-aria="modeLabel" aria-label="乐谱显示模式"><button class="selected" data-mode="roll" aria-pressed="true"><span data-i18n="rollMode">打孔卷轴</span></button><button data-mode="sheet" aria-pressed="false"><span data-i18n="sheetMode">五线谱</span></button></div><div class="view-switch" data-i18n-aria="cameraLabel" aria-label="镜头视角"><button class="selected" data-view="piano"><span data-i18n="fullPiano">钢琴全景</span></button><button data-view="roll"><span data-i18n="closeUp">卷轴特写</span> <span>↗</span></button></div></div></div>
<div class="stage" id="stage"><div class="sheet-view" hidden data-i18n-aria="sheetAria" aria-label="五线谱与琴键学习模式"></div><div class="scene">${pianoSVG()}</div><div class="closeup"><div class="close-frame"><div class="brass-shaft top"></div><div class="spool-cap left"></div><div class="spool-cap right"></div><div class="paper-window"><canvas class="roll-canvas" width="1400" height="900"></canvas></div><div class="tracker"></div><div class="brass-shaft bottom"></div><div class="mechanism-label"><span data-i18n="mechanism">自动演奏钢琴 · 纸卷机芯</span></div></div></div><div class="stage-note"><span class="note-rule"></span><p id="view-caption" data-i18n-html="pianoCaption">纸卷轻转，<br>琴声自来。</p></div><div class="stage-index"><span id="view-index">01</span> / 02<br><small id="view-name"><span data-i18n="fullPiano">钢琴全景</span></small></div><button class="focus-button" id="focus" data-i18n-aria="focus" aria-label="切换镜头">${icon('expand')}</button></div>
<div class="transport"><div class="track-info"><div class="record-icon">${icon('music')}</div><div class="track-copy"><div class="track-heading"><h2 id="track-title">风之谷</h2><button id="open-shelf" class="shelf-trigger" data-i18n-aria="shelfTitle" aria-label="曲谱架"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M3 3h3v12H3zm5 0h3v12H8zm5 1 3-1 3 11-3 1zM2 17h17"/></svg><span data-i18n="shelfTitle">曲谱架</span></button></div><p id="composer">羽肿 <span>·</span> 内置乐谱</p></div></div><div class="playback"><button class="restart" id="restart" data-i18n-aria="rewind" aria-label="回到开头">${icon('rewind')}</button><button class="play" id="play" aria-label="播放">${icon('play')}</button><span class="time" id="current-time">0:00</span><input id="seek" data-i18n-aria="seek" aria-label="播放进度" type="range" min="0" max="1000" value="0"><span class="time" id="duration">0:48</span></div><div class="sound"><button id="mute" data-i18n-aria="mute" aria-label="静音">${icon('volume')}</button><input id="volume" data-i18n-aria="volume" aria-label="音量" type="range" min="0" max="100" value="65"></div></div></section>
<section class="underbar"><div class="format-note"><span class="tiny-paper">▤</span> <span data-i18n="paperSound">纸上有声</span> <span class="muted"><span data-i18n="dropHint">将 MIDI 或 MusicXML 乐谱拖入此处</span></span></div><div class="timbre" role="group" data-i18n-aria="timbre"><span data-i18n="timbre">音色</span><button id="synth" aria-pressed="true" data-i18n="synth">合成钢琴</button><button id="grand" aria-pressed="false" data-i18n="grand">采样大钢琴</button></div><div class="tempo"><label for="tempo"><span data-i18n="speed">速度</span></label><input id="tempo" type="range" min="25" max="150" value="100" data-i18n-aria="speedLabel" aria-label="播放速度"><output id="tempo-label">104 <span>BPM</span></output><button id="reset-tempo" data-i18n-title="resetSpeed" title="还原速度" data-i18n-aria="resetSpeed" aria-label="还原速度">↺</button></div></section>
</main><footer><span><span data-i18n="footerLeft">慢慢听，细细看。</span></span><span><span data-i18n="brand">纸上音符</span> <span class="footer-star">✳</span></span><span><span data-i18n="headphones">戴上耳机，听见细节</span> ${icon('volume')}</span></footer><div id="toast" role="status"></div><div id="drop-overlay"><div>${icon('upload')}<h2><span data-i18n="dropTitle">下一段旋律，由此开始。</span></h2><p><span data-i18n="dropText">将 MIDI 或 MusicXML 乐谱轻放于此</span></p></div></div><dialog id="about-dialog"><button class="dialog-close" id="close-about" data-i18n-aria="close" aria-label="关闭">${icon('close')}</button><p class="eyebrow"><span data-i18n="brand">纸上音符</span></p><h2 data-i18n-html="aboutTitle">让纸上的旋律<br>缓缓响起。</h2><p data-i18n="aboutHistory">十九世纪末，自动钢琴将乐曲留在打孔纸卷上。纸卷经过读孔装置，气流驱动琴键，让无人的琴前也有旋律流淌。</p><p data-i18n="aboutApp">「纸上音符」将这份古老的巧思带回屏幕。载入一首乐曲，看纸卷舒展，也可切换五线谱，循着节拍与琴键，慢慢读懂一段旋律。</p><div class="dialog-detail"><span data-i18n="aboutDetail">八十八键 · 两种镜头 · 一纸旋律</span></div><p class="fine" data-i18n="aboutPrivacy">声音在浏览器中合成，乐谱始终留在你的设备上。支持反复、不同结尾与延音线；装饰音和踏板标记暂不参与演奏。</p></dialog>`;
addKeys();

let score=demo(),playing=false,time=0,speed=1,previous=0,nextNote=0,lastSchedule=0,volume=.65,view='piano',mode='roll';
let liveActive=false,liveMockMode=false,liveError=null,liveState=null;
const audio=new PianoAudio();
audio.prepare(score.notes);

async function changeTone(sampled) {
  if (audio.sampled === sampled) return;
  const grand = document.querySelector('#grand');
  if (sampled && audio.samples.size < 88) {
    grand.disabled = true;
    grand.dataset.i18n = 'loadingGrand';
    grand.textContent = t('loadingGrand');
    try {
      await audio.init();
      await audio.loadGrand();
    } catch {
      toast(t('grandError'));
      return;
    } finally {
      grand.disabled = false;
      grand.dataset.i18n = 'grand';
      grand.textContent = t('grand');
    }
  }
  audio.stop();
  audio.sampled = sampled;
  grand.setAttribute('aria-pressed', String(sampled));
  document.querySelector('#synth').setAttribute('aria-pressed', String(!sampled));
  if (playing) findNext();
}
document.querySelector('#grand').onclick = () => changeTone(true);
document.querySelector('#synth').onclick = () => changeTone(false);

function updateTrack(){
 const entry=SCORE_CATALOG.find(e=>e.id===score.libraryId);
 document.querySelector('#track-title').textContent=entry?catalogText(entry,'title',getLanguage()):score.displayTitle?t('demoTitle'):score.title;
 document.querySelector('#composer').textContent=entry?catalogText(entry,'composer',getLanguage()):score.displayTitle?t('demoComposer')+' · '+t('demoLabel'):score.composer==='已载入 MIDI 乐谱'?t('importedMidi'):score.composer==='已载入 MusicXML 乐谱'?t('importedXml'):score.composer;
}

updateTrack();
const $=s=>document.querySelector(s);
const format=t=>`${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`;

const sheetView=new SheetView(document.querySelector('.sheet-view'),{
 onPreview:async midi=>{await audio.init();audio.setVolume(volume);audio.note(midi,.75,.65);},
 onError:()=>toast(t('sheetToast')),
 onMeasureClick:(sourceIndex,measureNumber)=>seekLiveSourceMeasure(sourceIndex,measureNumber),
 onLiveReset:()=>resetLiveFollow(),
 onLiveJump:barNumber=>seekLiveMeasure(barNumber)
});
sheetView.setScore(score);

const scoreShelf=new ScoreShelf({onChoose:s=>installScore(s),onImport:()=>$('#file').click()});
scoreShelf.setCurrent(score);
$('#open-shelf').onclick=()=>scoreShelf.open();

function liveErrorText(err){
 const code=err?.code||(typeof err==='string'?err:'');
 const map={
  'mic-denied':'liveMicDenied',
  'mic-not-found':'liveMicNotFound',
  'mic-unsupported':'liveMicUnsupported',
  'mic-busy':'liveMicBusy',
  'mic-error':'liveMicError'
 };
 return t(map[code]||'liveMicError');
}

function handleLiveUpdate(state){
 if(!state)return;
 liveState=state;
 if(liveActive){
  sheetView.setLiveState(state,{allowBackward:false});
  update();
 }
}

function handleLiveError(err){
 const msg=liveErrorText(err);
 liveError=msg;
 liveActive=false;
 liveMockMode=false;
 sheetView.setLiveMode(false,{error:msg});
 toast(msg);
 updateLiveControls();
 update();
}

const follower=new LiveScoreFollower({
 score,
 onUpdate:handleLiveUpdate,
 onError:handleLiveError
});
liveState=follower.getState();

function updateLiveControls(){
 const btn=$('#live-follow-btn');
 if(!btn)return;
 btn.classList.toggle('active',liveActive);
 btn.setAttribute('aria-pressed',String(liveActive));
 const label=btn.querySelector('.live-btn-label');
 const key=liveActive?'liveStop':'liveFollow';
 label.dataset.i18n=key;
 label.textContent=t(key);
}

async function startLiveFollow(opts={}){
 if(!score?.measures?.length){
  toast(t('liveNoScore'));
  return false;
 }
 if(playing){
  playing=false;
  audio.stop();
 }
 if(mode!=='sheet')await changeMode('sheet');
 await sheetView.queue;
 liveError=null;

 if(opts&&opts.mock){
  follower.reset();
  liveActive=true;
  liveMockMode=true;
  liveState={...follower.getState(),isListening:true,state:'listening',error:null};
  sheetView.setLiveMode(true);
  sheetView.setLiveState(liveState,{forceScroll:true,smooth:false,allowBackward:true});
  updateLiveControls();
  update();
  return true;
 }

 try{
  await follower.start(opts);
  liveActive=true;
  liveMockMode=false;
  liveState=follower.getState();
  sheetView.setLiveMode(true);
  sheetView.setLiveState(liveState,{forceScroll:true,smooth:true,allowBackward:true});
  updateLiveControls();
  update();
  return true;
 }catch(err){
  handleLiveError(err);
  return false;
 }
}

function stopLiveFollow(){
 try{follower.stop();}catch{}
 liveActive=false;
 liveMockMode=false;
 liveError=null;
 liveState=follower.getState();
 sheetView.setLiveMode(false);
 updateLiveControls();
 update();
}

async function toggleLiveFollow(){
 if(liveActive)stopLiveFollow();
 else await startLiveFollow();
}

function seekLiveMeasure(barNumber,{silent=false}={}){
 if(!score?.measures?.length)return null;
 const num=Math.max(1,Math.min(score.measures.length,Math.round(Number(barNumber)||1)));
 const ret=follower.seekToMeasure(num);
 const st=(ret&&typeof ret==='object'&&'measureIndex' in ret)?ret:follower.getState();
 if(st){
  liveState=liveActive?{...st,isListening:true,state:st.state==='idle'?'listening':st.state}:st;
  if(liveActive)sheetView.setLiveState(liveState,{forceScroll:true,smooth:true,allowBackward:true});
  if(!silent)toast(t('liveAnchored',{number:liveState.measureLabel||num}));
  update();
 }
 return liveState;
}

function seekLiveSourceMeasure(sourceIndex,measureNumber,{silent=false}={}){
 if(!score?.measures?.length)return null;
 const ret=follower.seekToSourceMeasure(sourceIndex);
 const st=(ret&&typeof ret==='object'&&'measureIndex' in ret)?ret:follower.getState();
 if(st){
  liveState=liveActive?{...st,isListening:true,state:st.state==='idle'?'listening':st.state}:st;
  if(liveActive)sheetView.setLiveState(liveState,{forceScroll:true,smooth:true,allowBackward:true});
  if(!silent)toast(t('liveAnchored',{number:liveState.measureLabel||measureNumber||sourceIndex+1}));
  update();
 }
 return liveState;
}

function resetLiveFollow(){
 if(!score?.measures?.length)return null;
 follower.reset();
 const st=follower.getState();
 liveState=liveActive?{...st,isListening:true,state:st.state==='idle'?'listening':st.state}:st;
 if(liveActive)sheetView.setLiveState(liveState,{forceScroll:true,smooth:true,allowBackward:true});
 toast(t('liveAnchored',{number:liveState.measureLabel||'1'}));
 update();
 return liveState;
}

$('#live-follow-btn').onclick=()=>toggleLiveFollow();

const canvases=[...document.querySelectorAll('.roll-canvas')];
// Deterministic fiber texture, rendered locally without image downloads.
const texture=document.createElement('canvas');texture.width=480;texture.height=600;const tc=texture.getContext('2d');let seed=98;const rand=()=>{seed=(seed*16807)%2147483647;return seed/2147483647};tc.fillStyle='#e4d7b9';tc.fillRect(0,0,480,600);for(let i=0;i<38000;i++){tc.fillStyle=`rgba(${rand()>.5?'84,64,31':'255,251,232'},${rand()*.11})`;tc.fillRect(rand()*480,rand()*600,rand()*1.5+.3,rand()*3+.3);}for(let i=0;i<280;i++){tc.strokeStyle=`rgba(98,75,43,${rand()*.06})`;tc.beginPath();const x=rand()*480,y=rand()*600;tc.moveTo(x,y);tc.lineTo(x+rand()*3-1.5,y+rand()*32);tc.stroke();}
function renderRoll(canvas){const c=canvas.getContext('2d'),w=canvas.width,h=canvas.height;c.clearRect(0,0,w,h);c.fillStyle=c.createPattern(texture,'repeat');c.save();c.translate(0,(time*70)%600);c.fillRect(0,-600,w,h+600);c.restore();const shade=c.createLinearGradient(0,0,w,0);shade.addColorStop(0,'rgba(71,47,13,.35)');shade.addColorStop(.04,'rgba(80,52,20,.10)');shade.addColorStop(.23,'rgba(255,255,239,.2)');shade.addColorStop(.7,'rgba(255,249,226,.08)');shade.addColorStop(.96,'rgba(89,55,14,.12)');shade.addColorStop(1,'rgba(53,35,13,.4)');c.fillStyle=shade;c.fillRect(0,0,w,h);const scale=h/5.8,tracker=h*.88,margin=w*.05,lane=(w-margin*2)/88;
 c.strokeStyle='rgba(97,81,48,.1)';c.lineWidth=1;for(let m=0;m<=88;m+=12){c.beginPath();c.moveTo(margin+m*lane,0);c.lineTo(margin+m*lane,h);c.stroke();}c.strokeStyle='rgba(100,121,109,.22)';c.lineWidth=w*.0015;c.beginPath();for(let y=-20;y<h+20;y+=8){const x=w*.19+Math.sin((y-time*scale)/180)*w*.025;y===-20?c.moveTo(x,y):c.lineTo(x,y);}c.stroke();
 for(const n of score.notes){let y=tracker+(time-n.time)*scale,len=Math.max(3,n.duration*scale);if(y<0||y-len>h)continue;const active=time>=n.time&&time<n.time+n.duration;c.fillStyle=active?'#9b7843':'#46483d';c.shadowColor='rgba(58,44,23,.35)';c.shadowBlur=1;c.beginPath();c.roundRect(margin+(n.midi-21)*lane,y-len,Math.max(1.4,lane*.56),len,Math.max(.7,lane*.18));c.fill();c.shadowBlur=0;c.fillStyle='rgba(255,250,227,.42)';c.fillRect(margin+(n.midi-21)*lane+lane*.56,y-len,1,len);}
 for(let y=((time*scale)%35)-35;y<h;y+=35){c.fillStyle='#756e53';c.fillRect(w*.018,y,w*.003,3);c.fillRect(w*.978,y,w*.003,3);}
 const curl=c.createLinearGradient(0,0,0,h);curl.addColorStop(0,'rgba(37,31,17,.3)');curl.addColorStop(.08,'rgba(255,255,238,.18)');curl.addColorStop(.3,'rgba(255,255,238,0)');curl.addColorStop(.85,'rgba(255,255,238,0)');curl.addColorStop(1,'rgba(32,29,18,.25)');c.fillStyle=curl;c.fillRect(0,0,w,h);c.fillStyle='rgba(137,113,60,.8)';c.fillRect(0,tracker,w,1);}

function update(){
 $('#current-time').textContent=format(time);
 $('#duration').textContent=format(score.duration);
 $('#seek').value=time/score.duration*1000;
 $('#seek').style.setProperty('--progress',`${time/score.duration*100}%`);
 const playLabel=t(playing?'pause':'play');
 if($('#play').getAttribute('aria-label')!==playLabel){
  $('#play').innerHTML=icon(playing?'pause':'play');
  $('#play').setAttribute('aria-label',playLabel);
 }
 if(liveActive){
  const st=liveState?.state||'listening';
  const liveMap={following:'liveStatusFollowing',waiting:'liveStatusWaiting',paused:'liveStatusPaused',listening:'liveStatusListening',error:'liveStatusError'};
  $('#live-state').textContent=t(liveMap[st]||'liveStatusListening');
  $('#live-dot').classList.remove('active');
  $('#live-dot').classList.add('live-mic');
 }else{
  $('#live-state').textContent=t(playing?(mode==='sheet'?'following':'rolling'):time?'still':'ready');
  $('#live-dot').classList.remove('live-mic');
  $('#live-dot').classList.toggle('active',playing);
 }
 $('#tempo-label').innerHTML=`${Math.round(score.bpm*speed)} <span>BPM</span>`;
}

function findNext(){nextNote=score.notes.findIndex(n=>n.time>=time-.005);if(nextNote<0)nextNote=score.notes.length;lastSchedule=time;if(playing)for(const n of score.notes){if(n.time>=time)break;if(n.time+n.duration>time)audio.note(n.midi,(n.time+n.duration-time)/speed,n.velocity);}}
function frame(stamp){const dt=previous?Math.min(.1,(stamp-previous)/1000):0;previous=stamp;if(playing){time=Math.min(score.duration,time+dt*speed);while(nextNote<score.notes.length&&score.notes[nextNote].time<=time+.1*speed){const n=score.notes[nextNote++];if(n.time+n.duration>time)audio.note(n.midi,n.duration/speed,n.velocity,Math.max(0,(n.time-time)/speed));}if(time>=score.duration){playing=false;}update();}if(mode==='sheet')sheetView.sync(time);for(const c of canvases)if(mode==='roll'&&((view==='piano'&&c===canvases[0])||(view==='roll'&&c===canvases[1])))renderRoll(c);const active=new Set(score.notes.filter(n=>n.time<=time&&n.time+n.duration>time).map(n=>n.midi));document.querySelectorAll('[data-key]').forEach(k=>{k.style.fill=active.has(Number(k.dataset.key))?'#b99c68':'';});requestAnimationFrame(frame);}

async function toggle(){
 if(!playing){
  if(liveActive)stopLiveFollow();
  try{await audio.init();audio.setVolume(volume);if(time>=score.duration)time=0;playing=true;findNext();previous=0;}catch{toast(t('audioError'));}
 }else{
  playing=false;audio.stop();
 }
 update();
}

function changeView(v){view=v;$('#stage').classList.toggle('roll-view',v==='roll');document.querySelectorAll('[data-view]').forEach(b=>{b.classList.toggle('selected',b.dataset.view===v);b.setAttribute('aria-pressed',b.dataset.view===v)});$('#view-index').textContent=v==='piano'?'01':'02';$('#view-name').innerHTML='';$('#view-name').textContent=t(v==='piano'?'fullPiano':'rollIndex');$('#view-caption').setAttribute('data-i18n-html',v==='piano'?'pianoCaption':'rollCaption');$('#view-caption').innerHTML=t(v==='piano'?'pianoCaption':'rollCaption');}
function toast(msg){$('#toast').textContent=msg;$('#toast').classList.add('show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('#toast').classList.remove('show'),5000);}

function installScore(s){
 audio.stop();playing=false;score=s;audio.prepare(score.notes);time=0;speed=1;$('#tempo').value=100;
 follower.setScore(s);
 liveState=follower.getState();
 sheetView.setScore(s);
 if(liveActive){
  if(!s.measures?.length)stopLiveFollow();
  else sheetView.setLiveState({...liveState,isListening:true,state:'listening'},{forceScroll:true,smooth:false,allowBackward:true});
 }
 scoreShelf.setCurrent(s);updateTrack();update();
}

async function load(file){if(!file)return;if(file.size>20*1024*1024){toast(t('sizeError'));return;}try{const s=await readScore(file);installScore(s);toast(t('loaded',{count:s.notes.length.toLocaleString(getLanguage()==='zh'?'zh-CN':'en-US')}));}catch(e){toast(scoreError(e.message));}}

async function changeMode(value){
 mode=value;const sheet=mode==='sheet';
 $('#stage').classList.toggle('sheet-mode',sheet);
 $('.sheet-view').hidden=!sheet;
 document.querySelectorAll('[data-mode]').forEach(b=>{b.classList.toggle('selected',b.dataset.mode===mode);b.setAttribute('aria-pressed',String(b.dataset.mode===mode));});
 document.querySelector('.view-switch').hidden=sheet;
 if(sheet)await sheetView.show();else sheetView.hide();
 update();
}

document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>changeMode(b.dataset.mode));
$('#play').onclick=toggle;
$('#restart').onclick=()=>{time=0;audio.stop();findNext();update();};
$('#seek').oninput=e=>{time=Number(e.target.value)/1000*score.duration;audio.stop();findNext();update();};
$('#tempo').oninput=e=>{speed=Number(e.target.value)/100;audio.stop();findNext();update();};
$('#reset-tempo').onclick=()=>{$('#tempo').value=100;speed=1;audio.stop();findNext();update();};
$('#volume').oninput=e=>{volume=Number(e.target.value)/100;audio.setVolume(volume);$('#mute').style.opacity=volume?1:.4;};
$('#mute').onclick=()=>{volume=volume?0:.65;$('#volume').value=volume*100;audio.setVolume(volume);$('#mute').style.opacity=volume?1:.4;};
$('#import').onclick=()=>$('#file').click();
$('#file').onchange=e=>{load(e.target.files[0]);e.target.value='';};
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>changeView(b.dataset.view));
$('#focus').onclick=()=>changeView(view==='piano'?'roll':'piano');
$('#about').onclick=()=>$('#about-dialog').showModal();
$('#close-about').onclick=()=>$('#about-dialog').close();
$('#about-dialog').onclick=e=>{if(e.target===$('#about-dialog'))$('#about-dialog').close();};
document.addEventListener('keydown',e=>{if(e.code==='Space'&&!['INPUT','BUTTON'].includes(document.activeElement.tagName)&&!$('#about-dialog').open&&!scoreShelf.dialog.open){e.preventDefault();toggle();}});
let dragDepth=0;
window.addEventListener('dragenter',e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();dragDepth++;$('#drop-overlay').classList.add('visible');}});
window.addEventListener('dragover',e=>e.preventDefault());
window.addEventListener('dragleave',()=>{if(--dragDepth<=0)$('#drop-overlay').classList.remove('visible');});
window.addEventListener('drop',e=>{e.preventDefault();dragDepth=0;$('#drop-overlay').classList.remove('visible');load(e.dataTransfer.files[0]);});
update();requestAnimationFrame(frame);

document.addEventListener('visibilitychange',()=>{if(document.hidden&&playing){playing=false;audio.stop();update();}});

onLanguageChange(()=>{updateTrack();changeView(view);updateLiveControls();sheetView.localize();scoreShelf.localize();update();});
document.querySelectorAll('[data-language]').forEach(b=>b.onclick=()=>setLanguage(b.dataset.language));
applyI18n();updateLiveControls();sheetView.localize();updateTrack();update();

// Clean testability & diagnostic hook for live score following
window.__pianolaLive={
 getState:()=>({...liveState,mode,liveActive,liveMockMode,liveError,totalMeasures:score.measures?.length||0}),
 getScore:()=>score,
 getFollower:()=>follower,
 getSheetView:()=>sheetView,
 setMode:m=>changeMode(m),
 startLive:opts=>startLiveFollow(opts),
 stopLive:()=>stopLiveFollow(),
 reset:()=>resetLiveFollow(),
 seekToMeasure:(barNumber,opts)=>seekLiveMeasure(barNumber,opts),
 seekToSourceMeasure:(sourceIndex,opts)=>seekLiveSourceMeasure(sourceIndex,undefined,opts),
 feedPCM:(samples,sampleRate,timestampSec)=>{
  const ret=follower.feedPCM(samples,sampleRate,timestampSec);
  const st=(ret&&typeof ret==='object'&&'measureIndex' in ret)?ret:follower.getState();
  if(st&&liveActive){
   const trackerState=liveMockMode&&follower.tracker?.getState?follower.tracker.getState().state:st.state;
   liveState={...st,isListening:true,state:trackerState==='idle'?'listening':trackerState};
   sheetView.setLiveState(liveState,{allowBackward:false});
   update();
  }
  return liveState||st;
 },
 simulateUpdate:(partial={})=>{
  const measures=score.measures||[];
  let mIdx=Number.isInteger(partial.measureIndex)?partial.measureIndex:null;
  let sIdx=Number.isInteger(partial.sourceMeasureIndex)?partial.sourceMeasureIndex:null;
  let mObj=null;
  if(mIdx!==null&&measures[mIdx])mObj=measures[mIdx];
  else if(sIdx!==null){mIdx=measures.findIndex(m=>m.sourceIndex===sIdx);mObj=measures[mIdx];}
  else if(Number.isFinite(partial.measureNumber)){
   mIdx=measures.findIndex(m=>String(m.number)===String(partial.measureNumber));
   mObj=measures[mIdx];
  }
  if(!mObj&&measures.length){mIdx=0;mObj=measures[0];}
  const totalBeats=mObj?Math.max(1,mObj.endBeat-mObj.startBeat):4;
  const beat=partial.beat??1;
  const relBeat=partial.relativeBeat??Math.max(0,beat-1);
  const relStart=Array.isArray(partial.relativeBeatWindow)?partial.relativeBeatWindow[0]:Math.max(0,Math.min(totalBeats-0.5,relBeat));
  const relEnd=Array.isArray(partial.relativeBeatWindow)?partial.relativeBeatWindow[1]:Math.min(totalBeats,relStart+1.5);
  const next={
   ...(liveState||{}),
   totalMeasures:measures.length,
   measureIndex:mIdx??0,
   sourceMeasureIndex:sIdx??mObj?.sourceIndex??0,
   measureNumber:mObj?Number(mObj.number):(partial.measureNumber??1),
   measureLabel:mObj?String(mObj.number):String(partial.measureNumber??1),
   measureBeats:totalBeats,
   beat,
   relativeBeat:relBeat,
   activeBeatStart:partial.activeBeatStart??(1+relStart),
   activeBeatEnd:partial.activeBeatEnd??(1+relEnd),
   beatWindow:partial.beatWindow??[1+relStart,1+relEnd],
   relativeBeatWindow:partial.relativeBeatWindow??[relStart,relEnd],
   timeSec:partial.timeSec??mObj?.startTime??0,
   confidence:partial.confidence??0.92,
   isListening:liveActive,
   isPlaying:partial.isPlaying??true,
   level:partial.level??0.48,
   levelDb:partial.levelDb??-18,
   expectedNotes:partial.expectedNotes??[],
   detectedNotes:partial.detectedNotes??[],
   tempoRatio:partial.tempoRatio??1,
   state:partial.state??'following',
   error:null,
   ...partial,
  };
  if(mObj){
   if(!Number.isInteger(partial.measureIndex))next.measureIndex=mIdx;
   if(!Number.isInteger(partial.sourceMeasureIndex))next.sourceMeasureIndex=mObj.sourceIndex;
   if(partial.measureLabel===undefined)next.measureLabel=String(mObj.number);
   if(partial.measureNumber===undefined)next.measureNumber=Number(mObj.number);
  }
  liveState=next;
  if(liveActive){
   sheetView.setLiveState(next,{
    forceScroll:Boolean(partial.forceScroll),
    smooth:partial.smooth??true,
    allowBackward:partial.allowBackward??true
   });
   update();
  }
  return sheetView.liveState||next;
 },
 getMeasureBox:sourceIndex=>sheetView.getMeasureBox(sourceIndex),
 getMeasureBoxes:()=>sheetView.getAllMeasureBoxes(),
 getHighlightRect:()=>sheetView.getLiveHighlightRect(),
 getBeatHighlightRect:()=>sheetView.getBeatHighlightRect(),
 getKeyboardState:()=>sheetView.getKeyboardState(),
 getScrollerMetrics:()=>({
  scrollTop:sheetView.scroller.scrollTop,
  scrollLeft:sheetView.scroller.scrollLeft,
  scrollHeight:sheetView.scroller.scrollHeight,
  clientHeight:sheetView.scroller.clientHeight,
  rect:sheetView.scroller.getBoundingClientRect().toJSON?.()||sheetView.scroller.getBoundingClientRect()
 })
};

export {sheetView,scoreShelf,follower};
