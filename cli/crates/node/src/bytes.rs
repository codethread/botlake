//! Snapshot input at argument conversion, not in the Rust method body. Reading
//! later JS arguments/fields can invoke JS, which may resize or detach an
//! earlier view. Never borrow a JS backing store across such a call.
use napi::{
    Error, Result, ValueType,
    bindgen_prelude::{FromNapiValue, TypeName, ValidateNapiValue},
    check_status, sys,
};
use std::ptr;

pub struct OwnedBytes(pub Vec<u8>);

impl TypeName for OwnedBytes {
    fn type_name() -> &'static str {
        "Uint8Array"
    }
    fn value_type() -> ValueType {
        ValueType::Object
    }
}
impl ValidateNapiValue for OwnedBytes {}

impl FromNapiValue for OwnedBytes {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        let (mut kind, mut len) = (0, 0);
        let (mut data, mut buffer) = (ptr::null_mut(), ptr::null_mut());
        check_status!(
            unsafe {
                sys::napi_get_typedarray_info(
                    env,
                    value,
                    &mut kind,
                    &mut len,
                    &mut data,
                    &mut buffer,
                    ptr::null_mut(),
                )
            },
            "expected Uint8Array"
        )?;
        let mut ordinary = false;
        check_status!(unsafe { sys::napi_is_arraybuffer(env, buffer, &mut ordinary) })?;
        if !ordinary || kind != sys::TypedarrayType::uint8_array {
            return Err(Error::from_reason(
                "expected Uint8Array with unshared storage",
            ));
        }
        // SAFETY: N-API supplied this live view and byte length. No JS code
        // can run between acquiring and copying its non-shared storage. The
        // zero-length case admits a null pointer, which Rust slices do not.
        let bytes = if len == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(data.cast::<u8>(), len) }.to_vec()
        };
        Ok(Self(bytes))
    }
}
