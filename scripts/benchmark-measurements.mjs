// Instrumentation shared by deterministic workflow evaluations. No model is invoked here.
export function createMeasurementRecorder({ now = () => performance.now(), wall = () => new Date().toISOString() } = {}) {
  const tasks = []
  const trace = []
  let active = null
  return {
    tasks,
    trace,
    async call(name, execute) {
      if (!active) throw new Error('Measured browser calls require an active task')
      const entry = { task_id: active, tool_name: name, started_at: wall(), error: null }
      const start = now()
      try {
        const result = await execute()
        if (result?.isError) entry.error = result.content?.map((part) => part.text || '').join('\n') || 'Tool returned isError'
        return result
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error)
        throw error
      } finally {
        entry.finished_at = wall()
        entry.elapsed_seconds = (now() - start) / 1000
        trace.push(entry)
      }
    },
    async task(id, name, execute) {
      if (active) throw new Error('Measured tasks must run sequentially')
      active = id
      const offset = trace.length
      const started_at = wall()
      const start = now()
      let extra = {}
      let error = null
      try {
        extra = await execute() || {}
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught)
      } finally {
        const calls = trace.slice(offset)
        const wall_seconds = (now() - start) / 1000
        tasks.push({ ...extra, id, name, passed: error === null, error,
          started_at, finished_at: wall(), durationMs: wall_seconds * 1000,
          metrics: {
            wall_seconds,
            tool_seconds: calls.reduce((sum, call) => sum + call.elapsed_seconds, 0),
            tool_calls: calls.length,
            tool_errors: calls.filter((call) => call.error !== null).length,
            wrong_actions: null,
            model_tool_roundtrips: null,
          },
          unavailable: {
            wrong_actions: 'Business-level wrong actions are not instrumented by this fixture suite; tool errors are counted separately.',
            model_tool_roundtrips: 'Deterministic script execution; no model was invoked. Tool calls are not model roundtrips.',
          },
        })
        active = null
      }
    },
  }
}
