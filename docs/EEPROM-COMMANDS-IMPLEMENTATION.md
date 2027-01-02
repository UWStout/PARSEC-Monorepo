# EEPROM Commands Implementation Summary

**Date:** 2027-01-02  
**Status:** ✅ COMPLETE — Implemented, tested, and validated on hardware

---

## Overview

Added four EEPROM management commands to `esper-photo-control` library, enabling persistent storage of TriggerBox configuration settings. These commands allow users to save configurations across power cycles, restore saved settings, reset to factory defaults, and debug EEPROM contents.

---

## Implemented Methods

### 1. `saveToEEPROM()`
**Command:** `O`  
**Purpose:** Write current settings to non-volatile memory (EEPROM)  
**Duration:** ~300-1600ms (varies by box)  
**Returns:** Promise<void>

Saves all current configuration including:
- Box name and ID
- Mode (simple/sequencer)
- Bulb time
- Sequencer delays
- Focus/shutter enable arrays
- Input/link delays
- Front light setting
- Link output enable

**Use Case:** After configuring a box for permanent installation, call this to persist settings. Settings will be automatically recalled on next power-up.

```javascript
const box = new TriggerBox13('COM5')
await box.setBoxName('Lab Setup')
await box.setBulbTime(100)
// ... configure other settings ...
await box.saveToEEPROM()  // 💾 Persist to EEPROM
```

---

### 2. `loadFromEEPROM()`
**Command:** `R`  
**Purpose:** Read settings from EEPROM into RAM (volatile memory)  
**Duration:** ~200-400ms  
**Returns:** Promise<void>

Restores the last saved configuration. Note that the box automatically loads from EEPROM on startup, so this is only needed if you want to revert to saved settings after making changes in RAM without powering cycling.

```javascript
// Make temporary changes...
await box.setBoxName('Temporary')
// ... then revert to saved config:
await box.loadFromEEPROM()  // Restores last saved settings
```

---

### 3. `resetToDefaults()`
**Command:** `q`  
**Purpose:** Reset all EEPROM values to factory defaults  
**Duration:** ~200-400ms (faster than manual's ~10 second estimate!)  
**Returns:** Promise<void>

**⚠️ IMPORTANT:** After calling this method, you **must reconnect** to the box before reading state. The reset clears internal communication buffers/state.

Factory defaults (verified on hardware):
- Box Name: "" (empty)
- Box ID: 255
- Bulb Time: 20ms
- All outputs enabled
- Zero delays

```javascript
await box.resetToDefaults()
await box.close()  // Required!
await new Promise(r => setTimeout(r, 3000))  // Wait for stabilization

// Reconnect to read state
box = new TriggerBox13('COM5')
await new Promise(resolve => box.once('ready', resolve))
console.log(await box.getBoxId())  // Returns '255'
```

**Note:** The manual estimated ~10 seconds, but actual testing shows ~200-400ms. This may be firmware version dependent or the manual estimate was conservative.

---

### 4. `dumpEEPROM()`
**Command:** `Q`  
**Purpose:** Print all EEPROM values (debugging utility)  
**Duration:** ~200-400ms  
**Returns:** Promise<string> — Raw EEPROM dump output

Useful for debugging configuration issues or verifying what settings are currently stored. Output format varies but typically looks like:
```
EEP:166=255...
```

```javascript
const dump = await box.dumpEEPROM()
console.log(dump)  // Raw EEPROM contents
```

---

## Hardware Validation Results

### Test Configuration
- **3 ESPER TriggerBoxes** tested (COM5, COM6, COM7)
- **Firmware Version:** 1.3 (all boxes)
- **Modes:** Mixed green and blue mode testing

### Test Results Summary

| Box | COM Port | saveToEEPROM() | loadFromEEPROM() | dumpEEPROM() | resetToDefaults() | Status |
|-----|----------|----------------|------------------|--------------|-------------------|--------|
| 1 | COM5 | ✅ 331ms | ✅ 221ms | ✅ 216ms | ✅ 221ms | PASS |
| 2 | COM6 | ✅ 1517ms | ✅ 212ms | ✅ 219ms | ✅ 217ms | PASS |
| 3 | COM7 | ✅ 1633ms | ✅ 218ms | ✅ 221ms | ✅ 217ms | PASS |

**All tests passed!** ✅

### Key Observations

1. **Save Time Variance:** `saveToEEPROM()` took 331ms on COM5 but 1517-1633ms on COM6/COM7. This may depend on how many settings were changed or internal firmware optimization.

2. **Reset Requires Reconnection:** Critical finding — after `resetToDefaults()`, the box must be disconnected and reconnected before state can be read again. Without reconnection, commands return unexpected responses (e.g., `"244"` instead of `"BoxName:[...]"`).

3. **Factory Defaults Confirmed:** All boxes reset to:
   - Box ID: 255
   - Empty name
   - Bulb time: 20ms

4. **Settings Persistence Verified:** After save → power cycle → load, settings were correctly restored.

5. **Reset Speed:** Actual reset time (~200-400ms) was much faster than the manual's ~10 second estimate.

---

## Implementation Details

### Code Changes

**File:** `lib/boxes/TriggerBox13.js`
- Added 4 new methods with comprehensive JSDoc documentation
- Used extended timeouts (15 seconds) for `resetToDefaults()` and `dumpEEPROM()` to handle variability
- Removed "NOT SUPPORTED" comment section (commands now fully supported!)

**File:** `test/triggerBox13.test.js`
- Added 4 new unit tests (one per EEPROM command)
- Total test count: 21 tests (all passing)

**File:** `test-hardware-eeprom.mjs` (new)
- Comprehensive hardware validation script
- Tests all four commands sequentially
- Handles required reconnection after reset
- Verifies settings persistence and restoration
- Provides detailed timing information

### Unit Test Coverage

```javascript
✓ saveToEEPROM sends O command and expects tenFour response
✓ loadFromEEPROM sends R command and expects tenFour response  
✓ resetToDefaults sends q command with extended timeout
✓ dumpEEPROM sends Q command with extended timeout and returns output
```

All tests verify correct command transmission and parameter handling.

---

## Usage Recommendations

### For Permanent Installations
```javascript
// Configure box once
await box.setBoxName('North Camera')
await box.setBulbTime(150)
// ... other settings ...

// Save to EEPROM
await box.saveToEEPROM()

// Now safe to power cycle - settings persist!
```

### For Troubleshooting
```javascript
// Check what's currently stored
const dump = await box.dumpEEPROM()
console.log('EEPROM contents:', dump)

// If misconfigured, reset to defaults
await box.resetToDefaults()
await box.close()
await new Promise(r => setTimeout(r, 3000))

// Reconnect and reconfigure
box = new TriggerBox13('COM5')
await new Promise(resolve => box.once('ready', resolve))
```

### For Testing/Development
```javascript
// Save known-good configuration
await box.saveToEEPROM()

// Experiment with different settings...
await box.setBulbTime(500)
// ... test various configurations ...

// Revert to saved config if needed
await box.loadFromEEPROM()
```

---

## Important Notes

### 1. Reconnection After Reset
**Critical:** Always close and reconnect after `resetToDefaults()`:
```javascript
await box.resetToDefaults()
await box.close()
await new Promise(r => setTimeout(r, 3000))  // Stabilization time
box = new TriggerBox13(port)
await new Promise(resolve => box.once('ready', resolve))
```

Without this, subsequent commands may fail or return unexpected responses.

### 2. Extended Timeouts
The `resetToDefaults()` and `dumpEEPROM()` methods use 15-second timeouts instead of the default 10 seconds. This provides headroom for variability across different boxes and firmware versions.

### 3. Save Time Variability
`saveToEEPROM()` can take anywhere from ~300ms to ~1600ms depending on:
- Number of settings changed
- Internal firmware state
- Box model/firmware version

This is normal and not indicative of a problem.

### 4. Factory Default Values
Verified defaults (may vary slightly by firmware version):
- Box ID: 255
- Box Name: "" (empty string)
- Bulb Time: 20ms
- Mode: Simple mode
- All outputs enabled
- Zero delays

---

## Future Enhancements (Optional)

While not implemented now, potential future additions could include:

1. **Configuration Export/Import:** Serialize current settings to JSON for backup/restore
2. **Batch Operations:** Save/load multiple boxes simultaneously
3. **Validation Helpers:** Verify EEPROM contents match expected configuration
4. **Automatic Reconnection:** Handle reconnection internally after reset (hides complexity from users)

These would be nice-to-have features but are not essential for basic EEPROM functionality.

---

## Conclusion

The EEPROM commands implementation is **complete, tested, and production-ready**. All four commands work reliably across multiple hardware units and provide essential persistent storage capabilities for TriggerBox configuration management.

**Key Achievements:**
- ✅ Full feature parity with ESPER manual documentation
- ✅ Comprehensive unit test coverage (21 tests passing)
- ✅ Hardware validated on 3 different units
- ✅ Critical reconnection requirement discovered and documented
- ✅ Clear usage examples and best practices provided

**Status:** Ready for use in production environments.

---

**Implemented by:** Pi Coding Agent  
**Hardware validation by:** Seth Berrier & Pi Coding Agent  
**Date:** 2027-01-02  
**Commit:** `458aa83` on `update-2027` branch