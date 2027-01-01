# Weport

[![Latest release](https://img.shields.io/github/v/release/Panther114/Weport?label=latest%20release)](https://github.com/Panther114/Weport/releases/latest)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-informational)](#installation)

[中文](README.md) | **English**

Weport is a local WeChat chat history tool for reading, searching, exporting, archiving and analysing one's own WeChat 4.x data. Reading, search, export and statistics run entirely on the local machine; chat content is not sent to any service for these functions.

![Weport feature overview (in Chinese)](docs/media/weport-infographic.png)

**Downloads:** [Latest release](https://github.com/Panther114/Weport/releases/latest) · [All releases](https://github.com/Panther114/Weport/releases) · [Release notes (Chinese)](RELEASE_NOTES.md)

> The screenshots on this page are taken from a real account. Contact and group names are replaced with fictitious names, message, Moments and note text is replaced with sample sentences, and avatars and images are blurred.
>
> The interface is available in nine languages, selectable in Settings. Interface labels below are given in Chinese, followed by an English translation.

## Installation

| Platform | Package | Notes |
|---|---|---|
| Windows 10/11 x64 | `Weport-<version>-Setup.exe` | Run the installer |
| macOS Apple Silicon | `.dmg` / `.zip` | Intel Macs are not supported; first-launch permissions are described in the installation guide |
| Linux x64 | `.deb` / `.AppImage` / `.tar.gz` | Key extraction requires administrator authorisation; see the installation guide |

[macOS and Linux installation guide (Chinese)](docs/platform-installation.md)

## Connecting to WeChat

1. Open Weport and go to 「连接微信」 (Connect WeChat). The WeChat data directory `xwechat_files` is usually detected automatically.
2. Select the WeChat account to read.
3. If a database key is already available, paste it and connect. Otherwise, obtain one as described in the next section.

After a successful connection, chats can be read and searched. If the connection fails, open 「设置 → 诊断」 (Settings → Diagnostics) and follow the result of each check. Do not delete the data directory or configuration files.

### Obtaining the Database Key

The WeChat chat databases are encrypted, and Weport requires the database key to read them. This key is not the WeChat login password.

1. In the WeChat desktop client, open 「设置 → 通用」 (Settings → General), turn off 「自动登录」 (automatic login), and log out.
2. In Weport, click 「提取密钥」 (Extract key) and wait until 「已准备就绪」 (Ready) is shown.
3. Log in to the WeChat desktop client by scanning the QR code with the phone. Weport obtains the key during login and fills it in automatically.
4. Click 「确认密钥并连接」 (Confirm key and connect).

The key is stored on the local machine and does not need to be obtained again.

## Features

### Chat Reader

Chat history can be read by conversation and by time. Quoted messages can be opened at the original message, messages can be marked, and selected passages can be copied. Clicking the time next to a message opens the action menu.

![Chat reader](docs/screenshots/reader.png)

### Search

Messages can be searched across conversations and filtered by account, conversation, date, sender and message type. Each result opens the original message directly.

Semantic search finds content with a similar meaning expressed in different words. It is optional and requires configuring a local embedding model and building an index under 「设置 → 语义搜索」 (Settings → Semantic search).

![Search](docs/screenshots/search.png)

### Export

The export page selects conversations, a time range (to the second), an export format and a destination, and determines whether images, videos, voice messages, stickers and files are included. Export can be limited to conversations that are not muted.

| Format | Purpose |
|---|---|
| TXT | Plain-text reading |
| HTML | Reading in a browser, including available attachments |
| JSON | Complete message fields for programmatic processing |
| XLSX | Organisation and statistics in a spreadsheet |
| Markdown | Reading and organisation in note-taking applications |
| ChatLab / JSONL / Arkme JSON | Import into applications that support these formats |
| WeClone CSV | Preparation of WeClone training data |
| PostgreSQL SQL | Import into a database |

Two image export strategies are available:

- **Originals only** (仅原图): only files confirmed as original images are exported; when an original is unavailable, the reason is recorded.
- **Best local quality** (本地最佳画质): the best version available on the machine is used, which may be a thumbnail; such files are marked in the export.

When exporting again to the same location, Weport checks existing files, adds only new content and rebuilds damaged files. Attachments that WeChat has not stored locally cannot be exported.

![Export](docs/screenshots/export.png)

### Archive and Offline Reading

Chats can be saved as portable archives, read without a WeChat connection, and annotated with bookmarks and notes.

- Conversations, date range and destination are selected before creation, with an estimate of the required space (media files excluded).
- Scheduled archiving is supported, and interrupted tasks can be resumed.
- The retention policy deletes only older archives that are fully covered by a newer, verified archive.
- File integrity is verified when an existing archive directory is opened.

![Archive library](docs/screenshots/archive.png)

### Posters

Chat excerpts or Moments posts can be laid out as images:

1. Select multiple messages in the chat reader, or click 「制作海报」 (Create poster) on a Moments post.
2. Choose a long, square or portrait layout.
3. Review the privacy masking, then copy the first page or export all pages as PNG.

![Poster](docs/screenshots/poster.png)

### WeportAI

After a model is configured under 「设置 → AI 服务」 (Settings → AI services), WeportAI can reconstruct events, analyse relationships or locate information in the chat history.

- Answers cite the original messages and state which part of the history was read.
- Memory is stored per account and is off by default for new conversations; remembered content can be reviewed and corrected.
- The conversations and data types that the AI may read can be restricted.
- A working directory can be assigned to a conversation, allowing the AI to read and modify text files in it.
- Conversations can be searched, pinned and exported as Markdown; 「找回历史」 (Recover history) restores conversations that exist locally but are not listed.

AI answers may be inaccurate or cover only part of the history and should be checked against the original messages.

![WeportAI](docs/screenshots/ai.png)

### WeBot

WeBot analyses chats automatically on a schedule or when new messages match a rule, and stores the results as notes.

- Triggers include scheduled runs and new messages matching a regular expression, with a configurable cooldown and automatic de-duplication.
- Runs can be limited to messages received since the previous run, and the usage of each run can be capped.
- Run history and notes are shown together.

With a remote model, costs follow the billing rules of the model provider.

![WeBot](docs/screenshots/webot.png)

![WeBot notes](docs/screenshots/webot-notes.png)

### Moments

Moments posts cached on the local machine can be browsed, filtered by author, keyword or date, and exported. The available range depends on the local cache and does not represent the complete Moments history.

![Moments](docs/screenshots/sns.png)

### Statistics

Statistics are provided for private chats, group chats and full years, including message frequency, active hours and message type distribution. All statistics are computed locally without AI.

![Statistics](docs/screenshots/analytics.png)

### WeClone

WeClone compiles a persona profile of a selected contact from the chat history and holds conversations with it through a user-configured model. The profile is stored locally; with a remote model, the relevant profile data and chat samples are sent to that model service.

![WeClone](docs/screenshots/weclone.png)

### Notifications and Recall Protection

- **Notifications**: desktop notifications can be configured per conversation and can follow WeChat's mute settings.
- **Recall protection** (防撤回): shows the installation status of recall protection for each conversation.
- **Moments deletion protection**: preserves posts cached locally after the feature is enabled; posts deleted before that cannot be recovered.

![Notifications](docs/screenshots/notifications.png)

![Recall protection](docs/screenshots/antirecall.png)

### Soft Block (Experimental)

New messages from selected contacts or group members no longer appear in WeChat on this computer. They are kept under "Hidden messages" in Weport, where they can be read or the contact unblocked at any time. The sender is not notified, and WeChat on phones and other devices is not affected.

### MCP and HTTP Interfaces

The local HTTP API or MCP server can be enabled under 「设置 → 接口」 (Settings → Interfaces), giving other programs and AI clients read-only access to chat data. The services listen on `127.0.0.1` only by default and require token authentication.

To confirm the latest messages, a client can call `search_messages` with `refresh: true` and use the returned synchronisation result and coverage to determine whether no matching message exists. See the [Evernight interface and pagination notes (Chinese)](docs/evernight-mcp.md).

### Settings, Storage and Diagnostics

- **Settings**: appearance, AI services, semantic search, connectors, data access scope and related options.
- **Storage**: shows the size of each directory, migrates data with verification, and clears rebuildable caches.
- **Diagnostics**: checks the data directory, key, database access and runtime environment separately, and produces a redacted summary.

![Settings](docs/screenshots/settings.png)

![Storage locations and migration](docs/screenshots/settings-storage.png)

![Diagnostics](docs/screenshots/diagnostics.png)

## Data and Privacy

- Reading, standard search, export and statistics use local data only.
- **When a remote AI model is used, the relevant chat content, tool results, memory, persona profiles and, if image understanding is enabled, the selected images are sent to the configured model service.** This applies to WeportAI, WeBot and WeClone. For fully local processing, configure a local model and enable the corresponding data restrictions.
- The data directory, key and model configuration are stored locally. If a storage location is inside a cloud-synchronised folder, its files may be uploaded by the synchronisation software.
- The application does not collect usage statistics or upload error reports.
- When reporting a problem, attach the redacted summary produced on the diagnostics page. A full diagnostics bundle may contain sensitive information and should be reviewed before sharing; never publish the key or private chat content.

## Frequently Asked Questions

**The program keeps running after the window is closed.** Closing the window minimises Weport to the system tray by default. To exit completely, choose 「退出」 (Quit) from the tray menu. Launch at startup and close behaviour can be changed under 「设置 → 常规」 (Settings → General).

**The account cannot be found or the connection fails.** Confirm that the selected WeChat data directory and account are correct, then run 「设置 → 诊断」 (Settings → Diagnostics). Do not rename `WeFlow.exe` in the installation directory; the database component depends on this file name.

**Some images or history are missing.** Weport can read only data that is stored locally and can be decrypted. Some attachments may have expired, never been downloaded, or exist only as thumbnails.

**The AI did not read the complete history.** Chat history may exceed the model's context and usage limits. Check the source and coverage notes in the answer, and narrow the conversation or date range to continue the analysis if necessary.

## Development

Weport is built with Electron, React, TypeScript and native WCDB components. Build, test and screenshot procedures are described in [Development and testing (Chinese)](docs/development.md).

## Scope of Use and License

Process only data from accounts you own, respect the privacy of other chat participants, and comply with applicable laws and regulations. Back up important data before cleaning or migrating it.

Weport is adapted from the WeFlow project by **cc / hicccc77 and the WeFlow contributors** and is distributed as a whole under [CC BY-NC-SA 4.0](LICENSE): attribution must be retained, use is limited to non-commercial purposes, and modified versions must be released under the same or a compatible license. Third-party components are subject to their own licenses.

[Origin and modifications (Chinese)](NOTICE.md) · [Third-party notices](THIRD-PARTY-NOTICES.md) · [Provenance review (Chinese)](docs/LEGAL-PROVENANCE.md)
