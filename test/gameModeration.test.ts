import assert from "node:assert/strict";

process.env.MONGODB_URI ??= "mongodb://localhost:27017/test";

const {
  BAN_PENALTY_CHOICES,
  banGamePlayer,
  formatBanPenalty,
} = await import("../src/utils/gameModeration.js");
const { adminCommand } = await import("../src/commands/admin.js");

const originalFetch = globalThis.fetch;
const originalBaseUrl = process.env.GAME_SERVER_BASE_URL;
const originalSecret = process.env.DISCORD_MAINTENANCE_API_SECRET;

try {
  process.env.GAME_SERVER_BASE_URL = "https://game.example.com/";
  process.env.DISCORD_MAINTENANCE_API_SECRET = "test-secret";

  let requestBody = "";
  globalThis.fetch = async (_input, init) => {
    requestBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        ok: true,
        userId: 7,
        permanent: false,
        durationSeconds: 3600,
        penalty: "chat-timeout",
        expiresAt: "2026-12-12T15:00:00.000Z",
        sessionsClosed: 0,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const result = await banGamePlayer({
    userId: 7,
    durationSeconds: 3600,
    penalty: "chat-timeout",
    reason: "chat abuse",
    bannedByDiscordId: "staff",
  });
  assert.deepEqual(JSON.parse(requestBody), {
    userId: 7,
    permanent: false,
    durationSeconds: 3600,
    penalty: "chat-timeout",
    reason: "chat abuse",
    bannedByDiscordId: "staff",
  });
  assert.equal(result.penalty, "chat-timeout");

  assert.deepEqual(BAN_PENALTY_CHOICES, [
    { name: "Full-punishment", value: "full" },
    { name: "Lockout-only", value: "lockout" },
    { name: "Chat-timeout", value: "chat-timeout" },
  ]);
  assert.equal(formatBanPenalty("full"), "full punishment");
  assert.equal(formatBanPenalty("lockout"), "lockout only");
  assert.equal(formatBanPenalty("chat-timeout"), "chat timeout");

  const adminPayload = adminCommand.data.toJSON() as {
    options?: Array<{
      name: string;
      options?: Array<{
        name: string;
        required?: boolean;
        choices?: Array<{ name: string; value: string }>;
      }>;
    }>;
  };
  const banSubcommand = adminPayload.options?.find((option) => option.name === "ban");
  assert.ok(banSubcommand, "/admin ban exists");
  const penaltyOption = banSubcommand.options?.find((option) => option.name === "penalty");
  assert.ok(penaltyOption, "/admin ban has a penalty option");
  assert.equal(penaltyOption.required, true);
  assert.deepEqual(penaltyOption.choices, BAN_PENALTY_CHOICES);

  console.log("gameModeration.test: ok");
} finally {
  globalThis.fetch = originalFetch;
  if (originalBaseUrl === undefined) delete process.env.GAME_SERVER_BASE_URL;
  else process.env.GAME_SERVER_BASE_URL = originalBaseUrl;
  if (originalSecret === undefined) delete process.env.DISCORD_MAINTENANCE_API_SECRET;
  else process.env.DISCORD_MAINTENANCE_API_SECRET = originalSecret;
}
