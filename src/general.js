// General processing is limited to local, inspectable structure. Never infer
// compliance or replace a tagged source with a layout-based approximation.
import { PDFDict, PDFRef } from 'pdf-lib'
import { N, get, raw, list, readPage, operators, decode, bin } from './streams.js'
import { annotations, inspectTree, load, metadata, name, preflight, save, str, value } from './document.js'
import { makeTree, oldSummary, writeStructure } from './structure.js'
import { marker, reconcile, verifyAssociations } from './associations.js'
import { embedCheckboxFonts } from './font-repair.js'
import { repairForms, checkFields } from './forms.js'
import { preservedResources, verifyPreservedResources } from './features.js'
import { verifyIdentification } from './ua.js'

const requireSafe = (ok, why) => { if (!ok) throw Error(why) }
const heading = role => /^H[1-6]?$/.test(role)
const node = (role,kids,props) => ({role,kids,...props})
const compact = s => s.replace(/\s+/g,' ').trim()
const words = runs => compact(runs.map((r,i)=>{
  const prev=runs[i-1]
  const join=prev && Math.abs(prev.y-r.y)<2 && Math.abs(r.x-prev.x-prev.width)<r.height*.12
  return (join?'':' ')+r.text
}).join(''))
const attrs = (ctx,n) => list(get(n.d,'A')).map(r=>ctx.lookup(r)).filter(a=>a instanceof PDFDict)
const source = p => list(get(p.node,'Contents')).map(k=>decode(p.doc.context.lookup(k))).join('\n')
const byPosition = (a,b) => a.y-b.y || a.x-b.x
const failPage = (i,e) => { throw Error('Page '+(i+1)+' — '+e.message) }

function imageBox(t){
  const [a,b,c,d,x,y]=t.matrix
  const xs=[x,x+a,x+c,x+a+c],ys=[y,y+b,y+d,y+b+d]
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]
}
function rule(t){
  if(t.artifact)return true
  if(t.op==='Do')return false
  const ops=[...operators(t.path)]
  if(ops.length===2 && ops[0].op==='re'){
    const [, ,w,h]=ops[0].args.map(x=>Math.abs(Number(x.raw)))
    return Math.min(w,h)<=2 || t.op==='S'
  }
  if(t.op!=='S'||ops.length!==3||ops[0].op!=='m'||ops[1].op!=='l')return false
  return ops[0].args.some((a,i)=>a.raw===ops[1].args[i].raw)
}
// Browsers often paint bullets as small closed circles just left of a line.
// Require repeated aligned markers, leaving uncertain vector art for review.
function bulletRow(t,page,rows){
  if(t.op!=='f')return
  const ops=[...operators(t.path)]
  if(!/^mc{4,16}hf$/.test(ops.map(op=>op.op).join('')))return
  const [a,b,c,d,x,y]=t.matrix
  if(b||c)return
  const xy=ops.slice(0,-2).map(op=>op.args.slice(-2).map(v=>Number(v.raw)))
  const xs=xy.map(p=>a*p[0]+x),ys=xy.map(p=>page.height-d*p[1]-y)
  const size=Math.max(...xs)-Math.min(...xs)
  if(size<1||size>7||Math.abs(size-(Math.max(...ys)-Math.min(...ys)))>.25)return
  const cx=Math.min(...xs)+size/2,cy=Math.min(...ys)+size/2
  if(xy.some((_,i)=>Math.abs(Math.hypot(xs[i]-cx,ys[i]-cy)-size/2)>.2))return
  return rows.find(r=>Math.abs(r.y-r.size*.3-cy)<r.size*.28 && r.runs[0].x-cx>size/2 && r.runs[0].x-cx<r.size*2)
}
function lines(page){
  const rows=[]
  for(const r of [...page.runs].sort(byPosition)){
    const last=rows.at(-1)
    if(!last || Math.abs(last.y-r.y)>Math.min(3,r.height*.23))rows.push({y:r.y,runs:[r]})
    else last.runs.push(r)
  }
  for(const row of rows){
    row.runs.sort((a,b)=>a.x-b.x)
    row.text=words(row.runs)
    row.size=Math.max(...row.runs.map(t=>t.height))
    row.bold=row.runs.some(t=>t.bold)
    row.cells=[]
    let end=-Infinity
    for(const r of row.runs){
      if(r.x-end>Math.max(14,row.size*1.5))row.cells.push([])
      row.cells.at(-1).push(r)
      end=Math.max(end,r.x+r.width)
    }
  }
  return rows
}
// Only nominate visible text or an existing semantic heading. A metadata
// title can identify matching text but must never create a hidden heading.
function titleMatch(choices,title){
  const norm=s=>compact(s||'').normalize('NFKC').toLowerCase()
  const wanted=norm(title)
  return wanted && choices.find(c=>norm(c.text)===wanted)?.key
}
function chooseHeading(choices,meta){
  const h1=choices.find(c=>c.role==='H1')||choices.find(c=>c.role==='Title')
  if(h1)return {suggested:h1.key}
  const match=titleMatch(choices,meta)
  if(match)return {suggested:match}
  const first=choices.find(c=>c.page!=null)?.page
  const top=choices.filter(c=>c.page===first && c.text && c.text.length<=180 &&
    /\p{L}/u.test(c.text) && !/^(?:page\s+\d|https?:|www\.|\d+[.)]\s|[•▪‣])/i.test(c.text) &&
    !/[.!?]$/.test(c.text) && c.y<.85 && !c.repeat).slice(0,10)
  const body=top.filter(c=>c.y>=.07 || c.size>=14)
  const best=(body.length?body:top).sort((a,b)=>b.size-a.size||Number(b.bold)-Number(a.bold))[0]
  if(best && (best.size>=14||best.bold))return {suggested:best.key}
  const existing=choices.find(c=>heading(c.role))
  if(existing)return {suggested:existing.key,review:true}
  if(best && best.y<.55 && best.text.length<=100 && best.text.split(/\s+/).length<=12)
    return {suggested:best.key,review:true}
  return {suggested:'',review:true}
}

function analyze(doc,tree){
  const pages=doc.getPages(), ctx=doc.context, tagged=!!tree.root
  const figs=[], choices=[], runs=new Map(), parsed=[], rows=[], unread=[]
  for(const [i,p] of pages.entries()){
    try{
      const page=readPage(p,i)
      parsed[i]=page
      if(tagged){
        for(const t of page.runs){
          const key=i+':'+t.old
          if(!runs.has(key))runs.set(key,[])
          runs.get(key).push(t)
        }
        continue
      }
      requireSafe(!page.markedCount,'Content has structural markers without a tag tree. Inspect the original in Acrobat.')
      requireSafe(!page.runs.some(t=>t.invisible),'Hidden text or OCR needs manual review.')
      rows[i]=lines(page)
      const bullets=page.paint.map(t=>bulletRow(t,page,rows[i]))
      for(const [pos,t] of page.paint.entries()){
        const row=bullets[pos]
        if(row && bullets.some(other=>other && other!==row && Math.abs(other.runs[0].x-row.runs[0].x)<2)){
          t.generalRule=true
          row.bullet=true
          continue
        }
        if(rule(t)){ t.generalRule=true; continue }
        const obj=get(get(p.node.Resources(),'XObject'),t.name?.slice(1))
        requireSafe(t.op==='Do' && name(get(obj?.dict,'Subtype'))==='Image',
          'Unclassified drawing or form. Auto-tag a copy in Acrobat first.')
        const box=imageBox(t)
        t.figure=figs.length
        figs.push({box,page:i,alt:''})
      }
    }catch(e){
      if(!tagged)failPage(i,e)
      unread.push(i+1)
    }
  }
  const texts=new Map()
  if(tagged){
    const starts=new Map()
    for(const n of [...tree.nodes].reverse()){
      const own=n.ids.flatMap(k=>runs.get(k)||[])
      const start=own[0]||n.kids.map(k=>starts.get(k)).find(Boolean)
      if(start)starts.set(n,start)
      texts.set(n,compact([words(own),...n.kids.map(k=>texts.get(k))].join(' ')).slice(0,300))
    }
    for(const n of tree.nodes){
      const text=texts.get(n)
      if(n.role==='Figure'){
        const box=list(get(attrs(ctx,n).find(a=>get(a,'BBox')),'BBox')).map(k=>ctx.lookup(k)?.asNumber?.())
        const page=Number(n.ids[0]?.split(':')[0])
        const paint=parsed[page]?.paint.find(t=>t.op==='Do' && page+':'+t.old===n.ids[0])
        figs.push({page:Number.isInteger(page)?page:null,box:box.length===4 && box.every(Number.isFinite)?box:paint?imageBox(paint):null,
          alt:name(get(n.d,'Alt'))||name(get(n.d,'ActualText'))||''})
      }
      const semantic=heading(n.role)||n.role==='Title'
      if(!semantic && (!['P','Span','NonStruct','Div'].includes(n.role) ||
          !['Document','Sect','Part','Div','Art','NonStruct',undefined].includes(n.parent?.role) ||
          n.kids.some(k=>!['Span','NonStruct','Link','Em','Strong'].includes(k.role))))continue
      if(!semantic&&!n.ids.length&&!n.kids.length)continue
      if(!semantic && (choices.length>=80 || (!text && !unread.length)))continue
      const t=starts.get(n)
      if(!semantic && (t?.artifact||t?.invisible))continue
      choices.push({key:String(n.index),role:n.role,text,page:t?.page,
        y:t?t.y/parsed[t.page].height:1,size:t?.height||0,bold:!!t?.bold,
        label:n.role+' · '+(text||'Tag '+(n.index+1)+' (text unavailable)')})
    }
  }else{
    const i=rows.findIndex(group=>group.some(r=>r.text))
    requireSafe(i>=0,'No readable text. Run OCR and check the text layer before tagging.')
    // Scan past empty covers or a cover containing only list/table content.
    for(let page=i;page<rows.length && choices.length<80;page++){
      for(const [j,row] of rows[page].entries()){
        if(row.bullet||!row.text||row.cells.length>1||row.runs.some(t=>t.artifact)||
            /^(?:[•▪‣]|\d+[.)])\s+/.test(row.text))continue
        row.key=page+':'+j
        choices.push({key:row.key,label:row.text.slice(0,300),text:row.text,page,
          y:row.y/parsed[page].height,size:row.size,bold:row.bold})
        if(choices.length===80)break
      }
    }
  }
  const margins=new Map()
  for(const c of choices){
    if(c.y>=.09&&c.y<=.91)continue
    const key=Math.round(c.y*60)+':'+c.text
    const first=margins.get(key)
    if(!first)margins.set(key,c)
    else if(first.page!==c.page)first.repeat=c.repeat=true
  }
  const choice=chooseHeading(choices,doc.getTitle())
  return {choices,...choice,figs,parsed,rows,texts,unread,runs}
}

export function generalInfo(doc,tree){
  try{
    const {figs,choices,suggested,review}=analyze(doc,tree)
    return {figs,choices:choices.map(({key,label})=>({key,label})),suggested,review,title:doc.getTitle()?.trim()||''}
  }catch(e){return {problem:e.message}}
}

// Require a styled header and at least two independently aligned data rows.
function grid(rows,start){
  const h=rows[start],cols=h.cells
  if(cols.length<2||cols.length>16||!h.bold||cols.some(c=>!words(c)))return
  const body=[]
  for(let j=start+1;j<rows.length;j++){
    const row=rows[j]
    if(row.y-rows[j-1].y>h.size*3||row.cells.length<2||row.art||row.image||row.title)break
    const cells=cols.map(()=>[])
    for(const c of row.cells){
      const index=cols.findIndex(x=>Math.abs(x[0].x-c[0].x)<=5)
      if(index<0||cells[index].length)return
      cells[index]=c
    }
    if(!cells[0].length)break
    body.push(cells)
  }
  if(body.length<2||!body.some(c=>c.every(x=>x.length)))return
  const header=node('TR',cols.map(c=>node('TH',c,{scope:'Column'})))
  const data=body.map(row=>node('TR',row.map((c,j)=>j===0 && c[0]?.bold && !/^[-+$\d]/.test(words(c)) ?
    node('TH',c,{scope:'Row'}):node('TD',c))))
  return node('Table',[header,...data],{summary:'Data by '+cols.map(words).join(', ')+'.'})
}
function newPlan(a,options,report){
  const plan=[], margins=new Map(), sizes=[]
  for(const [i,rows] of a.rows.entries()){
    const page=a.parsed[i]
    for(const row of rows){
      row.title=!!options.titleKey && row.key===options.titleKey
      if(!row.title && row.text)sizes.push(row.size)
      const edge=row.y<page.height*.09?'Header':row.y>page.height*.91?'Footer':''
      if(row.runs.every(r=>r.artifact))row.art='Layout'
      if(!edge||!row.text||row.art||row.cells.length>1)continue
      if(options.numbers && /^(?:page\s+)?\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(row.text) &&
         +row.text.match(/\d+/)[0]===i+1 && !row.title && (edge==='Footer'||/^page/i.test(row.text)))row.art=edge
      if(!options.running||row.text.length<4||/[\d$]/.test(row.text))continue
      const key=edge+':'+Math.round(row.y/5)+':'+row.text
      if(margins.has(key)&&margins.get(key)!==i&&!row.title)row.art=edge
      else margins.set(key,i)
    }
  }
  const base=sizes.sort((a,b)=>a-b)[Math.floor(sizes.length/2)]||12
  let level=0,sectionSize=0
  for(const [i,rows] of a.rows.entries()){
    const page=a.parsed[i]
    for(const t of page.paint.filter(t=>t.figure!=null)){
      const box=a.figs[t.figure].box
      Object.assign(t,{x:box[0],y:page.height-box[3],width:box[2]-box[0],height:box[3]-box[1],text:'',block:-1-t.figure})
      rows.push({image:t,y:t.y,cells:[]})
    }
    rows.sort((a,b)=>a.y-b.y)
    let sequence
    for(let j=0;j<rows.length;j++){
      const row=rows[j],r=row.runs
      if(row.image){
        const t=row.image
        if(options.artifact)plan.push(node('Artifact',[t],{subtype:'Layout'}))
        else plan.push(node('Figure',[t],{alt:options.alts[t.figure].trim(),box:a.figs[t.figure].box}))
        sequence=null
        continue
      }
      if(row.title){plan.push(node('H1',r));level=1;sequence=null;continue}
      if(row.art){plan.push(node('Artifact',r,{subtype:row.art}));continue}
      const table=options.tables && grid(rows,j)
      if(table){
        if(!options.summaries)delete table.summary
        plan.push(table);j+=table.kids.length-1;sequence=null;continue
      }
      const bullet=row.bullet||/^(?:[•▪‣]|\d+[.)])\s+/.test(row.text)
      if(bullet){
        const numbering=/^\d/.test(row.text)?'Decimal':'Disc'
        if(!sequence||sequence.numbering!==numbering){
          sequence=node('L',[],{numbering});plan.push(sequence)
        }
        const parts=r.length>1 && /^(?:[•▪‣]|\d+[.)])$/.test(r[0].text.trim())?
          [node('Lbl',[r[0]]),node('LBody',r.slice(1))]:[node('LBody',r)]
        sequence.kids.push(node('LI',parts));continue
      }
      sequence=null
      requireSafe(row.cells.length===1,'Page '+(i+1)+' has ambiguous columns or a complex table. Tag a copy in Acrobat first.')
      if(options.headings && level && row.text && row.text.length<115 && (row.size>base*1.15||row.bold && row.size>=base)){
        level=level>=2 && row.size<sectionSize*.94?3:2
        if(level===2)sectionSize=row.size
        plan.push(node('H'+level,r))
      }else plan.push(node('P',r))
    }
  }
  report.manual.push('Check the selected title, line and paragraph boundaries, inferred headings, tables, repeated margins and list labels.')
  return plan
}

function tableValue(ctx,n,key,v){
  const all=attrs(ctx,n)
  const prev=all.find(a=>name(get(a,'O'))==='Table')
  const updated=prev?prev.clone():ctx.obj({O:'Table'})
  updated.set(N(key),v)
  // Preserve unrelated attribute owners and revision numbers.
  const kept=list(get(n.d,'A')).map(a=>ctx.lookup(a)===prev?updated:a)
  if(!prev)kept.push(updated)
  n.d.set(N('A'),kept.length===1?kept[0]:ctx.obj(kept))
}
// Fill gaps only after accounting for spanning cells. When the header and
// values have coordinates, use those to detect interior empty columns.
function regularize(ctx,rows,a,r){
  if(rows.length<2 || !rows[0].kids.length)return
  const spans=(n,k)=>value(attrs(ctx,n).find(d=>raw(d,k)),k)??1
  const cols=n=>spans(n,'ColSpan'), height=n=>spans(n,'RowSpan')
  const head=rows[0].kids
  if(rows.some(row=>row.ids.length || row.kids.some(n=>!['TH','TD'].includes(n.role) ||
    raw(n.d,'C') ||
    [cols(n),height(n)].some(v=>!Number.isInteger(v)||v<1||v>512))))return
  const width=head.reduce((s,n)=>s+cols(n),0)
  if(width>512 || width*rows.length>100000)return
  const until=Array(width).fill(0), plans=[]
  function left(n){
    const runs=n.ids.flatMap(k=>a.runs.get(k)||[])
    return runs.length?Math.min(...runs.map(t=>t.x)):undefined
  }
  const anchors=head.map(left)
  const aligned=head.length===width && anchors.every((x,i)=>Number.isFinite(x)&&(!i||x>anchors[i-1]+10))
  for(const [i,row] of rows.entries()){
    const cells=row.kids
    const count=cells.reduce((s,c)=>s+cols(c),0)+until.filter(end=>end>i).length
    const items=[]
    let x=0
    if(count>width || list(get(row.d,'K')).length!==cells.length)return
    for(const cell of cells){
      while(until[x]>i)x++
      if(count<width && aligned && cols(cell)===1 && Number.isFinite(left(cell))){
        const col=anchors.findLastIndex(v=>v<=left(cell)+4)
        if(col<x || until[col]>i)return
        while(x<col){if(until[x]<=i)items.push(null);x++}
      }
      items.push(cell)
      for(let j=0;j<cols(cell);j++,x++){
        if(x>=width || until[x]>i || i+height(cell)>rows.length)return
        until[x]=i+height(cell)
      }
    }
    for(;x<width;x++)if(until[x]<=i)items.push(null)
    if(items.includes(null))plans.push({row,items})
  }
  for(const {row,items} of plans){
    row.kids=items.map(cell=>{
      if(cell)return cell
      const d=ctx.obj({Type:'StructElem',S:'TD',P:row.ref})
      r.emptyCells++
      return {d,role:'TD',ref:ctx.register(d),parent:row,kids:[],ids:[]}
    })
    row.d.set(N('K'),ctx.obj(row.kids.map(c=>c.ref)))
  }
  if(plans.length)r.manual.push('Table '+r.tables+' — check blank cell positions in '+plans.length+' repaired rows against the page.')
}

// Enclose only drawing instructions, never a text or image operation.
// An existing artifact or semantic marked-content sequence takes precedence.
function artifactPaths(code,r){
  const stack=[]
  let begin=-1,last=0,out=''
  for(const {op,start,end,args} of operators(code)){
    if(op==='BMC'||op==='BDC'){
      stack.push(stack.at(-1)||args[0]?.raw==='/Artifact'||op==='BDC'||['/Figure','/Formula'].includes(args[0]?.raw))
      begin=-1
      continue
    }
    if(op==='EMC'){stack.pop();begin=-1;continue}
    if(stack.at(-1))continue
    if(['m','re'].includes(op)){if(begin<0)begin=start;continue}
    if(['l','c','v','y','h','W','W*'].includes(op))continue
    if(begin>=0 && ['S','s','f','F','f*','B','B*','b','b*'].includes(op)){
      out+=code.slice(last,begin)+'/Artifact << /Type /Layout >> BDC\n'+code.slice(begin,end)+'\nEMC\n'
      last=end
      r.artifacts++
      r.pathArtifacts=(r.pathArtifacts||0)+1
    }
    begin=-1
  }
  return last?out+code.slice(last):code
}
function repairTables(doc,tree,a,o,r){
  const ctx=doc.context
  for(const table of tree.nodes.filter(n=>n.role==='Table')){
    r.tables++
    const rows=table.kids.flatMap(n=>['THead','TBody','TFoot'].includes(n.role)?n.kids:n.role==='TR'?[n]:[])
    if(o.tables)regularize(ctx,rows,a,r)
    const fields=rows[0]?.kids||[]
    const caption=table.kids.find(n=>n.role==='Caption')
    const grid=fields.length>1 && rows.length>1 && rows.every(row=>row.kids.length===fields.length &&
      row.kids.every(c=>['TH','TD'].includes(c.role)&& !raw(c.d,'C') && attrs(ctx,c).every(d=>
        !raw(d,'Headers')&&(value(d,'ColSpan')||1)===1&&(value(d,'RowSpan')||1)===1)))
    const header=fields.length && (fields.every(n=>n.role==='TH')||rows[0].parent.role==='THead'||
      fields.every(n=>n.ids.some(k=>a.runs.get(k)?.some(t=>t.bold))) &&
      rows.slice(1).some(row=>row.kids.some(n=>n.ids.some(k=>a.runs.get(k)?.some(t=>!t.bold)))))
    if(o.tables && grid && header){
      rows.forEach((row,i)=>row.kids.forEach((cell,j)=>{
        if(!i && cell.role==='TD'){cell.d.set(N('S'),N('TH'));r.retypedTags++}
        if(i && (j!==0 || cell.role!=='TH'))return
        const scope=i?'Row':'Column'
        if(!attrs(ctx,cell).some(d=>[scope,'Both'].includes(name(get(d,'Scope'))))){
          tableValue(ctx,cell,'Scope',N(scope));r.scopes++
        }
      }))
    }else r.manual.push('Table '+r.tables+' — verify irregular cells and header associations in the original grid.')
    if(!o.summaries)continue
    const labels=fields.map(c=>a.texts.get(c))
    const summary=o.summaryTitle||oldSummary(ctx,table)||a.texts.get(caption)||
      (header && labels.every(Boolean) && labels.join().length<240?'Data by '+labels.join(', ')+'.':'')
    if(summary && summary!==oldSummary(ctx,table)){
      tableValue(ctx,table,'Summary',str(summary));r.summaries++
    }else if(!summary)r.manual.push('Add a description for table '+r.tables+' after checking its purpose.')
  }
}

function existing(doc,tree,a,o,r){
  const ctx=doc.context,pages=doc.getPages(),index=pages.map(()=>[]),entries=[]
  const rootRef=ctx.getObjectRef(tree.root)
  requireSafe(rootRef && !tree.problems.duplicateReferences && !tree.problems.missingAssociations,
    'Conflicting content references require a fresh tagged source.')
  const removed=new Map(),margins=new Map()
  let previous=0,fig=0
  for(const n of tree.nodes){
    requireSafe(n.ref instanceof PDFRef,'A direct structure element needs manual review.')
    n.d.set(N('P'),n.parent?.ref||rootRef)
    // Do not detach tagged running text with inline children, navigation
    // targets, replacement text, or a meaningful relationship to a table.
    if(n.role==='P' && String(n.index)!==o.titleKey && n.ids.length===1 &&
       !n.kids.length && ['Sect','Document','Part','Div'].includes(n.parent?.role) &&
       !['ID','Ref','ActualText','Alt'].some(k=>raw(n.d,k)) && list(get(n.d,'K')).length===1){
      const key=n.ids[0],runs=a.runs.get(key),i=Number(key.split(':')[0])
      const page=a.parsed[i],s=a.texts.get(n)
      if(page && runs?.length && s && s.length<120 && !annotations(pages[i]).length &&
        !page.paint.some(t=>i+':'+t.old===key) && runs.every(t=>!t.invisible && t.height<=13)){
        const side=runs.every(t=>t.y<page.height*.08)?'Header':runs.every(t=>t.y>page.height*.92)?'Footer':''
        const id=side+':'+Math.round(runs[0].x/5)+':'+Math.round(runs[0].y/5)+':'+s
        const repeated=o.running && !/[0-9$]/.test(s) && s.length>=4 && margins.has(id) && margins.get(id)!==i
        const number=o.numbers && /^page\s+\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(s) && Number(s.match(/\d+/)[0])===i+1
        const siblings=list(get(n.parent.d,'K'))
        if(side && (number||repeated) && siblings.includes(n.ref) && siblings.length>1){
          n.parent.d.set(N('K'),ctx.obj(siblings.filter(x=>x!==n.ref)))
          removed.set(key,side)
          r.artifacts++
          continue
        }
        margins.set(id,i)
      }
    }
    if(n.role==='Figure'){
      if(o.artifact){
        requireSafe(n.parent && n.ids.length && !n.kids.length && !raw(n.d,'ID') &&
          list(get(n.d,'K')).length===n.ids.length,'A complex figure cannot safely be artifacted. Enter alternative text instead.')
        const siblings=list(raw(n.parent.d,'K') instanceof PDFRef && raw(n.parent.d,'K')===n.ref ? n.ref : get(n.parent.d,'K'))
        requireSafe(siblings.includes(n.ref) && siblings.length>1,'This figure has a dedicated container. Keep its alternative text.')
        n.parent.d.set(N('K'),ctx.obj(siblings.filter(x=>x!==n.ref)))
        for(const key of n.ids)removed.set(key,'Layout')
        r.artifacts++
      }else if(o.alts[fig].trim()!==a.figs[fig].alt)n.d.set(N('Alt'),str(o.alts[fig].trim()))
      fig++
    }
    if(n.role==='LI' && !n.ids.length && n.kids.length &&
       n.kids.every(k=>['Lbl','P','Span','NonStruct'].includes(k.role))){
      const body=n.kids.filter(k=>k.role!=='Lbl')
      if(body.length===1 && !body[0].kids.length && body[0].ids.length){
        body[0].d.set(N('S'),N('LBody'))
        r.retypedTags++
      }
    }
    const title=String(n.index)===o.titleKey
    if(o.titleKey && (title || heading(n.role)||n.role==='Title')){
      const target=title?1:!previous?0:Math.min(previous+1,Math.max(2,+n.role.slice(1)||2))
      const role=target?'H'+target:'P'
      if(role!==n.role){n.d.set(N('S'),N(role));r.headingChanges++;r.retypedTags++}
      if(target)previous=target
    }
  }
  repairTables(doc,tree,a,o,r)
  const used=new Set()
  for(const [key,n] of tree.byMC){
    if(removed.has(key))continue
    const [page,id]=key.split(':').map(Number)
    requireSafe(index[page] && Number.isInteger(id)&&id>=0&&id<100000,'Invalid marked content number.')
    index[page][id]=n.ref
  }
  for(const [i,p] of pages.entries()){
    const code=source(p)
    let out='',pos=0
    for(const {args,op,start,end} of operators(code)){
      if(op!=='BDC')continue
      const props=args[1]?.items
      const id=marker(p,args,i)?.id
      if(id==null)continue
      const key=i+':'+id
      requireSafe(!used.has(key),'Page '+(i+1)+' still contains a repeated content ID after repair.')
      requireSafe(tree.byMC.has(key),'Page '+(i+1)+' lost a content owner during structure repair.')
      used.add(key)
      if(removed.has(key)){
        const kind=removed.get(key)
        requireSafe(props?.length===2 && (kind!=='Layout'||(a.parsed[i] && !a.runs.get(key)?.some(t=>t.text.trim()))),
          'Cannot safely artifact content with additional properties or text. Review artifacts and alternative text.')
        out+=code.slice(pos,start)+(kind==='Layout'?'/Artifact << /Type /Layout >> BDC':
          '/Artifact << /Type /Pagination /Subtype /'+kind+' >> BDC')
        pos=end
      }
    }
    const marked=pos?out+code.slice(pos):code
    const revised=o.decorative?artifactPaths(marked,r):marked
    if(revised!==code)p.node.set(N('Contents'),ctx.register(ctx.flateStream(bin(revised))))
    p.node.set(N('Tabs'),N('S'))
    p.node.set(N('StructParents'),ctx.obj(i))
  }
  requireSafe(used.size===tree.byMC.size,'Some tags refer to missing page content. Check the original structure.')
  let next=pages.length
  for(const [i,p] of pages.entries()){
    for(const {ref,dict} of annotations(p)){
      let owner=tree.ann.get(String(ref))
      if(name(get(dict,'Subtype'))==='Widget'){
        requireSafe(owner?.role==='Form','Page '+(i+1)+' has a field without its own Form tag.')
        dict.set(N('StructParent'),ctx.obj(next))
        entries.push([next++,owner.ref])
        r.widgets++
        continue
      }
      const rect=list(get(dict,'Rect')).map(x=>ctx.lookup(x)?.asNumber?.())
      const matches=a.parsed[i]?.runs.filter(t=>t.text.trim() && t.x+t.width>rect[0] && t.x<rect[2] &&
        p.getHeight()-t.y+t.height*.3>=rect[1]-1 && p.getHeight()-t.y+t.height*.3<=rect[3]+1)||[]
      if(!owner && o.links && matches.length){
        const keys=new Set(matches.map(t=>i+':'+t.old))
        const candidate=tree.byMC.get([...keys][0])
        const exact=candidate && !candidate.kids.length && candidate.ids.length===keys.size &&
          candidate.ids.every(k=>keys.has(k)&&a.runs.get(k)?.every(t=>!t.text.trim()||matches.includes(t)))
        if(exact && ['Link','P','Span'].includes(candidate.role) && ![...tree.ann.values()].includes(candidate)){
          const obj=ctx.obj({Type:'OBJR',Obj:ref,Pg:p.ref})
          if(candidate.role==='Link'){
            candidate.d.set(N('K'),ctx.obj([...list(get(candidate.d,'K')),obj]))
            owner=candidate
          }else{
            const link=ctx.obj({Type:'StructElem',S:'Link',P:candidate.ref,Pg:p.ref,
              K:[...list(get(candidate.d,'K')),obj]})
            owner={ref:ctx.register(link),role:'Link',d:link}
            candidate.d.set(N('K'),owner.ref)
            for(const k of keys)index[i][+k.split(':')[1]]=owner.ref
          }
          tree.ann.set(String(ref),owner)
        }
      }
      requireSafe(owner?.role==='Link','Page '+(i+1)+' has a link without a unique text association. Tag the link in Acrobat.')
      const label=name(get(dict,'Contents'))?.trim()||a.texts.get(owner)||words(matches)||name(get(get(dict,'A'),'URI'))
      if(o.links && label)dict.set(N('Contents'),str(label))
      if(!label)r.manual.push('Check link description on page '+(i+1)+'.')
      dict.set(N('StructParent'),ctx.obj(next))
      entries.push([next++,owner.ref]);r.links++
    }
  }
  const nums=index.map((refs,i)=>[i,ctx.register(ctx.obj(Array.from(refs,x=>x||null)))])
  tree.root.set(N('ParentTree'),makeTree(ctx,[...nums,...entries]))
  tree.root.set(N('ParentTreeNextKey'),ctx.obj(next))
  doc.catalog.set(N('MarkInfo'),ctx.obj({Marked:true}))
  r.retainedMCIDs=Math.max(0,used.size-removed.size-(r.renumbered||0))
  r.reusedTags=Math.max(0,Math.min(r.existingTags,tree.nodes.length-removed.size-(r.newForms||0)-(r.splitControls||0)-(r.inferredOwners||0)))
  if(r.pathArtifacts)r.manual.push("Verify that the newly artifacted paths are decorative, especially charts or outlined symbols.")
  if(!r.recoveryPages)r.manual.push('Existing reading order was retained. Review missing text, untagged drawings, recurring headers and table structure.')
  if(a.unread.length)r.warnings.push('Text positions could not be inspected on pages '+a.unread.join(', ')+'. Verify those pages manually.')
  return o.titleKey ? a.texts.get(tree.nodes[Number(o.titleKey)]) : ''
}

export async function generalPDF(doc,tree,o,progress){
  let fields
  const fillable=list(get(get(doc.catalog,'AcroForm'),'Fields')).length>0
  let prior=preflight(doc,true,!!tree.root,fillable?d=>{fields=checkFields(d)}:null)
  requireSafe(!prior.layers&&(!prior.attachments||fields),'Review layers or attachments separately before general processing.')
  const pages=doc.getPages()
  for(const p of pages){
    const box=p.getCropBox()
    requireSafe(!p.getRotation().angle && (fields ? box.x===p.getMediaBox().x && box.y===p.getMediaBox().y : !box.x && !box.y) && box.width===p.getWidth() && box.height===p.getHeight(),
      'Rotated or cropped pages need manual review.')
    requireSafe(annotations(p).every(({ref,dict})=>ref instanceof PDFRef && (name(get(dict,'Subtype'))==='Link'||fields?.widgets.has(ref))),
      'Review non-link annotations in Acrobat before general processing.')
  }
  progress(.12,'Checking title, structure and page content')
  let a=analyze(doc,tree)
  const explicit=!!o.titleKey
  const matched=!a.suggested && titleMatch(a.choices,o.customTitle)
  o.titleKey=o.titleKey||matched||a.suggested
  requireSafe(!o.titleKey||a.choices.some(c=>c.key===o.titleKey),'The selected heading changed. Reload this PDF and try again.')
  o.alts??=a.figs.map(f=>f.alt)
  requireSafe(o.artifact||a.figs.every((_,i)=>o.alts[i]?.trim()),'Add figure descriptions or confirm all figures are decorative.')
  const r={mode:'general',format:'general',pages:pages.length,existingTags:tree.nodes.length,existingTables:tree.nodes.filter(n=>n.role==='Table').length,
    h1:0,headingChanges:0,artifacts:0,tables:0,emptyCells:0,scopes:0,summaries:0,links:0,reusedTags:0,retypedTags:0,retainedMCIDs:0,
    warnings:[],manual:['Review heading choices, reading order, language, links, contrast and figures before use.'],options:{...o}}
  delete r.options.alts
  if(!o.titleKey){
    r.headingReview='No reliable main heading found. This draft needs a real H1 before distribution. Choose visible text and reprocess, or correct the heading in Acrobat.'
    r.draft=true
  }else if(!explicit && !matched && a.review){
    const chosen=a.choices.find(c=>c.key===o.titleKey)
    r.headingReview='Check the inferred H1 “'+chosen.label.slice(0,160)+'”. Select a different line and reprocess if needed.'
  }
  if(r.headingReview)r.warnings.push(r.headingReview)
  progress(.4,tree.root?'Repairing the existing tree':'Building tags from text positions')
  let title
  if(tree.root){
    const chosen=o.titleKey && tree.nodes[Number(o.titleKey)]?.ref
    const texts=new Map(tree.nodes.map(n=>[n.ref,a.texts.get(n)]))
    const alts=new Map(tree.nodes.filter(n=>n.role==='Figure').map((n,i)=>[n.ref,o.alts[i]]))
    tree=reconcile(doc,tree,r,o)
    if(fields){
      tree=repairForms(doc,tree,fields,r,o)
      if(prior.attachments)r.manual.push("An attached file was preserved. Review its accessibility separately.")
      prior=preservedResources(doc)
    }
    if(r.recoveryPages){
      a=analyze(doc,tree)
      o.alts=tree.nodes.filter(n=>n.role==='Figure').map(n=>alts.get(n.ref)??'')
      if(o.artifact && tree.nodes.some(n=>n.role==='Figure'&&!alts.has(n.ref))){
        o.artifact=false
        r.warnings.push('Recovered graphics were kept for alternative text review. Check all figures.')
      }
    }else if(fields)a.texts=new Map(tree.nodes.map(n=>[n,texts.get(n.ref)]))
    if(chosen){
      const selected=tree.nodes.find(n=>n.ref===chosen)
      requireSafe(selected,'The selected title is missing from the live document.')
      if(r.staleMCIDs && !selected.kids.length && !selected.ids.length && !raw(selected.d,'ActualText')){
        o.titleKey=''
        r.draft=true
        r.headingReview='The original title had no remaining page content. Restore the heading in Acrobat.'
        r.warnings.push(r.headingReview)
        for(const n of tree.nodes)if(heading(n.role)){
          if(!n.ids.length && !n.kids.length)n.d.set(N('S'),N('P'))
          else if(!o.titleKey)o.titleKey=String(n.index)
        }
        if(o.titleKey){
          r.draft=false
          r.warnings.pop()
          r.headingReview='The original title lost its content. Review the first remaining heading used as H1.'
          r.warnings.push(r.headingReview)
        }
      }else o.titleKey=String(selected.index)
    }else if(r.restoredTitle){
      o.titleKey=String(tree.nodes.find(n=>n.role==='H1').index)
      r.draft=false
      r.warnings=r.warnings.filter(w=>w!==r.headingReview)
      r.headingReview='Check the H1 recovered from a marked title on the first page.'
      r.warnings.push(r.headingReview)
    }
  }
  if(tree.root)title=existing(doc,tree,a,o,r)
  else{
    requireSafe(o.links||!pages.some(p=>annotations(p).length),'Enable link repair to associate annotations.')
    const plan=newPlan(a,o,r)
    const parsed=a.parsed.map(p=>({...p,runs:[...p.runs,...p.paint.filter(t=>t.figure!=null)],paint:p.paint.filter(t=>t.figure==null)}))
    title=writeStructure(doc,parsed,plan,tree,o,r)
    if(a.parsed.some(p=>p.paint.some(t=>t.generalRule)))r.manual.push('Check that ruled lines and table borders are decorative.')
  }
  const finalTitle=o.customTitle||doc.getTitle()?.trim()||title
  if(o.metadata&&!get(doc.catalog,'Lang'))r.manual.push('English (US) was assumed. Verify the language.')
  if(o.metadata&&!finalTitle)r.warnings.push('No reliable metadata title. Enter one in the title field.')
  if(fields)r.fontsEmbedded=embedCheckboxFonts(doc)
  metadata(doc,o.metadata?finalTitle:null,o.customTitle)
  if(!tree.root && !o.order)r.manual.push('A new tag tree uses top-to-bottom reading order. Check it against the original.')
  if(!tree.root && !o.decorative)r.manual.push('Decorative marking was disabled. Check for untagged paths.')
  progress(.76,'Checking the saved structure and text positions')
  const bytes=await save(doc),output=await load(bytes),after=inspectTree(output)
  verifyPreservedResources(output,prior)
  if(fields){
    const saved=checkFields(output), controls=after.nodes.filter(n=>n.role==='Form')
    requireSafe(saved.snapshot===fields.snapshot && controls.length===r.widgets &&
      controls.every(n=>list(get(n.d,'K')).length===1) &&
      new Set([...saved.widgets.keys()].map(k=>after.ann.get(String(k)))).size===r.widgets,
      'The exported fields or their associations changed. No copy was saved.')
  }
  if(tree.root)verifyAssociations(output,after)
  verifyIdentification(output,false)
  requireSafe(output.getPageCount()===pages.length && !Object.values(after.problems).some(Boolean),'The saved structure or page count failed verification.')
  let level=0
  r.h1=0
  for(const n of after.nodes.filter(n=>heading(n.role))){
    const next=+n.role.slice(1)
    requireSafe(next && next<=level+1,'Heading levels failed verification.')
    if(next===1)r.h1++
    level=next
  }
  requireSafe(r.h1===(r.draft?0:1),'The saved heading count differs from the tagging plan.')
  r.outputTags=after.nodes.length
  r.figures=after.nodes.filter(n=>n.role==='Figure').length
  for(const [i,p] of output.getPages().entries()){
    const original=pages[i]
    requireSafe(p.getWidth()===original.getWidth()&&p.getHeight()===original.getHeight() &&
      annotations(p).length===annotations(original).length&&annotations(p).every(l=>after.ann.get(String(l.ref))?.role===(name(get(l.dict,'Subtype'))==='Widget'?'Form':'Link')),
      'Page dimensions or link ownership changed unexpectedly.')
    if(tree.root){
      requireSafe(source(p)===source(original),'Page content changed during serialization.')
      continue
    }
    const old=a.parsed[i],now=readPage(p,i)
    requireSafe(old.runs.length===now.runs.length && old.paint.length===now.paint.length &&
      now.runs.every((t,j)=>{const v=old.runs[j];return v.text===t.text&&Math.abs(v.x-t.x)<.01&&Math.abs(v.y-t.y)<.01 &&
        (v.group.art?t.artifact:after.byMC.get(i+':'+t.old)?.ref===v.owner.ref)}) &&
      now.paint.every((t,j)=>t.path===old.paint[j].path && (old.paint[j].figure==null|| (o.artifact?t.artifact:after.byMC.get(i+':'+t.old)?.role==='Figure'))),
      'Page '+(i+1)+' failed content preservation or ownership checks.')
  }
  return {bytes,report:r}
}
