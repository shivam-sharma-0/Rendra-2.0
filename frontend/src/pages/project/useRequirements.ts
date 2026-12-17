import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { requirementsApi, type Project, type RequirementSession } from '../../api/projects'
import { ApiClientError } from '../../auth/api'
import { needsRequirementInterview } from './runUtils'
import { hasUnansweredSetup } from '../../lib/requirements'

const POLL_MS = 1500

function transient(error: unknown) {
  return !(error instanceof ApiClientError) || error.status >= 500 || [408, 409, 429].includes(error.status)
}

/**
 * The requirements interview for a project in the REQUIREMENTS stage: starts it, records
 * answers, and approves (or fills in the recommended answers and approves). `onApproved` runs
 * after approval so the page can switch its layout.
 */
export function useRequirements(id: string, project: Project | null, setProject: Dispatch<SetStateAction<Project | null>>, onApproved: () => void) {
  const [requirements, setRequirements] = useState<RequirementSession | null>(null)
  const [requirementsBusy, setRequirementsBusy] = useState(false)
  const [requirementsError, setRequirementsError] = useState('')
  const [startPending, setStartPending] = useState(false)
  const requirementsStarted = useRef<string | null>(null)

  useEffect(() => {
    if (!project || project.lifecycleStage !== 'REQUIREMENTS' || !needsRequirementInterview(project) || requirementsStarted.current === id) return
    requirementsStarted.current = id
    setRequirementsError('')
    setStartPending(false)
    void requirementsApi.start(id).then(setRequirements).catch((error) => {
      if (transient(error)) setStartPending(true)
      else setRequirementsError(error instanceof Error ? error.message : 'Could not start requirements interview.')
    })
  }, [id, project])

  const waiting = requirements ? requirements.processing || requirements.artifactStatus === 'PENDING' : startPending
  useEffect(() => {
    if (!waiting) return
    let active = true
    let inFlight = false
    const timer = window.setInterval(() => {
      if (inFlight || requirementsBusy) return
      inFlight = true
      void requirementsApi.start(id).then((latest) => {
        if (!active) return
        setRequirements(latest)
        setRequirementsError('')
        setStartPending(false)
      }).catch((error) => {
        if (!active || transient(error)) return
        setRequirementsError(error instanceof Error ? error.message : 'Requirements update is pending.')
        setStartPending(false)
      }).finally(() => { inFlight = false })
    }, POLL_MS)
    return () => { active = false; window.clearInterval(timer) }
  }, [id, waiting, requirementsBusy])

  const answerRequirement = useCallback(async (questionId: string, selectedOption: string | null, otherText: string | null) => {
    setRequirementsBusy(true)
    setRequirementsError('')
    try {
      if (!requirements) return
      setRequirements(await requirementsApi.answer(id, questionId, { selectedOption, otherText, revision: requirements.revision }))
    } catch (error) {
      setRequirementsError(error instanceof Error ? error.message : 'Could not save this answer.')
      try { setRequirements(await requirementsApi.get(id)) } catch { /* Retain the visible state if refresh is unavailable. */ }
      throw error
    } finally {
      setRequirementsBusy(false)
    }
  }, [id, requirements])

  const approveRequirements = useCallback(async () => {
    setRequirementsBusy(true)
    setRequirementsError('')
    try {
      if (!requirements) return
      setRequirements(await requirementsApi.approve(id, requirements.revision))
      setProject((current) => current ? { ...current, lifecycleStage: 'DESIGN' } : current)
      onApproved()
    } catch (error) {
      setRequirementsError(error instanceof Error ? error.message : 'Could not approve requirements.')
      try { setRequirements(await requirementsApi.get(id)) } catch { /* Keep the approval error visible. */ }
    } finally {
      setRequirementsBusy(false)
    }
  }, [id, requirements, setProject, onApproved])

  const skipRequirements = useCallback(async () => {
    if (!requirements) return
    if (hasUnansweredSetup(requirements)) {
      setRequirementsError('Choose the required application setup before using Skip all.')
      return
    }
    setRequirementsBusy(true)
    setRequirementsError('')
    try {
      let latest = requirements
      for (const question of requirements.questions) {
        if (!question.required || question.selectedOption || question.otherText) continue
        const recommended = question.recommendedOption
          ?? question.options.find((option) => option.recommended)?.id
          ?? question.options[0]?.id
        if (!recommended) continue
        latest = await requirementsApi.answer(id, question.id, { selectedOption: recommended, otherText: null, revision: latest.revision })
      }
      setRequirements(latest)
      if (latest.complete && latest.status === 'APPROVAL_REQUIRED' && !latest.processing) {
        const approved = await requirementsApi.approve(id, latest.revision)
        setRequirements(approved)
        setProject((current) => current ? { ...current, lifecycleStage: 'DESIGN' } : current)
        onApproved()
      }
    } catch (error) {
      setRequirementsError(error instanceof Error ? error.message : 'Could not use the recommended answers.')
    } finally {
      setRequirementsBusy(false)
    }
  }, [id, requirements, setProject, onApproved])

  return { requirements, requirementsBusy, requirementsError, answerRequirement, approveRequirements, skipRequirements }
}
