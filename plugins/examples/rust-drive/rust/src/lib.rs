//! Rust Drive: the DSP of an example GreanTeaDawy effect plugin. Build with
//!   cargo build --release --target wasm32-unknown-unknown
//! and copy target/wasm32-unknown-unknown/release/rust_drive.wasm to ../drive.wasm.
//! No std and no imports: the module only computes, on buffers in its own memory.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const FRAMES: usize = 128;

pub struct Drive {
    left: [f32; FRAMES],
    right: [f32; FRAMES],
    coef: f32,
    lp: [f32; 2],
}

// One state per instance: the plugin JS creates a new wasm instance for every effect slot.
static mut STATE: Drive = Drive { left: [0.0; FRAMES], right: [0.0; FRAMES], coef: 0.0, lp: [0.0; 2] };

fn state(_handle: usize) -> &'static mut Drive {
    // SAFETY: one instance per effect slot, called from one audio thread; no other reference is alive during a call.
    unsafe { &mut *core::ptr::addr_of_mut!(STATE) }
}

/// Rounded saturation: x(27 + x²)/(27 + 9x²) is close to tanh for |x| < 3 and is clamped beyond.
fn soft_clip(x: f32) -> f32 {
    let x = x.clamp(-3.0, 3.0);
    x * (27.0 + x * x) / (27.0 + 9.0 * x * x)
}

#[no_mangle]
pub extern "C" fn init(sample_rate: f32) -> usize {
    let s = state(0);
    // one-pole low-pass at ~800 Hz splits the tilt EQ into lows and highs
    s.coef = 1.0 - libm_exp(-2.0 * core::f32::consts::PI * 800.0 / sample_rate);
    s.lp = [0.0; 2];
    0
}

#[no_mangle]
pub extern "C" fn block_frames() -> usize {
    FRAMES
}

#[no_mangle]
pub extern "C" fn left(handle: usize) -> *mut f32 {
    state(handle).left.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn right(handle: usize) -> *mut f32 {
    state(handle).right.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn process(handle: usize, frames: usize, drive: f32, tone: f32, mix: f32) {
    let s = state(handle);
    let gain = 1.0 + drive * 9.0;
    let makeup = 1.0 / soft_clip(gain).max(1e-3) * soft_clip(1.0);
    let n = frames.min(FRAMES);
    for (ch, buf) in [&mut s.left, &mut s.right].into_iter().enumerate() {
        for x in buf[..n].iter_mut() {
            let dry = *x;
            s.lp[ch] += s.coef * (dry - s.lp[ch]);
            let low = s.lp[ch];
            let tilted = low * (1.0 - tone * 0.5) + (dry - low) * (1.0 + tone * 0.5);
            let wet = soft_clip(tilted * gain) * makeup;
            *x = dry * (1.0 - mix) + wet * mix;
        }
    }
}

/// e^x for the filter coefficient (no_std has no libm): range reduction by ln 2 and a short series.
fn libm_exp(x: f32) -> f32 {
    let k = (x * core::f32::consts::LOG2_E) as i32 - if x < 0.0 { 1 } else { 0 };
    let r = x - k as f32 * core::f32::consts::LN_2;
    let p = 1.0 + r * (1.0 + r * (0.5 + r * (1.0 / 6.0 + r * (1.0 / 24.0 + r * (1.0 / 120.0)))));
    p * f32::from_bits(((k + 127).clamp(1, 254) as u32) << 23)
}
