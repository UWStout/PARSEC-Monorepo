// A simulated ESPER trigger box used to test the status server without any
// hardware attached. It mirrors the esper-photo-control TriggerBox interface
// (events, properties, getters, commands) and records every command issued so
// tests can assert on the exact sequence of operations.

import EventEmitter from 'node:events'

export default class MockTriggerBox extends EventEmitter {
  /**
   * @param {string} portPath Pretend serial port path.
   * @param {object} [options] Overrides for the simulated state/behavior.
   * @param {number} [options.readyDelayMs] Delay before emitting 'ready'
   *        (default 50). Set higher than the manager timeout to simulate a
   *        box that never responds.
   */
  constructor (portPath, options = {}) {
    super()
    this.portPath = portPath
    this.connected = false
    this.mode = options.mode ?? 'blue'
    this.boxId = options.boxId ?? 1

    // Record of commands issued, e.g. [['enableLink', true], ['releaseShutter']]
    this.calls = []

    this._state = {
      boxName: options.boxName ?? `MockBox${options.boxId ?? 1}`,
      bulbTime: options.bulbTime ?? '0100',
      delays: options.delays ?? [10, 20, 30, 40, 50, 60],
      focusOutput: options.focusOutput ?? [true, true, true, false, false, false],
      shutterOutput: options.shutterOutput ?? [false, false, false, true, true, true],
      freeMemory: options.freeMemory ?? 815,
      frontLight: options.frontLight ?? false,
      simpleMode: options.simpleMode ?? true,
      inputDelay: options.inputDelay ?? 0,
      linkDelay: options.linkDelay ?? 0,
      linkEnabled: options.linkEnabled ?? true,
      firmware: options.firmware ?? '1.3'
    }

    const readyDelay = options.readyDelayMs ?? 50
    setTimeout(() => {
      this.connected = true
      this.emit('ready')
    }, readyDelay)
  }

  // --- Getters (mirror TriggerBox13) ---
  async getBoxName () { return this._state.boxName }
  async getBoxId () { return this.boxId }
  async getBulbTime () { return this._state.bulbTime }
  async getSequencerDelays () { return this._state.delays }
  async getFocusOutput () { return this._state.focusOutput }
  async getShutterOutput () { return this._state.shutterOutput }
  async getFreeMemory () { return this._state.freeMemory }
  async isFrontLightEnabled () { return this._state.frontLight }
  async isSimpleMode () { return this._state.simpleMode }
  async isSequencerMode () { return !this._state.simpleMode }
  async getInputDelay () { return this._state.inputDelay }
  async getLinkDelay () { return this._state.linkDelay }
  async isLinkEnabled () { return this._state.linkEnabled }
  async getFirmwareVersion () { return this._state.firmware }

  // --- Commands (record the call, then resolve) ---
  _record (name, ...args) { this.calls.push([name, ...args]) }

  async releaseShutter () { this._record('releaseShutter') }
  async startFocus (waitAfter = 0) { this._record('startFocus', waitAfter) }
  async stopFocus () { this._record('stopFocus') }
  async enableLink (enable) { this._record('enableLink', enable) }

  async setBulbTime (newTime) {
    this._record('setBulbTime', newTime)
    this._state.bulbTime = String(newTime).padStart(4, '0')
  }

  async close () {
    this.connected = false
    this.emit('close')
  }
}
