class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Int16Array(1600)
    this.offset = 0
    this.phase = 0
    this.sum = 0
    this.samples = 0
    this.muted = false
    this.finished = false
    this.port.onmessage = ({ data }) => {
      if (this.finished) return
      if (data.flush) {
        this.finished = true
        if (this.offset) this.port.postMessage(this.frame.buffer, [this.frame.buffer])
        this.port.postMessage({ flushed: true })
        return
      }
      if (this.muted === data.muted) return
      this.muted = data.muted
      this.frame.fill(0)
      this.offset = this.phase = this.sum = this.samples = 0
      if (!this.muted) this.port.postMessage({ captureResumed: true })
    }
  }

  process(inputs) {
    if (this.finished || this.muted) return true
    const input = inputs[0][0]
    if (!input) return true
    for (const sample of input) {
      this.sum += sample
      this.samples++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      const amplitude = Math.max(-1, Math.min(1, this.sum / this.samples))
      this.frame[this.offset++] = amplitude * (amplitude < 0 ? 32768 : 32767)
      this.sum = 0
      this.samples = 0
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer])
        this.frame = new Int16Array(1600)
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor('capture', Capture)
