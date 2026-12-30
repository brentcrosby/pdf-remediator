// Identify an eligible copy within the existing export transaction. The
// verified, unidentified PDF stays available in memory until the second
// read-back succeeds. This module never reports human or PAC conformance.
import { PDFStream } from 'pdf-lib'
import { SaxesParser } from 'saxes'
import { N, get, bin, decode } from './streams.js'
import { load, save, name, drop, sweep, inspectTree } from './document.js'

const UA = 'http://www.aiim.org/pdfua/ns/id/'
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
const ID = '<rdf:Description xmlns:rdf="' + RDF + '" rdf:about="" xmlns:pdfuaid="' + UA +
  '"><pdfuaid:part>1</pdfuaid:part></rdf:Description>'

// Use the XML parser's closing event so a comment, CDATA or a literal
// </rdf:RDF> in unrelated metadata cannot redirect the insertion.
export function inspectPacket(xml, legacyRdf = false) {
  if (xml.length > 4000000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('Unsupported XMP packet.')
  // Some obsolete packets are standalone rdf:Description fragments. For
  // removal only, resolve their implicit rdf prefix to check for residual IDs.
  const p = new SaxesParser({ xmlns: true, additionalNamespaces: legacyRdf ? { rdf: RDF } : {} })
  const stack = [], properties = []
  let containers = 0, position = -1, otherProfile = false
  const see = (token, element) => {
    if (/^https?:\/\/www\.aiim\.org\/pdfa\/ns\/id\/$/i.test(token.uri)) otherProfile = true
    if (/^https?:\/\/www\.aiim\.org\/pdfua\/ns\/id\/$/i.test(token.uri) || token.prefix === 'pdfuaid') {
      const parent = stack.at(-1), grandparent = stack.at(-2)
      const canonical = element && token.uri === UA && token.name === 'pdfuaid:part' &&
        parent?.uri === RDF && parent.local === 'Description' &&
        grandparent?.uri === RDF && grandparent.local === 'RDF'
      properties.push({ canonical, text: token.value || '' })
      if (element) token.ua = properties.at(-1)
    }
  }
  p.on('opentag', t => {
    if (t.uri === RDF && t.local === 'RDF') containers++
    if (stack.at(-1)?.ua) stack.at(-1).ua.canonical = false
    see(t, true)
    for (const a of Object.values(t.attributes)) see(a, false)
    stack.push(t)
  })
  p.on('text', text => { if (stack.at(-1)?.ua) stack.at(-1).ua.text += text })
  p.on('closetag', t => {
    if (t.uri === RDF && t.local === 'RDF' && !t.isSelfClosing &&
      (stack.length === 1 || (stack.length === 2 && stack[0].uri === 'adobe:ns:meta/' && stack[0].local === 'xmpmeta')))
      position = xml.lastIndexOf('</', p.position - 1)
    stack.pop()
  })
  p.write(xml).close()
  return {
    position: containers === 1 ? position : -1,
    otherProfile,
    empty: properties.length === 0,
    identified: containers === 1 && position >= 0 && properties.length === 1 &&
      properties[0].canonical && properties[0].text === '1'
  }
}

function packet(doc, legacyRdf = false) {
  const m = get(doc.catalog, 'Metadata')
  if (!m) return null
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bin(decode(m)))
  return { xml, ...inspectPacket(xml, legacyRdf) }
}

export function verifyIdentification(doc, expected) {
  const info = packet(doc, !expected)
  if (expected ? !info?.identified : info && !info.empty)
    throw Error(expected ? 'The new PDF/UA-1 identifier did not survive saving.' :
      'Cannot confirm removal of the previous PDF/UA identifier.')
}

async function addIdentifier(bytes, allowNewPacket = false) {
  const doc = await load(bytes)
  let info = packet(doc)
  if (!info && allowNewPacket) {
    const xml='<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="'+RDF+'">'+
      '<rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta>'
    info={xml,...inspectPacket(xml)}
  }
  if (!info?.empty || info.position < 0) throw Error('XMP does not have a single supported RDF container.')
  if (info.otherProfile) throw Error('Existing PDF/A identification needs a separate profile check.')
  const m = get(doc.catalog, 'Metadata')
  if (m && (name(get(m.dict, 'Type')) !== 'Metadata' || name(get(m.dict, 'Subtype')) !== 'XML'))
    throw Error('Unsupported metadata stream.')
  const xml = info.xml.slice(0, info.position) + ID + info.xml.slice(info.position)
  const ctx = doc.context
  doc.catalog.set(N('Metadata'), ctx.register(ctx.stream(new TextEncoder().encode(xml),
    { Type: 'Metadata', Subtype: 'XML' })))
  return save(doc)
}

const result = (status, reason, blockingChecks = []) => ({
  status, identified: status === 'included', reason, blockingChecks,
  humanReviewRequired: status !== 'stripped', basis: 'PDF Remediator local checks only'
})
const withhold = (reason, ids) => result('withheld', reason, ids)
const external = new Set(['pdf-full', 'boundary', 'glyphs'])
const manualCautions = new Set(['outline-volume', 'via-header'])

// Only a small set of diagnostic cautions is compatible with identification.
// Indirect header paths must reach data, amounts must remain verbatim and URL
// discrepancies must be OCR-only with an independent accessible label.
function allowedCaution(c, stats, options) {
  // Printed arithmetic is a data review, independent of sample size and
  // magnitude. Text, position, headers and fiscal alignment are checked separately.
  if (c.id === 'totals') return options.totalsPolicy !== 'block'
  if (manualCautions.has(c.id)) return true
  return c.id === 'url-text' && stats.labelledOcrUrlDifferences === c.count
}

export function uaDecision(report) {
  const { mode, options, limited, preflight: scan } = report
  if (mode === 'strip') return result('stripped', 'Stripped copies always omit PDF/UA identification.')
  if (mode === 'general') return withhold('General exports need manual review and external validation before identification.')
  if (mode === 'rebuild' || mode === 'retag') return withhold('A rebuilt reading order requires external validation before identification.')
  if (!options.metadata) return result('disabled', 'Document metadata updates are off.')
  if (limited || Object.values(options).includes(false))
    return withhold('Full remediation settings are required for automatic identification.')
  if (report.catalogChecks?.attachmentsRetained || report.catalogChecks?.layerGroups)
    return withhold('Retained layers or attached files need accessibility review.')
  if (!scan || !report.preflightBefore) return withhold('The input or export scan did not finish.')
  const { checks, stats } = scan
  const blocked = checks.filter(c => {
    if (c.id === 'ua-id') return false
    if (c.status === 'untested') return !external.has(c.id) &&
      !(c.id === 'notdef-winansi' && stats.textShows > 0)
    if (c.status === 'review') return !allowedCaution(c, stats, options)
    return !['clear', 'na', 'manual'].includes(c.status)
  }).sort((a, b) => Number(b.status === 'issue') - Number(a.status === 'issue'))
  if (blocked.length) {
    const first = blocked[0], example = first.examples[0]
    if (first.id === 'totals') return withhold(
      'The optional totals check is on. Review the printed differences, or turn off “Withhold PDF/UA ID if totals differ” and process again.',
      blocked.map(c => c.id))
    const message = first.id === 'notdef-winansi' ? 'A required font glyph is missing' : first.label + ' needs review'
    return withhold(message + (example ? ' (' + example + ').' : '.'), blocked.map(c => c.id))
  }
  const status = new Map(checks.map(c => [c.id, c.status]))
  const required = ['pdf-frame', 'xmp', 'xmp-read', 'title', 'document-lang', 'marked', 'display',
    'embedding', 'coverage', 'layout-analysis', 'single-h1', 'heading-level', 'table-nesting',
    'grid', 'scope', 'summary', 'dimensions', 'fiscal-alignment', 'tree', 'number-tree', 'mcid']
  if (report.links) required.push('link-owner', 'link-text', 'link-index', 'link-contents', 'tabs')
  if (stats.phaseRecords) required.push('phase-context', 'headers', 'header-cycle')
  if (stats.visibleTextShows && status.get('notdef-winansi') !== 'untested') required.push('notdef-winansi')
  const missing = required.filter(id => status.get(id) !== 'clear')
  if (missing.length || status.get('ua-id') !== 'issue' || scan.h1 !== 1 ||
    !scan.tables || scan.tables !== report.tables || scan.tags !== report.outputTags ||
    scan.links !== report.links || scan.pages !== report.pages || scan.format !== report.format ||
    !stats.fiscalPositions || stats.unmatchedAmountRuns !== 0)
    return withhold('The complete report layout and content checks could not be confirmed.', missing)
  return null
}

export async function finishUa(bytes, report, verify, scan, progress) {
  const decision = uaDecision(report)
  if (decision) {
    report.pdfUa1 = decision
    return bytes
  }
  progress(0.965, 'Writing and verifying PDF/UA-1 identification')
  try {
    const candidate = await addIdentifier(bytes)
    await verify(candidate)
    const final = await scan(candidate)
    const evidence = r => JSON.stringify([r.format, r.pages, r.tags, r.h1, r.tables, r.links, r.stats,
      r.checks.filter(c => c.id !== 'ua-id').map(c => [c.id, c.status, c.count])])
    if (final.checks.find(c => c.id === 'ua-id')?.status !== 'clear' ||
        evidence(final) !== evidence(report.preflight))
      throw Error('The final metadata or accessibility checks changed unexpectedly.')
    report.pdfUa1 = result('included',
      'The identifier was written and read back. Verify the file in PAC 3 and Acrobat and complete human review before distribution.')
    report.preflight = final
    return candidate
  } catch (error) {
    report.pdfUa1 = withhold('The identifier could not be verified. ' + String(error.message).slice(0, 190))
    return bytes
  }
}

// Explicit reviewer approval is separate from automatic eligibility. Check the
// actual PDF after serialization, including every reachable non-XMP object.
function verifyMetadataOnly(before, after) {
  const objects=doc=>{
    drop(doc.catalog,'Metadata')
    sweep(doc.context)
    return new Map(doc.context.enumerateIndirectObjects().map(([ref,obj])=>[String(ref),obj]))
  }
  const a=objects(before), b=objects(after)
  const equal=a.size===b.size && [...a].every(([ref,obj])=>{
    const other=b.get(ref)
    if(!other)return false
    if(obj instanceof PDFStream){
      if(!(other instanceof PDFStream)||String(obj.dict)!==String(other.dict))return false
      const x=obj.getContents(), y=other.getContents()
      return x.length===y.length && x.every((v,i)=>v===y[i])
    }
    return String(obj)===String(other)
  })
  if(!equal)throw Error('A non-metadata object changed. Your previous PDF is unchanged.')
}
export async function approveIdentifier(bytes, report, scan) {
  if(!report || report.mode==='strip' || report.pdfUa1?.identified)
    throw Error('Only a remediated, unidentified copy can be approved.')
  const before=await load(bytes)
  const tree=inspectTree(before)
  if(!tree.root || !tree.nodes.length || get(get(before.catalog,'MarkInfo'),'Marked')?.asBoolean?.()!==true)
    throw Error('An untagged PDF cannot receive PDF/UA identification.')
  verifyIdentification(before,false)
  const candidate=await addIdentifier(bytes,true), after=await load(candidate)
  verifyIdentification(after,true)
  verifyMetadataOnly(before,after)
  const final=await scan(candidate)
  if(final.checks.find(c=>c.id==='ua-id')?.status!=='clear')
    throw Error('The PDF/UA-1 identifier did not pass read-back verification.')
  const updated={...report,preflight:final,sha256:null}
  const previous=report.pdfUa1
  updated.pdfUa1={
    ...result('included','PDF/UA-1 identification added by your explicit approval. The app has not certified compliance.'),
    basis:'Manual user approval; metadata read-back verified',
    manualApproval:{approvedAt:new Date().toISOString(),priorStatus:previous.status,priorReason:previous.reason,
      priorSha256:report.sha256||null}
  }
  updated.warnings=(report.warnings||[]).filter(x=>!x.startsWith('PDF/UA-1 identifier withheld.'))
  updated.manual=[...(report.manual||[]),'PDF/UA-1 identification was manually approved. Recheck this exact exported copy before distribution.']
  if(report.pac3Review){
    updated.previousPac3Review=report.pac3Review
    delete updated.pac3Review
  }
  if(report.preflightBefore){
    const old=new Map(report.preflightBefore.checks.map(c=>[c.id,c]))
    updated.preflightChanges=final.checks.flatMap(c=>{
      const prev=old.get(c.id)
      return !prev||prev.status===c.status&&prev.count===c.count?[]:[{
        id:c.id,group:c.group,before:{status:prev.status,count:prev.count},after:{status:c.status,count:c.count}
      }]
    })
  }
  try{
    const hash=await globalThis.crypto.subtle.digest('SHA-256',candidate)
    updated.sha256=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
  }catch{}
  return {bytes:candidate,report:updated}
}
