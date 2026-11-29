/** Current flattened CDP attachment state; safe to hydrate without replaying unrelated events. */
export interface AttachedTargetInfo {
  sessionId: string
  parentSessionId?: string
  targetInfo: Record<string, unknown> & { targetId: string; type: string }
  waitingForDebugger?: boolean
}

export function updateAttachedTargets(
  targets: Map<string, AttachedTargetInfo>,
  method: string,
  params: Record<string, unknown>,
  parentSessionId?: string,
): void {
  if (method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') {
    const info = params.targetInfo as AttachedTargetInfo['targetInfo'] | undefined
    if (!info || typeof info.targetId !== 'string' || typeof info.type !== 'string') return
    targets.set(params.sessionId, {
      sessionId: params.sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      targetInfo: { ...info },
      ...(typeof params.waitingForDebugger === 'boolean' ? { waitingForDebugger: params.waitingForDebugger } : {}),
    })
  } else if (method === 'Target.targetInfoChanged') {
    const info = params.targetInfo as Record<string, unknown> | undefined
    if (!info || typeof info.targetId !== 'string') return
    for (const target of targets.values()) {
      if (target.targetInfo.targetId === info.targetId) {
        target.targetInfo = { ...target.targetInfo, ...info }
      }
    }
  } else if (method === 'Target.detachedFromTarget' || method === 'Target.targetDestroyed') {
    const removed = new Set<string>()
    if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      // A delayed detach may name a target that already has a new session.
      removed.add(params.sessionId)
    } else if (typeof params.targetId === 'string') {
      for (const target of targets.values()) {
        if (target.targetInfo.targetId === params.targetId) removed.add(target.sessionId)
      }
    }
    let changed = true
    while (changed) {
      changed = false
      for (const target of targets.values()) {
        if (target.parentSessionId && removed.has(target.parentSessionId) && !removed.has(target.sessionId)) {
          removed.add(target.sessionId)
          changed = true
        }
      }
    }
    for (const id of removed) targets.delete(id)
  }
}
