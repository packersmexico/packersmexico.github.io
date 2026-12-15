// Public Jotform readback for a provider-approved release window. Match the
// actual controls, not arbitrary text elsewhere in the page or its scripts.
const attrs=tag=>Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
 .map(m=>[m[1].toLowerCase(),m[2]??m[3]]));
const inputs=body=>[...body.matchAll(/<input\b[^>]*>/gi)].map(m=>attrs(m[0]));
const labels=body=>[...body.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)].map(m=>m[1]);
const plain=s=>s.replace(/<[^>]*>/g,' ').replace(/(?:&nbsp;|&#160;)/gi,' ')
 .replace(/(?:&#64;|&commat;)/gi,'@').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();
const gameText=s=>plain(s).match(/^G(\d{2})\s*[·.:-]?\s*([A-Z0-9]+)\s*@\s*([A-Z0-9]+)(?=\s|[:·.\-(–—]|$)/i);
const rosterLabel=s=>{
 // Card has an accessibility description inside the required star. Match
 // the provider's label element, not that extra translated description.
 const cardLabel=s.match(/<span\b[^>]*\bclass=["'][^"']*\bjfQuestionLabelContainer\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
 return /^(?:participant|participante)\s*\*?$/i.test(plain(cardLabel?.[1]??s));
};
const teamValue=(value,name,code)=>[name,code].includes(plain(value||'').toUpperCase());
const fixedCopy=text=>/(?:\s*:\s*(?:PACKERS\s+)?GB|\s+[—–-]\s+GB|\s+[—–-]\s+fixed to GB; informational only, no pick required or editable alternative\.|\s+[—–-]\s+fixed selection:\s*GB\s*\(read-only\))$/i.test(plain(text));
const textNodes=body=>[...body.matchAll(/<div\b([^>]*)>([^<>]*)<\/div>/gi)]
 .filter(m=>attrs(m[1])['data-component']==='text'||/\bform-html\b/.test(attrs(m[1]).class||''))
 .map(m=>m[2]);

export function readNativeFormMap(html,manifest){
 // Accept provider attribute quoting and use real row IDs, never inferred IDs.
 const rows=[...html.matchAll(/(<li\b[^>]*\bid\s*=\s*(?:"(?:id|cid)_(\d+)"|'(?:id|cid)_(\d+)')[^>]*>)([\s\S]*?)<\/li>/gi)]
  .map(m=>({qid:m[2]||m[3],type:attrs(m[1])['data-type'],body:m[4]}));
 const selectors=rows.filter(x=>x.type==='control_dropdown'&&labels(x.body).some(rosterLabel));
 if(selectors.length!==1)throw Error('SCHEDULED_PUBLIC_ROSTER_MISMATCH');
 const participant=selectors[0];
 const name=attrs(participant.body.match(/<select\b[^>]*>/i)?.[0]||'').name||'';
 const options=[...participant.body.matchAll(/<option\b[^>]*>/gi)].map(m=>attrs(m[0]).value).filter(Boolean);
 if(!name.startsWith('q'+participant.qid+'_')||options.length!==9||
    options.some((x,i)=>plain(x)!==manifest.roster[i]))throw Error('SCHEDULED_PUBLIC_ROSTER_MISMATCH');
 const games=[];
 for(const row of rows){
  const label=labels(row.body).map(gameText).find(Boolean);
  // Jotform may wrap a display-only fixed pick in nested paragraph/span markup.
  // Accept only an entire labelled fixed-GB statement in a text-only row.
  // Fixed information can live in a paragraph, label or a nested div, with
  // surrounding accessibility text. Inspect complete text elements, not scripts.
  const bodyText=row.body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,'');
  const candidates=[...textNodes(bodyText),...labels(bodyText),
    ...[...bodyText.matchAll(/<(?:p|span|div|strong)\b[^>]*>([^<>]+)<\/(?:p|span|div|strong)>/gi)].map(m=>m[1]),
    plain(bodyText)];
  const nestedFixed=row.type==='control_text'&&inputs(row.body).length===0
    ?candidates.find(x=>gameText(x)&&fixedCopy(x)):null;
  const staticText=nestedFixed||textNodes(row.body).find(x=>gameText(x));
  // Card layout renders the question in a heading/span rather than a
  // label, and required accessibility text may precede the heading.
  const cardGame=[...bodyText.matchAll(/<(?:span|div|h[1-6]|p)\b[^>]*>([^<>]+)<\/(?:span|div|h[1-6]|p)>/gi)]
    .map(m=>gameText(m[1])).find(Boolean);
  const rowGame=plain(bodyText).match(/\bG(\d{2})\s*[·.:-]?\s*([A-Z0-9]+)\s*@\s*([A-Z0-9]+)(?=\s|[:·.\-(–—]|$)/i);
  const match=label||gameText(staticText||'')||cardGame||(row.type==='control_radio'?rowGame:null);
  if(!match)continue;
  const [,order,away,home]=match;
  const id='G'+order,matchup=away.toUpperCase()+' @ '+home.toUpperCase();
  const game=manifest.games.find(g=>g.id===id);
  if(!game||game.id!==id||game.matchup!==matchup||games.some(g=>g.id===id)||
     row.qid===participant.qid||games.some(g=>g.question===row.qid))
    throw Error('SCHEDULED_PUBLIC_GAME_MAP_MISMATCH');
  const prefix='q'+row.qid+'_';
  const controls=inputs(row.body);
  const result={id,question:row.qid,visitor:[game.away_name,game.away],home:[game.home_name,game.home]};
  if(game.fixed_pick==='GB'){
   const expected=game.away==='GB'||game.home==='GB';
   // The real Card form renders G01 as display-only text: no submitted
   // question input. It is safe because the backend sets GB from the contract.
   const readOnly=controls.length===1 && /<input\b[^>]*\sreadonly(?=\s|[=>/])/i.test(row.body) &&
      controls[0].name?.startsWith(prefix)&&/^GB$/i.test(controls[0].value||'');
   const displayOnly=row.type==='control_text'&&controls.length===0&&staticText&&
      fixedCopy(staticText);
   if(!expected||!readOnly&&!displayOnly)throw Error('SCHEDULED_PUBLIC_FIXED_GB_INVALID');
   result.field=readOnly?controls[0].name.slice(prefix.length):'staticFixed'+id;
   result.fixed_default='GB';result.readonly_verified=true;
  }else{
   if(game.away==='GB'||game.home==='GB'||row.type!=='control_radio'||
      controls.length!==2||controls.some(x=>x.type!=='radio'||!x.name?.startsWith(prefix))||
      controls.some(x=>x.name!==controls[0].name)||
      !teamValue(controls[0].value,game.away_name,game.away)||
      !teamValue(controls[1].value,game.home_name,game.home))
      throw Error('SCHEDULED_PUBLIC_TEAM_OPTIONS_INVALID');
   result.field=controls[0].name.slice(prefix.length);
  }
  games.push(result);
 }
 if(games.length!==manifest.games.length){
  // Only sanitized public structure; no answers, secrets or submission IDs.
  const missing=manifest.games.filter(g=>!games.some(x=>x.id===g.id)).map(g=>g.id);
  console.warn('PMX_NATIVE_FORM_MAP_HOLD',JSON.stringify({missing,matched:games.map(g=>g.id),rows:rows.map(row=>({qid:row.qid,type:row.type||'UNKNOWN',label:labels(row.body).map(gameText).find(Boolean)?.[1]||null,input_count:inputs(row.body).length,has_fixed_copy:fixedCopy(row.body),has_fixed_marker:/G\d{2}\s+[^<]*PACKERS\s+GB/i.test(plain(row.body))}))}));
  throw Error('SCHEDULED_PUBLIC_QID_COUNT_OR_ORDER_'+missing.join('_'));
 }
 // Provider DOM order can differ from visible game order. Canonicalize by
 // validated unique GID only; never infer a missing QID or matchup.
 games.sort((a,b)=>a.id.localeCompare(b.id));
 if(games.some((g,i)=>g.id!==manifest.games[i].id))throw Error('SCHEDULED_PUBLIC_QID_COUNT_OR_ORDER');
 return {participantQuestion:participant.qid,games};
}
