#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const REAL_BIRD = process.env.BIRD_REAL_COMMAND || "/usr/local/bin/bird-real";
const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
const BEARER_TOKEN =
	"AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const args = process.argv.slice(2);

if (args[0] !== "dms") {
	const result = spawnSync(REAL_BIRD, args, { stdio: "inherit" });
	process.exit(result.status ?? 1);
}

if (args.includes("-h") || args.includes("--help")) {
	console.log(`Usage: bird dms [options]

List X/Twitter direct messages through the browser-session API.

Options:
  -n, --count <number>       Number of conversations to fetch
  --json                     Output Birdclaw-compatible JSON
  --inbox <all|accepted|requests>
  --max-pages <number>       Fetch up to N pages
  --all-pages                Fetch all available pages
  --page-delay-ms <number>   Delay between pages
`);
	process.exit(0);
}

function readOption(name, shortName) {
	const index = args.indexOf(name);
	if (index >= 0) return args[index + 1];
	if (!shortName) return undefined;
	const shortIndex = args.indexOf(shortName);
	if (shortIndex >= 0) return args[shortIndex + 1];
	return undefined;
}

function parsePositiveInteger(value, fallback) {
	const parsed = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeHeaders(authToken, ct0) {
	return {
		authorization: `Bearer ${BEARER_TOKEN}`,
		cookie: `auth_token=${authToken}; ct0=${ct0}`,
		"x-csrf-token": ct0,
		"x-twitter-active-user": "yes",
		"x-twitter-auth-type": "OAuth2Session",
		"user-agent": BROWSER_USER_AGENT,
	};
}

function getUser(rawUsers, id) {
	const raw = rawUsers[id] || rawUsers[String(id)];
	if (!raw) return { id: String(id) };
	return {
		id: raw.id_str || String(raw.id ?? id),
		username: raw.screen_name,
		name: raw.name,
		profileImageUrl: raw.profile_image_url_https || raw.profile_image_url,
	};
}

function isRequestConversation(rawConversation) {
	return rawConversation?.trusted === false;
}

function toIsoTimestamp(value) {
	const millis = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(millis)
		? new Date(millis).toISOString()
		: new Date().toISOString();
}

function normalizePage(page, inbox) {
	const state = page?.inbox_initial_state;
	if (!state || typeof state !== "object") {
		return { conversations: [], events: [], cursor: undefined };
	}

	const rawUsers = state.users || {};
	const rawConversations = state.conversations || {};
	const entries = Array.isArray(state.entries) ? state.entries : [];
	const conversationIds = new Set();
	const conversations = [];

	for (const rawConversation of Object.values(rawConversations)) {
		const request = isRequestConversation(rawConversation);
		const inboxKind = request ? "request" : "accepted";
		if (inbox === "requests" && !request) continue;
		if (inbox === "accepted" && request) continue;

		const id = String(
			rawConversation.conversation_id || rawConversation.id || "",
		);
		if (!id) continue;
		conversationIds.add(id);

		const participants = Array.isArray(rawConversation.participants)
			? rawConversation.participants
					.map((participant) => getUser(rawUsers, participant.user_id))
					.filter((user) => user.id)
			: [];

		conversations.push({
			id,
			participants,
			messages: [],
			lastMessageAt: toIsoTimestamp(rawConversation.sort_timestamp),
			inboxKind,
			isMessageRequest: request,
		});
	}

	const events = [];
	for (const entry of entries) {
		const message = entry?.message;
		const data = message?.message_data;
		const conversationId = String(
			message?.conversation_id || data?.conversation_id || "",
		);
		if (!conversationIds.has(conversationId)) continue;
		const id = String(data?.id || message?.id || "");
		if (!id || typeof data?.text !== "string") continue;

		const rawConversation = rawConversations[conversationId];
		const request = isRequestConversation(rawConversation);
		const dmEvent = {
			id,
			conversationId,
			text: data.text,
			createdAt: toIsoTimestamp(data.time || message.time),
			senderId: data.sender_id ? String(data.sender_id) : undefined,
			recipientId: data.recipient_id ? String(data.recipient_id) : undefined,
			sender: data.sender_id ? getUser(rawUsers, data.sender_id) : undefined,
			recipient: data.recipient_id
				? getUser(rawUsers, data.recipient_id)
				: undefined,
			inboxKind: request ? "request" : "accepted",
			isMessageRequest: request,
		};
		events.push(dmEvent);
	}

	const eventsByConversation = new Map();
	for (const event of events) {
		const list = eventsByConversation.get(event.conversationId) || [];
		list.push(event);
		eventsByConversation.set(event.conversationId, list);
	}
	for (const conversation of conversations) {
		conversation.messages = (
			eventsByConversation.get(conversation.id) || []
		).sort(
			(left, right) =>
				new Date(left.createdAt).getTime() -
				new Date(right.createdAt).getTime(),
		);
		const latest = conversation.messages.at(-1);
		if (latest) {
			conversation.lastMessageAt = latest.createdAt;
			conversation.lastMessagePreview = latest.text;
		}
	}

	return {
		conversations,
		events,
		cursor: typeof state.cursor === "string" ? state.cursor : undefined,
	};
}

async function fetchDmPage({ authToken, ct0, count, cursor }) {
	const params = new URLSearchParams({
		include_profile_interstitial_type: "1",
		include_blocking: "1",
		include_blocked_by: "1",
		include_followed_by: "1",
		include_want_retweets: "1",
		include_mute_edge: "1",
		include_can_dm: "1",
		include_can_media_tag: "1",
		include_ext_is_blue_verified: "1",
		include_ext_verified_type: "1",
		include_ext_profile_image_shape: "1",
		skip_status: "1",
		dm_secret_conversations_enabled: "false",
		cards_platform: "Web-12",
		include_cards: "1",
		include_ext_alt_text: "true",
		include_quote_count: "true",
		include_reply_count: "1",
		tweet_mode: "extended",
		include_ext_views: "true",
		dm_users: "true",
		include_groups: "true",
		include_inbox_timelines: "true",
		supports_reactions: "true",
		include_conversation_info: "true",
		count: String(count),
	});
	if (cursor) params.set("cursor", cursor);

	const response = await fetch(
		`https://x.com/i/api/1.1/dm/inbox_initial_state.json?${params}`,
		{ headers: makeHeaders(authToken, ct0) },
	);
	if (!response.ok) {
		throw new Error(`DM API error: ${response.status} ${response.statusText}`);
	}
	return response.json();
}

async function main() {
	const authToken =
		readOption("--auth-token") ||
		process.env.AUTH_TOKEN ||
		process.env.TWITTER_AUTH_TOKEN;
	const ct0 = readOption("--ct0") || process.env.CT0 || process.env.TWITTER_CT0;
	if (!authToken || !ct0) {
		throw new Error("Missing AUTH_TOKEN/CT0 for bird dms");
	}

	const inbox = readOption("--inbox") || "all";
	if (!["all", "accepted", "requests"].includes(inbox)) {
		throw new Error("--inbox must be all, accepted, or requests");
	}

	const count = parsePositiveInteger(readOption("--count", "-n"), 20);
	const maxPages = args.includes("--all-pages")
		? Number.POSITIVE_INFINITY
		: parsePositiveInteger(readOption("--max-pages"), 1);
	const pageDelayMs = parsePositiveInteger(readOption("--page-delay-ms"), 0);

	const conversationsById = new Map();
	const eventsById = new Map();
	let cursor;
	for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
		const page = await fetchDmPage({ authToken, ct0, count, cursor });
		const normalized = normalizePage(page, inbox);
		for (const conversation of normalized.conversations) {
			conversationsById.set(conversation.id, {
				...conversationsById.get(conversation.id),
				...conversation,
			});
		}
		for (const event of normalized.events) {
			eventsById.set(event.id, event);
		}
		if (!normalized.cursor || normalized.cursor === cursor) break;
		cursor = normalized.cursor;
		if (pageDelayMs > 0) await sleep(pageDelayMs);
	}

	const events = [...eventsById.values()].sort(
		(left, right) =>
			new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
	);
	const eventsByConversation = new Map();
	for (const event of events) {
		const list = eventsByConversation.get(event.conversationId) || [];
		list.push(event);
		eventsByConversation.set(event.conversationId, list);
	}
	const conversations = [...conversationsById.values()]
		.map((conversation) => ({
			...conversation,
			messages: eventsByConversation.get(conversation.id) || [],
		}))
		.sort(
			(left, right) =>
				new Date(right.lastMessageAt || 0).getTime() -
				new Date(left.lastMessageAt || 0).getTime(),
		);

	console.log(
		JSON.stringify({ success: true, conversations, events }, null, 2),
	);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
