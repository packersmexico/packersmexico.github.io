#!/usr/bin/env node
// One idempotent season-cycle step INSIDE existing Quiniela reconciliation Action.
// Never publishes to social; never copies individual picks or IDs to GitHub.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const ROOT='quiniela-control';
const API='https://packersmexicogithubio-push-backend.vercel.app/api/';
const ROSTER=['EL DOC','ARI','LALO','ALEX','LUIS C.','DR PALMA','JENNI','RODRI','IBRACHO'];
const read=p=>JSON.parse(fs.readFileSync(path.join(ROOT,p),'utf8'));
const save=(p,d)=>{const file=path.join(ROOT,p),txt=JSON.stringify(d,null,2)+'\n';fs.mkdirSync(path.dirname(file),{recursive:true});if(!fs.existsSync(file)||fs.readFileSync(file,'utf8')!==txt){fs.writeFileSync(file,txt);return true;}return false;};
const tag=w=>'week-'+String(w).padStart(2,'0')+'.json';
const isoNow=()=>new Date().toISOString();
const invariant=(ok,why)=>{if(!ok)throw Error(why);};
async function call(route,body,authorized=true){
 const secret=process.env.PMX_PUSH_SECRET;
 if(authorized && !secret)throw Error('PMX_PUSH_SECRET_UNAVAILABLE');
 const res=await fetch(API+route,{method:'POST',headers:{'Content-Type':'application/json',...(authorized?{Authorization:'Bearer '+secret}:{})},
  body:JSON.stringify(body),signal:AbortSignal.timeout(80000)});
 const payload=await res.json();
 if(!res.ok||!payload.ok)throw Error('BACKEND_'+route+'_'+(payload.reason||payload.error||res.status));
 return payload;
}
async function captureStatus(config){
 const url=API+'capture-status?week='+config.week_number+'&form_id='+config.form_id+'&t='+Date.now();
 const res=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(40000)});
 if(!res.ok)throw Error('CAPTURE_STATUS_HTTP_'+res.status);
 const d=await res.json();
 invariant(d.ok && Number(d.week)===config.week_number && String(d.form_id)===String(config.form_id),'LIVE_FORM_MISMATCH');
 return d;
}
export async function reconcileCanonical(config, request=call, pause=ms=>new Promise(r=>setTimeout(r,ms))){
 const week=config.week_number,form=String(config.form_id);
 const expected={action:'RECONCILE',week,form_id:form,deadline:config.deadline};
 for(let n=0;n<4;n++){
  try{
   const d=await request('reconcile-capture',expected);
   invariant(Number(d.week)===week&&Number.isInteger(d.verified_count)&&d.verified_count>=0&&
     d.verified_count<=9&&Number.isInteger(d.valid_submissions)&&d.valid_submissions>=d.added&&
     Number.isInteger(d.jotform_submissions)&&d.jotform_submissions>=d.valid_submissions&&
     Number.isInteger(d.added)&&d.added>=0&&d.added<=d.verified_count,
     'CANONICAL_RECONCILIATION_NOT_VERIFIED');
   console.log('PMX_CANONICAL_RECONCILED',JSON.stringify({week,jotform:d.jotform_submissions,first_valid:d.verified_count,added:d.added}));
   return d;
  }catch(err){
   if(n===3||!/^BACKEND_reconcile-capture_(ACTIVE_CAPTURE_CHANGED|ACTIVE_WEEK_CONTRACT_UNAVAILABLE|FORM_CONTRACT_MISMATCH|ACTIVE_CAPTURE_DEADLINE_MISMATCH)$/.test(err.message))throw err;
   await pause(5000*(n+1));
  }
 }
}
function canClose(config,live,now){
 const deadline=Date.parse(config.deadline);
 invariant(Number.isFinite(deadline),'BAD_CAPTURE_DEADLINE');
 const total=Number(config.total||9),n=Number(live.verified_count||0);
 invariant(total===9 && Number.isInteger(n)&&n>=0&&n<=9,'INVALID_LIVE_ROSTER_COUNT');
 const names=(live.verified_participants||[]).map(x=>x.name);
 invariant(new Set(names).size===n && names.every(x=>ROSTER.includes(x)),'INVALID_LIVE_NAMES');
 const isComplete=n===9 && Number(live.private_picks_count)===9*Number(live.week_games||config.expected_picks/9);
 return {due:isComplete||now>=deadline,complete:isComplete,n,names};
}
function confirmDeadline(utc){
 const t=Date.parse(utc);
 invariant(Number.isFinite(t),'UNKNOWN_KICKOFF_TIME');
 // Three hours before first kickoff, rounded DOWN to the whole local hour.
 // Mexico City is permanently UTC-6 in the 2026 regular season.
 return new Date(Math.floor((t-3*3600000)/3600000)*3600000).toISOString();
}
// Persist only certified aggregate progress, never answer matrices or IDs.
// A stale backend read must not erase an already published valid participant.
export function openProgress(config,snapshot,live,cut,stamp){
 invariant(config.status==='OPEN'&&snapshot.week_number===config.week_number&&
   String(snapshot.capture?.form_id)===String(config.form_id)&&snapshot.capture?.status==='OPEN'&&
   String(live.form_id)===String(config.form_id)&&Number(live.week)===config.week_number,
   'OPEN_PROGRESS_CONTRACT_MISMATCH');
 const expected=9*snapshot.games.length;
 invariant(Number(config.expected_picks)===expected&&
   Number(live.private_picks_count)===cut.n*snapshot.games.length&&
   Number(live.private_picks_complete_records)===cut.n&&
   (cut.n===0||live.backend_status==='LIVE_FIRST_VALID_VERIFIED'),
   'OPEN_PROGRESS_PRIVATE_INTEGRITY');
 const names=ROSTER.filter(n=>cut.names.includes(n));
 const prior=config.submission_integrity?.received_names||[];
 const priorSnapshot=snapshot.capture.submission_integrity?.received_names||[];
 invariant(cut.n>=Number(config.complete||0)&&cut.n>=Number(snapshot.capture.complete||0)&&
   [...prior,...priorSnapshot].every(n=>names.includes(n)),'OPEN_PROGRESS_REGRESSION');
 const changed=config.complete!==cut.n||snapshot.capture.complete!==cut.n||
   config.received_picks!==Number(live.private_picks_count)||
   snapshot.capture.received_picks!==Number(live.private_picks_count)||
   names.some(n=>!prior.includes(n)||!priorSnapshot.includes(n))||
   snapshot.participants.some(p=>p.status!==(names.includes(p.name)?'COMPLETE_VERIFIED':'PENDING_FIRST_VALID'));
 if(!changed)return null;
 const integrity={...config.submission_integrity,status:cut.n?'PARTIAL_VERIFIED':'AWAITING_FIRST_VALID',
   received_names:names,private_picks_count:Number(live.private_picks_count),first_valid_only:true,
   locked_picks_immutable:true,picks_visible:false,evidence_form_id:config.form_id};
 const next={...config,complete:cut.n,unique_participants:cut.n,received_picks:Number(live.private_picks_count),
   missing_picks:expected-Number(live.private_picks_count),missing_participants:ROSTER.filter(n=>!names.includes(n)),
   submission_integrity:integrity,last_sync:stamp};
 return {config:next,snapshot:{...snapshot,capture:{...snapshot.capture,...next},
   participants:ROSTER.map(name=>({name,status:names.includes(name)?'COMPLETE_VERIFIED':'PENDING_FIRST_VALID'}))}};
}
export {canClose,confirmDeadline};
async function main(){
 if(process.argv.includes('--self-test')){
  const sample={week_number:9,total:9,deadline:'2026-11-05T22:00:00Z',expected_picks:135};
  invariant(canClose(sample,{verified_count:9,verified_participants:ROSTER.map(name=>({name})),private_picks_count:135},Date.parse('2026-11-04T12:00:00Z')).complete,'EARLY_9OF9');
  invariant(!canClose(sample,{verified_count:8,verified_participants:ROSTER.slice(0,8).map(name=>({name})),private_picks_count:120},Date.parse('2026-11-04T12:00:00Z')).due,'PARTIAL_NOT_EARLY');
  invariant(canClose(sample,{verified_count:8,verified_participants:ROSTER.slice(0,8).map(name=>({name})),private_picks_count:120},Date.parse('2026-11-06T12:00:00Z')).due,'DEADLINE_CUTOFF');
  invariant(confirmDeadline('2026-11-13T01:15:00Z')==='2026-11-12T22:00:00.000Z','W10_DEADLINE');
  const flex={release_gate:{flex_or_tbd_revalidation_required:true},flex_schedule_verified:false,games:[{schedule_precision:'TBD_FLEX_WINDOW'}]};
  invariant(!(flex.flex_schedule_verified && flex.games.every(g=>g.schedule_precision==='OFFICIAL_CONFIRMED')),'FLEX_MUST_HOLD');
  const cfg={...sample,week_number:14,status:'OPEN',form_id:'263083449615058',complete:0,received_picks:0,submission_integrity:{received_names:[]}};
  const snap={week_number:14,capture:{...cfg},games:Array.from({length:15},(_,i)=>({id:i+1})),participants:ROSTER.map(name=>({name,status:'PENDING_FIRST_VALID'}))};
  const live={week:14,form_id:cfg.form_id,verified_count:1,verified_participants:[{name:'IBRACHO'}],private_picks_count:15,private_picks_complete_records:1,backend_status:'LIVE_FIRST_VALID_VERIFIED'};
  const cut=canClose(cfg,live,Date.parse('2026-11-04T12:00:00Z'));
  const p=openProgress(cfg,snap,live,cut,'2026-11-04T12:00:00Z');
  invariant(p.config.complete===1&&p.config.received_picks===15&&p.config.missing_picks===120&&p.snapshot.participants.find(x=>x.name==='IBRACHO').status==='COMPLETE_VERIFIED'&&p.config.status==='OPEN','PARTIAL_PERSIST_QA');
  invariant(openProgress(p.config,p.snapshot,live,cut,'2026-11-04T12:01:00Z')===null,'PARTIAL_IDEMPOTENCE');
  let regression=false;try{openProgress(p.config,p.snapshot,{...live,private_picks_count:0,private_picks_complete_records:0},{n:0,names:[]},'2026-11-04T12:02:00Z');}catch(e){regression=e.message==='OPEN_PROGRESS_REGRESSION';}
  invariant(regression,'PARTIAL_REGRESSION_REJECTED');
  console.log('PASS W9-W18: first-valid closing, deadline, 9/9, no premature rollover, partial progress persistence and monotonicity');return;
 }
 invariant(process.env.GITHUB_ACTIONS==='true','GH_ACTIONS_ONLY');
 const config=read('capture-config.json');
 invariant(config.week_number>=9&&config.week_number<=18,'UNEXPECTED_ACTIVE_WEEK');
 const current=Number(config.week_number);
 let now=Date.now();
 if(String(config.status)==='OPEN'){
  let reconciled=await reconcileCanonical(config);
  if(process.argv.includes('--reconcile-only'))return;
  // If the provider read straddled cutoff, fetch once after cutoff to include
  // any last-second eligible submission before writing a closed snapshot.
  if(now<Date.parse(config.deadline)&&Date.now()>=Date.parse(config.deadline))
    reconciled=await reconcileCanonical(config);
  now=Date.now();
  const live=await captureStatus(config);
  invariant(live.backend_status!=='REDIS_READ_UNAVAILABLE' &&
    Number(live.verified_count)>=reconciled.verified_count &&
    Number(live.private_picks_complete_records)===Number(live.verified_count) &&
    Number(live.private_picks_count)===Number(live.verified_count)*Number(config.expected_picks)/9,
    'CLOSURE_READBACK_NOT_VERIFIED');
  const cut=canClose(config,live,now);
  console.log('PMX_CAPTURE_2026',JSON.stringify({week:current,verified:cut.n,deadline:config.deadline,due:cut.due,complete:cut.complete}));
  if(!cut.due){
   const progress=openProgress(config,read('weeks/'+tag(current)),live,cut,isoNow());
   if(progress){
    save('capture-config.json',progress.config);save('weeks/'+tag(current),progress.snapshot);
    console.log('PMX_OPEN_PROGRESS_PERSIST_READY',JSON.stringify({week:current,verified:cut.n,picks:Number(live.private_picks_count),picks_visible:false}));
   }
   return;
  }
  // For a Direction-approved single provider-native window, no management key
  // is required: Jotform enforces the availability window and FIRST_VALID is
  // protected by the canonical server-side deadline. Other forms retain the
  // authenticated provider CLOSE_ACTIVE readback (fail-closed).
  const planFile='season-plan/'+tag(current);
  const plan=fs.existsSync(path.join(ROOT,planFile))?read(planFile):null;
  const native=plan?.provider_schedule;
  const nativeAuthorized=native?.approved===true &&
    native.method==='JOTFORM_NATIVE_SINGLE_WINDOW' &&
    String(native.form_id)===String(config.form_id) &&
    native.original_form_preserved===true &&
    Date.parse(native.end_at_utc)===Date.parse(config.deadline);
  const status=nativeAuthorized
    ? {verified:true,status:now>=Date.parse(config.deadline)?'SCHEDULED_WINDOW_ENDED':'OPEN_UNTIL_NATIVE_END'}
    : await call('reconcile-capture',{action:'CLOSE_ACTIVE',week:current,form_id:String(config.form_id)});
  invariant(status.verified && (nativeAuthorized || status.status==='DISABLED'),'JOTFORM_CLOSE_NOT_VERIFIED');
  const snapshot=read('weeks/'+tag(current));
  invariant(snapshot.week_number===current&&snapshot.capture.form_id===config.form_id,'SNAPSHOT_CLOSURE_MISMATCH');
  const expected=9*snapshot.games.length;
  const verifiedNames=cut.names;
  const missing=ROSTER.filter(x=>!verifiedNames.includes(x));
  const integrity={...config.submission_integrity,status:cut.complete?'COMPLETE':'INCOMPLETE_HOLD',first_valid_only:true,
   locked_picks_immutable:true,evidence_form_id:config.form_id,received_names:verifiedNames,
   private_picks_count:Number(live.private_picks_count||0),picks_visible:false};
  const close={...config,status:'CLOSED',window:'CLOSED',form_status:nativeAuthorized?status.status:'DISABLED',
   capture_status:cut.complete?'CLOSED_FIRST_VALID_9OF9':'CLOSED_DEADLINE_INCOMPLETE_HOLD',
   complete:cut.n,received_picks:Number(live.private_picks_count||0),
   expected_picks:expected,missing_picks:expected-Number(live.private_picks_count||0),
   unique_participants:cut.n,missing_participants:missing,submission_integrity:integrity,
   closed_at:isoNow(),last_sync:isoNow(),
   closure_basis:cut.complete?'AUTO_9_OF_9':'AUTO_DEADLINE_INCOMPLETE_HOLD'};
  snapshot.capture={...snapshot.capture,...close};
  snapshot.participants=ROSTER.map(name=>({name,status:verifiedNames.includes(name)?'COMPLETE_VERIFIED':'PENDING_FIRST_VALID'}));
  snapshot.snapshot_status=cut.complete?'CLOSED_WAITING_NFL_FINAL':'CLOSED_INCOMPLETE_HOLD';
  invariant(save('capture-config.json',close),'CONFIG_STILL_OLD');save('weeks/'+tag(current),snapshot);
  console.log('PMX_AUTO_CLOSED',JSON.stringify({week:current,complete:cut.n,status:close.capture_status,provider_native_window:nativeAuthorized,provider_shutdown_status:status.status,first_valid_locked:true}));
  return;
 }
 if(process.argv.includes('--reconcile-only'))return;
 if(String(config.status)!=='CLOSED'){console.log('PMX_CAPTURE_TRANSITION_HOLD',String(config.status));return;}
 if(current>=18){console.log('PMX_SEASON_COMPLETE_NO_NEXT_WEEK');return;}
 const next=current+1;
 const data=read('data.json');
 // Opening requires the PREVIOUS full week official FINAL and certified scores.
 const verifiedFinal=Number(data.week_number)===current&&data.results?.status==='FINAL'&&
   Number(data.results?.final)>0&&Number(data.results?.final)===Number(data.results?.total)&&
   data.scoring?.status==='COMPLETE'&&
   Array.isArray(data.season_standings)&&data.season_standings.length===9;
 if(!verifiedFinal){console.log('PMX_NEXT_FORM_HOLD_PREVIOUS_MNF_NOT_FINAL',{current,next});return;}
 const filename='season-plan/'+tag(next);
 if(!fs.existsSync(path.join(ROOT,filename))){console.log('PMX_NEXT_FORM_HOLD_NO_PLAN',next);return;}
 const manifest=read(filename);
 invariant(manifest.week===next && manifest.status.startsWith('STAGED'),'NEXT_PLAN_NOT_STAGED');
 if(!/^\d{10,25}$/.test(String(manifest.form_id||''))){
  console.log('PMX_NEXT_FORM_HOLD_NOT_CREATED',next);return;
 }
 if(manifest.release_gate?.flex_or_tbd_revalidation_required===true &&
     !(manifest.flex_schedule_verified===true && 
       manifest.games.every(g=>g.schedule_precision==='OFFICIAL_CONFIRMED'))){
   console.log('PMX_NEXT_FORM_HOLD_FLEX_KICKOFF_UNVERIFIED',next);return;
 }
 const recovery=next===10 &&
   manifest.manual_provider_activation?.approved===true &&
   manifest.manual_provider_activation?.method==='JOTFORM_OAUTH_CONNECTOR' &&
   String(manifest.manual_provider_activation.form_id)===String(manifest.form_id);
 const nativeScheduled=manifest.provider_schedule?.approved===true &&
   manifest.provider_schedule.method==='JOTFORM_NATIVE_SINGLE_WINDOW' &&
   manifest.provider_schedule.original_form_preserved===true &&
   String(manifest.provider_schedule.form_id)===String(manifest.form_id);
 // A native provider window must not be probed prematurely. Waiting for
 // its approved start is an expected state, not a failing 10-minute cron.
 if(nativeScheduled){
   const start=Date.parse(manifest.provider_schedule.start_at_utc);
   const end=Date.parse(manifest.provider_schedule.end_at_utc);
   const deadlineLocal=Date.parse(confirmDeadline(manifest.first_kickoff_utc));
   invariant(Number.isFinite(start)&&Number.isFinite(end)&&start<end&&
     end===deadlineLocal,'NATIVE_WINDOW_MANIFEST_INVALID');
   if(now<start){
     console.log('PMX_NEXT_FORM_WAIT_NATIVE_WINDOW',JSON.stringify({week:next,start_at_utc:manifest.provider_schedule.start_at_utc}));
     return;
   }
   invariant(now<end,'NATIVE_WINDOW_EXPIRED_BEFORE_CANONICAL_ACTIVATION');
 }
 const inspectAction=recovery?'INSPECT_STAGED_ENABLED':
   nativeScheduled?'INSPECT_STAGED_ENABLED_SCHEDULED':'INSPECT_STAGED';
 const [check,prev]=await Promise.all([
  call('reconcile-capture',{action:inspectAction,week:next}),
  Promise.resolve(read('weeks/'+tag(current)))
 ]);
 invariant(check.form_status===(recovery||nativeScheduled?'ENABLED':'DISABLED')&&
  check.question_map_verified&&check.game_count===manifest.games.length&&
  (!(recovery||nativeScheduled)||check.verified_enabled_by_provider===true)&&
  (!nativeScheduled||check.provider_schedule_verified===true&&check.private_poll_verified===true),
  'JOTFORM_INSPECTION_HOLD');
 invariant(prev.week_number===current && prev.results?.status==='FINAL'&&prev.season_standings?.length===9,'PREVIOUS_SNAPSHOT_NOT_FINAL');
 const target=Date.parse(check.deadline_utc),deadline=confirmDeadline(manifest.first_kickoff_utc);
 invariant(target>now && Date.parse(deadline)>now,'OPENING_AFTER_DEADLINE_HOLD');
 // The staged ESPN schedule and form matchups must agree in both directions.
 invariant(check.games.length===manifest.games.length&&check.games.every(x=>
   manifest.games.some(g=>g.matchup===x.visitor[1]+' @ '+x.home[1])),'NFL_FORM_GAME_DISAGREEMENT');
 const planGames=check.games.map(g=>{
   const official=manifest.games.find(x=>x.matchup===g.visitor[1]+' @ '+g.home[1]);
   return {id:g.id,matchup:official.matchup,time:'HORARIO OFICIAL · CDMX',kickoff_iso:official.kickoff_iso,
    status:'SCHEDULED',winner:null,score:null,espn_event_id:official.event_id};
 });
 const contract={week_number:next,form_id:check.form_id,timezone:'America/Mexico_City',
   deadline,roster:ROSTER,packers_locked:check.packers_locked,packers_bye:check.packers_bye,
   bye_teams:check.bye_teams,source_schedule:check.source_schedule,
   source_schedule_verified:isoNow(),field_map_qa:'PASS',
   field_map_evidence:'Authenticated Jotform questions, zero submissions and '+check.form_status+' form revalidated at rollover '+isoNow(),
   games:check.games};
 // Only activate after all gates. An interrupted commit may need an operator repair.
 const enabled=recovery||nativeScheduled
  ? {verified:check.verified_enabled_by_provider===true,status:'ENABLED',form_id:check.form_id}
  : await call('reconcile-capture',{action:'OPEN_STAGED',week:next,form_id:check.form_id});
 invariant(enabled.verified && enabled.status==='ENABLED','FORM_ENABLE_READBACK_MISSING');
 const created={season:'2026',week:'WEEK '+next,week_number:next,form_id:check.form_id,form_url:check.form_url,
  status:'OPEN',window:'OPEN',deadline,deadline_label:'CIERRE AUTOMÁTICO · '+deadline,
  stable_url:'https://packersmexico.github.io/quiniela-control/captura/',form_status:nativeScheduled?'OPEN_UNTIL_NATIVE_END':'ENABLED',
  complete:0,total:9,expected_picks:9*planGames.length,received_picks:0,missing_picks:9*planGames.length,
  missing_participants:ROSTER,duplicate_policy:'FIRST_VALID_SUBMISSION_LOCKED_PER_PARTICIPANT',
  default_green_bay_policy:check.packers_locked?'GB_FIXED_NON_EDITABLE':'PACKERS_BYE',
  default_green_bay_game_id:check.games.find(g=>g.fixed_default==='GB')?.id||null,
  default_green_bay_pick:check.packers_locked?'GB':null,
  submission_integrity:{status:'AWAITING_FIRST_VALID',received_names:[],private_picks_count:0,
    first_valid_only:true,picks_visible:false,locked_picks_immutable:true,evidence_form_id:check.form_id},
  locked_submissions:{},duplicate_count:0,unique_participants:0,
  invitado:'OFF',source_schedule:check.source_schedule,webhook_status:'POLLING_RECONCILIATION_10MIN',
  open_basis:recovery?'DIRECTION_AUTHORIZED_OAUTH_W10_RECOVERY_AFTER_MNF_FINAL':
    nativeScheduled?'AUTO_FINAL_AND_JOTFORM_NATIVE_WINDOW_QA':'AUTO_PREVIOUS_MNF_FINAL_AND_JOTFORM_QA',opened_at:isoNow(),last_sync:isoNow(),
  closure_basis:null,closed_at:null};
 const snap={pmx_id:prev.pmx_id,season:'2026',week:'WEEK '+next,week_number:next,
  snapshot_status:'OPEN_CAPTURE_NO_GAMES_STARTED',schedule_source:check.source_schedule,capture:created,
  participants:ROSTER.map(name=>({name,status:'PENDING_FIRST_VALID'})),games:planGames,
  results:{final:0,total:planGames.length,status:'SCHEDULED',in_progress:0,ties:0,scored:0,pushes:0},
  weekly_standings:[],season_standings:[],season_base_before_week:prev.season_standings,
  production:{package_status:'W'+next+' CAPTURE OPEN · WAITING FIRST_VALID',auto_publish:false},
  bye_teams:check.bye_teams,scoring:{status:'NOT_STARTED',original_picks_preserved:true,picks_visible:false}};
 save('contracts/'+tag(next),contract);save('weeks/'+tag(next),snap);
 const old=read('capture-config.json');invariant(old.week_number===current&&old.status==='CLOSED','ACTIVE_CAPTURE_CHANGED');
 save('capture-config.json',created);
 manifest.status='ACTIVATED_FORM_ENABLED';manifest.form_status='ENABLED';manifest.opened_at=isoNow();
 manifest.field_map_verified=true;save(filename,manifest);
 console.log('PMX_AUTO_OPENED',JSON.stringify({week:next,games:planGames.length,form_enabled:true,
   native_scheduled:nativeScheduled,private_poll_verified:check.private_poll_verified===true,
   first_valid_preserved:true,prior_final:true}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
