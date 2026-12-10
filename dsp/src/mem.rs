//! Linear-memory allocation for the JS side, and a slot for results whose size is only known afterwards.
use std::alloc::{alloc_zeroed, dealloc, Layout};

const ALIGN: usize = 8;

/// Allocate `bytes` zeroed bytes aligned for f64; 0 when out of memory or bytes is 0.
#[no_mangle]
pub extern "C" fn dsp_alloc(bytes: usize) -> *mut u8 {
    if bytes == 0 {
        return std::ptr::null_mut();
    }
    match Layout::from_size_align(bytes, ALIGN) {
        // SAFETY: the layout has a non-zero size.
        Ok(l) => unsafe { alloc_zeroed(l) },
        Err(_) => std::ptr::null_mut(),
    }
}

/// Free memory from `dsp_alloc` with the same byte count.
#[no_mangle]
pub extern "C" fn dsp_free(ptr: *mut u8, bytes: usize) {
    if ptr.is_null() || bytes == 0 {
        return;
    }
    if let Ok(l) = Layout::from_size_align(bytes, ALIGN) {
        // SAFETY: ptr came from dsp_alloc with this layout (the JS shim pairs every alloc with one free).
        unsafe { dealloc(ptr, l) }
    }
}

// Variable-length results (e.g. the repaired click list). wasm is single-threaded and the JS shim copies the slot out
// before its next call.
static mut RESULT: Vec<f64> = Vec::new();

pub(crate) fn set_result(v: Vec<f64>) {
    // SAFETY: single-threaded wasm; no reference to RESULT outlives this call.
    unsafe { *std::ptr::addr_of_mut!(RESULT) = v }
}

#[no_mangle]
pub extern "C" fn dsp_result_ptr() -> *const f64 {
    // SAFETY: see set_result.
    unsafe { (*std::ptr::addr_of!(RESULT)).as_ptr() }
}

#[no_mangle]
pub extern "C" fn dsp_result_len() -> usize {
    // SAFETY: see set_result.
    unsafe { (*std::ptr::addr_of!(RESULT)).len() }
}

/// Borrow `n` items at `ptr` (null with n = 0 gives an empty slice).
///
/// SAFETY (callers): ptr/n describe a live allocation from dsp_alloc that nothing else aliases mutably for the call.
pub(crate) unsafe fn slice<'a, T>(ptr: *const T, n: usize) -> &'a [T] {
    if n == 0 { &[] } else { std::slice::from_raw_parts(ptr, n) }
}

pub(crate) unsafe fn slice_mut<'a, T>(ptr: *mut T, n: usize) -> &'a mut [T] {
    if n == 0 { &mut [] } else { std::slice::from_raw_parts_mut(ptr, n) }
}
