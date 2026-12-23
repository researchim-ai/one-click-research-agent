import { researchSearchSignature } from './research-workflow'

type Args = Record<string, any>
export type SearchPause = { retryAt: number; skipped: boolean }
export type SearchDisposition = 'skipped' | 'recovered'

/** One queue per active run. Never start searches on a timer after cancellation,
 * during a checkpoint, or after the investigation has moved to synthesis. */
export class SearchDispatch {
  private pending = new Map<string,{args:Args; retryAt:number}>()
  private retried = new Set<string>()
  private openAlexUntil = 0

  pause(args: Args, issue: SearchPause) {
    const key = researchSearchSignature('search_arxiv',args)
    if (this.retried.has(key) || this.pending.size >= 8) return
    this.pending.set(key,{args:{...args},retryAt:issue.retryAt})
  }

  resolve(args: Args) {
    this.pending.delete(researchSearchSignature('search_arxiv',args))
  }

  takeReady(now: number, canRun: (args: Args)=>boolean) {
    for (const [key,item] of this.pending) {
      if (item.retryAt > now || !canRun(item.args)) continue
      this.pending.delete(key)
      this.retried.add(key)
      return item.args
    }
  }

  pauseOpenAlex(until:number) {
    this.openAlexUntil = Math.max(this.openAlexUntil,until)
  }

  openAlexPaused(now:number) {
    return now < this.openAlexUntil
  }

  alternative(args: Args, now:number) {
    // An offset into arXiv results or a fielded arXiv expression has no
    // equivalent in OpenAlex. Keep the date bounds, not arXiv-specific flags.
    if (this.openAlexPaused(now) || Number(args.start ?? 0) !== 0 ||
        /\b(?:ti|au|abs|cat|all|submittedDate):/i.test(args.query)) return
    const {query,from_date,to_date,max_results,output_dir} = args
    const review = /\b(?:surveys?|reviews?|overview|meta-analysis)\b|обзор/i.test(query)
    return {query,from_date,to_date,max_results,output_dir,...(review ? {open_pdf:true} : {})}
  }
}
