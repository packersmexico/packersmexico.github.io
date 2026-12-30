#!/usr/bin/env node
// PMX Quiniela · ONE existing reconciliation workflow.
// On each confirmed Jotform FIRST_VALID, notify Ibra + Rodrigo through the
// existing /api/notify route. From W14, local deadline day 08:00 CDMX with catch-up,
// send one idempotent pending-roster reminder. No picks/IDs on GitHub.
// Uses the canonical contract and private Redis aggregate readback.
import fs from 'node:fs';

const ROOT='quiniela-control/';
const API='https://packersmexicogithubio-push-backend.vercel.app/api/';
const PANEL='https://packersmexico.github.io/quiniela-control/';
const CAPTURE='https://packersmexico.github.io/quiniela-control/captura/';
const TIMEZONE='America/Mexico_City';
const assert=(ok,msg)=>{if(!ok)throw Error(msg);};
const load=rel=>JSON.parse(fs.readFileSync(ROOT+rel,'utf8'));
const tag=n=>'week-'+String(n).padStart(2,'0')+'.json';
const slug=name=>String(name).trim().toUpperCase().replace(/[^A-Z0-9]+/g,'_').replace(/^_|_$/g,'').slice(0,28);

function mexicoParts(date){
  const pieces=new Intl.DateTimeFormat('en-US',{
    timeZone:TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  }).formatToParts(date);
  const d=Object.fromEntries(pieces.filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
  return {date:d.year+'-'+d.month+'-'+d.day,hour:Number(d.hour),minute:Number(d.minute)};
}
function deadlineReminderDue(now,deadline,week=11){
  const n=mexicoParts(new Date(now)),d=mexicoParts(new Date(deadline));
  return n.date===d.date && (week>=14 ? n.hour>=8 : n.hour===10) && Date.parse(now)<Date.parse(deadline);
}
// One-off Dirección request: Wednesday 23 Dec, 08:00 CDMX. Existing cron
// provides the exact 14:00 UTC trigger and retries on scheduler delay.
function w16RodrigoReminderDue(now,deadline,week,form,pending){
  const n=mexicoParts(new Date(now));
  return week===16 && String(form)==='263084044117047' &&
    n.date==='2026-12-23' && n.hour>=8 && pending>0 && Date.parse(now)<Date.parse(deadline);
}
function validateLive(config,contract,live){
  const week=Number(config.week_number),games=contract.games.length;
  assert(week===Number(contract.week_number)&&String(config.form_id)===String(contract.form_id),'CONTRACT_CONFIG_MISMATCH');
  assert(Number(config.total)===9 && games>=13 && games<=16,'UNEXPECTED_ROSTER_OR_GAMES');
  assert(config.status==='OPEN'&&config.window==='OPEN','CAPTURE_NOT_OPEN');
  assert(config.deadline===contract.deadline,'CONTRACT_DEADLINE_MISMATCH');
  assert(live.ok===true&&Number(live.week)===week&&String(live.form_id)===String(config.form_id),'LIVE_CAPTURE_WRONG_WEEK');
  const roster=contract.roster||[];
  assert(roster.length===9&&new Set(roster).size===9,'INVALID_ROSTER');
  const verified=(live.verified_participants||[]).map(p=>p.name);
  const n=Number(live.verified_count);
  assert(Number.isInteger(n)&&n>=0&&n<=9&&verified.length===n&&new Set(verified).size===n,'INVALID_VERIFIED_COUNT');
  assert(verified.every(x=>roster.includes(x)),'NONCANONICAL_PARTICIPANT');
  assert(Number(live.total)===9&&Number(live.private_picks_count)===n*games&&
    Number(live.private_picks_complete_records)===n,'PRIVATE_FIRST_VALID_NOT_COMPLETE');
  if(n>0)assert(live.backend_status==='LIVE_FIRST_VALID_VERIFIED','FIRST_VALID_NOT_LIVE_VERIFIED');
  const received=new Set(verified),pending=roster.filter(x=>!received.has(x));
  assert(pending.length===9-n,'PENDING_ROSTER_MISMATCH');
  return {week,verified,pending,count:n,total:9,games};
}
async function fetchJson(url,options={}){
  const response=await fetch(url,{...options,cache:'no-store',signal:AbortSignal.timeout(45000)});
  let d={};
  try{d=await response.json();}catch{throw Error('NON_JSON_RESPONSE_'+response.status);}
  return {status:response.status,ok:response.ok,data:d};
}
async function notify(payload,secret){
  const result=await fetchJson(API+'notify',{
    method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    body:JSON.stringify(payload)
  });
  const deliveries=result.data?.deliveries||[];
  assert(Array.isArray(deliveries),'PUSH_RECEIPTS_MISSING');
  const ops=Object.fromEntries(deliveries.map(x=>[x.operator,x.status]));
  const accepted=['SENT','ALREADY_SENT'];
  const full=accepted.includes(ops.IBRA)&&accepted.includes(ops.RODRIGO);
  console.log('PMX_PUSH_DELIVERY',JSON.stringify({
    type:payload.kind||'CAPTURE_EVENT',week:payload.week,http:result.status,
    ibra:ops.IBRA||'UNKNOWN',rodrigo:ops.RODRIGO||'UNKNOWN',both_accepted:full
  }));
  if(!full)console.warn('::warning::PMX_PUSH_PARTIAL_OR_UNSUBSCRIBED (will retry with same eventKey)');
  return full;
}
async function main(){
  if(process.argv.includes('--self-test')){
    assert(deadlineReminderDue('2026-11-19T16:00:00.000Z','2026-11-19T22:00:00.000Z'),'W11_THURSDAY_10');
    assert(deadlineReminderDue('2026-11-19T16:59:00.000Z','2026-11-19T22:00:00.000Z'),'W11_RETRY_WINDOW');
    assert(!deadlineReminderDue('2026-11-19T17:00:00.000Z','2026-11-19T22:00:00.000Z'),'OUTSIDE_REMINDER_HOUR');
    assert(deadlineReminderDue('2026-11-25T16:05:00.000Z','2026-11-25T22:00:00.000Z'),'W12_WEDNESDAY_HOLIDAY');
    assert(!deadlineReminderDue('2026-11-26T16:00:00.000Z','2026-11-25T22:00:00.000Z'),'PAST_WEEK12_DEADLINE');
    assert(!deadlineReminderDue('2026-12-10T13:59:00Z','2026-12-10T22:00:00Z',14),'W14_BEFORE_8');
    assert(deadlineReminderDue('2026-12-10T14:00:00Z','2026-12-10T22:00:00Z',14),'W14_THU_8');
    assert(deadlineReminderDue('2026-12-23T14:00:00Z','2026-12-23T22:00:00Z',16),'SPECIAL_WED_8');
    assert(deadlineReminderDue('2026-12-10T15:15:00Z','2026-12-10T22:00:00Z',14),'W14_DELAYED_CRON');
    assert(!deadlineReminderDue('2026-12-10T22:00:00Z','2026-12-10T22:00:00Z',14),'W14_CUTOFF');
    const w16Due=(now,pending=1)=>w16RodrigoReminderDue(now,'2026-12-24T22:00:00Z',16,'263084044117047',pending);
    assert(!w16Due('2026-12-23T13:59:00Z'),'W16_RODRIGO_BEFORE_8');
    assert(w16Due('2026-12-23T14:00:00Z'),'W16_RODRIGO_8');
    assert(w16Due('2026-12-23T14:13:00Z'),'W16_RODRIGO_CRON_RETRY');
    assert(!w16Due('2026-12-23T14:00:00Z',0),'W16_RODRIGO_FULL_ROSTER');
    assert(!w16Due('2026-12-24T14:00:00Z'),'W16_RODRIGO_NO_NEXT_DAY_DUPLICATE');
    const roster=['EL DOC','ARI','LALO','ALEX','LUIS C.','DR PALMA','JENNI','RODRI','IBRACHO'];
    const config={week_number:11,form_id:'263078694568071',status:'OPEN',window:'OPEN',deadline:'2026-11-19T22:00:00.000Z',total:9};
    const contract={...config,roster,games:Array.from({length:13},(_,i)=>({id:'G'+String(i+1).padStart(2,'0')}))};
    const zero=validateLive(config,contract,{ok:true,week:11,form_id:config.form_id,total:9,
      verified_count:0,verified_participants:[],private_picks_count:0,private_picks_complete_records:0});
    assert(zero.pending.length===9&&zero.count===0,'ZERO_REMINDER_VALID');
    const one=validateLive(config,contract,{ok:true,week:11,form_id:config.form_id,total:9,
      backend_status:'LIVE_FIRST_VALID_VERIFIED',verified_count:1,
      verified_participants:[{name:'ALEX'}],private_picks_count:13,private_picks_complete_records:1});
    assert(one.count===1&&one.pending.length===8&&slug('LUIS C.')==='LUIS_C','ONE_PICK_VALID');
    console.log('PASS · PMX Quiniela FIRST_VALID alerts + historical 10 AM and W14+ 08:00 deadline-day gates.');
    return;
  }
  assert(process.env.GITHUB_ACTIONS==='true','GITHUB_ACTIONS_ONLY');
  const secret=process.env.PMX_PUSH_SECRET;
  assert(secret&&secret.length>=12,'PMX_PUSH_SECRET_MISSING');
  const config=load('capture-config.json');
  if(config.status!=='OPEN'){console.log('PMX_CAPTURE_PUSH_SKIPPED_NOT_OPEN');return;}
  const now=new Date(),deadline=new Date(config.deadline);
  assert(Number.isFinite(deadline.valueOf()),'INVALID_DEADLINE');
  if(now>=deadline){console.log('PMX_CAPTURE_PUSH_SKIPPED_AFTER_DEADLINE');return;}
  const contract=load('contracts/'+tag(config.week_number));
  const url=API+'capture-status?week='+Number(config.week_number)+'&form_id='+encodeURIComponent(config.form_id)+'&t='+Date.now();
  const response=await fetchJson(url);
  assert(response.ok,'CAPTURE_STATUS_UNAVAILABLE_'+response.status);
  const d=validateLive(config,contract,response.data);
  const readiness=await fetchJson(API+'notify',{
    method:'GET',headers:{Authorization:'Bearer '+secret}
  });
  assert(readiness.ok && readiness.data?.ok===true,'PUSH_READINESS_UNAVAILABLE');
  const operators=readiness.data.operators||{};
  const ibraReady=operators.IBRA?.subscribed===true,rodrigoReady=operators.RODRIGO?.subscribed===true;
  console.log('PMX_PUSH_SUBSCRIPTIONS',JSON.stringify({
    ibra:ibraReady?'REGISTERED':'NOT_REGISTERED',
    rodrigo:rodrigoReady?'REGISTERED':'NOT_REGISTERED',
    vapid_configured:readiness.data.vapid_configured===true
  }));
  if(!ibraReady||!rodrigoReady||readiness.data.vapid_configured!==true)
    console.warn('::warning::PMX_OPERATOR_PUSH_DEVICE_REGISTRATION_REQUIRED');
  console.log('PMX_CAPTURE_ALERT_GATE',JSON.stringify({week:d.week,verified:d.count,total:d.total,
    pending:d.pending.length,first_valid_integrity:'PASS',deadline:config.deadline}));
  // Direction-authorized one-off invitation, 2026-12-09, Rodrigo only.
  // Existing isolated delivery route; Redis deduplicates retries.
  if(d.week===14&&mexicoParts(now).date==='2026-12-09'&&rodrigoReady&&
     String(config.form_id)==='263083449615058'&&now<deadline){
    const eventKey='DEVICE_TEST_W14_RODRIGO_INVITATION_20261209';
    const result=await fetchJson(API+'notify',{
      method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
      body:JSON.stringify({eventKey,testOperator:'RODRIGO',
        title:'PACKERS MÉXICO · QUINIELA W14 ABIERTA',
        body:'Rodrigo, ya está abierta la Quiniela 1923 Classic. ¡Completa tus picks! Cierre mañana jueves 10 de diciembre, 16:00 CDMX. Toca aquí para llenar el formulario.',
        url:'https://form.jotform.com/263083449615058',
        tag:'pmx-w14-rodrigo-invitation-20261209'})
    });
    const deliveries=(result.data?.deliveries||[]).map(x=>({operator:x.operator,status:x.status,sentAt:x.sentAt}));
    assert(deliveries.every(x=>x.operator==='RODRIGO'),'TARGETED_INVITATION_WRONG_RECIPIENT');
    console.log('PMX_W14_RODRIGO_INVITATION_RECEIPT',JSON.stringify({eventKey,http:result.status,deliveries}));
  }
  // Explicit user request for Rodrigo only; no second scheduler or public picks.
  // The existing targeted notification route deduplicates by operator + event.
  if(w16RodrigoReminderDue(now.toISOString(),config.deadline,d.week,config.form_id,d.pending.length)&&rodrigoReady){
    const eventKey='DEVICE_TEST_W16_RODRIGO_SEND_REMINDER_20261223_0800';
    const result=await fetchJson(API+'notify',{
      method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
      body:JSON.stringify({eventKey,testOperator:'RODRIGO',
        title:'PACKERS MÉXICO · RECORDATORIO QUINIELA W16',
        body:'Rodrigo, por favor envía hoy al grupo el recordatorio de la quiniela navideña. Cierre mañana jueves 24 de diciembre a las 16:00 CDMX. ¡Gracias!',
        url:CAPTURE,tag:'pmx-w16-rodrigo-reminder-20261223'})
    });
    const deliveries=(result.data?.deliveries||[]).map(x=>({operator:x.operator,status:x.status,sentAt:x.sentAt}));
    assert(deliveries.every(x=>x.operator==='RODRIGO'),'W16_RODRIGO_REMINDER_WRONG_RECIPIENT');
    console.log('PMX_W16_RODRIGO_REMINDER_RECEIPT',JSON.stringify({eventKey,http:result.status,deliveries}));
  }
  let accepted=0,partial=0;
  // Opening is eligible only after the public stable link has the SAME active
  // canonical week and the existing live FIRST_VALID backend passes validation.
  // Use the milestone route's exact event key for deduplicated delivery.
  if(d.week>=14&&config.opened_at&&d.count<d.total){
    const pub=await fetchJson(PANEL+'capture-config.json?t='+Date.now());
    if(pub.ok&&Number(pub.data.week_number)===d.week&&pub.data.status==='OPEN'&&
       String(pub.data.form_id)===String(config.form_id)&&pub.data.deadline===config.deadline){
      const close=mexicoParts(deadline);
      const clock=String(close.hour).padStart(2,'0')+':'+String(close.minute).padStart(2,'0');
      const payload={kind:'OPEN',week:d.week,eventKey:'W'+d.week+'_OPEN',
        title:'PACKERS MÉXICO · QUINIELA W'+d.week+' ABIERTA',
        body:(d.week===14?'1923 CLASSIC · ':'')+'Formulario listo. Cierre '+close.date+' a las '+clock+' CDMX. Envía tus picks.',
        url:CAPTURE,tag:'pmx-quiniela-w'+d.week+'-open'};
      if(await notify(payload,secret))accepted++;else partial++;
      // Explicit operator-authorized W17 opening reminder, one delivery per operator.
      if(d.week===17&&String(config.form_id)==='263083745952061'&&mexicoParts(now).date==='2026-12-30'&&now<deadline){
        const reminder={kind:'OPEN_REMINDER',week:17,eventKey:'W17_OPEN_REMINDER_20261230',
          title:'PACKERS MÉXICO · QUINIELA W17 ABIERTA',
          body:'¡Ya está abierta la quiniela! Comparte el formulario con el grupo. Cierre jueves 31 de diciembre a las 16:00 CDMX.',
          url:CAPTURE,tag:'pmx-w17-open-reminder-20261230'};
        if(await notify(reminder,secret))accepted++;else partial++;
      }
      // Direction-authorized recovery notice, distinct from the original OPEN.
      // Single event key per recipient; retries cannot duplicate the notice.
      if(d.week===15&&String(config.form_id)==='263083991840060'&&
         mexicoParts(now).date==='2026-12-15'&&now<deadline){
        const formResponse=await fetch('https://form.jotform.com/263083991840060?t='+Date.now(),{cache:'no-store',signal:AbortSignal.timeout(12000)});
        const html=await formResponse.text();
        if(formResponse.ok&&/G01\s*[·.:-]?\s*SF\s*@\s*LAC/i.test(html)&&/G16\s*[·.:-]?\s*NE\s*@\s*KC/i.test(html)&&/<(?:select|input)\b/i.test(html)){
          const recovered={kind:'FORM_RECOVERED',week:15,eventKey:'W15_FORM_RECOVERED_20261215',
            title:'PACKERS MÉXICO · QUINIELA W15 REACTIVADA',
            body:'¡Formulario disponible nuevamente! Registra tus picks. Cierre jueves 17 de diciembre a las 16:00 CDMX. Toca aquí para participar.',
            url:'https://form.jotform.com/263083991840060?open=20261215',tag:'pmx-w15-form-recovered-20261215'};
          if(await notify(recovered,secret))accepted++;else partial++;
        }else console.warn('PMX_RECOVERY_PUSH_HOLD_PUBLIC_FORM');
      }
    }else console.warn('PMX_OPEN_PUSH_HOLD_PUBLIC_POINTER',d.week);
  }
  // IMPORTANT: The webhook path uses this exact event key and Redis sent-key.
  // Duplicate cron retries and eventual webhook delivery cannot double-send.
  for(const name of d.verified){
    const eventKey='W'+d.week+'_FIRST_VALID_'+slug(name);
    const payload={kind:'FIRST_VALID',week:d.week,eventKey,
      title:'QUINIELA PMX · W'+d.week+' · RESPUESTA VALIDADA',
      body:name+' registró sus picks. Van '+d.count+'/9. Pendientes: '+
        (d.pending.length?d.pending.join(', '):'ninguno')+'.',
      url:PANEL,tag:'pmx-w'+d.week+'-valid-'+slug(name).toLowerCase()};
    if(await notify(payload,secret))accepted++;else partial++;
  }
  const due=deadlineReminderDue(now.toISOString(),config.deadline,d.week);
  if(due && d.pending.length>0){
    const close=mexicoParts(deadline);
    const hhmm=String(close.hour).padStart(2,'0')+String(close.minute).padStart(2,'0');
    const closeClock=hhmm.slice(0,2)+':'+hhmm.slice(2);
    // Share milestone-sync's event key: two retry paths, one operator delivery.
    const key=d.week>=14?'W'+d.week+'_CLOSE_REMINDER_'+close.date.replace(/-/g,'')+'_'+hhmm:'W'+d.week+'_DEADLINE_DAY_10AM';
    const message='Registrados '+d.count+'/9. Faltan '+d.pending.length+': '+
      d.pending.join(', ')+'. Cierre HOY '+closeClock+' CDMX.';
    const payload={kind:d.week>=14?'DEADLINE_8AM':'DEADLINE_10AM',week:d.week,eventKey:key,
      title:'PACKERS MÉXICO · QUINIELA W'+d.week+' · FALTANTES',
      body:message,url:CAPTURE,tag:'pmx-quiniela-w'+d.week+'-closing-'+close.date.replace(/-/g,'')};
    if(await notify(payload,secret))accepted++;else partial++;
    console.log('PMX_DEADLINE_REMINDER_GATE',JSON.stringify({week:d.week,count:d.count,missing:d.pending.length,
      local_date:mexicoParts(now).date,deadline:config.deadline}));
  }else{
    console.log('PMX_DEADLINE_REMINDER_NOT_DUE_OR_FULL',JSON.stringify({week:d.week,due,
      missing:d.pending.length}));
  }
  // One Direction-authorized operator reminder. The request contains no picks
  // or private Jotform data; recipients and pending names derive from live Redis
  // FIRST_VALID only. Same idempotency service prevents any duplicate push.
  const requestPath=ROOT+'reminders/week-11-on-demand-20261119.json';
  if(fs.existsSync(requestPath)){
    const request=JSON.parse(fs.readFileSync(requestPath,'utf8'));
    const localDate=mexicoParts(now).date;
    if(request.user_authorized===true && request.status==='REQUESTED' &&
      request.week===d.week && request.week===11 &&
      String(request.form_id)===String(config.form_id) &&
      request.requested_local_date===localDate &&
      request.source==='LIVE_BACKEND_FIRST_VALID_ONLY' &&
      Array.isArray(request.recipients) &&
      request.recipients.length===2 &&
      request.recipients.includes('RODRIGO') &&
      request.recipients.includes('IBRA') &&
      /^W11_PENDING_OPERATOR_REMINDER_20261119_1245$/.test(request.event_key) &&
      d.pending.length>0 && now<deadline){
      const payload={kind:'DIRECTION_ON_DEMAND_PENDING',week:d.week,
        eventKey:request.event_key,
        title:'PACKERS MÉXICO · QUINIELA W11 · ÚLTIMO RECORDATORIO',
        body:'Registrados '+d.count+'/9. Faltan: '+d.pending.join(', ')+
          '. Cierre HOY 16:00 CDMX. ¡Envía tus picks!',
        url:CAPTURE,tag:'pmx-w11-direction-reminder-20261119'};
      if(await notify(payload,secret))accepted++;else partial++;
      console.log('PMX_DIRECTION_PUSH',JSON.stringify({
        week:d.week,remaining:d.pending.length,verified:d.count,
        event_key:request.event_key,accepted:accepted>0,private_picks_visible:false
      }));
    }else console.log('PMX_DIRECTION_PUSH_SKIPPED',JSON.stringify({
      week:d.week,request_present:true,pending:d.pending.length,
      authorized:request.user_authorized===true,local_date:localDate
    }));
  }
  console.log('PMX_PUSH_CYCLE',JSON.stringify({week:d.week,accepted,partial,verified:d.count,deadlineReminderDue:due}));
}
await main();
