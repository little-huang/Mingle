import { afterEach, describe, expect, it } from "vitest";
import { MingleError } from "../src/core/errors.ts";
import { type Rig, rig, until } from "./helpers.ts";

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

describe("outbound safety, blacklist cascading, and draft approval", () => {
  it("hard-blocks a group containing a blacklisted member and fails closed when members cannot be verified", async () => {
    current = await rig(async () => {});
    const { mingle, channel, agentId, admin } = current;
    channel.members = [
      { id: "u_colleague", name: "Alice", isBot: false },
      { id: "u_vip", name: "Boss", isBot: false },
    ];
    channel.receive({ text: "@Alex hi", chat: { platformId: "g_vip", kind: "group", name: "Exec Group" } });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "g_vip"));
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_vip");
    if (!chat) throw new Error("expected g_vip chat");

    // Add Boss to no-send blacklist via admin API.
    const added = await admin("POST", `/v1/admin/agents/${agentId}/blocked-contacts`, {
      name: "Boss",
      platformId: "u_vip",
      reason: "read-only executive",
    });
    expect(added.status).toBe(201);

    await expect(mingle.outbox.send(agentId, { chatId: chat.id, text: "Hello team" })).rejects.toMatchObject({
      code: "blocked_by_member",
    });
    expect(channel.sent).toHaveLength(0);

    // Another group where platform cannot report members -> fail closed!
    channel.members = [];
    channel.receive({ text: "@Alex ping", chat: { platformId: "g_unknown", kind: "group", name: "Mystery" } });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "g_unknown"));
    const mystery = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_unknown");
    if (!mystery) throw new Error("expected g_unknown chat");
    await expect(mingle.outbox.send(agentId, { chatId: mystery.id, text: "Hi" })).rejects.toMatchObject({
      code: "blocked_member_unverified",
    });
    expect(channel.sent).toHaveLength(0);
  });

  it("blocks banned words and unresolved plain-text @ mentions when rules are configured", async () => {
    current = await rig(async () => {});
    const { mingle, channel, agentId, admin } = current;
    channel.receive({ text: "@Alex hi", chat: { platformId: "g_dev", kind: "group", name: "Dev" } });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "g_dev"));
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_dev");
    if (!chat) throw new Error("expected g_dev chat");

    const updated = await admin("PUT", `/v1/admin/agents/${agentId}/ding-config`, {
      outbound: { bannedWords: ["内部称呼"], blockPlainAt: true },
    });
    expect(updated.status).toBe(200);

    await expect(mingle.outbox.send(agentId, { chatId: chat.id, text: "用内部称呼回复" })).rejects.toMatchObject({
      code: "blocked_banned_word",
    });
    await expect(mingle.outbox.send(agentId, { chatId: chat.id, text: "@Ghost 看下" })).rejects.toMatchObject({
      code: "blocked_plain_at",
    });
    expect(channel.sent).toHaveLength(0);
  });

  it("queues drafts, supports edit+approve with idempotency, and still enforces blacklist on approval", async () => {
    current = await rig(async () => {});
    const { mingle, channel, agentId, admin } = current;
    channel.receive({ text: "@Alex question", chat: { platformId: "g_draft", kind: "group", name: "Support" } });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "g_draft"));
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_draft");
    if (!chat) throw new Error("expected g_draft chat");

    const setPol = await admin("PUT", `/v1/admin/agents/${agentId}/chats/${chat.id}/outbound-policy`, {
      mode: "draft",
    });
    expect(setPol.status).toBe(200);

    const report = await mingle.outbox.send(agentId, { chatId: chat.id, text: "First draft answer" });
    expect(report.state).toBe("draft");
    expect(report.draftId).toBeTruthy();
    expect(channel.sent).toHaveLength(0);

    const list = await admin("GET", `/v1/admin/agents/${agentId}/drafts?status=pending`);
    expect(list.status).toBe(200);
    expect((list.json as { pending: number }).pending).toBe(1);

    // Approve with edited copy + promote chat to auto.
    const approved = await admin("POST", `/v1/admin/agents/${agentId}/drafts/${report.draftId}/approve`, {
      body: "Polished answer",
      setChatAuto: true,
    });
    expect(approved.status).toBe(200);
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]?.text).toBe("Polished answer");
    expect(mingle.store.chatOutboundPolicy(chat.id)).toBe("auto");

    // Re-approving the same draft fails with 409 and does not double-send.
    const again = await admin("POST", `/v1/admin/agents/${agentId}/drafts/${report.draftId}/approve`, {});
    expect(again.status).toBe(409);
    expect(channel.sent).toHaveLength(1);

    // A pending draft is STILL blocked on approve if chat switches to nosend beforehand.
    await admin("PUT", `/v1/admin/agents/${agentId}/chats/${chat.id}/outbound-policy`, { mode: "draft" });
    const d2 = await mingle.outbox.send(agentId, { chatId: chat.id, text: "Second draft" });
    await admin("PUT", `/v1/admin/agents/${agentId}/chats/${chat.id}/outbound-policy`, { mode: "nosend" });
    if (!d2.draftId) throw new Error("expected draftId");
    await expect(mingle.outbox.approveDraft(agentId, d2.draftId)).rejects.toBeInstanceOf(MingleError);
    expect(channel.sent).toHaveLength(1);
  });

  it("drops excluded chats and suppresses pure acks when configured", async () => {
    const inputs: string[] = [];
    current = await rig(async (t) => {
      inputs.push(t.input);
    });
    const { mingle, channel, agentId, admin } = current;
    channel.receive({
      text: "@Alex setup",
      chat: { platformId: "g_noise", kind: "group", name: "Ops" },
      sender: { id: "u_colleague", name: "Colleague", isBot: false },
    });
    await until(() => inputs.some((s) => s.includes("setup")));
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_noise");
    if (!chat) throw new Error("expected g_noise chat");

    await admin("PUT", `/v1/admin/agents/${agentId}/ding-config`, {
      noise: { ignoreAcks: true },
    });
    channel.receive({
      text: "收到",
      chat: { platformId: "g_noise", kind: "group", name: "Ops" },
      sender: { id: "u_colleague", name: "Colleague", isBot: false },
      addressedToBot: true,
    });
    await new Promise((r) => setTimeout(r, 250));
    expect(inputs.some((s) => s.includes("收到"))).toBe(false);

    // Excluding the chat ignores future inbound messages completely.
    await admin("PUT", `/v1/admin/agents/${agentId}/chats/${chat.id}/outbound-policy`, { mode: "exclude" });
    const before = mingle.store.chatMessages(chat.id, 100).length;
    channel.receive({
      text: "@Alex ignored now",
      chat: { platformId: "g_noise", kind: "group", name: "Ops" },
      sender: { id: "u_colleague", name: "Colleague", isBot: false },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(mingle.store.chatMessages(chat.id, 100).length).toBe(before);
    expect(inputs.some((s) => s.includes("ignored now"))).toBe(false);
  });

  it("exports sanitized rule presets and imports them over Admin API without leaking personal settings", async () => {
    current = await rig(async () => {});
    const { agentId, admin } = current;
    await admin("PUT", `/v1/admin/agents/${agentId}/ding-config`, {
      listen: { mode: "poll", intervalMinutes: 30, workHoursOnly: true },
      triggers: { ownerAliases: ["私密昵称"] },
      outbound: { bannedWords: ["禁发词"], styleHint: "5行内大白话" },
    });

    const exp = await admin("GET", `/v1/admin/agents/${agentId}/ding-config/export`);
    expect(exp.status).toBe(200);
    const preset = exp.json as {
      schema: string;
      config: {
        listen: { intervalMinutes: number };
        triggers: { ownerAliases: string[] };
        outbound: { bannedWords: string[] };
      };
    };
    expect(preset.schema).toBe("mingle-ding-rules/v1");
    expect(preset.config.listen.intervalMinutes).toBe(30);
    expect(preset.config.triggers.ownerAliases).toEqual([]);
    expect(preset.config.outbound.bannedWords).toEqual([]);

    // Import an updated preset: updates cadence while keeping local aliases & bannedWords.
    const imp = await admin("POST", `/v1/admin/agents/${agentId}/ding-config/import`, {
      ...preset,
      config: { ...preset.config, listen: { ...preset.config.listen, intervalMinutes: 5 } },
    });
    expect(imp.status).toBe(200);
    const after = (await admin("GET", `/v1/admin/agents/${agentId}/ding-config`)).json as {
      config: {
        listen: { intervalMinutes: number };
        triggers: { ownerAliases: string[] };
        outbound: { bannedWords: string[] };
      };
    };
    expect(after.config.listen.intervalMinutes).toBe(5);
    expect(after.config.triggers.ownerAliases).toEqual(["私密昵称"]);
    expect(after.config.outbound.bannedWords).toEqual(["禁发词"]);

    const bad = await admin("POST", `/v1/admin/agents/${agentId}/ding-config/import`, { invalid: true });
    expect(bad.status).toBe(400);
    const badArr = await admin("POST", `/v1/admin/agents/${agentId}/ding-config/import`, {
      schema: "mingle-ding-rules/v1",
      config: [],
    });
    expect(badArr.status).toBe(400);
  });

  it("blocks name-only DM blacklist, suppresses live cards/notices in nosend/blacklisted chats, and enforces trigger toggles", async () => {
    const inputs: string[] = [];
    current = await rig(
      async (t) => {
        inputs.push(t.input);
      },
      { live: true },
    );
    const { mingle, channel, agentId, admin } = current;

    // Name-only blacklist entry (no platformId): must still block DM whose chat.name is null via contacts table.
    await admin("POST", `/v1/admin/agents/${agentId}/blocked-contacts`, { name: "SensitiveBoss" });
    channel.receive({
      text: "hello",
      chat: { platformId: "dm_vip", kind: "dm" },
      sender: { id: "u_vip_99", name: "SensitiveBoss", isBot: false },
    });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "dm_vip"));
    const dmChat = mingle.store.agentChats(agentId).find((c) => c.platformId === "dm_vip");
    if (!dmChat) throw new Error("expected dm_vip chat");

    // LiveReplies must NOT open any live card or react in a blacklisted chat.
    await new Promise((r) => setTimeout(r, 150));
    expect(channel.lives).toHaveLength(0);

    // Outbox blocks both regular send and notice: true in blacklisted DM.
    await expect(mingle.outbox.send(agentId, { chatId: dmChat.id, text: "Reply" })).rejects.toMatchObject({
      code: "blocked_by_member",
    });
    await expect(
      mingle.outbox.send(agentId, { chatId: dmChat.id, text: "Notice", notice: true }),
    ).rejects.toMatchObject({ code: "blocked_by_member" });
    expect(channel.sent).toHaveLength(0);

    // Case-insensitive banned word check + directMessage=false trigger toggle.
    await admin("PUT", `/v1/admin/agents/${agentId}/ding-config`, {
      triggers: { directMessage: false, atMe: false, quoteMe: true },
      outbound: { bannedWords: ["SecretWord"], defaultNewGroupMode: "auto", defaultNewDmMode: "auto" },
    });
    channel.receive({
      text: "dm should not wake",
      chat: { platformId: "dm_other", kind: "dm" },
      sender: { id: "u_other", name: "OtherUser", isBot: false },
    });
    channel.receive({
      text: "@Alex mention should not wake",
      chat: { platformId: "g_trig", kind: "group", name: "TrigGroup" },
      sender: { id: "u_other", name: "OtherUser", isBot: false },
      addressedToBot: true,
    });
    await new Promise((r) => setTimeout(r, 250));
    expect(inputs.some((s) => s.includes("dm should not wake"))).toBe(false);
    expect(inputs.some((s) => s.includes("mention should not wake"))).toBe(false);

    const trigChat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_trig");
    if (!trigChat) throw new Error("expected g_trig chat");
    // Remove blacklist to test case-insensitive banned word directly.
    const safety = (await admin("GET", `/v1/admin/agents/${agentId}/safety`)).json as { blocked: { id: string }[] };
    for (const b of safety.blocked) await admin("DELETE", `/v1/admin/agents/${agentId}/blocked-contacts/${b.id}`);
    await expect(
      mingle.outbox.send(agentId, { chatId: trigChat.id, text: "contains secretword here" }),
    ).rejects.toMatchObject({ code: "blocked_banned_word" });
  });
});
