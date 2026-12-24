// Computer use settings and the window monitor, handled by the desktop host.
import { invoke } from "@tauri-apps/api/core";

export const requestComputerUseAccessibility = () => invoke("request_computer_use_accessibility");
export const requestComputerUseScreen = () => invoke("request_computer_use_screen");
export const saveComputerUse = enabled => invoke("set_computer_use_enabled", { enabled });
export const openWindowMonitor = () => invoke("open_window_monitor");
