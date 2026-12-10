// Rust Drive — example effect plugin whose DSP is Rust compiled to WebAssembly (rust/src/lib.rs → drive.wasm).
// The harness compiles drive.wasm and offers it as gtd.wasm; each effect slot gets its own instance (its own memory and
// filter state). The Rust side owns two 128-frame buffers: copy the block in, process in place, copy it out.
gtd.registerEffect({
  create({ sampleRate }) {
    const dsp = gtd.wasm.instantiate();
    const state = dsp.init(sampleRate);
    const frames = dsp.block_frames();
    const view = () => [
      new Float32Array(dsp.memory.buffer, dsp.left(state), frames),
      new Float32Array(dsp.memory.buffer, dsp.right(state), frames)
    ];
    return {
      process(input, output, n, params) {
        const [bufL, bufR] = view();
        for (let at = 0; at < n; at += frames) {
          const len = Math.min(frames, n - at);
          bufL.set(input[0].subarray(at, at + len));
          bufR.set(input[1].subarray(at, at + len));
          dsp.process(state, len, params.drive, params.tone, params.mix);
          output[0].set(bufL.subarray(0, len), at);
          output[1].set(bufR.subarray(0, len), at);
        }
      }
    };
  }
});
