import type { PageChoice } from './components/TabActions.js'

export interface QuestionDraft {
  step: number
  selections: Record<number, number[]>
  customOpen: Record<number, boolean>
  texts: Record<number, string>
  folded: boolean
}

type ComposerDraft = { text: string; page: PageChoice; createShortcut: boolean }

/** Private to this open panel. Draft text and unsubmitted choices never join
 * the persisted transcript, task summaries or a shared browser store. */
export class ChatDrafts {
  private readonly messages = new Map<string | null, ComposerDraft>()
  private readonly answers = new Map<string, { replyId: string; draft: QuestionDraft }>()

  switch(from: string | null, to: string | null, current: ComposerDraft): ComposerDraft {
    if (from === to) return current
    if (current.text || current.createShortcut) this.messages.set(from, current)
    else this.messages.delete(from)
    const restored = this.messages.get(to)
    this.messages.delete(to)
    return restored ?? { text: '', page: current.page === 'omit' ? 'omit' : 'follow', createShortcut: false }
  }

  answer(conversationId: string | null, replyId: string) {
    if (!conversationId) return
    const previous = this.answers.get(conversationId)
    if (previous?.replyId === replyId) return previous.draft
    const draft: QuestionDraft = { step: 0, selections: {}, customOpen: {}, texts: {}, folded: false }
    this.answers.set(conversationId, { replyId, draft })
    return draft
  }

  forget(id: string) {
    this.messages.delete(id)
    this.answers.delete(id)
  }
}
