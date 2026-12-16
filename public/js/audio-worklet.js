/**
 * Full-duplex sample-accurate AudioWorkletProcessor.
 * - Tracks monotonic integer sampleIndex (+frameCount per process call).
 * - Batches raw mic PCM into 512-sample transferable chunks.
 * - Schedules playback buffers at exact sample indices (zero mic-to-speaker passthrough).
 */

class LatencyProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sampleIndex = 0;
    this.batchSize = 512;
    this.batchBuf = new Float32Array(this.batchSize);
    this.batchPos = 0;
    this.batchStartSample = 0;
    this.batchContextTime = 0;
    this.queue = [];

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'schedule_playback') {
        const samples =
          msg.samples instanceof Float32Array ? msg.samples : Float32Array.from(msg.samples || []);
        const requested = msg.startSample;
        const actualStart =
          typeof requested === 'number' && Number.isFinite(requested) && requested >= this.sampleIndex
            ? Math.round(requested)
            : this.sampleIndex;
        const chirpOffset = Number.isFinite(msg.chirpOffsetSamples)
          ? Math.round(msg.chirpOffsetSamples)
          : 0;
        const chirpStartSample = actualStart + chirpOffset;
        const endSample = actualStart + samples.length;

        this.queue.push({
          id: msg.id,
          samples,
          startSample: actualStart,
          endSample,
        });

        this.port.postMessage({
          type: 'playback_scheduled',
          id: msg.id,
          actualStartSample: actualStart,
          chirpStartSample,
          endSample,
          sampleIndex: this.sampleIndex,
          contextTime: currentTime,
          sampleRate,
        });
      } else if (msg.type === 'clear_queue') {
        this.queue.length = 0;
      } else if (msg.type === 'ping_clock') {
        this.port.postMessage({
          type: 'clock_anchor',
          sampleIndex: this.sampleIndex,
          contextTime: currentTime,
          sampleRate,
        });
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    const frameCount = output && output[0] ? output[0].length : 128;
    const blockStart = this.sampleIndex;
    const blockEnd = blockStart + frameCount;

    // 1. Capture mic input (channel 0) into 512-sample chunks
    const input = inputs[0];
    const inChan = input && input[0] ? input[0] : null;
    let srcOffset = 0;
    while (srcOffset < frameCount) {
      if (this.batchPos === 0) {
        this.batchStartSample = blockStart + srcOffset;
        this.batchContextTime = currentTime;
      }
      const space = this.batchSize - this.batchPos;
      const take = Math.min(space, frameCount - srcOffset);
      if (inChan) {
        this.batchBuf.set(inChan.subarray(srcOffset, srcOffset + take), this.batchPos);
      } else {
        this.batchBuf.fill(0, this.batchPos, this.batchPos + take);
      }
      this.batchPos += take;
      srcOffset += take;

      if (this.batchPos === this.batchSize) {
        const completed = this.batchBuf;
        this.port.postMessage(
          {
            type: 'audio_chunk',
            startSampleIndex: this.batchStartSample,
            contextTime: this.batchContextTime,
            sampleRate,
            samples: completed,
          },
          [completed.buffer]
        );
        this.batchBuf = new Float32Array(this.batchSize);
        this.batchPos = 0;
      }
    }

    // 2. Render scheduled playback buffers ONLY (never loop mic input to output)
    if (output && output.length > 0) {
      for (let ch = 0; ch < output.length; ch++) {
        output[ch].fill(0);
      }
      const out0 = output[0];

      if (this.queue.length > 0) {
        for (let q = this.queue.length - 1; q >= 0; q--) {
          const item = this.queue[q];
          const overlapStart = Math.max(blockStart, item.startSample);
          const overlapEnd = Math.min(blockEnd, item.endSample);

          if (overlapEnd > overlapStart) {
            for (let s = overlapStart; s < overlapEnd; s++) {
              out0[s - blockStart] += item.samples[s - item.startSample];
            }
          }

          if (blockEnd >= item.endSample) {
            this.queue.splice(q, 1);
            this.port.postMessage({
              type: 'playback_done',
              id: item.id,
              endSample: item.endSample,
            });
          }
        }

        for (let ch = 1; ch < output.length; ch++) {
          output[ch].set(out0);
        }
      }
    }

    this.sampleIndex = blockEnd;
    return true;
  }
}

registerProcessor('latency-processor', LatencyProcessor);
