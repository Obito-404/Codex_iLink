# Codex iLink

[简体中文](./README.md) · [Windows download](https://github.com/Obito-404/Codex_iLink/releases/latest) · [npm](https://www.npmjs.com/package/codex-ilink) · [Release notes](https://github.com/Obito-404/Codex_iLink/releases/tag/v0.1.0)

**Continue your Codex Desktop tasks from WeChat.** Your Windows PC runs the work. You can start a task, send files, review approval requests, and follow up in an existing conversation without hosting a separate server.

## Reply across projects

When two projects send results to the same WeChat chat, long-press the result you want and choose **Quote** (引用). Send `st` to check the target without switching. Quote the original result again and send your follow-up to continue that session. Subsequent messages stay there until you switch, exit, or the session times out.

The local mapping lasts 30 days and applies to eligible results received after upgrading. If iLink cannot match a quote, select a project and session manually.

## Quick start

Use Windows 10 or 11 x64, PowerShell, and a signed-in Codex Desktop installation. The bundled Codex runtime must be at least `0.144.2`. Later release series may show a compatibility warning. Keep the PC awake, online, and signed in. Locking the screen is fine.

Choose one installation method.

**Standalone EXE** · Includes Node.js. Download the EXE and its SHA-256 file from the [same release](https://github.com/Obito-404/Codex_iLink/releases/latest). Verify the checksum and GitHub build attestation. Rename the program to `ilink.exe`, put it in a permanent folder, and add that folder to your user PATH so Desktop can find the command. The [PowerShell installer](https://github.com/Obito-404/Codex_iLink/blob/v0.1.0/scripts/install.ps1) can also download the stable build, check its hash, and set the PATH.

> [!IMPORTANT]
> The v0.1.0 EXE is unsigned. Windows may display an unknown publisher warning. This release passed 605 automated tests. Full Windows 10/11 clean-machine and live WeChat end-to-end acceptance was deferred.

**npm** · Requires Node.js `>=22.23.1`. Version `22.23.1` is the tested build.

```powershell
npm install --global codex-ilink@latest
```

1. Reopen PowerShell and Codex Desktop. Run `ilink setup` and scan the QR code with WeChat if prompted. Setup installs the Guard plugin, configures startup at sign-in, and starts the local Bridge.
2. Refresh or restart Desktop. Review the source and commands for **Codex iLink Guard** (`codex-ilink-probe`) on the Hooks trust page. Approve the expected hooks manually.
3. In a project folder, run `ilink doctor` and `ilink status`. Check that the Bridge is running and all five hooks are enabled and trusted.
4. Send `p` to your bot in WeChat. Send `p2` to select the second project in the list.

| WeChat message | Action |
| --- | --- |
| `p`, then `p2` | List projects and select the second one |
| `s`, then `s1` | List sessions and open the first one |
| `new` or `exit` | Start a new session or return to the main chat |
| `st` | Check the current session and tasks |
| `stats` | Check delivery, queue waits, and quote matching over the last 24 hours |
| `help` | Show all commands |

## Upgrade and troubleshoot

Before upgrading from a preview, let tasks finish, run `ilink stop`, and back up the local state database. Install the new build using the same method and rerun `ilink setup`. Version 0.1.0 upgrades the database to schema v20. Older builds cannot read it.

If WeChat replies stop arriving, run `ilink status` and `ilink stats` on the PC. An API acknowledgement does not confirm delivery to your phone. Use `ilink retry-replies` to resend isolated command replies without executing the commands again.

Only private messages from the paired user are accepted. Sessions keep the original project permissions. Remove credentials, QR codes, chat text, and local paths from reports. Report vulnerabilities privately through the [security policy](./SECURITY.md).

[User guide in Chinese](./docs/user-guide.md) · [Issues](https://github.com/Obito-404/Codex_iLink/issues/new/choose) · [Contributing](https://github.com/Obito-404/Codex_iLink/blob/main/CONTRIBUTING.md) · [MIT license](./LICENSE)
