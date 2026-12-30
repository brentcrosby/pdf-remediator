import { PDFArray, PDFDict, PDFRef, PDFStream } from 'pdf-lib'
import { N, get, raw, list, decode } from './streams.js'
import { annotations, drop, inspectTree, name, sweep } from './document.js'
import { makeTree } from './structure.js'

const requireForm = (ok, reason) => { if (!ok) throw Error(reason) }
const kids = d => get(d,'K') instanceof PDFArray ? list(get(d,'K')) : list(raw(d,'K'))
const isWidget = d => name(get(d,'Subtype')) === 'Widget'
const signature = 'A signature or certification requires the unsigned source PDF.'
const action = 'An unsupported PDF action needs review. Only standard date, number and percentage field formatting is supported.'
// Recognize single literal Acrobat formatting calls as data. Never evaluate PDF code.
const format = /^AF(?:Date_(?:Format|Keystroke)Ex\("[mdy/ .-]{1,30}"\)|Number_(?:Format|Keystroke)\(\d,\s*\d,\s*\d,\s*\d,\s*"(?:\$|\\u0024)? *",\s*(?:true|false)\)|Percent_(?:Format|Keystroke)\(\d,\s*\d\));?$/

function validateActions(doc) {
  const ctx=doc.context, allowed=new Set(), dicts=new Set(), seen=new Set()
  const todo=[doc.catalog]
  while(todo.length){
    const x=ctx.lookup(todo.pop())
    if(!x || seen.has(x))continue
    seen.add(x)
    if(x instanceof PDFStream)todo.push(x.dict)
    if(x instanceof PDFArray)for(const v of x.asArray())todo.push(v)
    if(!(x instanceof PDFDict))continue
    dicts.add(x)
    for(const [,v] of x.entries())todo.push(v)
    requireForm(!raw(x,'ByteRange') && !['Sig','DocTimeStamp'].includes(name(get(x,'Type'))) &&
      name(get(x,'FT'))!=='Sig',signature)
    requireForm(!raw(x,'OpenAction') && !raw(x,'JavaScript'),action)
    if(isWidget(x))requireForm(!raw(x,'A'),action)
    if(name(get(x,'Subtype'))==='Link' && raw(x,'A')){
      const link=get(x,'A')
      requireForm(link instanceof PDFDict && !raw(link,'Next') && ['URI','GoTo'].includes(name(get(link,'S'))),action)
    }
    if(!raw(x,'AA'))continue
    const aa=get(x,'AA')
    requireForm((isWidget(x)||raw(x,'FT')) && aa instanceof PDFDict,action)
    for(const [k,v] of aa.entries()){
      const d=ctx.lookup(v)
      requireForm(d instanceof PDFDict && name(get(d,'S'))==='JavaScript' &&
        d.keys().every(key=>['JS','S','Type'].includes(name(key))),action)
      const js=get(d,'JS'), code=(js instanceof PDFStream?decode(js):name(js))?.trim()
      requireForm(code && code.length<160 && format.test(code) &&
        ((name(k)==='K' && code.includes('_Keystroke')) || (name(k)==='F' && code.includes('_Format'))),action)
      allowed.add(d)
    }
  }
  for(const d of dicts){
    const op=name(get(d,'S'))
    if(op==='JavaScript'||raw(d,'JS'))requireForm(allowed.has(d),action)
    requireForm(!['Launch','GoToE','GoToR','SubmitForm','ImportData','ResetForm','Rendition','Sound','Movie','Hide','SetOCGState','Named','GoTo3DView','Thread','Trans'].includes(op),action)
  }
}

export function checkFields(doc,requireTree=true){
  const acro=get(doc.catalog,'AcroForm'),fields=list(get(acro,'Fields'))
  requireForm(!get(acro,'SigFlags')?.asNumber?.(),signature)
  validateActions(doc)
  requireForm(!requireTree || get(doc.catalog,'StructTreeRoot'),'Interactive forms need an existing tag tree. Auto-tag an unsigned copy in Acrobat first.')
  const widgets=new Map(), snapshot=[String(acro),fields.map(String)], indexed=new Map(), visited=new Set()
  function visit(ref,ft,label,depth){
    const d=doc.context.lookup(ref)
    requireForm(ref instanceof PDFRef && d instanceof PDFDict && !visited.has(ref) && depth<64,
      'Broken or circular interactive field hierarchy. Repair the field index in Acrobat.')
    visited.add(ref)
    ft=name(get(d,'FT'))||ft
    label=name(get(d,'TU'))?.trim()||label
    requireForm(!raw(d,'A'),action)
    const children=list(get(d,'Kids'))
    if(children.length){
      snapshot.push([String(ref),String(d)])
      children.forEach(k=>visit(k,ft,label,depth+1))
    }else if(isWidget(d))indexed.set(ref,{ft,label})
  }
  fields.forEach(k=>visit(k,null,null,0))
  let missing=0
  for(const page of doc.getPages())for(const {ref,dict} of annotations(page)){
    if(!isWidget(dict))continue
    const field=indexed.get(ref)
    requireForm(field && !widgets.has(ref) && ['Btn','Tx','Ch'].includes(field.ft),
      'A page widget is duplicated, unsupported or missing from the interactive field index.')
    if(!field.label)missing++
    widgets.set(ref,page.ref)
    snapshot.push([String(page.ref),String(ref),dict.entries().filter(([k])=>name(k)!=='StructParent')
      .map(([k,v])=>[String(k),String(v),name(k)==='P'?'':String(doc.context.lookup(v))])])
  }
  return {widgets,missing,unplaced:indexed.size-widgets.size,snapshot:JSON.stringify(snapshot)}
}

function repairLists(ctx,tree){
  const byRef=new Map(tree.nodes.map(n=>[n.ref,n]))
  const element=(S,P)=>ctx.register(ctx.obj({Type:'StructElem',S,P}))
  const set=(d,items)=>d.set(N('K'),ctx.obj(items))
  function body(ref){
    const li=ctx.lookup(ref), items=kids(li)
    const bodies=items.filter(k=>byRef.get(k)?.role==='LBody')
    const labels=items.filter(k=>byRef.get(k)?.role==='Lbl')
    requireForm(bodies.length<=1 && labels.length<=1 && (!labels.length || items[0]===labels[0]),
      'A complex list in this form needs manual reading-order review.')
    const result=bodies[0]||element('LBody',ref)
    if(!bodies.length)byRef.set(result,{role:'LBody',d:ctx.lookup(result)})
    const content=items.filter(k=>!labels.includes(k)).flatMap(k=>k===result?kids(ctx.lookup(k)):[k])
    for(const k of content)byRef.get(k)?.d.set(N('P'),result)
    set(ctx.lookup(result),content)
    set(li,[...labels,result])
    return result
  }
  for(const n of tree.nodes)if(n.role==='LI')body(n.ref)
  for(const n of tree.nodes){
    if(n.role!=='L' || n.parent?.role!=='L')continue
    const siblings=kids(n.parent.d), i=siblings.indexOf(n.ref)
    let li=siblings[i-1]
    if(byRef.get(li)?.role==='LI')siblings.splice(i,1)
    else{
      li=element('LI',n.parent.ref)
      siblings[i]=li
    }
    set(n.parent.d,siblings)
    const target=body(li), d=ctx.lookup(target)
    set(d,[...kids(d),n.ref])
    n.d.set(N('P'),target)
  }
}

export function repairForms(doc,tree,fields,r,o){
  const ctx=doc.context, seen=new Set(), changes=new Map()
  requireForm(!tree.problems.duplicateReferences,'Duplicate structure references in the form need review.')
  r.widgets=0
  r.staleControls=0
  r.splitControls=0
  if(fields.missing)r.warnings.push(fields.missing+' controls lack tooltips. Add meaningful descriptions in Acrobat before distribution.')
  if(fields.unplaced)r.warnings.push(fields.unplaced+' indexed widgets are absent from page annotations. Check the field list in Acrobat.')
  r.newForms=0
  function attach(ref,parent){
    const page=fields.widgets.get(ref)
    seen.add(ref)
    r.newForms++
    return ctx.register(ctx.obj({Type:'StructElem',S:'Form',P:parent,Pg:page,K:{Type:'OBJR',Obj:ref,Pg:page}}))
  }
  for(const n of tree.nodes){
    const items=kids(n.d)
    const targets=items.map(k=>{
      const obj=ctx.lookup(k)
      if(!(obj instanceof PDFDict) || name(get(obj,'Type'))!=='OBJR')return null
      const target=get(obj,'Obj')
      return target instanceof PDFDict && isWidget(target)?raw(obj,'Obj'):null
    })
    const simple=n.role==='Form' && targets.every(Boolean) && n.parent
    if(n.role!=='Form' && !targets.some(Boolean))continue
    const refs=[]
    for(const [i,k] of items.entries()){
      const ref=targets[i]
      if(!ref){refs.push(k);continue}
      const page=fields.widgets.get(ref)
      if(!page || seen.has(ref)){r.staleControls++;continue}
      if(!simple){refs.push(attach(ref,n.ref));continue}
      seen.add(ref)
      const d=refs.length?ctx.obj({Type:'StructElem',S:'Form',P:n.parent.ref}):n.d
      ctx.lookup(k).set(N('Pg'),page)
      d.set(N('Pg'),page)
      d.set(N('K'),k)
      if(refs.length)r.splitControls++
      refs.push(d===n.d?n.ref:ctx.register(d))
    }
    if(simple && (refs.length || (!raw(n.d,'ActualText')&&!raw(n.d,'Alt'))))changes.set(n.ref,refs)
    else{
      if(n.role==='Form'){n.d.set(N('S'),N('Div'));r.retypedTags++}
      n.d.set(N('K'),ctx.obj(refs))
    }
  }
  for(const n of tree.nodes){
    const items=kids(n.d)
    if(items.some(k=>changes.has(k)))n.d.set(N('K'),ctx.obj(items.flatMap(k=>changes.get(k)??[k])))
  }
  // Keep existing positions. Place unowned widgets before later page content
  // using the original page annotation order.
  const container=tree.nodes.find(n=>!n.parent && n.role==='Document')
  const parent=container?.ref||ctx.getObjectRef(tree.root)
  const holder=container?.d||tree.root
  let recovered=0
  for(const page of doc.getPages()){
    const missing=annotations(page).filter(({ref})=>fields.widgets.has(ref)&&!seen.has(ref))
    if(!missing.length)continue
    const pageIndex=doc.getPages().indexOf(page)
    const items=kids(holder)
    const positions=new Map()
    for(const n of tree.nodes){
      if(!n.ids.length)continue
      let top=n
      while(top.parent && top.parent!==container)top=top.parent
      if(!positions.has(top.ref))positions.set(top.ref,Number(n.ids[0].split(':')[0]))
    }
    const next=items.findIndex(k=>positions.get(k)>pageIndex)
    items.splice(next<0?items.length:next,0,...missing.map(({ref})=>attach(ref,parent)))
    holder.set(N('K'),ctx.obj(items))
    recovered+=missing.length
  }
  if(recovered)r.warnings.push(recovered+' widgets had no tag. Verify their placement and keyboard order in the repaired document.')
  const normalized=inspectTree(doc)
  repairLists(ctx,normalized)
  if(o.tables)contactLayout(ctx,normalized,r)
  if(o.links)associateLinks(doc,normalized)
  const wrapped=inspectTree(doc)
  r.wrappedForms=0
  for(const n of wrapped.nodes){
    if(n.role!=='Form'||n.parent&&!['Document','Part','Sect','Div'].includes(n.parent.role))continue
    const holder=n.parent?.d||wrapped.root,parent=n.parent?.ref||ctx.getObjectRef(wrapped.root)
    const slots=kids(holder)
    if(!n.ref||!slots.includes(n.ref))continue
    const ref=ctx.register(ctx.obj({Type:'StructElem',S:'P',P:parent,K:[n.ref]}))
    n.d.set(N('P'),ref)
    holder.set(N('K'),ctx.obj(slots.map(k=>k===n.ref?ref:k)))
    r.wrappedForms++
  }
  const updated=inspectTree(doc)
  if(get(tree.root,'IDTree') && tree.nodes.some(n=>changes.get(n.ref)?.length===0 && raw(n.d,'ID'))){
    const ids=updated.nodes.filter(n=>raw(n.d,'ID')).map(n=>[name(get(n.d,'ID')),n.ref])
    requireForm(ids.every(([id])=>id && /^[\x20-\x27\x2a-\x5b\x5d-\x7e]+$/.test(id)) &&
      new Set(ids.map(([id])=>id)).size===ids.length,'Custom form tag identifiers need review.')
    if(ids.length)tree.root.set(N('IDTree'),makeTree(ctx,ids,true))
    else drop(tree.root,'IDTree')
  }
  // The general writer recreates the reverse index from the live forward tree.
  drop(tree.root,'ParentTree')
  sweep(ctx)
  cleanFontHints(ctx)
  r.manual.push('Check tooltips, keyboard order, list nesting and field formatting in Acrobat. Field scripts were preserved without running them.')
  return updated
}

export function cleanFontHints(ctx){
  for(const [,d] of ctx.enumerateIndirectObjects()){
    if(d instanceof PDFDict && name(get(d,'Type'))==='FontDescriptor' &&
      /^[A-Z]{6}\+/.test(name(get(d,'FontName'))) && (get(d,'FontFile2')||get(d,'FontFile3')))drop(d,'CIDSet')
  }
}

// This particular group is a series of independently labelled inputs on
// ruled lines. There is no shared data axis or visible header row.
function contactLayout(ctx,tree,r){
  function descendants(n){return [n,...n.kids.flatMap(descendants)]}
  for(const table of tree.nodes.filter(n=>n.role==='Table')){
    const nodes=descendants(table)
    const labels=nodes.filter(n=>n.role==='Form').map(n=>name(get(get(ctx.lookup(kids(n.d)[0]),'Obj'),'TU'))?.trim())
    if(labels.length!==15 || labels[0]!=='County:' || labels[1]!=='City:' || labels[2]!=='Street(s):' ||
       labels[3]!=='Encroaching?' || labels[4]!=='Funding Source(s):' || labels[11]!=='LPA Phone Number' ||
       labels[14]!=='Contract Award Amount:' || nodes.flatMap(n=>n.ids).length!==1 ||
       nodes.some(n=>n!==table && !['TR','TD','TH','Form','P','Span'].includes(n.role)))continue
    for(const n of nodes.filter(n=>['Table','TR','TH','TD'].includes(n.role))){
      n.d.set(N('S'),N('Div'))
      const kept=list(get(n.d,'A')).filter(k=>name(get(ctx.lookup(k),'O'))!=='Table')
      if(kept.length)n.d.set(N('A'),ctx.obj(kept))
      else drop(n.d,'A')
      r.retypedTags++
    }
    r.manual.push('Check the reading order of the location and contact fields. Their layout grid was converted to groups.')
  }
}

// Multiple overlapping annotations may point to the same printed URL. Keep
// every destination and keyboard target, sharing the single visible text run.
function associateLinks(doc,tree){
  const ctx=doc.context
  for(const p of doc.getPages()){
    const links=annotations(p).filter(({dict})=>name(get(dict,'Subtype'))==='Link').map(({ref,dict})=>({
      ref,owner:tree.ann.get(String(ref)),uri:name(get(get(dict,'A'),'URI')),
      rect:list(get(dict,'Rect')).map(k=>ctx.lookup(k)?.asNumber?.())
    }))
    for(const {ref,owner,uri,rect} of links){
      if(!uri || rect.length!==4 || !owner?.parent || owner.role!=='Link' || owner.ids.length ||
        kids(owner.d).length!==1 || raw(owner.d,'ID') || raw(owner.d,'ActualText') ||
        !/^web link\.?\x00?$/i.test(name(get(owner.d,'Alt'))||''))continue
      const matches=links.filter(l=>l.uri===uri && l.owner?.role==='Link' && l.owner.ids.length &&
        rect.every((x,i)=>Math.abs(l.rect[i]-x)<3))
      if(matches.length!==1)continue
      const target=matches[0].owner.d
      const obj=kids(owner.d)[0]
      if(raw(ctx.lookup(obj),'Obj')!==ref)continue
      target.set(N('K'),ctx.obj([...kids(target),obj]))
      if(/^web link\.?\x00?$/i.test(name(get(target,'Alt'))||''))drop(target,'Alt')
      const parent=owner.parent, rest=kids(parent.d).filter(x=>x!==owner.ref)
      parent.d.set(N('K'),ctx.obj(rest))
      if(!rest.length && parent.role==='P' && parent.parent && !['ID','ActualText','Alt'].some(k=>raw(parent.d,k)))
        parent.parent.d.set(N('K'),ctx.obj(kids(parent.parent.d).filter(x=>x!==parent.ref)))
    }
  }
}
