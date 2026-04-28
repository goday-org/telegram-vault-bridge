const botToken = process.env.BOT_TOKEN;
const webhookUrl = process.env.WEBHOOK_URL;
const secretToken = process.env.TELEGRAM_SECRET_TOKEN;

if (!botToken) throw new Error("BOT_TOKEN is required.");
if (!webhookUrl) throw new Error("WEBHOOK_URL is required.");

const response = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    url: webhookUrl,
    ...(secretToken ? { secret_token: secretToken } : {})
  })
});

const payload = await response.json();
console.log(JSON.stringify(payload, null, 2));
if (!response.ok || !payload.ok) process.exitCode = 1;
