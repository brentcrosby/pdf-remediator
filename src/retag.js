// Fresh tagging from a serialized, untagged PDF. The original tag hierarchy,
// reading order, content IDs and annotation owners never enter the layout plan.
import { PDFDict, PDFRef } from 'pdf-lib'
import { get, raw, list, readPage, N } from './streams.js'
import { annotations, drop, inspectTree, load, metadata, verifyTitle, name, preflight, save, stripTags, str, sweep } from './document.js'
import { checkFields, cleanFontHints } from './forms.js'
import { preservedResources, verifyPreservedResources } from './features.js'
import { verifyIdentification } from './ua.js'
import { verifyAssociations } from './associations.js'
import { writeStructure } from './structure.js'
import { embedCheckboxFonts } from './font-repair.js'
import { generalPDF } from './general.js'

const check=(ok,reason)=>{if(!ok)throw Error(reason)}
const tag=(role,kids,extra)=>({role,kids,...extra})
const compact=s=>s.toLowerCase().replace(/[^a-z0-9]/g,'')
const text=items=>items.map(t=>t.text).join('').trim().replace(/\s+/g,' ')
const isReview=s=>/(pre|mid|post)constructionreviewchecklist/.test(compact(s))
const fillable=doc=>list(get(get(doc.catalog,'AcroForm'),'Fields')).length>0
const sorted=(a,b)=>a.x-b.x

function rows(items,tolerance=3){
  const out=[]
  for(const t of [...items].sort((a,b)=>a.y-b.y||a.x-b.x)){
    if(!out.length || t.y-out.at(-1).y>tolerance)out.push({y:t.y,items:[]})
    out.at(-1).items.push(t)
  }
  for(const row of out)row.items.sort(sorted)
  return out
}
function choices(page){
  const candidates=[]
  for(const row of rows(page.runs.filter(t=>t.text.trim()&&!t.invisible))){
    if(row.y>page.height*.4)break
    let part=[]
    for(const t of row.items){
      const prev=part.at(-1)
      if(prev && t.x>prev.x+prev.width+38)part=[]
      if(!part.length)candidates.push(part)
      part.push(t)
    }
  }
  return candidates.map((items,i)=>({key:'fresh-'+i,items,label:text(items)}))
}
export function retagInfo(doc){
  if(!fillable(doc))return
  try{
    const page=readPage(doc.getPage(0),0,false,null,new Map())
    const lines=choices(page)
    const title=lines.find(c=>isReview(c.label))
    return {auto:!!title||isReview(doc.getTitle()||''),choices:lines.map(({key,label})=>({key,label})),suggested:title?.key||''}
  }catch{
    return {auto:isReview(doc.getTitle()||''),choices:[],suggested:''}
  }
}

// Preserve real replacement text as a marked span in the baseline, without
// keeping its old owner. Ambiguous multi-part replacements need human review.
function removeStructure(doc,tree){
  const replacements=doc.getPages().map(()=>new Map())
  for(const n of tree.nodes){
    const v=name(get(n.d,'ActualText'))
    if(v==null)continue
    check(n.ids.length===1 && !n.kids.length,'A replacement spans several elements. Use General to keep the original association.')
    const [p,id]=n.ids[0].split(':').map(Number)
    check(!replacements[p].has(id),'Two tags supply replacement text for the same content.')
    replacements[p].set(id,str(v))
  }
  const pages=doc.getPages().map((p,i)=>{
    const parsed=readPage(p,i,true,null,replacements[i])
    check(!replacements[i].size,'A replacement text has no matching page content. Use General to review the source.')
    for(const props of parsed.namedIds)drop(props,'MCID')
    return parsed
  })
  stripTags(doc,pages)
  sweep(doc.context)
}
function verifyClean(doc){
  check(!inspectTree(doc).root && !get(doc.catalog,'MarkInfo'),'The stripped PDF still has structure.')
  for(const [i,p] of doc.getPages().entries()){
    check(!raw(p.node,'StructParents') && annotations(p).every(w=>!raw(w.dict,'StructParent')) &&
      !readPage(p,i,true).markedCount,'Structural identifiers survived stripping on page '+(i+1)+'.')
  }
  for(const [,v] of doc.context.enumerateIndirectObjects()){
    if(v instanceof PDFDict)check(!['StructTreeRoot','StructElem','MCR','OBJR'].includes(name(get(v,'Type'))),
      'A separate reference still points to the old structure. Review the original PDF.')
  }
  verifyIdentification(doc,false)
}

function controls(page,i){
  return annotations(page).filter(({dict})=>name(get(dict,'Subtype'))==='Widget').map(({ref,dict})=>{
    const rect=list(get(dict,'Rect')).map(k=>page.doc.context.lookup(k)?.asNumber?.())
    check(rect.length===4&&rect.every(Number.isFinite),'Invalid widget rectangle on page '+(i+1))
    const [x,y,right,top]=rect
    return {x:Math.min(x,right),right:Math.max(x,right),y:page.getHeight()-(y+top)/2+3,
      node:tag('Form',[],{annotation:{dict,ref,page:i}})}
  })
}

// Locate a matrix of aligned controls with a visible multi-column header.
// A series of prompt/answer pairs alone is not a data table.
function matrices(fields,runs,options){
  const result=[], bands=rows(fields,4)
  for(let i=0;i<bands.length;i++){
    const first=bands[i], columns=first.items
    if(columns.length<2||columns.some((c,j)=>j&&c.x<columns[j-1].right-4))continue
    const body=[]
    for(let j=i;j<bands.length;j++){
      const band=bands[j]
      if(j>i && band.y-bands[j-1].y>36)break
      const cells=columns.map(()=>null)
      for(const w of band.items){
        const col=columns.findIndex(c=>Math.abs(c.x-w.x)<6&&Math.abs(c.right-w.right)<6)
        if(col===-1||cells[col])break
        cells[col]=w
      }
      if(cells.filter(Boolean).length!==band.items.length)break
      body.push(cells)
    }
    if(body.length<2)continue
    const headers=columns.map(()=>[])
    const candidates=runs.filter(t=>t.bold && t.y<first.y-5 && t.y>first.y-50 && !t.used)
    for(const t of candidates){
      const center=t.x+t.width/2
      const j=columns.findIndex(w=>center>=w.x-3 && center<=w.right+3)
      if(j>=0)headers[j].push(t)
    }
    if(headers.some(h=>!h.length))continue
    if(runs.some(t=>!t.used&&t.y>=first.y-4&&t.y<=bands[i+body.length-1].y+4&&/\p{L}/u.test(t.text)))continue
    const header=tag('TR',headers.map(h=>{
      const ordered=rows(h).flatMap(line=>line.items)
      for(const t of ordered)t.used=true
      return tag('TH',ordered,{scope:'Column'})
    }))
    const data=body.map(cells=>tag('TR',cells.map(w=>{
      if(w)w.used=true
      return tag('TD',w?[w.node]:[])
    })))
    const labels=header.kids.map(h=>text(h.kids)).join(', ')
    const summary=/findingdescription/.test(compact(labels))?'Findings, corrective actions and action plan submittal dates.':
      /consultantservice/.test(compact(labels))?'Consultant services, companies, contract types and selection documentation.':
        'Entries by '+labels+'.'
    result.push({y:first.y-6,node:tag('Table',[header,...data],{summary:options.summaries?summary:undefined})})
    i+=body.length-1
  }
  return result
}

function layout(doc,parsed,o,r){
  const plan=[],seen=new Set(),titles=choices(parsed[0])
  const title=o.titleKey?titles.find(c=>c.key===o.titleKey):titles.find(c=>isReview(c.label))||
    titles.find(c=>compact(c.label)===compact(doc.getTitle()||'')&&c.label.length>2)||
    titles.find(c=>c.items[0].height>=15&&c.label.length>3)
  if(title){
    plan.push(tag('H1',title.items))
    for(const t of title.items)t.used=true
  }else{
    r.draft=true
    r.warnings.push('Choose a visible first-page heading or finish the H1 in Acrobat before distribution.')
  }
  const review=isReview(title?.label||'')||isReview(doc.getTitle()||'')||titles.some(c=>isReview(c.label))
  let level=title?1:0
  const art=(items,subtype='Layout')=>{if(items.length)plan.push(tag('Artifact',items,{subtype}))}
  for(const [i,page] of parsed.entries()){
    const p=doc.getPage(i), fields=controls(p,i)
    r.widgets+=fields.length
    for(const t of page.paint){
      if(t.op==='Do'){
        const object=get(get(p.node.Resources(),'XObject'),t.name.slice(1))
        const [w,b,c,h,x,y]=t.matrix
        const background=w>=page.width*.97 && h>=page.height*.97 && page.runs.length>8
        const patch=fields.some(f=>x+w>f.x-5&&x<f.right+5&&Math.abs(page.height-y-h/2-f.y)<h/2+22)
        check(review && name(get(object?.dict,'Subtype'))==='Image' && !b&&!c && (background||patch),
          'Page '+(i+1)+' has an image that needs an alternative description. Use General to review figures.')
      }
      t.generalRule=true
    }
    const runs=page.runs.filter(t=>t.text.trim()&&!t.used)
    art(page.runs.filter(t=>!t.text.trim()&&!t.used))
    const events=matrices(fields,runs,o)
    const lines=rows(runs.filter(t=>!t.used))
    const segments=[]
    for(const line of lines){
      const s=text(line.items),edge=line.y<page.height*.075?'Header':line.y>page.height*.93?'Footer':''
      if(edge){
        if(o.numbers && /^page\s*\d+\s*of\s*\d+$/i.test(s)){art(line.items,edge);continue}
        if(o.running && i && title && compact(s).endsWith(compact(title.label))){
          const prefix=compact(s).slice(0,-compact(title.label).length)
          if(!prefix||seen.has(prefix)){art(line.items,edge);continue}
        }
        const norm=compact(s)
        if(o.running && i && norm && seen.has(norm)){art(line.items,edge);continue}
        if(!i&&norm)seen.add(norm)
      }
      let group=[]
      for(const t of line.items){
        const last=group.at(-1)
        if(last && ((last.bold && t.x-last.x-last.width>80) ||
          fields.some(w=>Math.abs(w.y-line.y)<8 && w.x>=last.x+last.width-5 && w.right<=t.x+6)))group=[]
        if(!group.length)segments.push({y:line.y,x:t.x,items:group})
        group.push(t)
      }
    }
    for(let n=1;n<segments.length;n++){
      const prev=segments[n-1],current=segments[n]
      if(prev.items[0].bold && current.items[0].bold && current.y>prev.y && current.y-prev.y<20 &&
          /section$/i.test(text(prev.items)) && /^\d+\./.test(text(current.items))){
        prev.items.push(...current.items)
        segments.splice(n--,1)
      }
    }
    for(const f of fields.filter(w=>!w.used)){
      const near=segments.filter(s=>Math.abs(s.y-f.y)<=7&&s.x<=f.x+2)
        .sort((a,b)=>Math.abs(a.y-f.y)-Math.abs(b.y-f.y)||b.x-a.x)[0]
      if(near)(near.fields??=[]).push(f)
      else events.push({y:f.y,x:f.x,node:f.node})
    }
    events.push(...segments)
    events.sort((a,b)=>a.y-b.y||(a.x||0)-(b.x||0))
    let listNode, lastBody
    for(const e of events){
      if(e.node){
        if(e.node.role==='Form'&&lastBody)lastBody.kids.push(e.node)
        else{plan.push(e.node);listNode=lastBody=null}
        continue
      }
      const s=text(e.items), first=e.items[0]
      const numbered=/^\d{1,3}[.:)]/.test(s)
      const isSection=first.bold && first.x<page.width*.3 && s.length>2 && !numbered && e.y<page.height*.91
      const nodes=[...e.items,...(e.fields||[]).sort(sorted).map(w=>w.node)]
      if(isSection && level && o.headings){
        const main=/^[A-Z0][.:)]/.test(s)
        level=main||level===1?2:3
        plan.push(tag('H'+level,e.items))
        for(const f of e.fields||[])plan.push(f.node)
        listNode=lastBody=null
      }else if(numbered){
        if(!listNode){listNode=tag('L',[]);plan.push(listNode)}
        let cut=0
        while(cut<e.items.length && /^\d{1,3}[.:)]?$/.test(text(e.items.slice(0,cut+1))))cut++
        if(cut===e.items.length||!/[.:)]$/.test(text(e.items.slice(0,cut))))cut=0
        lastBody=tag('LBody',nodes.slice(cut))
        listNode.kids.push(tag('LI',cut?[tag('Lbl',e.items.slice(0,cut)),lastBody]:[lastBody]))
      }else if(lastBody && e.y<page.height*.94){
        lastBody.kids.push(tag('P',nodes))
      }else{
        plan.push(tag('P',nodes))
        listNode=lastBody=null
      }
    }
  }
  r.newForms=r.widgets
  r.wrappedForms=0
  // A standalone widget belongs to a paragraph, including one in a cell
  // or list body. Widgets already inline in paragraphs keep their owner.
  function wrap(nodes,parent){
    return nodes.map(n=>{
      if(n.role==='Form' && parent!=='P'){
        r.wrappedForms++
        return tag('P',[n])
      }
      if(n.role && n.kids)n.kids=wrap(n.kids,n.role)
      return n
    })
  }
  return wrap(plan,'Document')
}

function verifyPage(original,output,parsed,i){
  const after=readPage(output,i)
  check(JSON.stringify(original.getMediaBox())===JSON.stringify(output.getMediaBox()) &&
    JSON.stringify(original.getCropBox())===JSON.stringify(output.getCropBox()) &&
    original.getRotation().angle===output.getRotation().angle &&
    parsed.runs.length===after.runs.length && parsed.paint.length===after.paint.length &&
    parsed.runs.every((t,j)=>t.text===after.runs[j].text && Math.abs(t.x-after.runs[j].x)<.01 &&
      Math.abs(t.y-after.runs[j].y)<.01 && (after.runs[j].artifact || after.runs[j].old!=null)) &&
    parsed.paint.every((t,j)=>t.path===after.paint[j].path),
    'Page '+(i+1)+' failed the position, content or drawing comparison.')
}

export async function stripAndRetag(doc,tree,o,progress){
  const hasFields=fillable(doc), pages=doc.getPages()
  let fields
  progress(.08,'Checking actions and original fields')
  const prior=preflight(doc,true,true,hasFields?d=>{fields=checkFields(d,false)}:null)
  check(!prior.layers,'Check layers in General before stripping.')
  for(const p of pages){
    check(!p.getRotation().angle && JSON.stringify(p.getCropBox())===JSON.stringify(p.getMediaBox()),
      'A rotated or cropped page needs manual review.')
    check(annotations(p).every(({ref,dict})=>ref instanceof PDFRef &&
      (name(get(dict,'Subtype'))==='Link'||fields?.widgets.has(ref))),'Unsupported annotation. Use General to review the source.')
  }
  progress(.18,'Removing the original structure and page identifiers')
  removeStructure(doc,tree)
  const resources=preservedResources(doc)
  const baseline=await save(doc)
  progress(.3,'Reopening and verifying the untagged PDF')
  const clean=await load(baseline)
  verifyClean(clean)
  verifyPreservedResources(clean,resources)
  if(fields)check(checkFields(clean,false).snapshot===fields.snapshot,'Field properties changed during stripping.')
  const originalCount=tree.nodes.length
  if(!fields){
    const result=await generalPDF(clean,inspectTree(clean),{...o,mode:'general',titleKey:''},(n,s)=>progress(.32+n*.58,s))
    Object.assign(result.report,{mode:'retag',existingTags:originalCount,baselineVerified:true})
    const exported=await load(result.bytes)
    verifyAssociations(exported,inspectTree(exported))
    return {...result,baseline}
  }
  const r={mode:'retag',format:'general',pages:pages.length,existingTags:originalCount,baselineVerified:true,
    widgets:0,newForms:0,staleControls:0,splitControls:0,headingChanges:0,artifacts:0,tables:0,emptyCells:0,
    scopes:0,summaries:0,links:0,reusedTags:0,retypedTags:0,retainedMCIDs:0,figures:0,
    options:{...o},warnings:[],manual:['Verify the new reading order, question and response pairings, heading levels, field labels and keyboard order.',
    'Review table headers, OCR text, contrast, and whether all background images and paths are decorative.']}
  delete r.options.alts
  if(prior.attachments)r.manual.push('Review the retained attachments separately.')
  if(fields.missing)r.warnings.push(fields.missing+' controls need accessible tooltips.')
  if(fields.unplaced)r.warnings.push(fields.unplaced+' indexed widgets were absent from page annotations.')
  progress(.42,'Locating text, field controls and table columns')
  const parsed=clean.getPages().map((p,i)=>readPage(p,i))
  const plan=layout(clean,parsed,o,r)
  cleanFontHints(clean.context)
  r.fontsEmbedded=embedCheckboxFonts(clean)
  progress(.62,'Writing a fresh tag tree and annotation index')
  const title=writeStructure(clean,parsed,plan,inspectTree(clean),{...o,order:true,links:true},r)
  metadata(clean,o.metadata?o.customTitle||clean.getTitle()||title:null,o.customTitle)
  progress(.76,'Verifying new tags, visible content and fillable controls')
  const bytes=await save(clean), output=await load(bytes), after=inspectTree(output)
  verifyIdentification(output,false)
  if(o.customTitle)verifyTitle(output,o.customTitle)
  verifyPreservedResources(output,resources)
  verifyAssociations(output,after)
  check(!Object.values(after.problems).some(Boolean) && output.getPageCount()===pages.length &&
    after.nodes.length===r.outputTags && r.reusedTags===0 && r.retainedMCIDs===0,'Fresh structure verification failed.')
  const saved=checkFields(output)
  check(saved.snapshot===fields.snapshot && saved.widgets.size===r.widgets &&
    after.nodes.filter(n=>n.role==='Form').length===r.widgets &&
    new Set([...saved.widgets.keys()].map(k=>after.ann.get(String(k)))).size===r.widgets,
    'Form controls changed or lost their individual tags.')
  let previous=0
  for(const n of after.nodes.filter(n=>/^H[1-6]$/.test(n.role))){
    const level=Number(n.role[1])
    check(level<=previous+1,'A heading level was skipped.')
    previous=level
  }
  check(after.nodes.filter(n=>n.role==='H1').length===(r.draft?0:1),'Unexpected H1 count.')
  for(const [i,p] of output.getPages().entries()){
    check(raw(p.node,'Tabs')===N('S'),'Page '+(i+1)+' failed tab order verification.')
    verifyPage(pages[i],p,parsed[i],i)
    const before=annotations(pages[i]), now=annotations(p)
    check(now.length===before.length && now.every(({ref,dict},j)=>
      String(ref)===String(before[j].ref) &&
      after.ann.get(String(ref))?.role===(name(get(dict,'Subtype'))==='Widget'?'Form':'Link') &&
      ['A','Dest','Rect'].every(k=>String(get(dict,k))===String(get(before[j].dict,k)))),
      'The saved annotations or link targets changed on page '+(i+1)+'.')
  }
  return {bytes,baseline,report:r}
}
