// PMX · Existing Quiniela backend: authenticated, week-agnostic private scoring.
// Does NOT expose individual picks or publish any image/social post.
import crypto from 'node:crypto';
import { redis } from '../lib/redis.js';
import { calculateWeeklyRankings, digestScores } from '../lib/weekly-rankings.js';
import { json, rejectMethod } from '../lib/http.js';
const REPO='packersmexico/packersmexico.github.io';
const RAW='https://raw.githubusercontent.com/'+REPO+'/';
const GITHUB_REF='https://api.github.com/repos/'+REPO+'/git/ref/heads/main';
const safeEqual=(a,b)=>{
 const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));
 return x.length>0&&x.length===y.length&&crypto.timingSafeEqual(x,y);
};
async function read(p,ref='main',request=fetch){
 const r=await request(RAW+ref+'/quiniela-control/'+p+'?t='+Date.now(),{cache:'no-store',signal:AbortSignal.timeout(4000)});
 if(!r.ok)throw Error('SOURCE_'+r.status);
 return r.json();
}
export async function readWeekSources(week,{picks=false,request=fetch}={}){
 // Only the official main ref (never a client-supplied commit). Pin all
 // three reads together: the mutable raw alias can lag a freshly pushed close.
 let ref;
 {
  let reply;
  try{
   const r=await request(GITHUB_REF+'?t='+Date.now(),{cache:'no-store',
     headers:{'User-Agent':'PMX-Quiniela-Renderer','Accept':'application/vnd.github+json'},
     signal:AbortSignal.timeout(3000)});
   if(!r.ok)throw Error('REF_HTTP_'+r.status);
   reply=await r.json();
  }catch{throw Error(picks?'PICKS_CANONICAL_REF_UNAVAILABLE':'CANONICAL_REF_UNAVAILABLE');}
  if(reply.ref!=='refs/heads/main'||reply.object?.type!=='commit'||!/^[a-f0-9]{40}$/.test(reply.object?.sha||''))
   throw Error(picks?'PICKS_CANONICAL_REF_INVALID':'CANONICAL_REF_INVALID');
  ref=reply.object.sha;
 }
 const tag=w=>'week-'+String(w).padStart(2,'0')+'.json';
 return Promise.all([
  read('weeks/'+tag(week),ref,request),
  read('weeks/'+tag(week-1),ref,request),
  read('contracts/'+tag(week),ref,request)
 ]);
}
function parseHash(raw){
 if(raw==null)return {};
 const e=Array.isArray(raw)?Array.from({length:Math.floor(raw.length/2)},(_,i)=>[raw[i*2],raw[i*2+1]]):Object.entries(raw);
 return Object.fromEntries(e.map(([k,v])=>[k,typeof v==='string'?JSON.parse(v):v]));
}
function reject(res,status,error){return json(res,status,{ok:false,error});}
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store,max-age=0');
 if(req.method!=='POST')return rejectMethod(req,res,['POST']);
 if(!process.env.PMX_PUSH_SECRET || !safeEqual(req.headers.authorization,'Bearer '+process.env.PMX_PUSH_SECRET))return reject(res,401,'UNAUTHORIZED');
 const week=Number(req.body?.week||req.query?.week);
 if(!Number.isInteger(week)||week<7||week>18)return reject(res,400,'INVALID_WEEK');
 try{
  const [snapshot,previous,contract]=await readWeekSources(week,{picks:req.body?.picks===true});
  if(snapshot.week_number!==week||previous.week_number!==week-1||contract.week_number!==week)throw Error('WEEK_CHAIN_MISMATCH');
  if(String(snapshot.capture?.form_id)!==String(contract.form_id)||
     String(snapshot.capture?.window).toUpperCase()!=='CLOSED' ||
     Number(snapshot.capture?.complete)!==contract.roster?.length)throw Error('CAPTURE_NOT_CERTIFIED');

  // Private pre-kickoff matrix for the approved PICKS image. The same server
  // credential is required; the public site never receives these values.
  if(req.body?.picks===true){
    const games=snapshot.games||[];
    if(week<9 || games.length<13 || games.length>16 ||
       snapshot.capture?.window!=='CLOSED' ||
       Number(snapshot.capture?.received_picks)!==contract.roster.length*games.length ||
       games.length!==contract.games.length || 
       games.some((g,i)=>g.id!==contract.games[i].id||
       g.matchup!==contract.games[i].visitor[1]+' @ '+contract.games[i].home[1]))
      throw Error('PICK_MATRIX_RELEASE_NOT_CERTIFIED');
    const picks=parseHash(await redis(['HGETALL','pmx:quiniela:jotform:first-valid:'+contract.form_id]));
    if(Object.keys(picks).length!==9 ||
       contract.roster.some(name=>{
        const r=picks[name];
        return !r||r.participant!==name||r.picks==null||
          Object.keys(r.picks).length!==games.length||
          games.some(g=>!g.matchup.split(' @ ').includes(r.picks[g.id]));
       }))throw Error('PRIVATE_CAPTURE_MATRIX_INTEGRITY');
    const matrix=Object.fromEntries(contract.roster.map(name=>[name,
      games.map(g=>({id:g.id,team:picks[name].picks[g.id]}))]));
    const hash=crypto.createHash('sha256').update(JSON.stringify(matrix)).digest('hex');
    return json(res,200,{ok:true,week,integrity:'COMPLETE',status:'CLOSED_FIRST_VALID_9_OF_9',
      roster:contract.roster,games:games.map(g=>({id:g.id,matchup:g.matchup,time:g.time})),
      matrix,picks:games.length*contract.roster.length,checksum:hash,
      source:'REDIS_ORIGINAL_FIRST_VALID',picks_visible:false});
  }
  const games=snapshot.games||[];
  if(!games.length||games.length!==contract.games.length||
     games.some((g,i)=>g.id!==contract.games[i].id||
       !((g.status==='FINAL'&&g.winner&&g.matchup.split(' @ ').includes(g.winner))||
         (g.status==='TIE'&&!g.winner))))throw Error('OFFICIAL_FINALS_INCOMPLETE');
  if(Number(snapshot.results?.final)!==games.length||snapshot.results?.status!=='FINAL')throw Error('FINAL_STATUS_MISSING');
  const prev=previous.season_standings||[];
  if(prev.length!==contract.roster.length||
     contract.roster.some(name=>!prev.some(x=>x.name===name)))throw Error('PREVIOUS_SEASON_BASE_MISSING');
  const locks=parseHash(await redis(['HGETALL','pmx:quiniela:jotform:first-valid:'+contract.form_id]));
  if(Object.keys(locks).length!==contract.roster.length||
     contract.roster.some(name=>!locks[name]||locks[name].participant!==name))throw Error('FIRST_VALID_9_OF_9_REQUIRED');
  // Only explicitly approved, original-matched corrections can change scoring.
  const rawOverlays=parseHash(await redis(['HGETALL','pmx:quiniela:scoring:overlays:w'+week]));
  const overrides={};
  for(const [k,v] of Object.entries(rawOverlays)){
   if(!v||v.approved!==true||!v.reference||!v.approved_by||
      !locks[v.participant]||v.game_id!==k.split(':').at(-1)||
      locks[v.participant].picks?.[v.game_id]!==v.original||
      !games.some(g=>g.id===v.game_id&&g.matchup.split(' @ ').includes(v.pick)))
    throw Error('OVERLAY_AUDIT_MISMATCH');
   overrides[k]=v;
  }
  // The original Jotform FIRST_VALID remains immutable. Only Direction's
  // two exceptional Week 10 picks may supersede scoring and final render.
  if(week===10){
   const manifest=await read('approved-corrections/week-10.json');
   const fixes=manifest?.exceptions||[];
   const expected=['ALEX','LUIS C.'];
   if(manifest?.schema!=='PMX_QUINIELA_APPROVED_PICK_EXCEPTIONS_V1'||
      manifest?.approval_id!=='PMX-W10-EXCEPTION-20261112-ALEX-LUISC-IND'||
      manifest?.week!==10||String(manifest?.form_id)!=='263078323388060'||
      manifest?.game_id!=='G06'||manifest?.matchup!=='MIA @ IND'||
      manifest?.first_valid_immutable!==true||manifest?.all_other_picks_unchanged!==true||
      fixes.length!==2||new Set(fixes.map(x=>x.participant)).size!==2||
      expected.some(p=>!fixes.some(x=>x.participant===p))||
      !games.some(g=>g.id==='G06'&&g.matchup==='MIA @ IND'))
      throw Error('DIRECTOR_W10_APPROVAL_INVALID');
   for(const e of fixes){
    const key=e.participant+':G06';
    if(e.game_id!=='G06'||e.original!=='MIA'||e.pick!=='IND'||
       locks[e.participant]?.picks?.G06!=='MIA'||
       (overrides[key]&&overrides[key].pick!=='IND'))
      throw Error('DIRECTOR_W10_ORIGINAL_MISMATCH_'+e.participant);
    overrides[key]={participant:e.participant,game_id:'G06',
      original:'MIA',pick:'IND',approved:true,
      approved_by:manifest.approved_by,reference:manifest.source_issue};
   }
  }
  for(const name of contract.roster){
   const picks=locks[name].picks;
   if(!picks||Array.isArray(picks)||Object.keys(picks).length!==games.length||
      games.some(g=>!g.matchup.split(' @ ').includes(picks[g.id])))throw Error('PRIVATE_PICKS_INVALID');
  }
  const score=calculateWeeklyRankings(games,locks,prev,overrides);
  if(score.weekly.length!==contract.roster.length||score.season.length!==contract.roster.length||
     score.counts.final!==games.length)throw Error('RANKING_INTEGRITY_MISMATCH');
  const checksum=digestScores({week,weekly:score.weekly,season:score.season,games:games.map(g=>[g.id,g.status,g.winner,g.score])});
  const value={week,source:'NFL_RESULTS_VERIFIED_BY_MONITOR',source_url:snapshot.schedule_source||null,
   calculated_at:new Date().toISOString(),...score,checksum};
  const key='pmx:quiniela:scoring:week:'+week;
  await redis(['SET',key,JSON.stringify(value)]);
  const back=JSON.parse(await redis(['GET',key])||'null');
  if(!back||back.checksum!==checksum||back.weekly.length!==contract.roster.length)throw Error('PRIVATE_SCORE_READBACK_FAILED');
  const response={ok:true,week,integrity:'COMPLETE',weekly:score.weekly,season:score.season,
    counts:score.counts,checksum,source:value.source,source_url:value.source_url,picks_visible:false};
  // Only this authenticated POST may return the private render matrix, AFTER
  // capture CLOSED and every NFL game FINAL. Never log or persist this matrix.
  if(req.body?.render===true){
    response.render={
      roster:contract.roster,
      games:games.map(g=>({id:g.id,matchup:g.matchup,score:g.score,winner:g.winner,status:g.status})),
      matrix:Object.fromEntries(contract.roster.map(name=>[name,games.map(g=>{
        const original=locks[name].picks[g.id];
        const selected=overrides[name+':'+g.id]?.pick||original;
        return {team:selected,result:g.status==='TIE'?'PUSH':selected===g.winner?'CORRECT':'WRONG'};
      })]))
    };
  }
  return json(res,200,response);
 }catch(e){
  console.error('PMX_SCORING_HOLD',JSON.stringify({week,reason:String(e?.message||'ERROR').slice(0,90)}));
  return reject(res,409,'SCORING_HOLD_'+String(e?.message||'UNKNOWN').slice(0,70));
 }
}
