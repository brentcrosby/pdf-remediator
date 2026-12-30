import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PDFDocument, PDFString, StandardFonts} from 'pdf-lib'
import {inspect,processPDF} from '../src/core.js'
import {annotations,load,inspectTree,name,save,drop} from '../src/document.js'
import {N,get,readPage,bin,decode,list} from '../src/streams.js'
import {oldSummary} from '../src/structure.js'

async function sample({plain=false,ambiguous=false,link=true}={}){
  const d=await PDFDocument.create()
  const regular=await d.embedFont(StandardFonts.Helvetica)
  const bold=await d.embedFont(StandardFonts.HelveticaBold)
  for(let i=1;i<=2;i++){
    const p=d.addPage([612,792])
    const put=(text,x,y,size=11,font=regular)=>p.drawText(text,{x,y,size,font})
    put('Example bulletin',55,765)
    if(i===1)put('Community budget',55,705,plain?11:22,plain?regular:bold)
    put('Milestones',55,655,plain?11:16,plain?regular:bold)
    put('1. Meet with residents',55,615)
    put('2. Approve spending',55,595)
    put('More information',55,560)
    if(link){
      const ref=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',P:p.ref,
        Rect:[54,558,149,575],A:{S:'URI',URI:PDFString.of('https://example.org')}}))
      p.node.set(N('Annots'),d.context.obj([ref]))
    }
    for(const [j,row] of [['Name','Month','Cost'],['North','June','$300'],['South','','-$20']].entries())
      row.forEach((s,k)=>{ if(s)put(s,[55,220,370][k],500-j*20,11,j||ambiguous?regular:bold) })
    put('Page '+i,250,25)
  }
  return d.save()
}
const run=(bytes,opts={})=>processPDF(bytes,{mode:'general',...opts})
test('general builds a single H1, lists, regular tables, linked annotations and pagination',async()=>{
  const input=await sample()
  const info=await inspect(input)
  assert.equal(info.format,'unknown')
  assert.equal(info.general.suggested,'0:1')
  const {bytes,report:r}=await run(input)
  assert.equal(r.h1,1)
  assert.equal(r.tables,2)
  assert.equal(r.scopes,6)
  assert.equal(r.links,2)
  assert.equal(r.emptyCells,2)
  assert.equal(r.artifacts,3)
  assert.equal(r.pdfUa1.identified,false)
  assert.ok(r.sha256)
  const d=await load(bytes),first=await load(input),tree=inspectTree(d)
  assert.equal(d.getTitle(),'Community budget')
  assert.equal(tree.nodes.filter(n=>n.role==='LI').length,4)
  assert.ok(tree.nodes.filter(n=>n.role==='Table').every(n=>oldSummary(d.context,n.d).includes('Month')))
  assert.equal(tree.nodes.filter(n=>n.role==='TD'&&!n.ids.length).length,2)
  for(const [i,p] of d.getPages().entries()){
    const runs=p=>readPage(p,i).runs.map(t=>[t.text,t.x,t.y])
    assert.deepEqual(runs(p),runs(first.getPage(i)))
    const [{dict,ref}]=annotations(p)
    assert.equal(name(get(get(dict,'A'),'URI')),'https://example.org')
    assert.equal(tree.ann.get(String(ref)).role,'Link')
  }
})
test('general preserves tagged content, repairs skipped headings, parent tree and missing scope',async()=>{
  const {bytes}=await run(await sample({link:false}),{numbers:false,running:false})
  const d=await load(bytes),tree=inspectTree(d)
  tree.nodes.find(n=>n.role==='H2').d.set(N('S'),N('H4'))
  const header=tree.nodes.find(n=>n.role==='TH')
  drop(header.d,'A')
  drop(tree.root,'ParentTree')
  const output=await run(await save(d))
  const after=inspectTree(await load(output.bytes))
  assert.ok(Object.values(after.problems).every(x=>x===0))
  assert.deepEqual(after.nodes.map(n=>n.role).filter(k=>/^H/.test(k)),['H1','H2','H2'])
  assert.equal(output.report.artifacts,3)
  assert.equal(output.report.scopes,1)
  assert.equal(output.report.retainedMCIDs,tree.byMC.size-3)
})
test('plain titles are inferred without blocking processing, while ambiguous grids and scans still stop',async()=>{
  const plain=await sample({plain:true})
  const result=await run(plain,{titleKey:''})
  assert.equal(result.report.h1,1)
  assert.match(result.report.headingReview,/Community budget/)
  assert.equal((await load(result.bytes)).getTitle(),'Community budget')
  const override=await run(plain,{titleKey:'0:2'})
  assert.equal((await load(override.bytes)).getTitle(),'Milestones')
  assert.equal(override.report.headingReview,undefined)
  assert.equal((await run(plain,{titleKey:'0:1'})).report.h1,1)
  await assert.rejects(run(await sample({ambiguous:true})),/ambiguous columns/)
  const blank=await PDFDocument.create()
  blank.addPage()
  await assert.rejects(run(await blank.save()),/OCR/)
})

test('general associates a link added after tagging with a unique text span',async()=>{
  const {bytes}=await run(await sample({link:false}))
  const d=await load(bytes),p=d.getPage(0)
  const ref=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',
    Rect:[54,558,149,575],A:{S:'URI',URI:PDFString.of('https://example.org')}}))
  p.node.set(N('Annots'),d.context.obj([ref]))
  const {bytes:fixed,report}=await run(await save(d))
  const result=await load(fixed)
  assert.equal(report.links,1)
  assert.equal(inspectTree(result).ann.get(String(ref)).role,'Link')
  assert.equal(name(get(annotations(result.getPage(0))[0].dict,'Contents')),'More information')
})


test('table-only pages export tagged drafts with no invented H1, including on a second pass',async()=>{
  const d=await PDFDocument.create()
  const p=d.addPage()
  const bold=await d.embedFont(StandardFonts.HelveticaBold)
  const body=await d.embedFont(StandardFonts.Helvetica)
  for(const [j,row] of [['Region','Value'],['North','$30'],['East','-$40']].entries())
    row.forEach((text,i)=>p.drawText(text,{x:55+i*200,y:681-j*20,size:12,font:j?body:bold}))
  let input=await d.save()
  for(const pass of [1,2]){
    const info=await inspect(input)
    assert.equal(info.general.problem,undefined)
    assert.deepEqual(info.general.choices,[])
    const {bytes,report}=await run(input,{customTitle:'Example budget',titleKey:''})
    assert.equal(report.h1,0)
    assert.equal(report.draft,true)
    assert.equal(report.tables,1)
    assert.equal(report.preflight.checks.find(c=>c.id==='single-h1').status,'issue')
    assert.equal(report.pdfUa1.identified,false)
    const result=await load(bytes)
    assert.equal(result.getTitle(),'Example budget')
    assert.deepEqual(readPage(result.getPage(0),0).runs.map(t=>t.text),
      ['Region','Value','North','$30','East','-$40'])
    input=bytes
  }
})

test('a long paragraph is kept intact without inventing an H1, even for a long document',async()=>{
  const doc=await PDFDocument.create()
  for(let i=0;i<21;i++)doc.addPage().drawText('This page contains body text but has no visible title.',{size:10,x:55,y:700})
  const {bytes,report}=await run(await doc.save())
  assert.equal(report.h1,0)
  assert.equal(report.draft,true)
  assert.equal((await load(bytes)).getPageCount(),21)
  const selected=await run(bytes,{titleKey:(await inspect(bytes)).general.choices[0].key})
  assert.equal(selected.report.h1,1)
  assert.equal(selected.report.draft,undefined)
})

test('tagged plain text with a standalone span and no title is eligible for repair',async()=>{
  const raw=await run(await sample({plain:true}))
  const doc=await load(raw.bytes)
  drop(doc.getInfoDict(),'Title')
  const tree=inspectTree(doc)
  for(const n of tree.nodes.filter(n=>/^H[1-6]$/.test(n.role)||n.role==='P'))
    n.d.set(N('S'),N('Span'))
  const input=await save(doc)
  const info=await inspect(input)
  assert.ok(info.general.choices.some(c=>c.label.includes('Community budget')))
  const result=await run(input)
  assert.equal(result.report.h1,1)
  assert.match(result.report.headingReview,/Community budget/)
})

async function fillable(change){
  const d=await load((await run(await sample({link:false}))).bytes)
  const p=d.getPage(0),ctx=d.context,tree=inspectTree(d)
  const li=tree.nodes.find(n=>n.role==='LI')
  const fields=['Amount','Cost'].map((label,i)=>{
    const dict=ctx.obj({Type:'Annot',Subtype:'Widget',P:p.ref,FT:'Tx',Rect:[50,100+i*25,150,120+i*25],
      T:PDFString.of(label),TU:PDFString.of(label),V:PDFString.of('17.56'),
      AA:{F:{S:'JavaScript',JS:PDFString.of('AFNumber_Format(2, 0, 0, 0, "", true);')}}})
    if(!i)change?.(dict,ctx)
    return ctx.register(dict)
  })
  p.node.set(N('Annots'),ctx.obj(fields))
  d.catalog.set(N('AcroForm'),ctx.obj({Fields:fields}))
  const ref=ctx.register(ctx.obj({Type:'StructElem',S:'Form',P:li.ref,
    K:fields.map(Obj=>({Type:'OBJR',Obj,Pg:p.ref}))}))
  li.d.set(N('K'),ctx.obj([...li.kids.map(n=>n.ref),ref]))
  return save(d)
}

test('tagged forms preserve values, split controls and place widgets in the list body',async()=>{
  const input=await fillable()
  const result=await run(input), d=await load(result.bytes), tree=inspectTree(d)
  assert.equal(result.report.widgets,2)
  assert.equal(result.report.splitControls,1)
  assert.equal(result.report.h1,1)
  assert.ok(Object.values(tree.problems).every(x=>!x))
  const controls=annotations(d.getPage(0))
  assert.equal(controls.length,2)
  for(const {ref,dict} of controls){
    const owner=tree.ann.get(String(ref))
    assert.equal(owner.role,'Form')
    assert.equal(owner.parent.role,'LBody')
    assert.equal(name(get(dict,'V')),'17.56')
    assert.equal(name(get(get(get(dict,'AA'),'F'),'JS')),'AFNumber_Format(2, 0, 0, 0, "", true);')
  }
  assert.equal((await run(result.bytes)).report.splitControls,0)
  await assert.rejects(processPDF(input,{mode:'strip'}),/interactive form/)
})

test('unsupported actions and signature markers still stop export',async()=>{
  for(const change of [
    d=>get(get(d,'AA'),'F').set(N('JS'),PDFString.of('AFNumber_Format(2, 0, 0, 0, "", true); extra();')),
    (d,c)=>get(get(d,'AA'),'F').set(N('Next'),c.obj({S:'Launch'})),
    (d,c)=>d.set(N('A'),c.obj({S:'JavaScript',JS:PDFString.of('extra();')}))
  ])await assert.rejects(run(await fillable(change)),/unsupported PDF action/)
  await assert.rejects(run(await fillable(d=>d.set(N('FT'),N('Sig')))),/signature/)
  assert.ok((await run(await fillable(d=>drop(d,'TU')))).report.warnings.some(s=>s.includes('tooltip')))
})

test('recovers missing widget tags and preserves hierarchical fields with inherited labels',async()=>{
  const doc=await load(await fillable()),ctx=doc.context,tree=inspectTree(doc)
  const grouped=tree.nodes.find(n=>n.role==='Form')
  grouped.d.set(N('S'),N('Span'))
  const items=get(grouped.d,'K')
  items.remove(1)
  const acro=get(doc.catalog,'AcroForm'), fields=get(acro,'Fields')
  const widget=fields.lookup(0)
  const parent=ctx.register(ctx.obj({T:get(widget,'T'),TU:get(widget,'TU'),FT:'Tx',Kids:[fields.get(0)]}))
  drop(widget,'FT','TU','T')
  widget.set(N('Parent'),parent)
  fields.set(0,parent)
  const result=await run(await save(doc))
  const output=await load(result.bytes), after=inspectTree(output)
  assert.equal(result.report.newForms,2)
  assert.equal(result.report.widgets,2)
  assert.ok(Object.values(after.problems).every(v=>!v))
  for(const {ref} of annotations(output.getPage(0)))assert.equal(after.ann.get(String(ref)).role,'Form')
})

test('repairs a missing interior blank and artifacts an exposed path without changing text',async()=>{
  const doc=await load((await run(await sample({link:false}))).bytes),ctx=doc.context
  const tree=inspectTree(doc), row=tree.nodes.find(n=>n.role==='Table').kids[2]
  get(row.d,'K').remove(1)
  const p=doc.getPage(0)
  p.node.addContentStream(ctx.register(ctx.flateStream('q 10 10 m 200 10 l S Q')))
  const result=await run(await save(doc))
  const output=await load(result.bytes),after=inspectTree(output)
  const cells=after.nodes.find(n=>n.role==='Table').kids[2].kids
  assert.equal(cells.length,3)
  assert.deepEqual(cells.map(c=>c.ids.length),[1,0,1])
  assert.equal(result.report.emptyCells,1)
  assert.equal(result.report.pathArtifacts,1)
  assert.ok(readPage(output.getPage(0),0).paint.every(t=>t.artifact))
  assert.equal((await run(result.bytes)).report.pathArtifacts,undefined)
})

test('multiple widgets sharing one inherited field remain distinct, even without original widget tags',async()=>{
  const doc=await load(await fillable()),ctx=doc.context,tree=inspectTree(doc)
  const form=tree.nodes.find(n=>n.role==='Form')
  drop(form.d,'K')
  const acro=get(doc.catalog,'AcroForm'), fields=get(acro,'Fields')
  const parent=ctx.register(ctx.obj({FT:'Tx',T:PDFString.of('Total'),TU:PDFString.of('Total amount'),
    V:PDFString.of('17.56'),Kids:fields,AA:get(fields.lookup(0),'AA')}))
  for(let i=0;i<2;i++){
    const widget=fields.lookup(i)
    drop(widget,'FT','T','V','TU','AA')
    widget.set(N('Parent'),parent)
  }
  acro.set(N('Fields'),ctx.obj([parent]))
  const result=await run(await save(doc))
  const output=await load(result.bytes),after=inspectTree(output)
  assert.equal(result.report.widgets,2)
  assert.equal(result.report.newForms,2)
  const controls=annotations(output.getPage(0))
  assert.equal(new Set(controls.map(w=>after.ann.get(String(w.ref)).ref)).size,2)
  for(const {dict} of controls)assert.equal(name(get(get(dict,'Parent'),'V')),'17.56')
  assert.ok(Object.values(after.problems).every(v=>!v))
})

const streamText=p=>list(get(p.node,'Contents')).map(k=>decode(p.doc.context.lookup(k))).join('\n')
function content(p,code){
  const ctx=p.doc.context
  p.node.set(N('Contents'),ctx.register(ctx.flateStream(bin(code))))
}

test('orphaned page text uses the original reverse entry, even for an unlinked table cell',async()=>{
  const doc=await load(await fillable()), before=inspectTree(doc)
  const cell=before.nodes.find(n=>n.role==='TD'&&n.ids.length)
  const key=cell.ids[0]
  const code=streamText(doc.getPage(0))
  drop(cell.d,'K')
  const {bytes,report}=await run(await save(doc))
  const saved=await load(bytes),after=inspectTree(saved)
  assert.equal(report.reconnected,1)
  assert.equal(report.widgets,2)
  assert.equal(String(after.byMC.get(key).ref),String(cell.ref))
  assert.equal(streamText(saved.getPage(0)),code)
  assert.ok(Object.values(after.problems).every(v=>!v))
})

test('duplicate identifiers and stale claims on a fillable page preserve visible text and unique references',async()=>{
  const doc=await load(await fillable()), first=doc.getPage(0)
  const before=inspectTree(doc)
  const id=before.nodes.find(n=>n.role==='TD'&&n.ids.length).ids[0].split(':')[1]
  const page=streamText(first)
  const altered=page.replace(new RegExp('/MCID\\s*'+id+'\\b'),'/MCID 912')
  assert.notEqual(page,altered)
  content(first,altered+'\n/Span << /MCID 912 /ActualText (Alternate) >> BDC q Q EMC\n')
  const {bytes,report}=await run(await save(doc))
  const saved=await load(bytes),tree=inspectTree(saved)
  assert.equal(report.widgets,2)
  assert.equal(report.renumbered,1)
  assert.equal(report.staleMCIDs,1)
  assert.equal(report.reconnected,2)
  assert.deepEqual(report.recoveryPages,[1])
  assert.equal(tree.byMC.size,before.byMC.size+1)
  const src=streamText(saved.getPage(0))
  assert.equal(src.replace(/\/MCID\s*\d+/g,'ID'),streamText(first).replace(/\/MCID\s*\d+/g,'ID'))
  assert.ok(Object.values(tree.problems).every(v=>!v))
  const again=await run(bytes)
  assert.equal(again.report.recoveryPages,undefined)
})

test('copy-on-write named properties, path artifacts and explicit artifacts keep their semantics',async()=>{
  const doc=await load(await fillable()), p=doc.getPage(0),ctx=doc.context
  const properties=ctx.obj({Repeated:{MCID:701,Lang:PDFString.of('en-GB')}})
  p.node.Resources().set(N('Properties'),properties)
  content(p,streamText(p)+'\n/Span /Repeated BDC q Q EMC /Span /Repeated BDC q Q EMC\n'+
    '/Artifact << /MCID 703 /Type /Layout >> BDC 10 5 m 10 20 l S EMC\n'+
    '/Path << /MCID 704 >> BDC 1 2 m 10 10 l S EMC\n')
  const {bytes,report}=await run(await save(doc))
  const saved=await load(bytes),page=saved.getPage(0),tree=inspectTree(saved)
  assert.equal(report.renumbered,1)
  assert.equal(report.artifactIDs,1)
  assert.equal(report.pathArtifacts,1)
  assert.equal(tree.byMC.has('0:703'),false)
  assert.equal(tree.byMC.has('0:704'),false)
  const props=get(page.node.Resources(),'Properties')
  for(const k of ['Repeated','Recovered0'])assert.equal(name(get(get(props,k),'Lang')),'en-GB')
  assert.notEqual(String(get(get(props,'Repeated'),'MCID')),String(get(get(props,'Recovered0'),'MCID')))
})

test('an explicit first-page H1 marker restores a lost title role without inventing text',async()=>{
  const doc=await load(await fillable())
  for(const n of inspectTree(doc).nodes)if(/^H/.test(n.role))n.d.set(N('S'),N('Div'))
  const p=doc.getPage(0), title=inspectTree(doc).nodes.find(n=>n.role==='Div'&&n.ids[0]?.startsWith('0:'))
  const id=title.ids[0].split(':')[1]
  const code=streamText(p).replace(new RegExp('/\\w+(?=\\s*<<\\s*/MCID\\s*'+id+'\\b)'),'/H1')
  content(p,'/TouchUp_TextEdit MP\n'+code)
  content(doc.getPage(1),"/TouchUp_TextEdit MP\n"+streamText(doc.getPage(1)))
  const {bytes,report}=await run(await save(doc))
  assert.equal(report.h1,1)
  assert.equal(report.restoredTitle,true)
  assert.equal(inspectTree(await load(bytes)).byMC.get('0:'+id).role,'H1')
})

test('the unique page title survives a stale pointer and a changed stream identifier',async()=>{
  const doc=await load(await fillable()), p=doc.getPage(0)
  const h=inspectTree(doc).nodes.find(n=>n.role==='H1')
  const id=h.ids[0].split(':')[1]
  content(p,streamText(p).replace(new RegExp('/\\w+\\s*<<\\s*/MCID\\s*'+id+'\\b'),'/H1 << /MCID 999'))
  const {bytes,report}=await run(await save(doc))
  const tree=inspectTree(await load(bytes))
  assert.equal(report.h1,1)
  assert.equal(tree.byMC.get('0:999').role,'H1')
  assert.equal(String(tree.byMC.get('0:999').ref),String(h.ref))
})

test('strip and retag builds from a verified baseline and ignores stale structure and content IDs',async()=>{
  const doc=await load(await fillable()), tree=inspectTree(doc), p=doc.getPage(0)
  // Deliberately break the old heading order and repeat every identifier.
  for(const n of tree.nodes.filter(n=>n.role==='H1'))n.d.set(N('S'),N('H6'))
  content(p,'/TouchUp_TextEdit MP\n'+streamText(p).replace(/\/MCID\s*\d+/g,'/MCID 4'))
  const input=await save(doc)
  const info=await inspect(input)
  const key=info.general.fresh.choices.find(c=>c.label==='Community budget').key
  const result=await processPDF(input,{mode:'retag',titleKey:key})
  const base=await load(result.baseline), clean=inspectTree(base)
  assert.ok(!clean.root)
  for(const [i,page] of base.getPages().entries()){
    assert.equal(readPage(page,i,true).markedCount,0)
    assert.equal(get(page.node,'StructParents'),undefined)
    assert.ok(annotations(page).every(w=>!get(w.dict,'StructParent')))
  }
  const output=await load(result.bytes),after=inspectTree(output)
  assert.ok(result.report.baselineVerified)
  assert.equal(result.report.reusedTags,0)
  assert.equal(result.report.retainedMCIDs,0)
  assert.equal(result.report.widgets,2)
  assert.equal(result.report.h1,1)
  assert.equal(after.nodes.filter(n=>n.role==='Form').length,2)
  assert.ok(after.nodes.filter(n=>n.role==='Form').every(n=>n.parent.role==='P'))
  assert.ok(Object.values(after.problems).every(x=>!x))
  const again=await processPDF(result.baseline,{mode:'retag',titleKey:key})
  assert.deepEqual(inspectTree(await load(again.bytes)).nodes.map(n=>[n.role,n.ids]),after.nodes.map(n=>[n.role,n.ids]))
  assert.equal((await inspect(input)).tags,info.tags)
})

test('a clean rebuild handles a regular text table and leaves signed or scripted forms blocked',async()=>{
  const input=(await run(await sample())).bytes
  const rebuilt=await processPDF(input,{mode:'retag'})
  assert.equal(rebuilt.report.reusedTags,0)
  assert.equal(rebuilt.report.h1,1)
  assert.equal(rebuilt.report.tables,2)
  assert.equal(rebuilt.report.links,2)
  assert.equal(rebuilt.report.pdfUa1.identified,false)
  await assert.rejects(processPDF(await fillable(d=>d.set(N('FT'),N('Sig'))),{mode:'retag'}),/signature/)
  const scripted=await fillable(d=>get(get(d,'AA'),'F').set(N('JS'),PDFString.of('extra();')))
  await assert.rejects(processPDF(scripted,{mode:'retag'}),/unsupported PDF action/)
})

test('fresh form export embeds an implicit checkbox font and displays the entered title',async()=>{
  const d=await load(await fillable((widget,ctx)=>{
    widget.set(N('FT'),N('Btn'))
    drop(widget,'AA')
    widget.set(N('V'),N('Yes'))
    widget.set(N('AS'),N('Yes'))
    const f=ctx.register(ctx.obj({Type:'Font',Subtype:'Type1',BaseFont:'ZapfDingbats'}))
    const ap=ctx.register(ctx.flateStream(new TextEncoder().encode('BT /ZaDb 10 Tf (4) Tj ET'),{
      Type:'XObject',Subtype:'Form',BBox:[0,0,100,20],Resources:{Font:{ZaDb:f}}
    }))
    widget.set(N('AP'),ctx.obj({N:{Yes:ap,Off:ap}}))
  }))
  const title='A custom document title'
  const {bytes,report}=await processPDF(await save(d),{mode:'retag',customTitle:title})
  const output=await load(bytes)
  assert.equal(report.fontsEmbedded,1)
  assert.ok(report.wrappedForms>0)
  assert.equal(output.getTitle(),title)
  assert.equal(output.getSubject(),title)
  assert.equal(output.getKeywords(),title)
  assert.equal(get(get(output.catalog,'ViewerPreferences'),'DisplayDocTitle').asBoolean(),true)
  const tree=inspectTree(output)
  assert.ok(tree.nodes.filter(n=>n.role==='Table').every(n=>oldSummary(output.context,n.d)===title))
  const w=annotations(output.getPage(0))[0].dict
  const ap=get(get(get(w,'AP'),'N'),'Yes')
  const font=get(get(get(ap.dict,'Resources'),'Font'),'ZaDb')
  assert.ok(get(get(font,'FontDescriptor'),'FontFile3'))
  assert.match(decode(get(font,'ToUnicode')),/<34> <2714>/)
  assert.equal(decode(ap),'BT /ZaDb 10 Tf (4) Tj ET')
})

test('retag recovers offset and overlapping form links and replaces invalid tab order',async()=>{
  const doc=await load(await fillable()),ctx=doc.context,p=doc.getPage(1)
  p.node.set(N('Tabs'),N('A'))
  const refs=['one','one','two'].map((id,j)=>ctx.register(ctx.obj({
    Type:'Annot',Subtype:'Link',P:p.ref,Rect:j?[54,558,149,575]:[5,5,8,8],
    Contents:PDFString.of('More information'),
    A:{S:'URI',URI:PDFString.of('https://example.org/'+id)}
  })))
  p.node.set(N('Annots'),ctx.obj(refs))
  const result=await processPDF(await save(doc),{mode:'retag'})
  const after=await load(result.bytes),tree=inspectTree(after)
  assert.equal(result.report.links,3)
  assert.ok(result.report.warnings.some(s=>s.includes('offset link')))
  assert.ok(result.report.warnings.some(s=>s.includes('uncertain visible text')))
  assert.equal(get((await load(result.baseline)).getPage(1).node,'Tabs'),undefined)
  for(const page of after.getPages())assert.equal(get(page.node,'Tabs'),N('S'))
  const owners=refs.map(ref=>tree.ann.get(String(ref)))
  assert.ok(owners.every(n=>n.role==='Link'))
  assert.equal(owners[0],owners[1])
  assert.notEqual(owners[0],owners[2])
  assert.ok(owners[0].ids.length)
  assert.ok(Object.values(tree.problems).every(x=>!x))
})
