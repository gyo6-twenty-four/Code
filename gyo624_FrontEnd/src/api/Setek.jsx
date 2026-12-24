import { useEffect, useRef, useState } from 'react'
import { Field, Modal, PrimaryButton } from '../components/ui'
import { WritingPane, WritingWorkspace } from '../components/WritingWorkspace'
import { deleteDraft, getPolicy, listCurricula, listDrafts, saveDraft } from '../data/setek-store'
import {
  CORE_FIELDS,
  CURRICULA,
  coreFromLegacy,
  emptyForm,
  emptyPolicy,
  fromDraft,
  generationError,
  lengthPlan,
  parseGradeLabel,
  payloadFromForm,
  resolvedSchoolLevel,
  schoolLevelLabel,
  textSize,
  toDraftRecord,
  validateGenerationPayload,
} from '../lib/setek'
import { generateSetek, setekStatus } from './setek-client'
import { usePage, useRosterClasses } from './hooks'
import { ClassSelect, StudentSelect } from './shared'

const sessionKey = id => `education24-setek-form-v2:${id}`
const noRows = []

function readSession(id) {
  if (!id || !globalThis.sessionStorage) return null
  try {
    return JSON.parse(sessionStorage.getItem(sessionKey(id)) || 'null')
  } catch {
    sessionStorage.removeItem(sessionKey(id))
    return null
  }
}

function restoreForm(saved, detectedLevel = '') {
  const base = emptyForm()
  if (!saved?.form) {
    return detectedLevel ? { ...base, schoolLevel: detectedLevel, gradeLabel: schoolLevelLabel(detectedLevel) } : base
  }
  const form = {
    ...base,
    ...saved.form,
    core: { ...base.core, ...coreFromLegacy(saved.form) },
    lesson: { ...base.lesson, ...(saved.form.lesson || {}) },
    student: { ...base.student, ...(saved.form.student || {}) },
    growth: { ...base.growth, ...(saved.form.growth || {}) },
    standardIds: Array.isArray(saved.form.standardIds) ? saved.form.standardIds : [],
    traits: Array.isArray(saved.form.traits) ? saved.form.traits : [],
    lengthMode: 'custom',
    customLength: String(saved.form.customLength || saved.form.lengthMode || '500'),
    unit: saved.form.unit === 'bytes' ? 'bytes' : 'characters',
  }
  if (detectedLevel && !form.gradeLabel) {
    form.schoolLevel = detectedLevel
    form.gradeLabel = schoolLevelLabel(detectedLevel)
  }
  return form
}

function SourceField({ label, field, value, sources, placeholder, onChange, multiline = true }) {
  const leading = value.length - value.trimStart().length
  const fieldSources = sources.filter(source => source.field === field)
  const matches = fieldSources
    .filter(source => value.startsWith(source.text, leading + source.start))
    .map(source => ({ ...source, start: leading + source.start }))
    .sort((left, right) => left.start - right.start)
  if (!matches.length) {
    return <Field label={label} multiline={multiline} placeholder={placeholder} value={value} onChange={onChange} />
  }
  const parts = []
  let end = 0
  for (const match of matches) {
    parts.push(value.slice(end, match.start), <mark key={match.start} className="setek-source-underline">{match.text}</mark>)
    end = match.start + match.text.length
  }
  return <div className="field">
    <span className="setek-source-label">{label}</span>
    <div className="field-input setek-source-field" aria-label={label}>{parts}{value.slice(end)}</div>
  </div>
}

export default function Setek({ account, notify, year, school }) {
  const resultRef = useRef(null)
  const sourceRef = useRef(null)
  const detectedLevel = parseGradeLabel(account?.school?.kind) || (String(account?.school?.kind || '').includes('고등') ? 'high' : String(account?.school?.kind || '').includes('중학') ? 'middle' : '')
  const [session] = useState(() => readSession(account?.id))
  const [form, setForm] = useState(() => restoreForm(session, detectedLevel))
  const [evidenceTrace, setEvidenceTrace] = useState(() => Array.isArray(session?.evidenceTrace) ? session.evidenceTrace : [])
  const [selectedSentence, setSelectedSentence] = useState(null)
  const [editingResult, setEditingResult] = useState(false)
  const [resultText, setResultText] = useState(() => session?.resultText || '')
  const [baseline, setBaseline] = useState(() => session?.baseline || '')
  const [draftId, setDraftId] = useState(() => session?.draftId || '')
  const [createdAt, setCreatedAt] = useState(() => session?.createdAt || '')
  const [snapshots, setSnapshots] = useState(() => Array.isArray(session?.snapshots) ? session.snapshots : [])
  const [savedRecord, setSavedRecord] = useState(null)
  const [curricula, setCurricula] = useState(CURRICULA)
  const [policy, setPolicy] = useState(emptyPolicy)
  const [drafts, setDrafts] = useState([])
  const [showDrafts, setShowDrafts] = useState(false)
  const [aiStatus, setAiStatus] = useState('unknown')
  const [aiError, setAiError] = useState('')
  const [error, setError] = useState('')
  const [generating, setGenerating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(null)
  const classes = useRosterClasses(school, year, {
    scope: 'school',
    ...(account?.role === 'ADMIN' && school?.schoolCode ? { schoolCode: school.schoolCode } : {}),
  })
  const students = usePage(form.classId ? `/classes/${form.classId}/students` : null, {
    schoolYear: year,
    ...(account?.role === 'ADMIN' && school?.schoolCode ? { schoolCode: school.schoolCode } : {}),
  })

  useEffect(() => {
    if (!account?.id) return
    sessionStorage.setItem(sessionKey(account.id), JSON.stringify({ form, resultText, baseline, evidenceTrace, draftId, createdAt, snapshots }))
  }, [account?.id, form, resultText, baseline, evidenceTrace, draftId, createdAt, snapshots])

  useEffect(() => {
    let active = true
    Promise.all([listCurricula(), getPolicy(), listDrafts()])
      .then(([nextCurricula, nextPolicy, nextDrafts]) => {
        if (!active) return
        setCurricula(nextCurricula)
        setPolicy(nextPolicy)
        setDrafts(nextDrafts)
        setForm(current => current.unit ? current : { ...current, unit: nextPolicy.unit === 'bytes' ? 'bytes' : 'characters' })
      })
      .catch(loadError => { if (active) setError(loadError.message) })
    setekStatus()
      .then(data => { if (active) setAiStatus(data.configured ? 'ready' : 'missing') })
      .catch(loadError => { if (active) { setAiStatus('error'); setAiError(loadError.message) } })
    return () => { active = false }
  }, [])

  const curriculum = curricula.find(item => item.id === form.curriculumId) || CURRICULA[0]
  const subject = { id: form.subjectId, name: form.subjectName, subjectType: savedRecord?.subjectType || '' }
  const plan = lengthPlan(form, policy)
  const size = textSize(resultText)
  const activeCount = plan.unit === 'bytes' ? size.bytes : size.characters
  const overLimit = Boolean(resultText) && plan.target > 0 && activeCount > plan.target
  const edited = Boolean(resultText.trim()) && resultText !== baseline
  const hasTrace = evidenceTrace.length > 0 && resultText === baseline
  const showTrace = hasTrace && !editingResult && !generating
  const activeSources = showTrace ? evidenceTrace[selectedSentence]?.sources || noRows : noRows

  useEffect(() => {
    if (selectedSentence === null || !showTrace) return
    const frame = requestAnimationFrame(() => {
      const source = sourceRef.current
      const evidence = source?.querySelector('.setek-source-underline')
      if (!evidence) return
      if (window.matchMedia('(max-width: 1050px)').matches) {
        evidence.scrollIntoView({ block: 'center', inline: 'nearest' })
        return
      }
      const pane = source.parentElement
      const target = evidence.getBoundingClientRect()
      const viewport = pane.getBoundingClientRect()
      pane.scrollTop += target.top + target.height / 2 - viewport.top - pane.clientHeight / 2
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedSentence, showTrace])

  function selectSentence(index) {
    setSelectedSentence(current => current === index ? null : index)
  }

  function clearEvidenceTrace() {
    setEvidenceTrace([])
    setSelectedSentence(null)
  }

  function patch(partial) {
    setError('')
    if (['classId', 'studentId', 'gradeLabel', 'subjectName'].some(key => Object.hasOwn(partial, key))) clearEvidenceTrace()
    setForm(current => {
      const next = { ...current, ...partial }
      if (Object.hasOwn(partial, 'gradeLabel')) next.schoolLevel = resolvedSchoolLevel(next, detectedLevel)
      return next
    })
  }

  function patchCore(key, value) {
    setError('')
    clearEvidenceTrace()
    setForm(current => ({ ...current, core: { ...current.core, [key]: value } }))
  }

  function openDraft(record) {
    const restored = fromDraft(record)
    setForm(restoreForm({ form: restored.form }, detectedLevel))
    setResultText(restored.resultText)
    setBaseline(restored.baseline)
    clearEvidenceTrace()
    setEditingResult(false)
    setSnapshots(restored.snapshots)
    setDraftId(record.id)
    setCreatedAt(restored.createdAt)
    setSavedRecord(record)
    setShowDrafts(false)
    setError('')
  }

  function resetWriting() {
    setForm(restoreForm(null, detectedLevel))
    setResultText('')
    setBaseline('')
    clearEvidenceTrace()
    setEditingResult(false)
    setDraftId('')
    setCreatedAt('')
    setSnapshots([])
    setSavedRecord(null)
    setConfirm(null)
    setError('')
  }

  async function runGenerate(mode) {
    if (generating) return
    const nextForm = { ...form, schoolLevel: resolvedSchoolLevel(form, detectedLevel), curriculumId: form.curriculumId || '2022' }
    const message = generationError(nextForm, { policy })
    if (message) { setError(message); return }
    if (aiStatus === 'missing') { setError('자동 초안 생성을 지금 사용할 수 없어요. 결과란에 직접 작성할 수 있어요.'); return }
    if (edited && confirm?.type !== mode) { setConfirm({ type: mode }); return }
    setConfirm(null)
    setGenerating(true)
    setError('')
    try {
      const payload = payloadFromForm(nextForm, { curriculum, subject, standards: snapshots, policy }, { mode, previousContent: mode === 'shorten' ? resultText : '' })
      const validated = validateGenerationPayload(payload)
      if (!validated.ok) { setError(validated.message); return }
      const result = await generateSetek({ ...validated.value, includeSources: true })
      if (result.content) {
        setEvidenceTrace(Array.isArray(result.sentences) ? result.sentences : [])
        setSelectedSentence(null)
        setEditingResult(false)
        setResultText(result.content)
        setBaseline(result.content)
        notify('초안이 생성됐어요. 나이스에 그대로 붙이지 말고 확인한 뒤 고쳐 주세요.')
      } else {
        setError('기재할 수 있는 내용이 없어 초안을 만들지 않았어요. 입력한 관찰 내용을 확인해 주세요.')
      }
      if (window.matchMedia('(max-width: 1050px)').matches) resultRef.current?.scrollIntoView({ block: 'center' })
    } catch (generateError) {
      setError(generateError.message)
    } finally {
      setGenerating(false)
    }
  }

  async function save() {
    const schoolLevel = resolvedSchoolLevel(form, detectedLevel)
    if (!schoolLevel || !String(form.subjectName || '').trim()) { setError('학교급 및 학년과 교과목을 입력한 뒤 저장할 수 있어요.'); return }
    if (Array.from(resultText).length > 8000) { setError('결과가 너무 길어 저장할 수 없어요. 내용을 줄여 주세요.'); return }
    setBusy(true)
    setError('')
    try {
      const nextForm = { ...form, schoolLevel, curriculumId: form.curriculumId || '2022' }
      const record = toDraftRecord(nextForm, { curriculum, subject, standards: snapshots, policy, baseline, resultText }, { ...savedRecord, createdAt })
      const saved = await saveDraft(record, draftId)
      setDraftId(saved.id)
      setCreatedAt(saved.createdAt)
      setSavedRecord(saved)
      setDrafts(await listDrafts())
      notify('교과세특 초안을 저장했어요.')
    } catch (saveError) {
      setError(saveError.message)
    } finally {
      setBusy(false)
    }
  }

  async function copyResult() {
    try {
      await navigator.clipboard.writeText(resultText)
      notify('교과세특을 복사했어요.')
    } catch {
      setError('클립보드에 복사하지 못했어요. 결과 글을 선택한 뒤 직접 복사해 주세요.')
    }
  }

  async function removeDraft() {
    setBusy(true)
    try {
      await deleteDraft(confirm.id)
      if (confirm.id === draftId) resetWriting()
      setDrafts(await listDrafts())
      setConfirm(null)
      notify('초안을 삭제했어요.')
    } catch (deleteError) {
      setError(deleteError.message)
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }

  const summary = [form.gradeLabel, form.subjectName].filter(Boolean).join(' · ')
  const lengthValue = form.customLength || '500'
  return <section className="api-stack setek">
    {aiStatus === 'missing' && <div className="api-error" role="status"><p>자동 초안 생성을 지금 사용할 수 없어요. 직접 작성하고 저장할 수 있어요.</p></div>}
    {aiStatus === 'error' && <div className="api-error" role="alert"><p>{aiError}</p></div>}

    <div className="writing-metadata"><p>{summary || '학교급 및 학년과 교과목을 입력해 작성하세요.'}</p><div className="exchange-actions"><button type="button" className="text-button" disabled={generating || busy} aria-expanded={showDrafts} onClick={() => setShowDrafts(value => !value)}>저장된 초안 {drafts.length}</button>{(form.subjectName || resultText) && <button type="button" className="text-button" disabled={generating || busy} onClick={() => setConfirm({ type: 'reset' })}>새로 작성</button>}</div></div>
    {showDrafts && <div className="api-stack">{drafts.length === 0 && <p className="dialog-hint">저장된 초안이 없어요.</p>}{drafts.map(item => <article className="api-panel" key={item.id}><h3>{item.subjectName || '과목 미지정'}</h3><p>{item.gradeLabel || schoolLevelLabel(item.schoolLevel)} · {textSize(item.editedContent || '').characters}자</p><div className="exchange-actions"><button type="button" className="secondary-button" disabled={generating || busy} onClick={() => openDraft(item)}>이어서 작성</button><button type="button" className="text-button" disabled={generating || busy} onClick={() => setConfirm({ type: 'delete', id: item.id })}>삭제</button></div></article>)}</div>}

    <WritingWorkspace
      source={<WritingPane variant="source" title="세특 작성에 필요한 핵심 정보" description="학년, 교과목, 수업 태도, 학업 역량, 발표, 모둠, 탐구, 성장 내용을 입력하세요.">
        <fieldset ref={sourceRef} className={hasTrace ? 'writing-input-lock setek-source-scroll' : 'writing-input-lock'} disabled={generating || busy} aria-label="초안 입력 자료">
          <div className="api-toolbar api-stack">
            <div className="api-toolbar-field"><ClassSelect classes={classes} value={form.classId} onChange={id => { students.setPage(1); patch({ classId: id, studentId: '' }) }} empty="이 학년도에 등록된 학급이 없어요." /></div>
            <div className="api-toolbar-field"><StudentSelect students={students} value={form.studentId} onChange={id => patch({ studentId: id })} /></div>
          </div>
          <div className="setek-core">
            <div className="setek-core-row">
              <SourceField label="학교급 및 학년" field="core.gradeLabel" multiline={false} placeholder="고등학교 2학년" value={form.gradeLabel || ''} sources={activeSources} onChange={event => patch({ gradeLabel: event.target.value })} />
              <SourceField label="교과목" field="core.subjectName" multiline={false} placeholder="사회, 국어, 수학 등" value={form.subjectName || ''} sources={activeSources} onChange={event => patch({ subjectName: event.target.value, subjectId: event.target.value ? `name:${event.target.value}` : '' })} />
            </div>
            {CORE_FIELDS.map(([key, label, placeholder]) => (
              <SourceField key={key} label={label} field={`core.${key}`} placeholder={placeholder} value={form.core?.[key] || ''} sources={activeSources} onChange={event => patchCore(key, event.target.value)} />
            ))}
            <div className="setek-length">
              <label htmlFor="setek-length">희망 작성 분량</label>
              <div className="setek-length-row">
                <input id="setek-length" className="field-input" inputMode="numeric" value={lengthValue} onChange={event => { if (/^\d*$/.test(event.target.value)) patch({ lengthMode: 'custom', customLength: event.target.value }) }} />
                <div className="setek-unit" role="group" aria-label="분량 단위">
                  <button type="button" aria-pressed={form.unit !== 'bytes'} onClick={() => patch({ unit: 'characters' })}>글자</button>
                  <button type="button" aria-pressed={form.unit === 'bytes'} onClick={() => patch({ unit: 'bytes' })}>바이트</button>
                </div>
              </div>
              <p className="dialog-hint">{plan.unit === 'bytes' ? '바이트는 한글 1자 3바이트, 영문·숫자·엔터 1바이트입니다.' : '글자 수는 한글, 영문, 숫자, 공백, 문장부호를 모두 포함합니다.'} {plan.bounds.min}에서 {plan.bounds.max}{plan.unitLabel}까지 입력할 수 있어요.{plan.cap > 0 ? ` 이 학교급 상한은 ${plan.cap}${plan.unitLabel}입니다.` : ''}{policy.note ? ` ${policy.note}` : ''}</p>
            </div>
            <button type="button" className="setek-generate" disabled={generating || aiStatus === 'missing' || aiStatus === 'error'} onClick={() => runGenerate('draft')}>
              <span>입력한 정보로</span>
              <span className="setek-generate-icon" aria-hidden="true">{generating ? '…' : '↓'}</span>
              <span>{baseline ? '다시 작성하기' : '작성하기'}</span>
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </fieldset>
      </WritingPane>}
      result={<WritingPane variant="result" title="세특 초안" description="생성된 초안입니다. 나이스에 그대로 붙이지 말고, 수업에서 본 사실과 맞는지 확인한 뒤 고치세요."
        actions={<>
          {hasTrace && <button type="button" className="secondary-button" disabled={generating || busy} onClick={() => {
            setEditingResult(value => !value)
            setSelectedSentence(null)
          }}>{editingResult ? '근거 확인' : '본문 편집'}</button>}
          <button type="button" className="secondary-button" disabled={!resultText.trim() || generating} onClick={copyResult}>복사</button>
        </>}
        footer={<>
          <p className={`setek-count${overLimit ? ' is-over' : ''}`}>{size.characters}자 · {size.bytes}바이트{plan.target ? ` / 목표 ${plan.target}${plan.unitLabel}` : ''}</p>
          <PrimaryButton busy={busy} disabled={generating || !form.subjectName} onClick={save}>{resultText.trim() ? '초안 저장' : '입력 저장'}</PrimaryButton>
        </>}>
        <div className="field">
          <label id="setek-result-label" htmlFor={showTrace ? undefined : 'setek-result'}>세부능력 및 특기사항</label>
          {showTrace ? <div ref={resultRef} className="field-input setek-result setek-linked-result" role="group" aria-labelledby="setek-result-label">
            {evidenceTrace.map(({ text }, index) => <span key={index}>
              {index > 0 && ' '}
              <span className="setek-linked-sentence" role="button" tabIndex={0} aria-pressed={selectedSentence === index}
                onClick={() => selectSentence(index)}
                onKeyDown={event => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  if (!event.repeat) selectSentence(index)
                }}>{text}</span>
            </span>)}
          </div> : <textarea ref={resultRef} id="setek-result" className="field-input setek-result writing-text" rows={12} readOnly={generating || busy} value={resultText} placeholder="핵심 정보를 입력해 초안을 생성하거나 여기에 직접 작성하세요." onChange={event => { setResultText(event.target.value); clearEvidenceTrace(); setError('') }} />}
        </div>
        {generating && <p className="dialog-hint" role="status">입력한 자료를 바탕으로 초안을 작성하고 있어요. 희망 분량에 맞춰 작성합니다.</p>}
        {overLimit && <div className="writing-check"><p>목표 분량을 넘었어요.</p><button type="button" className="secondary-button" disabled={generating || busy || aiStatus === 'missing' || aiStatus === 'error'} onClick={() => runGenerate('shorten')}>분량에 맞춰 다시 작성</button></div>}
      </WritingPane>}
    />
    {error && <div className="api-error" role="alert"><p>{error}</p></div>}

    {(confirm?.type === 'draft' || confirm?.type === 'shorten') && <Modal title="초안을 다시 쓸까요?" onClose={() => setConfirm(null)}><p>수정한 결과가 새 초안으로 바뀝니다. 입력한 핵심 정보는 그대로 남아요.</p><div className="exchange-actions"><PrimaryButton busy={generating} onClick={() => runGenerate(confirm.type)}>{confirm.type === 'shorten' ? '분량에 맞춰 다시 작성' : '다시 생성'}</PrimaryButton><button type="button" className="secondary-button" onClick={() => setConfirm(null)}>취소</button></div></Modal>}
    {confirm?.type === 'delete' && <Modal title="초안을 삭제할까요?" onClose={() => setConfirm(null)}><p>삭제한 초안은 다시 볼 수 없어요.</p><div className="exchange-actions"><PrimaryButton busy={busy} onClick={removeDraft}>삭제</PrimaryButton><button type="button" className="secondary-button" onClick={() => setConfirm(null)}>취소</button></div></Modal>}
    {confirm?.type === 'reset' && <Modal title="새로 작성할까요?" onClose={() => setConfirm(null)}><p>이 화면에 입력한 내용과 결과 글이 비워집니다. 저장하지 않은 내용은 남지 않아요.</p><div className="exchange-actions"><PrimaryButton onClick={resetWriting}>비우고 새로 작성</PrimaryButton><button type="button" className="secondary-button" onClick={() => setConfirm(null)}>취소</button></div></Modal>}
  </section>
}
