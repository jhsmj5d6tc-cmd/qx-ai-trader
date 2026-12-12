
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

app.get("/api/status", (req, res) => {
  res.json({
    project: "QX AI TRADER",
    status: "online",
    mode: "paper-trading",
    realTradingEnabled: false,
    networks: ["Solana", "BNB Chain"],
    fees: {
      buy: 0.05,
      sell: 0.05
    }
  });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`QX AI TRADER server running on port ${PORT}`);
});
