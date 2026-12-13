#[cfg(target_os = "macos")]
mod mac {
    use core_foundation::{
        base::TCFType,
        boolean::CFBoolean,
        dictionary::{CFDictionary, CFDictionaryRef},
        string::CFString,
    };
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    pub fn missing() -> Vec<&'static str> {
        let mut result = Vec::new();
        if !unsafe { AXIsProcessTrusted() } {
            result.push("accessibility");
        }
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            result.push("screenRecording");
        }
        result
    }
    pub fn request_ax() {
        let options = CFDictionary::from_CFType_pairs(&[(
            CFString::new("AXTrustedCheckOptionPrompt"),
            CFBoolean::true_value(),
        )]);
        unsafe {
            AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
        }
    }
    pub fn request_screen() {
        unsafe {
            CGRequestScreenCaptureAccess();
        }
    }
}
#[cfg(target_os = "macos")]
pub use mac::missing;
#[cfg(not(target_os = "macos"))]
pub fn missing() -> Vec<&'static str> {
    Vec::new()
}
#[tauri::command]
pub async fn request_computer_use_accessibility() {
    #[cfg(target_os = "macos")]
    mac::request_ax();
}
#[tauri::command]
pub async fn request_computer_use_screen() {
    #[cfg(target_os = "macos")]
    mac::request_screen();
}
