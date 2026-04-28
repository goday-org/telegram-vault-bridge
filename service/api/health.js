export default function handler(req, res) {
  res.status(200).json({
    ok: true,
    service: "telegram-vault-bridge",
    time: new Date().toISOString()
  });
}
