fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    tauri_winres::WindowsResource::new()
        .set_icon("assets/icon.ico")
        .set("ProductName", "StreamBadge")
        .set("OriginalFilename", "StreamBadge.exe")
        .compile()
        .expect("Cannot compile Windows resources");
}
