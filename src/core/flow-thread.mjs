// @ts-nocheck -- worker-thread entry for the Flow graph (alpha): builds it off the plugin worker's
// main thread, so a big program never blocks the panel's other requests, and so it can be stopped
// (Cancel, the time limit) by terminating the thread.
import { parentPort, workerData } from 'node:worker_threads'
import { runFlowJob } from './flowgraph.mjs'

const post = (message) => parentPort.postMessage(message)
try {
  const graph = runFlowJob(workerData, post)
  post({ type: 'done', graph })
} catch (error) {
  post({ type: 'error', code: error?.code ?? 'failed', message: String(error?.message ?? error) })
}
