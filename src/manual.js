// Rebuild from a tagged source. Save a separate untagged baseline and use
// the source's reading order and marked-content boundaries as the tagging plan.
import {PDFNumber,PDFDict,PDFArray,PDFString,PDFHexString} from 'pdf-lib'
import {N,get,raw,list,decode,operators,bin,readPage} from './streams.js'
import {load,save,inspectTree,name,drop,annotations,stripTags,preflight,metadata,str,value} from './document.js'
const check=(ok,msg)=>{if(!ok)throw Error(msg)}
function content(p){
  return list(get(p.node,'Contents')).map(o=>decode(p.doc.context.lookup(o))).join('\n')
}
function label(code) {
  let s=''
  for(const {op,args} of operators(code)){
    if(!['TJ','Tj'].includes(op))continue
    for(const {raw:r} of args[0].items||args){
      if(r.startsWith('('))s+=PDFString.of(r.slice(1,-1)).decodeText()
      if(r.startsWith('<'))s+=PDFHexString.of(r.slice(1,-1)).decodeText()
    }
  }
  return s.replace(/\s+/g,' ').trim()
}
function profile(doc){
  try {
    const cover=label(content(doc.getPage(0))).replace(/\s+/g,'')
    if(/Exhibit12-H.*SampleBid/i.test(cover))return 'Exhibit 12-H: Sample Bid'
    if(/Chapter16.*AdministerConstructionContracts/i.test(cover))return 'Chapter 16 Administer Construction Contracts'
  } catch { /* Unreadable cover. Leave routing to the standard checks. */ }
  return ''
}
function figures(doc,t){
  return t.nodes.filter(n=>n.role==='Figure').map(n=>{
    const page=Number(n.ids[0]?.split(':')[0])
    const a=list(get(n.d,'A')).map(k=>doc.context.lookup(k)).find(x=>get(x,'BBox'))
    const box=list(get(a,'BBox')).map(k=>k.asNumber())
    check(Number.isInteger(page)&&box.length===4&&box.every(Number.isFinite),'Figure bounds unavailable. Review in Acrobat.')
    return {page,box,alt:(name(get(n.d,'Alt'))||'').replace(/\0/g,'').trim()}
  })
}
export function sourcePlan(doc,t){
  const title=profile(doc)
  if(!title)return null
  if(!t.root||!t.byMC.size||t.problems.invalidParents)
    return {title,problem:'This layout needs the original tagged PDF to recover reading order.'}
  try{return {title,figs:figures(doc,t)}}
  catch(e){return {title,problem:e.message}}
}

// Use structure order, not drawing order. Some originals already have a
// heading for the title, and some start the numbered sections at H1.
export function chapterLevels(nodes,title,text){
  const levels=new Map()
  const first=nodes.find(n=>n.ids.includes('0:0'))
  const main=nodes.find(n=>n.ids.some(k=>k.startsWith('0:')) &&
    text(n).replace(/\s/g,'')===title.replace(/\s/g,'')) || first
  check(main && /^(P|H[1-6]?|Title)$/.test(main.role),'Check the title tag on the first page.')
  let previous=0,offset
  for(const n of nodes){
    if(n===main){
      levels.set(n,'H1')
      previous=1
      continue
    }
    if(!/^H[1-6]?$/.test(n.role))continue
    check(previous,'A heading precedes the document title. Review reading order.')
    const number=text(n).match(/^16\s*((?:\.\s*\d+)+)/)
    const original=Number(n.role.slice(1))||2
    offset??=2-original
    const target=number ? number[1].split('.').length : original+offset
    previous=Math.min(6,previous+1,Math.max(2,target))
    levels.set(n,'H'+previous)
  }
  return levels
}

function verifyLevels(nodes){
  let previous=0
  for(const n of nodes){
    if(!/^H\d*$/.test(n.role))continue
    const level=Number(n.role.slice(1))
    check(level>=1&&level<=6&&level<=previous+1,
      'Heading nesting failed after export. Review '+(previous?'H'+previous+' to ':'')+n.role+'.')
    previous=level
  }
}

// A leading L directly under L has no preceding item to own it. Split
// these runs into adjacent lists, keeping real LBody sublists intact.
function splitLists(ctx,copy){
  for(const {d,ref,n} of copy.values()){
    if(n.role!=='L'||n.kids[0]?.role!=='L')continue
    const parent=raw(d,'P'),container=ctx.lookup(parent)
    const siblings=list(get(container,'K')),items=list(get(d,'K'))
    const at=siblings.indexOf(ref)
    check(at>=0&&['Sect','LBody','Div','Document','TD','TH'].includes(name(get(container,'S'))),
      'Unexpected nested list. Review list ownership.')
    let count=0
    while(count<items.length&&name(get(ctx.lookup(items[count]),'S'))==='L')count++
    const leading=items.slice(0,count)
    for(const child of leading)ctx.lookup(child).set(N('P'),parent)
    if(count<items.length)d.set(N('K'),ctx.obj(items.slice(count)))
    else check(d.keys().every(k=>['/K','/P','/S','/Type'].includes(String(k))),'List wrapper carries additional information.')
    container.set(N('K'),ctx.obj([...siblings.slice(0,at),...leading,...siblings.slice(at+(count===items.length?1:0))]))
  }
}

export async function manual(doc,t,plan,options){
  const ctx=doc.context,pages=doc.getPages(),chapter=plan.title.startsWith('Chapter')
  const strip=options.mode==='strip'
  if(!strip)check(!plan.problem,plan.problem)
  const figs=plan.figs||[]
  const notes=[]
  // Only replace a local launch if the matching adjacent public URL exists.
  for(const p of pages){
    const links=annotations(p)
    for(const {dict} of links){
      const action=get(dict,'A')
      if(name(get(action,'S'))!=='Launch')continue
      const url='https://www.fhwa.dot.gov/programadmin/contracts/1273/1273.pdf'
      const match=links.find(a=>name(get(get(a.dict,'A'),'URI'))===url)
      check(chapter&&match&&/FHWA-?1273/i.test(name(get(dict,'Contents'))||'')&&
        Math.abs(get(dict,'Rect').lookup(1).asNumber()-get(match.dict,'Rect').lookup(3).asNumber())<3,
        'An external action needs manual review.')
      dict.set(N('A'),raw(match.dict,'A'))
      dict.set(N('Contents'),str('Form FHWA-1273 Contract Provisions'))
      notes.push('Replaced a local file action with the adjacent FHWA hyperlink.')
    }
  }
  preflight(doc,true)
  // A modified copy cannot carry the original content credential.
  const af=list(get(doc.catalog,'AF'))
  if(af.length&&af.every(r=>name(get(ctx.lookup(r),'AFRelationship'))==='C2PA_Manifest')){
    drop(doc.catalog,'AF')
    notes.push('Removed the original content credential from the edited copies.')
  }
  const original=pages.map(content)
  const baselineDoc=await load(await doc.save({updateFieldAppearances:false}))
  stripTags(baselineDoc,baselineDoc.getPages().map((p,i)=>readPage(p,i,true)))
  const baseline=await save(baselineDoc)
  const clean=await load(baseline)
  check(!inspectTree(clean).root&&clean.getPages().every(p=>!readPage(p,0,true).markedCount),'Baseline verification failed.')
  if(strip)return {bytes:baseline,notes,tags:0}
  // Strip in the working context too, retaining only the source plan in memory.
  stripTags(doc,pages.map((p,i)=>readPage(p,i,true)))
  const root=ctx.obj({Type:'StructTreeRoot'}),rootRef=ctx.register(root)
  const pageIndex=new Map(pages.map((p,i)=>[p.ref,i]))
  const copy=new Map(),owners=new Map(),ann=new Map(),marks=new Map(),absent=[]
  const headings=[]
  const levels=chapter ? chapterLevels(t.nodes,plan.title,n=>n.ids.map(key=>{
    const [i,id]=key.split(':')
    const part=original[i].match(new RegExp('/MCID\\s*'+id+'\\b[^>]*>>\\s*BDC([\\s\\S]*?)EMC'))
    return part ? label(part[1]) : ''
  }).join(' ').trim()) : new Map()
  for(const n of t.nodes){
    if(options.artifact&&n.role==='Figure'){
      check(n.ids.length&&!n.kids.length,'A nested figure needs individual review.')
      continue
    }
    const d=n.d.clone(ctx)
    drop(d,'K','P')
    if(levels.has(n))d.set(N('S'),N(levels.get(n)))
    const ref=ctx.register(d)
    copy.set(n.ref,{ref,d,n})
  }
  let fi=0
  for(const {ref,d,n} of copy.values()){
    d.set(N('P'),n.parent?copy.get(n.parent.ref).ref:rootRef)
    d.set(N('Type'),N('StructElem'))
    if(n.role==='Figure'){
      const alt=(options.alts?.[fi]??figs[fi].alt).trim()
      check(alt,'Enter a description for each figure.')
      d.set(N('Alt'),str(alt));fi++
    }
  }
  const sections=/^(BID ITEM LIST|LIST OF SUBCONTRACTORS|EQUAL EMPLOYMENT OPPORTUNITY CERTIFICATION|PUBLIC CONTRACT CODE(?: 10232 STATEMENT)?|Noncollusion Affidavit|DEBARMENT AND SUSPENSION CERTIFICATION|NONLOBBYING CERTIFICATION|DISCLOSURE OF LOBBYING ACTIVITIES|INSTRUCTIONS FOR COMPLETION OF SF-LLL,|SAMPLE AGREEMENT)$/i
  for(const [i,p] of pages.entries()){
    let s=original[i]
    // Unwrap page artifacts only around identifiable orphaned continuations.
    const stack=[],cuts=[]
    for(const token of operators(s)){
      if(['BDC','BMC'].includes(token.op)){
        const id=token.args[1]?.raw.match(/\/MCID\s*(\d+)/)?.[1]
        if(id&&token.args[0].raw!=='/Artifact'&&!t.byMC.has(i+':'+id)){
          const outer=stack.at(-1)
          check(chapter&&outer?.args[0].raw==='/Artifact'&&/\/Type\s*\/Page\b/.test(outer.args[1]?.raw),'Unexpected unowned content.')
          outer.unwrap=true
        }
        stack.push(token)
      }
      if(token.op==='EMC'){
        const outer=stack.pop()
        if(outer?.unwrap)cuts.push(outer,token)
      }
    }
    for(const c of cuts.sort((a,b)=>b.start-a.start))s=s.slice(0,c.start)+' '+s.slice(c.end)
    const emptyLink=/\/P\s*<<\s*>>\s*BDC(?=[^]*?EMC)/
    if(chapter&&emptyLink.test(s)&&annotations(p).some(({dict})=>!name(get(dict,'Contents'))?.trim())){
      const block=s.split(emptyLink)[1].split('EMC')[0]
      if(/Section 16\.7.*Subcontractors/i.test(label(block)))s=s.replace(emptyLink,'/Link <</MCID 0>> BDC')
    }
    let pos=0,out=''
    for(const {op,args,start,end} of operators(s)){
      if(op!=='BDC')continue
      const m=args[1].raw.match(/\/MCID\s*(\d+)/)
      if(!m)continue
      const id=Number(m[1]),key=i+':'+id,n=t.byMC.get(key)
      check(id<100000&&!marks.has(key),'Duplicate or invalid page identifier.')
      const artifact=args[0].raw==='/Artifact'||(options.artifact&&n?.role==='Figure')
      out+=s.slice(pos,start)
      pos=end
      if(artifact){out+='/Artifact BMC';continue}
      const text=['/Reference','/Link'].includes(args[0].raw)?label(s.slice(end,s.indexOf('EMC',end))):''
      marks.set(key,{i,id,tag:args[0].raw,text})
      if(!n)absent.push(key)
      let part=s.slice(start,end)
      if(n){
        const item=copy.get(n.ref)
        let role=levels.get(n)||n.role
        if(!chapter&&i===0&&id===0&&['P','H1'].includes(n.role))role='H1'
        if(!chapter&&role==='P'&&id<8){
          const close=s.indexOf('EMC',end)
          const text=close>end?label(s.slice(end,close)):''
          if(sections.test(text)){role='H2';headings.push({i,text})}
        }
        if(role!==n.role||levels.has(n)){
          item.d.set(N('S'),N(role))
          part='/'+role+part.slice(args[0].raw.length)
        }
      }
      out+=part
    }
    p.node.set(N('Contents'),ctx.register(ctx.flateStream(bin(out+s.slice(pos)))))
    p.node.set(N('Tabs'),N('S'))
    p.node.set(N('StructParents'),ctx.obj(i))
  }
  const kids=(v,parent,page)=>{
    const result=[]
    for(const k of list(ctx.lookup(v) instanceof PDFArray?ctx.lookup(v):v)){
      const d=ctx.lookup(k)
      if(copy.has(k)){result.push(copy.get(k).ref);continue}
      if(name(get(d,'S'))==='Figure'&&options.artifact)continue
      if(raw(d,'Obj')){
        const a=raw(d,'Obj')
        check(!ann.has(a),'Duplicate link association.')
        ann.set(a,parent);result.push(k);continue
      }
      const id=d instanceof PDFNumber?d.asNumber():value(d,'MCID')
      const key=(pageIndex.get(raw(d,'Pg'))??page)+':'+id
      check(id!=null,'Unsupported structure child.')
      if(!marks.has(key)||owners.has(key)||marks.get(key).tag==='/Link'&&name(get(ctx.lookup(parent),'S'))!=='Link'&&marks.get(key).text.includes('Section 16.7: Subcontractors'))continue
      owners.set(key,parent);result.push(k)
    }
    return ctx.obj(result)
  }
  root.set(N('K'),kids(raw(t.root,'K'),rootRef))
  for(const {ref,d,n} of copy.values())d.set(N('K'),kids(raw(n.d,'K'),ref,pageIndex.get(raw(n.d,'Pg'))))
  if(chapter)splitLists(ctx,copy)
  // Match orphaned continuation runs by physical order and original role.
  const last=new Map()
  for(const [key,{i,id,tag}] of marks){
    let owner=owners.get(key)
    if(!owner){
      const prev=last.get(i)
      check(chapter&&prev,'Content has no reliable owner.')
      const role=name(get(ctx.lookup(prev),'S'))
      if(tag==='/Link'&&marks.get(key).text.includes('Section 16.7: Subcontractors')){
        const link=list(get(ctx.lookup(prev),'K')).find(k=>name(get(ctx.lookup(k),'S'))==='Link')
        check(link,'Missing continuation link.')
        const d=ctx.lookup(link)
        d.set(N('K'),ctx.obj([ctx.obj({Type:'MCR',Pg:pages[i].ref,MCID:id}),...list(get(d,'K'))]))
        owners.set(key,link)
        continue
      }
      if(role==='P'&&['/P','/Span'].includes(tag)){
        owner=prev
        get(ctx.lookup(prev),'K').push(ctx.obj({Type:'MCR',Pg:pages[i].ref,MCID:id}))
      }else if(role==='LBody'&&tag==='/LBody'){
        const li=raw(ctx.lookup(prev),'P'),l=raw(ctx.lookup(li),'P'),arr=get(ctx.lookup(l),'K')
        check(name(get(ctx.lookup(l),'S'))==='L'&&arr instanceof PDFArray,'Unrecognized list continuation.')
        const item=ctx.register(ctx.obj({Type:'StructElem',S:'LI',P:l}))
        owner=ctx.register(ctx.obj({Type:'StructElem',S:'LBody',P:item,Pg:pages[i].ref,K:id}))
        ctx.lookup(item).set(N('K'),owner)
        arr.insert(arr.asArray().indexOf(li)+1,item)
      }else throw Error('Unresolved paragraph or list. Review the source tags.')
      owners.set(key,owner)
    }
    last.set(i,owner)
  }
  // Word sometimes groups a whole page of TOC annotations under one Link.
  // Relink only when ordered destinations and text entries match one to one.
  for(const [i,p] of pages.entries()){
    const refs=t.nodes.filter(n=>n.role==='Reference'&&['TOCI','P'].includes(n.parent?.role)&&n.ids[0]?.startsWith(i+':'))
    if(!refs.some(r=>r.parent?.role==='TOCI'))continue
    const groups=[]
    const top=a=>get(a.dict,'Rect').lookup(2).asNumber()?get(a.dict,'Rect').lookup(3).asNumber():-1
    for(const a of annotations(p).filter(a=>name(get(get(a.dict,'A'),'S'))==='GoTo').sort((a,b)=>top(b)-top(a))){
      const dest=String(get(get(a.dict,'A'),'D'))
      if(groups.at(-1)?.dest!==dest)groups.push({dest,items:[]})
      groups.at(-1).items.push(a)
    }
    check(groups.length===refs.length,'Check contents links manually. Destination count differs from entries.')
    for(const [j,r] of refs.entries()){
      const item=copy.get(r.ref),text=marks.get(r.ids[0])?.text.replace(/\.{3,}.*$/,'').trim()
      check(text&&r.ids.length===1&&r.kids.every(n=>n.role==='Link'),'Contents entry requires review.')
      const link=ctx.register(ctx.obj({Type:'StructElem',S:'Link',P:item.ref,Pg:p.ref}))
      const id=Number(r.ids[0].split(':')[1])
      owners.set(r.ids[0],link)
      const objects=groups[j].items.map(a=>{
        ann.set(a.ref,link)
        a.dict.set(N('Contents'),str(text))
        return ctx.obj({Type:'OBJR',Obj:a.ref,Pg:p.ref})
      })
      ctx.lookup(link).set(N('K'),ctx.obj([id,...objects]))
      item.d.set(N('K'),link)
    }
  }
  const nums=[],reverse=pages.map(()=>[])
  for(const [key,{i,id}] of marks)reverse[i][id]=owners.get(key)
  reverse.forEach((a,i)=>nums.push(i,ctx.register(ctx.obj(Array.from(a,r=>r||null)))))
  let next=pages.length
  for(const p of pages)for(const {ref,dict} of annotations(p)){
    check(name(get(dict,'Subtype'))==='Link'&&ann.has(ref)&&name(get(ctx.lookup(ann.get(ref)),'S'))==='Link','Link lacks a valid structure owner.')
    if(!name(get(dict,'Contents'))?.trim()){
      const dest=get(get(dict,'A'),'D')
      const target=pageIndex.get(dest?.get?.(0))
      const caption=[...owners].find(([k,v])=>v===ann.get(ref)&&marks.get(k)?.text)?.[0]
      const description=marks.get(caption)?.text||name(get(get(dict,'A'),'URI'))||(target!=null?'Go to page '+(target+1):'')
      check(description,'Missing link description.')
      dict.set(N('Contents'),str(description))
    }
    dict.set(N('StructParent'),ctx.obj(next))
    nums.push(next++,ann.get(ref))
  }
  root.set(N('ParentTree'),ctx.register(ctx.obj({Nums:nums})))
  root.set(N('ParentTreeNextKey'),ctx.obj(next))
  for(const k of ['RoleMap','ClassMap'])if(raw(t.root,k))root.set(N(k),raw(t.root,k))
  doc.catalog.set(N('StructTreeRoot'),rootRef)
  doc.catalog.set(N('MarkInfo'),ctx.obj({Marked:true}))
  if(!chapter&&headings.length){
    const outline=ctx.obj({Type:'Outlines'}),ref=ctx.register(outline)
    const entries=[{text:plan.title,i:0},...headings].map(({i,text})=>ctx.register(ctx.obj({Parent:ref,Title:str(text),Dest:[pages[i].ref,'Fit']})))
    entries.forEach((r,i)=>{
      if(i)ctx.lookup(r).set(N('Prev'),entries[i-1])
      if(i+1<entries.length)ctx.lookup(r).set(N('Next'),entries[i+1])
    })
    outline.set(N('First'),entries[0]);outline.set(N('Last'),entries.at(-1));outline.set(N('Count'),ctx.obj(entries.length))
    doc.catalog.set(N('Outlines'),ref)
  }
  for(const [,d] of ctx.enumerateIndirectObjects()){
    if(d instanceof PDFDict&&/^([A-Z]{6}\+)SymbolMT$/.test(name(get(d,'FontName'))||'')&&get(d,'CIDSet')&&get(d,'FontFile2')){
      // CIDSet is optional for PDF/UA-1. Do not retain stale subset information.
      drop(d,'CIDSet')
      notes.push('Omitted optional SymbolMT CIDSet. Embedded font program retained.')
    }
  }
  const title=options.customTitle||plan.title
  if(options.metadata)metadata(doc,title,title)
  const bytes=await save(doc)
  const result=await load(bytes),tree=inspectTree(result)
  check(tree.byMC.size===marks.size&&tree.ann.size===ann.size&&Object.values(tree.problems).every(v=>!v),'Rebuilt structure did not verify.')
  check(tree.nodes.filter(n=>n.role==='H1').length===1,'Check title heading in source.')
  verifyLevels(tree.nodes)
  if(chapter)check(!tree.nodes.some(n=>n.role==='L'&&n.parent?.role==='L'),'Unresolved nested list.')
  return {bytes,baseline,notes,links:ann.size,restored:absent.length,tags:tree.nodes.length,figures:figs.length}
}
