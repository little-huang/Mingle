import type { Channel, Platform } from "./channel.ts";

/** Every built adapter. Loaded on demand so agent CLI calls do not pay for platform SDKs. */
export async function loadChannels(): Promise<Partial<Record<Platform, Channel>>> {
  const [
    { telegramChannel },
    { feishuChannel },
    { wechatChannel },
    { wecomChannel },
    { dingtalkChannel },
    { dingtalkPersonalChannel },
    { qqChannel },
    { slackChannel },
    { discordChannel },
    { githubChannel },
  ] = await Promise.all([
    import("./telegram/telegram.ts"),
    import("./feishu/feishu.ts"),
    import("./wechat/wechat.ts"),
    import("./wecom/wecom.ts"),
    import("./dingtalk/dingtalk.ts"),
    import("./dingtalk-personal/dingtalk-personal.ts"),
    import("./qq/qq.ts"),
    import("./slack/slack.ts"),
    import("./discord/discord.ts"),
    import("./github/github.ts"),
  ]);
  // iMessage drives the Messages app, so it exists only on macOS.
  const imessage =
    process.platform === "darwin" ? (await import("./imessage/imessage.ts")).imessageChannel() : undefined;
  return {
    telegram: telegramChannel(),
    feishu: feishuChannel(),
    wechat: wechatChannel(),
    wecom: wecomChannel(),
    dingtalk: dingtalkChannel(),
    "dingtalk-personal": dingtalkPersonalChannel(),
    qq: qqChannel(),
    slack: slackChannel(),
    discord: discordChannel(),
    github: githubChannel(),
    ...(imessage ? { imessage } : {}),
  };
}
