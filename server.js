
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#080811">
<title>QX AI TRADER</title>
<style>
:root{
  --bg:#080811;--panel:#11111f;--panel2:#171629;
  --border:#29263e;--purple:#9865ff;--green:#32d6a0;
  --red:#ff647c;--muted:#9291a8;--white:#fff;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--white);font-family:Inter,Arial,sans-serif}
button,input,select{font:inherit}
button{cursor:pointer}
.app{max-width:1450px;margin:auto;padding:0 24px}
header{height:76px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
.brand{font-size:25px;font-weight:900;letter-spacing:2px;color:var(--purple)}
.brand span{color:white}
.header-right{display:flex;align-items:center;gap:15px}
.pill{border:1px solid var(--border);border-radius:30px;padding:8px 13px;color:var(--muted);font-size:11px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--green);margin-right:6px}
.lang{background:var(--panel);border:1px solid var(--border);color:white;padding:9px;border-radius:8px}
main{padding:30px 0 60px}
.top{display:flex;justify-content:space-between;align-items:center;gap:15px;flex-wrap:wrap}
h1{font-size:29px;margin:0 0 8px}
.sub{color:var(--muted);font-size:13px}
.mode{font-size:11px;color:#c8aaff;border:1px solid #49366e;background:#1b1530;padding:10px 14px;border-radius:9px}
.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-top:27px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:15px;padding:20px;min-width:0}
.label{font-size:10px;letter-spacing:1px;color:var(--muted);margin-bottom:14px}
.big{font-size:27px;font-weight:800;overflow-wrap:anywhere}
.green{color:var(--green)}.red{color:var(--red)}.purple{color:var(--purple)}
.layout{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(280px,1fr);gap:16px;margin-top:18px}
.section{margin-top:20px}
.section-title{font-size:16px;font-weight:700;margin:0 0 14px}
.engine{display:flex;align-items:center;justify-content:space-between;gap:12px}
.engine-status{font-size:23px;font-weight:800}
.actions{display:flex;gap:10px;margin-top:20px}
.btn{padding:13px 20px;border-radius:9px;border:0;font-size:12px;font-weight:800}
.primary{background:var(--purple);color:white}
.secondary{background:#29263a;color:white;border:1px solid #3b3652}
.btn:disabled{opacity:.45;cursor:not-allowed}
.note{font-size:11px;line-height:1.7;color:var(--muted);margin-top:15px}
.networks{display:flex;gap:10px;flex-wrap:wrap}
.network{background:var(--panel2);border:1px solid var(--border);padding:12px 15px;border-radius:9px;font-size:12px}
.field{display:flex;flex-direction:column;gap:8px}
.field label{font-size:10px;color:var(--muted)}
input,select{width:100%;background:#0b0b15;border:1px solid #343047;color:white;border-radius:8px;padding:12px;outline:none}
input:focus,select:focus{border-color:var(--purple)}
.trade-form{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.full{grid-column:1/-1}
.summary{display:flex;justify-content:space-between;color:var(--muted);font-size:12px;margin-top:15px}
table{width:100%;border-collapse:collapse;min-width:550px}
th,td{text-align:left;padding:14px 10px;border-bottom:1px solid var(--border);font-size:11px}
th{color:var(--muted);font-weight:500}
.table-wrap{overflow-x:auto}
.empty{text-align:center;color:var(--muted);padding:28px}
.signal{background:#17152a;border:1px solid var(--border);padding:15px;border-radius:10px;margin-top:12px}
.signal strong{display:block;margin-bottom:7px;font-size:13px}
.signal p{font-size:11px;color:var(--muted);line-height:1.7;margin:0}
footer{text-align:center;color:var(--muted);font-size:10px;padding:25px;border-top:1px solid var(--border)}
.toast{margin-top:13px;font-size:12px;color:#c7b1ff;min-height:18px}
@media(max-width:850px){.metrics{grid-template-columns:repeat(2,1fr)}.layout{grid-template-columns:1fr}}
@media(max-width:480px){
.app{padding:0 13px}header{height:65px}.brand{font-size:21px}
h1{font-size:24px}.card{padding:15px}.big{font-size:22px}
.trade-form{grid-template-columns:1fr 1fr}
.actions .btn{flex:1;padding:13px 8px}
}
</style>
</head>
<body>
<div class="app">
<header>
  <div class="brand">QX <span>AI</span></div>
  <div class="header-right">
    <div class="pill"><span class="dot"></span> SYSTEM READY</div>
    <select class="lang" id="language">
      <option value="en">EN</option>
      <option value="ar">AR</option>
    </select>
  </div>
</header>

<main>
  <div class="top">
    <div>
      <h1 data-en="Trading Intelligence" data-ar="ذكاء التداول">Trading Intelligence</h1>
      <div class="sub" data-en="Your autonomous trading command center" data-ar="مركز التحكم بالتداول">Your autonomous trading command center</div>
    </div>
    <div class="mode">PAPER TRADING MODE</div>
  </div>

  <div class="metrics">
    <div class="card">
      <div class="label" data-en="PORTFOLIO VALUE" data-ar="قيمة المحفظة">PORTFOLIO VALUE</div>
      <div class="big" id="portfolio">$1,000.00</div>
    </div>
    <div class="card">
      <div class="label" data-en="AVAILABLE CASH" data-ar="الرصيد المتاح">AVAILABLE CASH</div>
      <div class="big" id="cash">$1,000.00</div>
    </div>
    <div class="card">
      <div class="label" data-en="REALIZED PROFIT / LOSS" data-ar="الربح والخسارة المحققة">REALIZED PROFIT / LOSS</div>
      <div class="big green" id="pnl">$0.00</div>
    </div>
    <div class="card">
      <div class="label" data-en="TOTAL SIMULATED TRADES" data-ar="إجمالي الصفقات التجريبية">TOTAL SIMULATED TRADES</div>
      <div class="big purple" id="tradeCount">0</div>
    </div>
  </div>

  <div class="layout">
    <div>
      <div class="card">
        <div class="section-title" data-en="AI Engine Control" data-ar="التحكم بمحرك الذكاء الاصطناعي">AI Engine Control</div>
        <div class="engine">
          <div>
            <div class="label">ENGINE STATUS</div>
            <div class="engine-status purple" id="engineStatus">STOPPED</div>
          </div>
          <div class="pill" id="engineMode">SIMULATION</div>
        </div>
        <div class="actions">
          <button class="btn primary" id="startBtn">START ENGINE</button>
          <button class="btn secondary" id="stopBtn" disabled>STOP ENGINE</button>
        </div>
        <div class="toast" id="engineMessage">Engine is waiting for activation.</div>
        <div class="note">The engine currently operates as a local paper-trading simulator. It does not execute real trades or use an external AI service.</div>
      </div>

      <div class="section">
        <div class="section-title" data-en="Supported Networks" data-ar="الشبكات المدعومة">Supported Networks</div>
        <div class="networks">
          <div class="network">◎ SOLANA</div>
          <div class="network">◆ BNB CHAIN</div>
        </div>
      </div>

      <div class="section card">
        <div class="section-title" data-en="Trade Simulator" data-ar="محاكي التداول">Trade Simulator</div>
        <div class="trade-form">
          <div class="field">
            <label>NETWORK</label>
            <select id="network">
              <option>Solana</option>
              <option>BNB Chain</option>
            </select>
          </div>
          <div class="field">
            <label>ASSET SYMBOL</label>
            <input id="asset" value="SOL" maxlength="15">
          </div>
          <div class="field">
            <label>ORDER TYPE</label>
            <select id="side">
              <option value="buy">BUY</option>
              <option value="sell">SELL</option>
            </select>
          </div>
          <div class="field">
            <label>AMOUNT (USD)</label>
            <input id="amount" type="number" min="0.01" step="0.01" value="25">
          </div>
          <div class="field full">
            <label>MANUAL SIMULATED PRICE (USD)</label>
            <input id="price" type="number" min="0.000001" step="any" value="100">
          </div>
        </div>
        <div class="summary"><span>Estimated platform fee (0.05%)</span><strong id="feeEstimate">$0.01</strong></div>
        <div class="actions">
          <button class="btn primary" id="executeBtn">SIMULATE ORDER</button>
        </div>
        <div class="note">Simulation only. Prices are manually entered and are not live market quotes. The displayed fee is simulated and disclosed before order execution.</div>
        <div class="toast" id="tradeMessage"></div>
      </div>

      <div class="section card">
        <div class="section-title" data-en="Open Positions" data-ar="المراكز المفتوحة">Open Positions</div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ASSET</th><th>NETWORK</th><th>QUANTITY</th><th>AVERAGE PRICE</th></tr></thead>
            <tbody id="positions"><tr><td colspan="4" class="empty">No open positions</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <div>
      <div class="card">
        <div class="section-title" data-en="Analysis Center" data-ar="مركز التحليل">Analysis Center</div>
        <div class="signal">
          <strong>MARKET DATA</strong>
          <p>No live market data connected. Enter a simulated price to test an order.</p>
        </div>
        <div class="signal">
          <strong>STRATEGY STATUS</strong>
          <p>Automated strategy is not activated. This version does not generate verified AI trading signals.</p>
        </div>
        <div class="signal">
          <strong>RISK MANAGEMENT</strong>
          <p>Paper balance checks and position quantity validation are enabled.</p>
        </div>
      </div>

      <div class="card section">
        <div class="section-title" data-en="Platform Fee Structure" data-ar="رسوم المنصة">Platform Fee Structure</div>
        <div class="summary"><span>Buy fee</span><strong>0.05%</strong></div>
        <div class="summary"><span>Sell fee</span><strong>0.05%</strong></div>
        <div class="summary"><span>Monthly subscription</span><strong>FREE</strong></div>
        <div class="note">Fees in this version are simulated only. No real fee is collected.</div>
      </div>

      <div class="card section">
        <div class="section-title" data-en="System Security" data-ar="أمان النظام">System Security</div>
        <div class="signal">
          <strong>WALLET CONNECTION</strong>
          <p>No wallet connected. Never enter a seed phrase or private key into this application.</p>
        </div>
        <div class="signal">
          <strong>EXECUTION MODE</strong>
          <p>Paper trading only. No real funds are moved.</p>
        </div>
      </div>
    </div>
  </div>

  <div class="section card">
    <div class="section-title" data-en="Transaction History" data-ar="سجل العمليات">Transaction History</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>TIME</th><th>ASSET</th><th>NETWORK</th><th>SIDE</th><th>AMOUNT</th><th>FEE</th><th>STATUS</th></tr></thead>
        <tbody id="history"><tr><td colspan="7" class="empty">No transactions yet</td></tr></tbody>
      </table>
    </div>
  </div>
</main>
<footer>QX AI TRADER · SINGLE FILE EDITION · PAPER TRADING</footer>
</div>

<script>
(()=>{
"use strict";

const FEE_RATE=0.0005;
const STORAGE_KEY="qx_ai_single_file_v1";
let running=false;
let state={
  cash:1000,
  realized:0,
  fees:0,
  trades:[],
  positions:{}
};

const $=id=>document.getElementById(id);
const money=n=>"$"+Number(n||0).toFixed(2);
const safe=s=>String(s).replace(/[&<>"']/g,c=>({
  "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
}[c]));

function load(){
  try{
    const saved=JSON.parse(localStorage.getItem(STORAGE_KEY));
    if(saved && typeof saved.cash==="number" && saved.positions && Array.isArray(saved.trades)){
      state=saved;
    }
  }catch(e){}
}

function save(){
  try{
    localStorage.setItem(STORAGE_KEY,JSON.stringify(state));
  }catch(e){}
}

function portfolio(){
  let value=0;
  Object.values(state.positions).forEach(p=>{
    value+=p.quantity*p.averagePrice;
  });
  return state.cash+value;
}

function render(){
  $("portfolio").textContent=money(portfolio());
  $("cash").textContent=money(state.cash);
  $("pnl").textContent=money(state.realized);
  $("pnl").className="big "+(state.realized>=0?"green":"red");
  $("tradeCount").textContent=state.trades.length;
  $("engineStatus").textContent=running?"RUNNING":"STOPPED";
  $("engineStatus").className="engine-status "+(running?"green":"purple");
  $("startBtn").disabled=running;
  $("stopBtn").disabled=!running;

  const positions=Object.entries(state.positions);
  $("positions").innerHTML=positions.length?
    positions.map(([key,p])=>`
      <tr>
        <td>${safe(p.asset)}</td>
        <td>${safe(p.network)}</td>
        <td>${p.quantity.toFixed(6)}</td>
        <td>${money(p.averagePrice)}</td>
      </tr>`).join(""):
    '<tr><td colspan="4" class="empty">No open positions</td></tr>';

  $("history").innerHTML=state.trades.length?
    state.trades.slice().reverse().slice(0,50).map(t=>`
      <tr>
        <td>${safe(t.time)}</td>
        <td>${safe(t.asset)}</td>
        <td>${safe(t.network)}</td>
        <td class="${t.side==="BUY"?"green":"red"}">${t.side}</td>
        <td>${money(t.amount)}</td>
        <td>${money(t.fee)}</td>
        <td>SIMULATED</td>
      </tr>`).join(""):
    '<tr><td colspan="7" class="empty">No transactions yet</td></tr>';
}

function message(id,text){
  $(id).textContent=text;
}

$("startBtn").addEventListener("click",()=>{
  running=true;
  message("engineMessage","Paper trading engine started. No real orders will be placed.");
  render();
});

$("stopBtn").addEventListener("click",()=>{
  running=false;
  message("engineMessage","Paper trading engine stopped.");
  render();
});

function updateFee(){
  const amount=Number($("amount").value);
  $("feeEstimate").textContent=money(amount>0?amount*FEE_RATE:0);
}

$("amount").addEventListener("input",updateFee);

$("executeBtn").addEventListener("click",()=>{
  if(!running){
    message("tradeMessage","Start the paper trading engine first.");
    return;
  }

  const asset=$("asset").value.trim().toUpperCase();
  const network=$("network").value;
  const side=$("side").value;
  const amount=Number($("amount").value);
  const price=Number($("price").value);

  if(!/^[A-Z0-9]{2,15}$/.test(asset)){
    message("tradeMessage","Enter a valid asset symbol.");
    return;
  }
  if(!Number.isFinite(amount)||!Number.isFinite(price)||amount<=0||price<=0){
    message("tradeMessage","Enter a valid amount and price.");
    return;
  }
  if(amount>1000000){
    message("tradeMessage","Maximum paper order size is $1,000,000.");
    return;
  }

  const fee=amount*FEE_RATE;
  const quantity=amount/price;
  const key=network+":"+asset;
  let position=state.positions[key];

  if(side==="buy"){
    if(amount+fee>state.cash){
      message("tradeMessage","Insufficient simulated cash.");
      return;
    }
    if(!position){
      position={asset,network,quantity:0,averagePrice:0};
      state.positions[key]=position;
    }
    const nextQuantity=position.quantity+quantity;
    position.averagePrice=(
      position.quantity*position.averagePrice+quantity*price
    )/nextQuantity;
    position.quantity=nextQuantity;
    state.cash-=amount+fee;
  }else{
    if(!position||position.quantity+1e-10<quantity){
      message("tradeMessage","Insufficient simulated asset quantity.");
      return;
    }
    state.realized+=(amount-fee)-(quantity*position.averagePrice);
    state.cash+=amount-fee;
    position.quantity-=quantity;
    if(position.quantity<1e-9) delete state.positions[key];
  }

  state.fees+=fee;
  state.trades.push({
    time:new Date().toLocaleString(),
    asset,network,side:side.toUpperCase(),amount,fee,price,quantity
  });
  if(state.trades.length>500)state.trades.shift();

  save();
  render();
  message("tradeMessage",side.toUpperCase()+" simulation completed. Simulated fee: "+money(fee));
});

$("language").addEventListener("change",()=>{
  const ar=$("language").value==="ar";
  document.documentElement.lang=ar?"ar":"en";
  document.documentElement.dir=ar?"rtl":"ltr";
  document.querySelectorAll("[data-en]").forEach(el=>{
    el.textContent=ar?el.dataset.ar:el.dataset.en;
  });
});

load();
updateFee();
render();
})();
</script>
</body>
</html>
