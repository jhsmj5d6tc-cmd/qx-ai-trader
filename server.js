const express = require(“express”);
const cors = require(“cors”);
require(“dotenv”).config();

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(“public”));

const PORT = process.env.PORT || 3000;

const state = {
name: “QX AI”,
status: “STOPPED”,
mode: “PAPER”,
networks: [“Solana”, “BNB Chain”],
balance: 1000,
profitLoss: 0,
trades: [],
startedAt: null
};

app.get(”/api/status”, (req, res) => {
res.json({ success: true, data: state });
});

app.post(”/api/start”, (req, res) => {
state.status = “RUNNING”;
state.startedAt = new Date().toISOString();

res.json({
success: true,
message: “QX AI paper trading engine started”,
data: state
});
});

app.post(”/api/stop”, (req, res) => {
state.status = “STOPPED”;

res.json({
success: true,
message: “QX AI stopped”,
data: state
});
});

app.get(”/api/trades”, (req, res) => {
res.json({ success: true, trades: state.trades });
});

app.get(”/”, (req, res) => {
res.send(“QX AI TRADER - Backend Online”);
});

app.listen(PORT, () => {
console.log(QX AI server running on port ${PORT});
});
