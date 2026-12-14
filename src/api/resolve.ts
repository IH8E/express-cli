import { ApiClient } from "./client.js";
import { ChatsApi } from "./chats.js";
import { UserApi } from "./user.js";
import { PhonebookApi } from "./phonebook.js";
import type { ExpressChat, ExpressProfile } from "../types/index.js";

/** List chats with DM display names resolved to the other participant's full name. */
export async function listChatsWithNames(client: ApiClient): Promise<ExpressChat[]> {
  const chats = await new ChatsApi(client).listChats();
  const dmChats = chats.filter((c) => c.chat_type === "chat" && c.member_huids?.length);
  if (dmChats.length === 0) return chats;

  const userApi = new UserApi(client);
  const myHuid = (await userApi.getSelfProfile()).user_huid;
  const otherHuids = [...new Set(dmChats.flatMap((c) => (c.member_huids ?? []).filter((h) => h !== myHuid)))];
  if (otherHuids.length === 0) return chats;

  const nameMap = new Map((await userApi.getProfilesByHuid(otherHuids)).map((p) => [p.user_huid, p.name]));
  for (const chat of chats) {
    if (chat.chat_type === "chat" && chat.member_huids) {
      const other = chat.member_huids.find((h) => h !== myHuid);
      if (other) chat.name = nameMap.get(other) ?? chat.name;
    }
  }
  return chats;
}

/** Resolve a chat name (partial match) or UUID to a full chat_id.
 *  If no existing DM matches and the query looks like a person's name,
 *  searches the phonebook and auto-creates a DM. Throws on ambiguity. */
export async function resolveChatId(client: ApiClient, chatIdOrName: string): Promise<string> {
  return (await resolveChat(client, chatIdOrName)).chatId!;
}

/** Like resolveChatId, plus the display name. With `create: false` a phonebook-only match
 *  returns `chatId: null` instead of creating a DM (for read-only / dry-run callers). */
export async function resolveChat(
  client: ApiClient,
  chatIdOrName: string,
  opts: { create?: boolean } = {},
): Promise<{ chatId: string | null; name?: string; userHuid?: string }> {
  if (/^[0-9a-f-]{36}$/i.test(chatIdOrName)) {
    const chats = await new ChatsApi(client).listChats();
    // The saved-messages chat can share its ID with the current user's HUID.
    const exactChat = chats.find((c) => c.group_chat_id?.toLowerCase() === chatIdOrName.toLowerCase());
    if (exactChat) return { chatId: exactChat.group_chat_id, name: exactChat.name };

    const userApi = new UserApi(client);
    const [person] = await userApi.getProfilesByHuid([chatIdOrName]);
    // Threads may be absent from the list. The send/read layer validates raw IDs.
    if (!person) return { chatId: chatIdOrName };
    const self = await userApi.getSelfProfile();
    if (!self?.user_huid) throw new Error("Could not verify the current user's HUID.");
    // A partial chat list may omit notes. The owner's HUID matches every DM they are in.
    if (person.user_huid === self.user_huid) return { chatId: chatIdOrName };

    const dm = chats.find((c) => c.chat_type === "chat" && c.member_huids?.includes(person.user_huid));
    if (dm) return { chatId: dm.group_chat_id, name: person.name, userHuid: person.user_huid };
    return openDm(client, person, opts);
  }

  const chats = await listChatsWithNames(client);
  const lower = chatIdOrName.toLowerCase();
  const matches = chats.filter((c) => (c.name ?? "").toLowerCase().includes(lower));
  if (matches.length === 1) return { chatId: matches[0].group_chat_id, name: matches[0].name };
  // The tools print a short id (first 8 chars) when a chat has no name — accept it back.
  if (/^[0-9a-f-]{4,35}$/i.test(chatIdOrName)) {
    const byId = chats.filter((c) => c.group_chat_id?.toLowerCase().startsWith(lower));
    if (byId.length === 1) return { chatId: byId[0].group_chat_id, name: byId[0].name };
    if (byId.length > 1) {
      const ids = byId.map((c) => `  ${c.name ?? "(no name)"} (${c.group_chat_id})`).join("\n");
      throw new Error(`Multiple chats start with "${chatIdOrName}":\n${ids}\nUse the full chat ID.`);
    }
  }
  if (matches.length > 1) {
    const names = matches.map((c) => `  ${c.name} (${c.group_chat_id})`).join("\n");
    throw new Error(`Multiple chats match "${chatIdOrName}":\n${names}\nUse the full chat ID.`);
  }

  // No existing chat — try phonebook and auto-create DM
  const results = await new PhonebookApi(client).searchUsers(chatIdOrName, 20);
  return openDm(client, pickContact(chatIdOrName, results), opts);
}

/** One phonebook hit for the query: the only result, or the one whose full name or email
 *  equals the query (namesakes are common — WISHLIST #16). Throws otherwise. */
export function pickContact(query: string, results: ExpressProfile[]): ExpressProfile {
  if (results.length === 0) throw new Error(`No chat or contact found matching "${query}"`);
  if (results.length === 1) return results[0];
  const q = query.trim().toLowerCase();
  const exact = results.filter((p) => p.name?.toLowerCase() === q || p.email?.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const names = (exact.length ? exact : results).slice(0, 5).map((p) => `  ${p.name} ${p.email ?? ""} (${p.user_huid})`).join("\n");
  throw new Error(`No existing DM with "${query}", found multiple contacts:\n${names}\nPass the person's huid.`);
}

async function openDm(client: ApiClient, person: ExpressProfile, opts: { create?: boolean }) {
  const found = { name: person.name, userHuid: person.user_huid };
  if (opts.create === false) return { chatId: null, ...found };
  process.stderr.write(`No DM with "${person.name}" — creating one...\n`);
  const chatId = await new ChatsApi(client).createDm(person.user_huid);
  process.stderr.write(`DM created: ${chatId}\n`);
  return { chatId, ...found };
}

/** One person by huid, full name or email (same namesake rules as a DM recipient). */
export async function resolvePerson(client: ApiClient, query: string): Promise<ExpressProfile> {
  if (/^[0-9a-f-]{36}$/i.test(query)) {
    const [person] = await new UserApi(client).getProfilesByHuid([query]);
    if (!person) throw new Error(`No person with huid ${query}`);
    return person;
  }
  return pickContact(query, await new PhonebookApi(client).searchUsers(query, 20));
}
