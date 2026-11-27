# ADE Windows desktop helper

Build from the ADE root with `npm run desktop:build` (or `powershell -NoProfile -File scripts/Build-Desktop.ps1`). Requires Windows and .NET SDK 10; the framework-dependent executable requires Microsoft Windows Desktop Runtime 10. No NuGet packages or other application binaries are used. Build output lives in this directory's `bin/Release/net10.0-windows`.

The JSON-line interface supports windows, capture, click, type, keys and scroll. Original checks for visible/non-minimized windows, protected app windows, valid coordinates, foreground focus, supported keys, capped scroll delta and Windows input rejection are preserved. ADE monitor and Pi terminal windows are also protected. Windows access restrictions are never elevated or bypassed.

Source provenance: Program.cs and AdeDesktop.csproj were extracted from the user's local TriadFlow app desktop source on 2026-11-02 under the requested ADE separation. No license file or copyright header was present in that directory or its application/root directories; no third-party license grant is inferred. Original files are unchanged. The ADE copy is maintained and built independently; it does not load the original app or its output binaries.
