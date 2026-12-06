# Tiered gates. Requires `just` (cargo install just) or run the commands directly.
#   just check    ~2-3s   tokens + lint + types + unit tests
#   just gate     ~10-15s check + build + Playwright
#   just desktop  only when src-tauri changes; requires the Rust toolchain

check:
    bun run check

gate:
    bun run gate

e2e:
    bun run build && bunx playwright test

desktop:
    cargo test --manifest-path src-tauri/Cargo.toml && bun run tauri build
