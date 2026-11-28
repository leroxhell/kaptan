# Kaptan

A fast, native multi-cluster Kubernetes desktop client for macOS and Linux, built with Tauri, Rust and React.

## Features

- **Every cluster in one window.** Merged tables across contexts, ⌘K search, per-cluster colour and status.
- **Live resources.** Tables, detail cards with status and rollout, Diagnostics, Events, and a resource graph.
- **YAML editor.** Semantic diff, server-side validation and conflict-safe saving of only the changed fields.
- **Logs, shell and port forward.** Multi-Pod log streams, an exec terminal and one-click port forwarding.
- **Helm releases.** Browse releases, compare values, preview and run upgrades.
- **Node maintenance.** Cordon, uncordon and drain several nodes in a sequential queue with a preview for each.
- **Files in Pods and PVCs.** Browse the container filesystem, preview and download files.
- **AI assistant.** A read-only assistant that works with any OpenAI-compatible endpoint.
- **Island at the screen notch (macOS).** Switch clusters from the top of the screen.

## Requirements

- Node.js 22 or newer, npm
- Rust 1.97.1
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/)

## Development

```bash
npm install
npm run tauri dev
```

## Build

```bash
npm run tauri build
```

The application bundle and the installer appear under `src-tauri/target/release/bundle/`.

## Tests

```bash
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
```
