use tauri::Manager;

#[tauri::command]
pub fn set_caption_colors(
    window: tauri::WebviewWindow,
    background: Option<tauri::window::Color>,
    foreground: Option<tauri::window::Color>,
) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Dwm::{
        DWMWA_CAPTION_COLOR, DWMWA_COLOR_DEFAULT, DWMWA_TEXT_COLOR, DwmSetWindowAttribute,
    };
    if !matches!(window.label(), "main" | "preview") {
        return Ok(());
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0;
    for (attribute, color) in [
        (DWMWA_CAPTION_COLOR, background),
        (DWMWA_TEXT_COLOR, foreground),
    ] {
        let value = color.map_or(DWMWA_COLOR_DEFAULT, |c| {
            u32::from_le_bytes([c.0, c.1, c.2, 0])
        });
        let result = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute as u32,
                (&raw const value).cast(),
                std::mem::size_of_val(&value) as u32,
            )
        };
        // Windows 10 does not implement the per-window caption color attributes.
        if result == windows_sys::Win32::Foundation::E_INVALIDARG {
            return Ok(());
        }
        if result < 0 {
            return Err(format!("DwmSetWindowAttribute({attribute}): {result:#x}"));
        }
    }
    Ok(())
}

fn set_taskbar_identity(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use windows::Win32::Storage::EnhancedStorage::{
        PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand,
        PKEY_AppUserModel_RelaunchDisplayNameResource, PKEY_AppUserModel_RelaunchIconResource,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::UI::Shell::PropertiesSystem::{
        IPropertyStore, SHGetPropertyStoreForWindow,
    };

    let exe = std::env::current_exe()?;
    let icon = window
        .path()
        .resource_dir()?
        .join("filo-launcher-rounded.ico");
    let icon_location = format!("{},0", icon.display());
    let command = format!("\"{}\"", exe.display());
    let display_name = format!("@{},-101", exe.display());
    let store: IPropertyStore = unsafe { SHGetPropertyStoreForWindow(window.hwnd()?)? };
    // Setting the ID last tells Explorer to refresh the whole taskbar group.
    for (key, value) in [
        (PKEY_AppUserModel_RelaunchCommand, command.as_str()),
        (
            PKEY_AppUserModel_RelaunchDisplayNameResource,
            display_name.as_str(),
        ),
        (
            PKEY_AppUserModel_RelaunchIconResource,
            icon_location.as_str(),
        ),
        (PKEY_AppUserModel_ID, window.config().identifier.as_str()),
    ] {
        unsafe {
            store.SetValue(&key, &PROPVARIANT::from(value))?;
        }
    }
    unsafe {
        store.Commit()?;
    }
    Ok(())
}

pub fn configure_windows_chrome(
    main: &tauri::WebviewWindow,
) -> Result<(), Box<dyn std::error::Error>> {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        ICON_BIG, LoadIconW, SendMessageW, WM_SETICON,
    };
    let hwnd = main.hwnd()?.0;
    if let Err(error) = set_taskbar_identity(main) {
        eprintln!("Failed to set taskbar identity: {error}");
    }
    // The taskbar uses the executable's shared launcher icon. ICON_SMALL belongs to Tauri.
    unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        let resource = tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID as usize as *const u16;
        let icon = LoadIconW(module, resource);
        if !icon.is_null() {
            SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, icon as isize);
        }
    }
    Ok(())
}
