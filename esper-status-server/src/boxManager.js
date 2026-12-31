// Manages connections to ESPER trigger boxes for the status server.
//
// Responsibilities:
//   - Enumerate candidate serial ports (FTDI devices).
//   - Serialize operations so two requests never share one serial line.
//   - Bound every wait with a timeout so a request always settles.
//   - Always close the connection afterward, even on failure.
//
// Robustness note: the esper-photo-control library connects automatically in
// its constructor and, when a port is not a valid trigger box (or does not
// respond), surfaces the failure as an *unhandled promise rejection* because
// its internal `.then()` does not catch it. This manager therefore bounds each
// wait with its own timeout, and the server installs a global
// `unhandledRejection` guard so one bad port can never crash the process.

import ESPER from 'esper-photo-control'

const DEFAULT_TIMEOUT_MS = 10000

export class BoxManager {
  /**
   * @param {object} [options]
   * @param {(port: string) => object} [options.createBox] Factory that returns a
   *        box object implementing the TriggerBox interface (real or mock).
   *        Defaults to constructing a real `ESPER.TriggerBox`.
   * @param {() => Promise<string[]>} [options.listPorts] Port enumerator.
   *        Defaults to `ESPER.listPossibleTriggerBoxes`.
   * @param {number} [options.timeoutMs] Per-operation timeout in milliseconds.
   */
  constructor ({ createBox, listPorts, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.createBox = createBox ?? ((port) => new ESPER.TriggerBox(port))
    this.listPorts = listPorts ?? (() => ESPER.listPossibleTriggerBoxes())
    this.timeoutMs = timeoutMs
    this._mutexes = new Map()
  }

  /**
   * Returns a per-key mutex that runs async functions one at a time, so
   * operations on the same trigger box never overlap on the serial line.
   * @param {string} key
   */
  _mutexFor (key) {
    if (!this._mutexes.has(key)) {
      let tail = Promise.resolve()
      this._mutexes.set(key, {
        run (fn) {
          const result = tail.then(fn)
          // Keep the chain alive even if a previous operation failed.
          tail = result.catch(() => {})
          return result
        }
      })
    }
    return this._mutexes.get(key)
  }

  /**
   * Connect to the box on `port`, wait until it is ready, run `fn(box)`, then
   * close the connection. All bounded by `timeoutMs`. Concurrent calls for the
   * same port are queued; different ports run in parallel.
   * @param {string} port Serial port path of the trigger box.
   * @param {(box: object) => Promise<unknown>} fn Work to perform on the box.
   * @returns {Promise<unknown>} Resolves with whatever `fn` returns.
   */
  async withBox (port, fn) {
    return this._mutexFor(port).run(() => this._operate(port, fn))
  }

  async _operate (port, fn) {
    let box = null
    try {
      box = this.createBox(port)
      await this._waitUntilReady(box, port)
      return await this._withTimeout(
        Promise.resolve(fn(box)),
        `operation on box at ${port}`
      )
    } finally {
      if (box) await this._safeClose(box)
    }
  }

  /** Resolves when the box emits 'ready', or rejects on timeout. */
  _waitUntilReady (box, port) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        box.removeListener('ready', onReady)
        reject(new Error(`Box at ${port} did not become ready within ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      const onReady = () => {
        clearTimeout(timer)
        resolve()
      }
      box.once('ready', onReady)
    })
  }

  /** Rejects if `promise` has not settled within `timeoutMs`. */
  _withTimeout (promise, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out after ${this.timeoutMs}ms: ${label}`))
      }, this.timeoutMs)
      promise.then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) }
      )
    })
  }

  async _safeClose (box) {
    try {
      if (typeof box.close === 'function') await box.close()
    } catch {
      // Closing a box that failed to connect can throw; ignore it.
    }
  }
}

export default BoxManager
