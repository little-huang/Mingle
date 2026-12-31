# Mingle Ding

> A DingTalk-enhanced fork of [Mingle](https://github.com/earayu/Mingle) (MIT). Adds a **DingTalk Personal (DWS)** channel alongside the DingTalk Bot channel, configurable listening cadence (`stream` / `1m` / `5m` / `15m` / `30m` / `1h`), code-enforced outbound safety guardrails (global blacklist cascading with fail-closed member verification, banned words, plain-`@` guard, and draft approval queue), sanitized rule preset JSON export/import, and out-of-the-box role templates for Engineering, Product, Delivery, and Support teams. See [Team Onboarding Guide (中文)](docs/team-onboarding-zh.md).

English · [中文](README_CN.md) · [mingle.build](https://mingle.build) · [▶ 40s Film (4K)](https://youtu.be/iuBNwl8VhCc)

[![Listed on Awesome MyGo](https://awesomemygo.dev/badge.svg)](https://awesomemygo.dev/apps/mingle)

**Bring your agent companion into the chat apps you already use. Runs on your machine, no server.**

<a href="https://youtu.be/iuBNwl8VhCc" title="Watch the 40s Mingle product film (4K)">
  <img alt="Mingle 40s product film — one agent with one shared MEMORY.md across Slack, Discord, and Telegram (click to watch on YouTube)" src="site/media/mingle-film-en-poster.webp">
</a>

<p align="center"><em><a href="https://youtu.be/iuBNwl8VhCc">▶ Watch the 40s product film in 4K</a> · <a href="https://mingle.build/#film">Play on mingle.build</a></em></p>

<details>
<summary>See the native console screenshot</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/img/agent-en-dark.png">
  <img alt="The Mingle console: one agent answering in Telegram, Discord and Slack, with its chat apps, tasks and reminders" src="site/img/agent-en-light.png">
</picture>
</details>

Create an agent on your own computer: it has a name, a role, a memory and a home directory, and a coding agent you already use drives it. The agent joins your chat apps as a bot, where people can @-mention it, hand it tasks and hear back from it.

- **One agent, every chat app, one memory.** The same agent is in your Feishu work group, your WeChat family chat and your Discord server at once, and remembers all of it. Ask it in WeChat what the team decided in Feishu this morning, or have it pass a message from Slack to Telegram.
- **Your own chat apps.** No new chat platform. The agent shows up in the groups and direct messages you already have.
- **The agent you already pay for.** It runs on the harness and subscription you have; Mingle adds no model and no bill.
- **Several things at once.** Ask for something that takes a while and the agent works on it on the side, still answering everyone else, then replies under your message when it is done. Where the chat app has threads, each job gets one under your message for its questions and progress; the result comes back to the chat.
- **Your data stays on your machine.** No account, and your chats never pass through a Mingle server.

## Works with

| | |
| --- | --- |
| **Chat apps** | [WeChat](https://mingle.build/wechat/), [WeCom](https://mingle.build/wecom/), [Feishu](https://mingle.build/feishu/), [DingTalk](https://mingle.build/dingtalk/), [QQ](https://mingle.build/qq/), [Slack](https://mingle.build/slack/), [Discord](https://mingle.build/discord/), [Telegram](https://mingle.build/telegram/); [GitHub](https://mingle.build/github/) issues and pull requests, from an account of the agent's own; [iMessage](https://mingle.build/imessage/) on a Mac, by texting yourself; or chat with it right in the Mingle app |
| **Harnesses** | [Claude Code](https://mingle.build/claude-code/), [Codex](https://mingle.build/codex/), Cursor, [OpenCode](https://mingle.build/opencode/), [Kimi Code](https://mingle.build/kimi-code/), Grok Build, Qwen Code, Qoder, CodeBuddy Code, DeepSeek Harness, Pi, Antigravity, Devin, Factory Droid, through [OAR](https://github.com/botiverse/oar), plus local & paired remote **Orca Bots** via `orca` CLI |
| **Systems** | macOS, Windows, Linux |

Mingle is in early development. The core works end to end with Claude Code, Codex, OpenCode and Kimi Code. Feishu is verified on a real tenant; the other chat apps against their APIs and in tests.

## Install

Download the desktop app for your system from [Releases](https://github.com/earayu/Mingle/releases/latest), or install it from a terminal:

```sh
curl -fsSL https://github.com/earayu/Mingle/releases/latest/download/install.sh | sh    # macOS, Linux
irm https://github.com/earayu/Mingle/releases/latest/download/install.ps1 | iex         # Windows (PowerShell)
```

The macOS app is signed and notarized by Apple. The Windows app is not signed yet: choose "More info → Run anyway". The app lives in the menu bar or tray, keeps Mingle running in the background, can open at login and updates itself. A harness you don't have yet can be installed and signed in from the app.

## Quick start

In the app: **New agent**, give it a name and a role, pick a harness, then connect a chat app and follow the steps shown for it. Whoever scans the code, or sends the bot the 6-digit claim code the app shows, becomes the agent's owner. To talk to it before any chat app is connected, or just from your desk, open its **Chat** tab.

The same from source, with Node.js 24 and pnpm:

```sh
git clone https://github.com/earayu/Mingle.git && cd Mingle
pnpm install && pnpm build
node dist/cli/main.js start                       # keep this running; opens the console in your browser
node dist/cli/main.js agent create --name Alex --harness claude --role "You help me plan trips."
echo "$TELEGRAM_BOT_TOKEN" | node dist/cli/main.js connect alex telegram
```

Then send the bot a direct message from your own Telegram account; that makes you its owner.

## How it works

```mermaid
flowchart LR
  chat["Chat apps<br/>WeChat · Feishu · Slack · Telegram · …"] <--> mingle["Mingle<br/>on your computer"]
  mingle <--> harness["Your harness<br/>Claude Code · Codex · …"]
```

- Mingle receives messages through each chat app's official bot API and hands them to the agent's single, long-lived harness session. iMessage, which has no bot API, runs locally on your own Apple ID. There is no cloud bridge.
- The agent answers through the `mingle` command (reply, send, read and search chats, tasks, reminders, an address book); Mingle checks permissions and delivers. Owners can send `/stop`; there are no other session commands.
- Each agent's home holds `ROLE.md`, `MEMORY.md` and `notes/`. Everything else lives in `~/.mingle` (`MINGLE_HOME`), including the log at `~/.mingle/logs/mingle.log` (`mingle log`). Bot credentials are kept only in the macOS Keychain, Windows DPAPI or the Linux Secret Service.
- The console and API listen on `127.0.0.1` only.

## For AI agents

- **Using or explaining Mingle:** [mingle.build/llms.txt](https://mingle.build/llms.txt) summarizes the product and CLI; [mingle.build/llms-full.txt](https://mingle.build/llms-full.txt) has the complete Markdown reference (all channels, capability matrix, CLI and FAQ). Inside a session, `mingle manual` prints the agent's full guide.
- **Working on this repository:** start with [AGENTS.md](AGENTS.md), the code map and working rules, then [docs/spec.md](docs/spec.md) for scope and architecture and [DESIGN.md](DESIGN.md) before touching the interface. `pnpm check` (typecheck, lint, tests) must pass.

## Documentation

- [Security & architecture](https://mingle.build/security/) · [Comparison & 10-channel matrix](https://mingle.build/compare/)
- [Product design and architecture](docs/spec.md) (Chinese)
- [Interface design](DESIGN.md) (Chinese)
- [Remote SSH](docs/remote-ssh.md): run an agent on another machine (in development)
- [Changelog](CHANGELOG.md) · [Releasing](docs/releasing.md)

## Feedback

[Issues](https://github.com/earayu/Mingle/issues) are welcome, in English or Chinese. For a bug, include your version, system, harness, chat app and the relevant lines of `mingle log`. Small, focused pull requests are welcome too; for a larger change or a new feature, open an issue first so we can agree on the direction. Report security problems [privately](https://github.com/earayu/Mingle/security/advisories/new) rather than in a public issue. For anything else, write to [earayu@gmail.com](mailto:earayu@gmail.com).

## Acknowledgments

Thank you to everyone who has helped improve Mingle by reporting issues with clear reproduction steps or by sending pull requests. Contributions are credited in the [changelog](CHANGELOG.md).

[@gerayking](https://github.com/gerayking), [@jaufey](https://github.com/jaufey), [@junmanyu](https://github.com/junmanyu), [@khalildai](https://github.com/khalildai), [@leon-ape](https://github.com/leon-ape), [@little-huang](https://github.com/little-huang), [@lukaaas176](https://github.com/lukaaas176), [@lytoome168-crypto](https://github.com/lytoome168-crypto), [@newborn22](https://github.com/newborn22), [@ninehills](https://github.com/ninehills), [@realzyy](https://github.com/realzyy), [@starash07](https://github.com/starash07), [@versun](https://github.com/versun), [@xclimbing](https://github.com/xclimbing), [@zengdewei](https://github.com/zengdewei)

## License

[MIT](LICENSE)
