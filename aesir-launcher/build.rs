//! Embeds the icon and Windows version-info resource into AesirContributor.exe.
//!
//! Windows targets only: on any other host `#[cfg(windows)]` is false, so this
//! is a no-op and `cargo check` / `cargo test` work on Linux. On
//! `windows-latest` the Windows SDK `rc.exe` that `winresource` invokes is
//! present.

fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../aesir-assets/AesirContributor.ico")
            .set("CompanyName", "Project Aesir")
            .set("FileDescription", "Project Aesir Contributor")
            .set("ProductName", "Project Aesir Contributor")
            .set("LegalCopyright", "Project Aesir Contributors")
            .set_language(0x0409) // LANG_EN_US / SUBLANG_EN_US
            .compile()
            .expect("winresource compile");
    }
    println!("cargo:rerun-if-changed=../aesir-assets/AesirContributor.ico");
}
