// Reconcile page-local marked content before any form or heading edits.
// Read the source ParentTree while it is still available. Never execute or
// re-encode text operators when changing an identifier.
import { PDFArray, PDFDict, PDFNumber } from 'pdf-lib'
import { N, get, raw, list, decode, bin, operators } from './streams.js'
import { inspectTree, value, drop } from './document.js'

const children = d => get(d,'K') instanceof PDFArray ? list(get(d,'K')) : list(raw(d,'K'))
const pageCode = p => list(get(p.node,'Contents')).map(k=>decode(p.doc.context.lookup(k))).join('\n')
const check = (ok,i,reason) => { if(!ok)throw Error('Page '+(i+1)+' — '+reason) }
const key = (i,id) => i+':'+id

// Return token offsets for an inline dictionary or a named property list.
// Only keys can name an MCID, never string literals or dictionary values.
export function marker(page,args,i){
  const token=args[1], props=token?.items
  if(props){
    let slot
    for(let j=0;j<props.length;j+=2){
      if(props[j].raw!=='/MCID')continue
      check(!slot && props[j+1],i,'Ambiguous MCID dictionary.')
      slot={id:Number(props[j+1].raw),start:props[j+1].start,end:props[j+1].end,remove:props[j].start}
    }
    return slot
  }
  if(!token?.raw.startsWith('/'))return
  const named=get(get(page.node.Resources(),'Properties'),token.raw.slice(1))
  if(!raw(named,'MCID'))return
  return {id:value(named,'MCID'),start:token.start,end:token.end,named}
}

function scan(page,i,code){
  const records=[], stack=[]
  for(const {op,args,start,end} of operators(code)){
    if(op==='BDC'||op==='BMC'){
      if(stack.at(-1)?.rec)stack.at(-1).rec.nested=true
      const slot=op==='BDC' && marker(page,args,i)
      const artifact=args[0]?.raw==='/Artifact'
      const frame={artifact:artifact||stack.at(-1)?.artifact}
      if(slot){
        check(Number.isInteger(slot.id)&&slot.id>=0&&slot.id<100000,i,'Invalid marked content number.')
        const rec={...slot,tag:args[0].raw,artifact,insideArtifact:frame.artifact,opening:start,openingEnd:end,plain:args[1]?.items?.length===2}
        frame.rec=rec
        records.push(rec)
      }
      stack.push(frame)
    }else if(op==='EMC'){
      check(stack.length,i,'Unbalanced marked content.')
      stack.pop()
    }else if(['Tj','TJ',"'",'"','Do','sh','S','s','f','f*','F','B','B*','b','b*'].includes(op)){
      const rec=stack.findLast(x=>x.rec)?.rec
      if(!rec)continue
      if(['Tj','TJ',"'",'"'].includes(op))rec.text=true
      else if(op==='Do'||op==='sh')rec.graphic=true
      else rec.path=true
    }
  }
  check(!stack.length,i,'Unclosed marked content.')
  return records
}

// Copy on write, including inherited and shared property dictionaries.
function rewrite(page,i,code,records){
  const ctx=page.doc.context
  let out='',pos=0,props,serial=0
  for(const rec of records){
    const {assigned,id,named}=rec
    if(assigned===id)continue
    let {start,end}=rec, replacement=String(assigned)
    if(rec.layout){
      start=rec.opening
      end=rec.openingEnd
      replacement='/Artifact << /Type /Layout >> BDC'
    }else if(named){
      if(!props){
        const resources=page.node.Resources().clone()
        props=get(resources,'Properties').clone()
        resources.set(N('Properties'),props)
        page.node.set(N('Resources'),resources)
      }
      const copy=named.clone()
      if(assigned==null)drop(copy,'MCID')
      else copy.set(N('MCID'),ctx.obj(assigned))
      let alias
      do{alias=N('Recovered'+serial++)}while(props.has(alias))
      props.set(alias,ctx.register(copy))
      replacement=String(alias)
    }else if(assigned==null){
      start=rec.remove
      replacement=''
    }
    check(start>=pos,i,'Overlapping marked content properties.')
    out+=code.slice(pos,start)+replacement
    pos=end
  }
  if(pos){
    const revised=out+code.slice(pos)
    // Fail closed if the program outside marked-content openings changed.
    function body(s){
      let at=0,result=''
      for(const {op,start,end} of operators(s)){
        if(op!=='BDC')continue
        result+=s.slice(at,start)
        at=end
      }
      return result+s.slice(at)
    }
    check(body(code)===body(revised),i,'Page operators changed during association repair.')
    page.node.set(N('Contents'),ctx.register(ctx.flateStream(bin(revised))))
  }
}

function inventory(tree,ctx){
  const claims=new Map(), owners=new Map()
  for(const n of tree.nodes){
    owners.set(n.ref,n)
    if(!n.ids.length)continue
    let j=0
    const items=children(n.d)
    for(const [index,item] of items.entries()){
      const v=ctx.lookup(item)
      if(!(v instanceof PDFNumber || (v instanceof PDFDict && raw(v,'MCID'))))continue
      if(v instanceof PDFDict && raw(v,'Stm') && get(v,'Stm')?.dict && get(get(v,'Stm').dict,'Subtype'))throw Error('A marked-content reference points inside a separate stream. Check it in Acrobat.')
      const k=n.ids[j++]
      if(!claims.has(k))claims.set(k,[])
      claims.get(k).push({n,index,item})
    }
    if(j!==n.ids.length)throw Error('A nested content reference needs manual inspection.')
  }
  return {claims,owners}
}

export function reconcile(doc,tree,r,options){
  if(tree.problems.missingAssociations)throw Error('A marked content reference has no resolvable page.')
  const ctx=doc.context,pages=doc.getPages()
  const {claims,owners}=inventory(tree,ctx)
  const edits=new Map(), additions=new Map(), changed=[], guesses=[]
  const docTag=tree.nodes.find(n=>!n.parent&&n.role==='Document')
  const holder=docTag?.d||tree.root, holderRef=docTag?.ref||ctx.getObjectRef(tree.root)
  const roots=children(holder), positions=new Map()
  for(const n of tree.nodes){
    if(!n.ids.length)continue
    let top=n
    while(top.parent&&top.parent!==docTag)top=top.parent
    if(!positions.has(top.ref))positions.set(top.ref,Number(n.ids[0].split(':')[0]))
  }
  const headings=tree.nodes.some(n=>/^H[1-6]?$/.test(n.role))
  const counters={reconnected:0,renumbered:0,staleMCIDs:0,artifactIDs:0}
  function edit(claim,items){
    if(!edits.has(claim.n.d))edits.set(claim.n.d,new Map())
    edits.get(claim.n.d).set(claim.index,items)
  }
  function insert(d,before,ref){
    if(!additions.has(d))additions.set(d,new Map())
    const map=additions.get(d)
    if(!map.has(before))map.set(before,[])
    map.get(before).push(ref)
  }
  for(const [i,page] of pages.entries()){
    const code=pageCode(page), records=scan(page,i,code)
    const titles=i===0?records.filter(rec=>rec.text && !rec.insideArtifact && ['/H1','/Title'].includes(rec.tag)):[]
    const hint=titles.length===1?titles[0]:null
    const occupied=new Set(records.map(rec=>rec.id))
    const previous=tree.reverse[i], byId=new Map(), unmatched=[]
    let next=0,modified=false
    const ref=id=>ctx.obj({Type:'MCR',Pg:page.ref,MCID:id})
    for(const rec of records){
      if(rec.artifact){
        counters.artifactIDs++
        modified=true
        continue
      }
      if(!byId.has(rec.id))byId.set(rec.id,[])
      const seq=byId.get(rec.id)
      if(seq.length){
        while(occupied.has(next)||claims.has(key(i,next)))next++
        check(next<100000,i,'Too many distinct content identifiers.')
        rec.assigned=next++
        occupied.add(rec.assigned)
        counters.renumbered++
        modified=true
      }else rec.assigned=rec.id
      seq.push(rec)
    }
    // A stale title pointer is recoverable when both the existing title
    // and its replacement first-page marker are unique.
    if(hint && !claims.has(key(i,hint.id)) && byId.get(hint.id)?.length===1){
      const titles=tree.nodes.filter(n=>['H1','Title'].includes(n.role)&&!n.kids.length&&
        n.ids.length===1&&n.ids[0].startsWith('0:')&&!occupied.has(Number(n.ids[0].split(':')[1])))
      if(titles.length===1 && !(previous instanceof PDFArray && owners.has(previous.get(hint.id)))){
        const title=titles[0], stale=claims.get(title.ids[0])
        if(stale?.length===1){
          edit(stale[0],[ref(hint.id)])
          claims.delete(title.ids[0])
          hint.owner=title
          counters.reconnected++
          counters.staleMCIDs++
          modified=true
        }
      }
    }
    for(const [id,seq] of byId){
      const k=key(i,id), group=claims.get(k)||[]
      const reverse=previous instanceof PDFArray ? owners.get(previous.get(id)) : null
      if(group.length){
        if(group.length>seq.length && reverse)group.sort((a,b)=>Number(b.n===reverse)-Number(a.n===reverse))
        for(const [j,claim] of group.entries()){
          if(j>=seq.length){edit(claim,[]);counters.staleMCIDs++;modified=true;continue}
          const rec=seq[j]
          rec.owner=claim.n
          rec.claim=claim
          if(j)edit(claim,[ref(rec.assigned)])
        }
        claims.delete(k)
      }else if(reverse && !['Table','TR','THead','TBody','TFoot','L','Form','Document'].includes(reverse.role)){
        seq[0].owner=reverse
        unmatched.push(seq[0])
        counters.reconnected++
        modified=true
      }
      for(const rec of seq){
        if(rec.owner)continue
        modified=true
        if(options.decorative && rec.plain && !rec.nested && rec.path && !rec.text && !rec.graphic && rec.tag!=='/Figure'){
          rec.layout=true
          rec.assigned=null
          r.artifacts++
          r.pathArtifacts=(r.pathArtifacts||0)+1
          continue
        }
        // No reliable semantic owner. Keep a separate, reviewable element,
        // without assigning an amount to a neighboring cell or another label.
        rec.fallback=true
        counters.reconnected++
      }
    }
    if(!options.titleKey && !headings && hint?.owner && hint.owner.ids.length===1 &&
       !hint.owner.kids.length && ['P','Div','Span','NonStruct'].includes(hint.owner.role) &&
       ['Document','Part','Sect','Div',undefined].includes(hint.owner.parent?.role)){
      hint.owner.d.set(N('S'),N('H1'))
      r.restoredTitle=true
      r.headingChanges++
      r.retypedTags++
      modified=true
    }
    if(!modified)continue
    changed.push(i+1)
    const following=new Map()
    let anchor=roots.find(k=>positions.get(k)>i)
    for(let j=records.length-1;j>=0;j--){
      const rec=records[j]
      if(rec.fallback){rec.before=anchor;continue}
      if(!rec.owner)continue
      let top=rec.owner
      while(top.parent && top.parent!==docTag)top=top.parent
      if(positions.has(top.ref))anchor=top.ref
      if(rec.claim)following.set(rec.owner,rec.claim.item)
      else rec.next=following.get(rec.owner)
    }
    for(const rec of unmatched)insert(rec.owner.d,rec.next,ref(rec.assigned))
    for(const rec of records){
      if(!rec.fallback)continue
      const title=!headings && rec===hint && !options.titleKey
      const d=ctx.obj({Type:'StructElem',S:title?'H1':rec.graphic&&!rec.text?'Figure':'P',P:holderRef,Pg:page.ref,K:rec.assigned})
      const added=ctx.register(d)
      if(title)r.restoredTitle=true
      insert(holder,title?roots[0]:rec.before,added)
      guesses.push(i+1)
    }
    rewrite(page,i,code,records)
  }
  for(const [k,entries] of claims){
    for(const e of entries)edit(e,[])
    counters.staleMCIDs+=entries.length
    changed.push(Number(k.split(':')[0])+1)
  }
  if(!changed.length)return tree
  for(const d of new Set([...additions.keys(),...edits.keys()])){
    const add=additions.get(d), replacements=edits.get(d)
    const result=[]
    for(const [j,item] of children(d).entries()){
      if(add?.has(item)){result.push(...add.get(item));add.delete(item)}
      result.push(...(replacements?.get(j)??[item]))
    }
    if(add)for(const remaining of add.values())result.push(...remaining)
    if(result.length)d.set(N('K'),ctx.obj(result))
    else drop(d,'K')
  }
  Object.assign(r,counters)
  r.recoveryPages=[...new Set(changed)].sort((a,b)=>a-b)
  r.manual.push('Check repaired content references on pages '+r.recoveryPages.join(', ')+'.')
  r.inferredOwners=guesses.length
  if(guesses.length)r.warnings.push(guesses.length+' sequences lacked a reliable owner. Check their reading order, headings, figures and table placement on pages '+[...new Set(guesses)].join(', ')+'.')
  if(counters.renumbered)r.warnings.push('Repeated content IDs were separated. Verify that each sequence has the correct meaning and placement.')
  return inspectTree(doc)
}

export function verifyAssociations(doc,tree){
  const seen=new Set()
  for(const [i,p] of doc.getPages().entries()){
    for(const rec of scan(p,i,pageCode(p))){
      const k=key(i,rec.id)
      check(!rec.artifact && !seen.has(k) && tree.byMC.has(k),i,'Saved marked content does not have a unique owner.')
      seen.add(k)
    }
  }
  if(seen.size!==tree.byMC.size)throw Error('The saved tree refers to missing marked content.')
}
