// Starter uses existing browser Web Animations API, no bespoke interpolation engine.
// Anime.js recipes may replace these animations; always pause and seek explicitly.
let motion, hookMotion, textMotion;
export function setup(ctx){
 const q=id=>ctx.stage.querySelector('#'+id),p=ctx.params;
 q('video').append(ctx.frame); ctx.setRichText(q('hook'),ctx.inputs.hookHtml);ctx.setRichText(q('task'),ctx.inputs.challengeHtml);
 q('number').textContent=q('ctaNumber').textContent='CHALLENGE #'+ctx.inputs.number;
 q('challenge').style.top=p.challengeTop+'px';q('hook').style.top=({top:180,center:780,bottom:1420})[p.hookPosition]+'px';
 const duration=Math.max(1,p.transitionDuration*1000), endScale=1-p.shrinkPercent/100;
 motion=q('video').animate([{transform:'translateY(0px) scale(1)',borderRadius:'0px'},{transform:`translateY(${p.videoY}px) scale(${endScale})`,borderRadius:p.cornerRadius+'px'}],{duration,fill:'both',easing:'cubic-bezier(.22,1,.36,1)'});motion.pause();
 hookMotion=q('hook').animate([{opacity:1},{opacity:0}],{duration:150,fill:'both'});hookMotion.pause();
 textMotion=q('challenge').animate([{opacity:0,transform:'translateY(-30px)'},{opacity:1,transform:'translateY(0px)'}],{duration:Math.max(1,duration-150),fill:'both',easing:'ease-out'});textMotion.pause();
}
export function renderAt(t,ctx){const p=ctx.params,q=id=>ctx.stage.querySelector('#'+id),r=Math.min(p.revealTime,Math.max(0,ctx.source.duration-p.transitionDuration));const elapsed=(t-r)*1000, direct=p.direct===true;motion.currentTime=direct?motion.effect.getTiming().duration:Math.max(0,elapsed);hookMotion.currentTime=Math.max(0,elapsed);textMotion.currentTime=direct?textMotion.effect.getTiming().duration:Math.max(0,elapsed-150);q('hook').style.display=direct||!ctx.inputs.hookHtml?'none':'block';q('cta').style.display=t>=ctx.source.duration?'flex':'none';}
export function getDuration(ctx){return ctx.source.duration+ctx.params.ctaDuration;}
export function getAudioEvents(ctx){const p=ctx.params,r=Math.min(p.revealTime,Math.max(0,ctx.source.duration-p.transitionDuration));return [p.musicId&&{assetId:p.musicId,start:0,offset:0,duration:getDuration(ctx),volume:p.musicVolume,loop:true,fadeOut:.5},!p.direct&&p.sfxId&&{assetId:p.sfxId,start:r,offset:0,duration:.6,volume:.25,loop:false}].filter(Boolean);}
