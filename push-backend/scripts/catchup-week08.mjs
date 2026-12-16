// Trusted backend-only catch-up for authentic missed Week 8 webhooks.
// There are NO synthetic submissions and NO retroactive pushes.
import crypto from 'node:crypto';
import {redis} from '../lib/redis.js';
import {resolveParticipant,normalizeText} from '../lib/jotform-capture.js';
import {assertWeekConfig,validateWeeklyPicks} from '../lib/weekly-capture.js';
import {checksum} from '../lib/jotform-hydration.js';
const REPO='packersmexico/packersmexico.github.io';
async function canonicalRoot(){
 const response=await fetch('https://api.github.com/repos/'+REPO+'/git/ref/heads/main?t='+Date.now(),{cache:'no-store',headers:{'User-Agent':'PMX-Quiniela-Reconcile','Accept':'application/vnd.github+json'},signal:AbortSignal.timeout(5000)});
 if(!response.ok)throw Error('ACTIVE_CANONICAL_REF_UNAVAILABLE');
 const head=await response.json();
 if(head.ref!=='refs/heads/main'||head.object?.type!=='commit'||!/^[a-f0-9]{40}$/.test(head.object?.sha||''))throw Error('ACTIVE_CANONICAL_REF_INVALID');
 return 'https://raw.githubusercontent.com/'+REPO+'/'+head.object.sha+'/quiniela-control/';
}
// Jotform REST created_at is a bare EST wall time in the active winter
// schedule (provider docs and Week 12 receipts). Do not use the server zone.
// https://www.jotform.com/answers/4661943-api-submission-date-is-in-what-time-zone
export function parseJotformCreatedAt(value){
 if(typeof value!=='string')return NaN;
 const m=value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?$/i);
 if(!m)return NaN;
 const wall=m[1]+'T'+m[2],fraction=(m[3]||'.0').padEnd(4,'0');
 const check=Date.parse(wall+fraction+'Z');
 if(!Number.isFinite(check)||new Date(check).toISOString()!==wall+fraction+'Z')return NaN;
 return Date.parse(wall+fraction+(m[4]?.toUpperCase()||'-05:00'));
}
export function requireCorrectOriginal(s,contract,stats){
 const name=resolveParticipant(s.answers||{},new Set(contract.roster.map(normalizeText)));
 if(!name){stats.participant_missing++;return null;}
 if(String(s.form_id||s.formID||'')!==String(contract.form_id)||!/^[0-9]{10,25}$/.test(String(s.id||''))){stats.form_or_id_invalid++;return null;}
 const result=validateWeeklyPicks(s.answers||{},contract);
 if(!result.valid||Object.keys(result.picks).length!==contract.games.length){
   stats.picks_invalid++;
   for(const game of result.missing_or_invalid||[]) stats.invalid_games[game]=(stats.invalid_games[game]||0)+1;
   return null;
 }
 const created=parseJotformCreatedAt(s.created_at);
 if(!Number.isFinite(created)||created>Date.parse(contract.deadline)){stats.date_invalid++;return null;}
 return {name,original_id:String(s.id),created,created_at:new Date(created).toISOString(),picks:result.picks};
}
async function fetchFormSubmissions(key,FORM){
 const rows=[];let offset=0;
 for(let n=0;n<5;n++){
  const endpoint='https://api.jotform.com/form/'+FORM+'/submissions?limit=100&offset='+offset+'&orderby=created_at';
  const response=await fetch(endpoint,{headers:{APIKEY:key,Accept:'application/json'},cache:'no-store'});
  if(!response.ok)throw Error('JOTFORM_SUBMISSIONS_HTTP_'+response.status);
  const body=await response.json();
  if(Number(body.responseCode)!==200||!Array.isArray(body.content))throw Error('JOTFORM_SUBMISSIONS_BAD_RESPONSE');
  rows.push(...body.content);
  if(body.content.length<100)break;
  offset+=100;
 }
 return rows;
}
export async function catchupWeek08(expected=null){
if(process.env.VERCEL_ENV!=='production')return {ok:false,status:'SKIP_NONPRODUCTION'};
if(!process.env.PMX_JOTFORM_API_KEY)throw Error('JOTFORM_API_KEY_UNAVAILABLE');
{
 try {
  const ROOT=await canonicalRoot();
  const configResponse=await fetch(ROOT+'capture-config.json?t='+Date.now(),{cache:'no-store'});
  if(!configResponse.ok)throw Error('ACTIVE_CONFIG_UNAVAILABLE');
  const config=await configResponse.json();
  const week=Number(config.week_number),FORM=String(config.form_id||'');
  if(expected&&(week!==expected.week||FORM!==expected.form_id||String(config.status).toUpperCase()!=='OPEN'))
    throw Error('ACTIVE_CAPTURE_CHANGED');
  if(expected&&Date.parse(config.deadline)!==Date.parse(expected.deadline))throw Error('ACTIVE_CAPTURE_DEADLINE_MISMATCH');
  if(String(config.status).toUpperCase()!=='OPEN')return {ok:true,week,status:'CAPTURE_NOT_OPEN'};
  if(!Number.isInteger(week)||week<8||week>18||!/^\d{10,25}$/.test(FORM))throw Error('ACTIVE_FORM_INVALID');
  const contractResponse=await fetch(ROOT+'contracts/week-'+String(week).padStart(2,'0')+'.json?t='+Date.now(),{cache:'no-store'});
  if(!contractResponse.ok)throw Error('ACTIVE_WEEK_CONTRACT_UNAVAILABLE');
  const contract=assertWeekConfig(await contractResponse.json());
  if(contract.week_number!==week||String(contract.form_id)!==FORM)throw Error('FORM_CONTRACT_MISMATCH');
  if(Date.parse(contract.deadline)!==Date.parse(config.deadline))throw Error('ACTIVE_CAPTURE_DEADLINE_MISMATCH');
  const originals=await fetchFormSubmissions(process.env.PMX_JOTFORM_API_KEY,FORM);
  const rejectionStats={participant_missing:0,form_or_id_invalid:0,picks_invalid:0,date_invalid:0,invalid_games:{}};
  const valid=originals.map(s=>requireCorrectOriginal(s,contract,rejectionStats)).filter(Boolean)
    .sort((a,b)=>a.created-b.created||a.original_id.localeCompare(b.original_id));
  // Aggregate-only diagnostics: never log individual responses, picks or IDs.
  const rejected=originals.length-valid.length;
  let newValid=0,duplicates=0;
  const lock='pmx:quiniela:jotform:first-valid:'+FORM;
  const receipts='pmx:quiniela:jotform:receipts:'+FORM;
  const seen=new Set();
  for(const entry of valid){
   if(seen.has(entry.name)){duplicates++;continue;}seen.add(entry.name);
   const hash=crypto.createHash('sha256').update(entry.original_id).digest('hex').slice(0,12).toUpperCase();
   const record={participant:entry.name,submission_id:entry.original_id,submission_hash:hash,
     submitted_at:entry.created_at,received_at:new Date().toISOString(),
     integrity:`${contract.games.length}_OF_${contract.games.length}`,picks:entry.picks,picks_checksum:checksum(entry.picks),
     source:'JOTFORM_PRIVATE_API_RECOVERY',notifications_sent:0};
   const stored=await redis(['HSETNX',lock,entry.name,JSON.stringify(record)]);
   if(Number(stored)===1){
    newValid++;
    await redis(['HSETNX',receipts,entry.name,JSON.stringify({received_at:record.received_at,submission_hash:hash})]);
   }else duplicates++;
  }
  const rows=await redis(['HGETALL',lock]);
  const records=Array.isArray(rows)?rows:[];
  let count=0,totalPicks=0,unhealthy=0;
  for(let i=0;i<records.length;i+=2){
   const rec=JSON.parse(records[i+1]);
   if(!contract.roster.includes(records[i])||!rec.submission_id||Object.keys(rec.picks||{}).length!==contract.games.length){unhealthy++;continue;}
   count++;totalPicks+=Object.keys(rec.picks).length;
  }
  if(unhealthy||count>contract.roster.length)throw Error('FIRST_VALID_LOCKS_INTEGRITY');
  console.info('PMX_ACTIVE_CAPTURE_READBACK',JSON.stringify({
    week,form_id:FORM,jotform_submissions:originals.length,valid_submissions:valid.length,rejected_submissions:rejected,
    redis_first_valid:count,private_picks:totalPicks,new_first_valid:newValid,
    ignored_duplicates:duplicates,rejection_stats:rejectionStats,notifications_sent:0,picks_visible:false
  }));
  return {ok:true,week,verified_count:count,jotform_submissions:originals.length,valid_submissions:valid.length,rejected_submissions:rejected,added:newValid,private_picks_count:totalPicks,checked_at:new Date().toISOString()};
 }catch(e){console.error('PMX_W8_CATCHUP_HOLD',String(e.message||'UNKNOWN').replace(/[0-9]{10,}/g,'[REDACTED]'));throw e;}
}
}
if(process.argv[1]?.endsWith('/catchup-week08.mjs')) await catchupWeek08();
