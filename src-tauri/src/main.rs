#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::var("KAPTAN_HEADLESS").is_ok() {
        kaptan_lib::run_headless();
    } else {
        kaptan_lib::run();
    }
}
