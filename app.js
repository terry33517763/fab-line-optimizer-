/**
 * 半導體廠內流水線「瓶頸排程與良率改善」模擬系統 - 核心邏輯
 * 設計重點：
 * 1. 畫面同時在背景跑「未改善基準線」與「目前產線」，兩者接收完全相同的訂單與故障事件，
 *    確保「改善前 vs 改善後」的成績對比 100% 公平真實。
 * 2. 每一段程式皆附有繁體中文說明，方便課堂講解與展示。
 */

// 1. 定義兩種產線（封裝測試廠 vs 晶圓製造廠）的 5 個流水線站點參數
const LINE_CONFIGS = {
  osat: {
    title: "一、即時生產流水線狀態（封裝測試產線）",
    stations: [
      { name: "晶圓研磨與切割", machines: 2, backup: 1, cycle: 1, baseYield: 99 },
      { name: "固晶與打線 / 先進封裝", machines: 2, backup: 1, cycle: 3, baseYield: 97 }, // 天生較慢的瓶頸站
      { name: "封膠成型與植球", machines: 2, backup: 1, cycle: 2, baseYield: 96 },
      { name: "高階老化與電性測試", machines: 2, backup: 1, cycle: 2, baseYield: 98 },
      { name: "終檢包裝出庫", machines: 2, backup: 1, cycle: 1, baseYield: 99 },
    ],
  },
  fab: {
    title: "一、即時生產流水線狀態（晶圓製造產線）",
    stations: [
      { name: "薄膜沉積", machines: 2, backup: 1, cycle: 1, baseYield: 99 },
      { name: "黃光微影（極精密瓶頸站）", machines: 2, backup: 1, cycle: 3, baseYield: 97 }, // 瓶頸站
      { name: "電漿蝕刻", machines: 2, backup: 1, cycle: 2, baseYield: 96 },
      { name: "離子佈植與擴散", machines: 2, backup: 1, cycle: 2, baseYield: 98 },
      { name: "晶圓電性針測", machines: 2, backup: 1, cycle: 1, baseYield: 99 },
    ],
  },
};

const SPECS = ["A", "B", "C"]; // 三種不同產品規格，切換規格需要「換線調機」

// 全域模擬狀態
let currentMode = "osat";
let isRunning = true;
let tickCount = 0;
let timerId = null;

// 現場突發痛點情境開關
const faults = {
  machineDown: false, // 第 2 站機台故障（可用機台減半）
  yieldDrop: false,   // 第 3 站參數異常（良率下降）
  rushMixed: false,   // 急單插單（規格混雜、頻繁進料）
};

// 程式三大改善開關
const opts = {
  bottleneck: false, // 1. 動態瓶頸分流與備援調度
  setup: false,      // 2. 智慧同規格合併排程
  yieldGuard: false, // 3. 站內即時良率監控與攔截
};

// 兩條平行對照的產線狀態：baseline（未改善） vs active（目前使用者設定）
let baselineLine = null;
let activeLine = null;
const logs = [];

// 確定性偽隨機函式：讓「未改善組」與「改善組」在每一刻拿到完全一樣的抽樣結果
function pseudoRandom(tick, salt) {
  const x = Math.sin(tick * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

// 建立一條全新的產線資料結構
function createLineState(mode) {
  const cfg = LINE_CONFIGS[mode];
  return {
    stations: cfg.stations.map((s, idx) => ({
      index: idx,
      name: s.name,
      baseMachines: s.machines,
      backupMachines: s.backup,
      cycle: s.cycle,
      baseYield: s.baseYield,
      queue: [],       // 等待加工的批次
      slots: [],       // 正在機台裡加工的批次 [{ lot, remaining }]
      lastSpec: "A",   // 上一次加工的產品規格
      setupLeft: 0,    // 換線調機剩餘時間
      backupActive: false,
      currentYield: s.baseYield,
      busyTicks: 0,
      capacityTicks: 0,
    })),
    nextLotId: 1,
    completedGood: 0,    // 順利完成出庫的良品批數
    scrappedEnd: 0,      // 流到最後才發現報廢的批數（每批損失 80 萬）
    interceptedEarly: 0, // 提早在異常站攔截的批數（每批僅損失 15 萬，省下 65 萬）
  };
}

// 新增戰情紀錄（最多保留 30 條）
function addLog(text, level = "info") {
  const hour = String(Math.floor((tickCount * 10) / 60)).padStart(2, "0");
  const min = String((tickCount * 10) % 60).padStart(2, "0");
  logs.unshift({ time: `${hour}:${min}`, text, level });
  if (logs.length > 30) logs.pop();
}

// 核心演算法：推進某一條產線 1 個時間單位（代表工廠 10 分鐘）
function advanceLine(line, rules, tick, recordLog) {
  // A. 決定這回合要不要放新訂單進第 1 站
  const arrivalInterval = faults.rushMixed ? 1 : 2;
  if (tick % arrivalInterval === 0) {
    const specIdx = Math.floor(pseudoRandom(tick, 1) * (faults.rushMixed ? 3 : 2));
    const lot = {
      id: line.nextLotId++,
      spec: SPECS[specIdx],
      defective: false,
    };
    line.stations[0].queue.push(lot);
  }

  // B. 依序處理第 5 站到第 1 站（由後往前推進，避免同一批在單一回合瞬間跳多站）
  for (let i = line.stations.length - 1; i >= 0; i--) {
    const st = line.stations[i];

    // 1. 計算目前可用機台數（若第 2 站故障則減半）
    let activeMachines = st.baseMachines;
    if (i === 1 && faults.machineDown) {
      activeMachines = Math.max(1, st.baseMachines - 1);
    }

    // 【改善 1：動態瓶頸分流】若排隊 >= 3 批或機台故障時塞車，自動啟用備援機台
    st.backupActive = false;
    if (rules.bottleneck && (st.queue.length >= 3 || (i === 1 && faults.machineDown && st.queue.length >= 2))) {
      activeMachines += st.backupMachines;
      st.backupActive = true;
      if (recordLog && tick % 4 === 0) {
        addLog(`【自動分流】「${st.name}」排隊達 ${st.queue.length} 批，已啟用備援機台疏通瓶頸。`, "good");
      }
    }

    // 2. 計算本站目前實際良率
    let effectiveYield = st.baseYield;
    if (i === 2 && faults.yieldDrop) {
      // 如果有開啟【改善 3：即時良率監控】，系統會自動微調參數把良率拉回，減少惡化
      effectiveYield = rules.yieldGuard ? 91 : 76;
    }
    st.currentYield = effectiveYield;

    // 記錄產能稼動統計
    st.capacityTicks += st.baseMachines;
    st.busyTicks += Math.min(st.baseMachines, st.slots.length);

    // 3. 推進正在機台內加工的批次
    const finishedSlots = [];
    const stillWorking = [];
    st.slots.forEach((slot) => {
      slot.remaining -= 1;
      if (slot.remaining <= 0) {
        finishedSlots.push(slot.lot);
      } else {
        stillWorking.push(slot);
      }
    });
    st.slots = stillWorking;

    // 4. 處理本站剛完工的批次
    finishedSlots.forEach((lot) => {
      // 依良率抽樣是否在本站產生瑕疵
      const roll = pseudoRandom(tick, i * 17 + lot.id) * 100;
      if (roll > effectiveYield) {
        lot.defective = true;
      }

      // 【改善 3：站內即時良率監控與提前攔截防呆】
      if (rules.yieldGuard && lot.defective && i < line.stations.length - 1) {
        line.interceptedEarly += 1;
        if (recordLog) {
          addLog(
            `【即時攔截止損】在「${st.name}」測得批號 #${lot.id} 異常，提前隔離省下後續站點與材料損失！`,
            "warn"
          );
        }
        return; // 直接隔離，不送到下一站浪費產能
      }

      // 送到下一站或出庫結算
      if (i < line.stations.length - 1) {
        line.stations[i + 1].queue.push(lot);
      } else {
        if (lot.defective) {
          line.scrappedEnd += 1;
          if (recordLog) {
            addLog(`【整批報廢】批號 #${lot.id} 流至終檢才發現異常，造成整批報廢損失！`, "danger");
          }
        } else {
          line.completedGood += 1;
        }
      }
    });

    // 5. 若正在換線調機中，倒數換線時間（本回合不能進新批次）
    if (st.setupLeft > 0) {
      st.setupLeft -= 1;
      continue;
    }

    // 6. 還有空閒機台且排隊區有貨時，放新批次進機台
    while (st.slots.length < activeMachines && st.queue.length > 0) {
      let pickIdx = 0;

      // 【改善 2：智慧同規格合併排程】優先挑跟機台上一批相同規格的貨，避免換線停機
      if (rules.setup) {
        const sameSpecIdx = st.queue.findIndex((item) => item.spec === st.lastSpec);
        if (sameSpecIdx !== -1) {
          pickIdx = sameSpecIdx;
        }
      }

      const nextLot = st.queue.splice(pickIdx, 1)[0];

      // 檢查是否需要換線調機
      if (nextLot.spec !== st.lastSpec) {
        st.lastSpec = nextLot.spec;
        // 沒改善時換線需停機 2 回合；有智慧排程配合自動配方切換只需 1 回合
        st.setupLeft = rules.setup ? 1 : 2;
        if (recordLog && !rules.setup && tick % 5 === 0) {
          addLog(`【換線延誤】「${st.name}」因規格切換停機調校中，拖慢流水線速度。`, "warn");
        }
        // 把這批先放回排隊區最前面，等下回合調校完再加工
        st.queue.unshift(nextLot);
        break;
      }

      st.slots.push({ lot: nextLot, remaining: st.cycle });
    }
  }
}

// 計算產線統計指標
function summarizeLine(line) {
  const totalWip = line.stations.reduce((sum, s) => sum + s.queue.length + s.slots.length, 0);
  const busy = line.stations.reduce((sum, s) => sum + s.busyTicks, 0);
  const cap = line.stations.reduce((sum, s) => sum + s.capacityTicks, 0);
  const util = cap > 0 ? Math.round((busy / cap) * 100) : 0;
  // 假設流到底報廢每批損失 80 萬，站內提早攔截止損僅損失 15 萬
  const scrapCost = line.scrappedEnd * 80 + line.interceptedEarly * 15;
  return {
    good: line.completedGood,
    wip: totalWip,
    util,
    scrapCost,
  };
}

// 更新畫面渲染
function render() {
  document.getElementById("pipelineTitle").textContent = LINE_CONFIGS[currentMode].title;

  const hour = Math.floor((tickCount * 10) / 60);
  const min = String((tickCount * 10) % 60).padStart(2, "0");
  document.getElementById("simClock").textContent = `${hour} 小時 ${min} 分`;

  // 渲染 5 站流水線卡片
  const track = document.getElementById("pipelineTrack");
  track.innerHTML = "";

  activeLine.stations.forEach((st, idx) => {
    const isBottleneck = st.queue.length >= 4;
    const isDefectWarn = st.currentYield < 90;
    const isSetup = st.setupLeft > 0;

    let cardClass = "station-card healthy";
    let tagClass = "";
    let tagText = "運轉正常";

    if (isBottleneck) {
      cardClass = "station-card bottleneck";
      tagClass = "red";
      tagText = `瓶頸塞車 (${st.queue.length}批)`;
    } else if (isDefectWarn) {
      cardClass = "station-card defect-warn";
      tagClass = "yellow";
      tagText = "良率異常警戒";
    } else if (isSetup) {
      tagClass = "purple";
      tagText = "換線調機中";
    } else if (st.backupActive) {
      tagText = "備援機台分流中";
    }

    const activeCount =
      (idx === 1 && faults.machineDown ? Math.max(1, st.baseMachines - 1) : st.baseMachines) +
      (st.backupActive ? st.backupMachines : 0);

    const queueChips = st.queue
      .slice(0, 12)
      .map(
        (lot) =>
          `<span class="lot-chip spec-${lot.spec} ${lot.defective ? "bad" : ""}">#${lot.id}(${lot.spec})</span>`
      )
      .join("");

    const extraCount = st.queue.length > 12 ? `<span class="lot-chip">+${st.queue.length - 12}</span>` : "";

    const card = document.createElement("div");
    card.className = cardClass;
    card.innerHTML = `
      <div class="station-top">
        <span class="station-step">第 ${idx + 1} 站</span>
        <span class="station-tag ${tagClass}">${tagText}</span>
      </div>
      <div class="station-name">${st.name}</div>
      <div class="station-stats">
        <span>運轉機台：<strong>${activeCount} 台</strong>${st.backupActive ? "（含備援）" : ""}</span>
        <span>加工中：<strong>${st.slots.length} 批</strong> ｜ 排隊：<strong>${st.queue.length} 批</strong></span>
        <span>站點良率：<strong>${st.currentYield}%</strong> ｜ 目前規格：<strong>${st.lastSpec}</strong></span>
      </div>
      <div class="queue-visual">
        ${queueChips || '<span style="font-size:0.78rem;color:#64748b;">排隊區清空</span>'}
        ${extraCount}
      </div>
    `;
    track.appendChild(card);
  });

  // 渲染右側「改善前 vs 改善後」KPI 成績單
  const baseSum = summarizeLine(baselineLine);
  const activeSum = summarizeLine(activeLine);

  document.getElementById("kpiBaseOutput").textContent = `改善前：${baseSum.good}`;
  document.getElementById("kpiActiveOutput").textContent = `目前：${activeSum.good}`;
  const outDiff = activeSum.good - baseSum.good;
  const outEl = document.getElementById("kpiDeltaOutput");
  outEl.textContent = outDiff > 0 ? `產出增加 +${outDiff} 批` : "尚未產生產出領先（請開啟改善）";
  outEl.className = outDiff > 0 ? "kpi-delta good" : "kpi-delta";

  document.getElementById("kpiBaseWip").textContent = `改善前：${baseSum.wip} 批`;
  document.getElementById("kpiActiveWip").textContent = `目前：${activeSum.wip} 批`;
  const wipDiff = baseSum.wip - activeSum.wip;
  const wipEl = document.getElementById("kpiDeltaWip");
  wipEl.textContent = wipDiff > 0 ? `塞車減少 ${wipDiff} 批` : `積壓變化：${wipDiff} 批`;
  wipEl.className = wipDiff > 0 ? "kpi-delta good" : "kpi-delta";

  document.getElementById("kpiBaseUtil").textContent = `改善前：${baseSum.util}%`;
  document.getElementById("kpiActiveUtil").textContent = `目前：${activeSum.util}%`;
  const utilDiff = activeSum.util - baseSum.util;
  const utilEl = document.getElementById("kpiDeltaUtil");
  utilEl.textContent = utilDiff > 0 ? `稼動率提升 +${utilDiff}%` : `稼動率變化：${utilDiff}%`;
  utilEl.className = utilDiff > 0 ? "kpi-delta good" : "kpi-delta";

  document.getElementById("kpiBaseScrap").textContent = `改善前損失：${baseSum.scrapCost} 萬`;
  document.getElementById("kpiActiveScrap").textContent = `目前損失：${activeSum.scrapCost} 萬`;
  const savedCost = Math.max(0, baseSum.scrapCost - activeSum.scrapCost);
  const costEl = document.getElementById("kpiSavedCost");
  costEl.textContent = `已幫工廠省下：${savedCost} 萬元`;
  costEl.className = savedCost > 0 ? "kpi-delta good" : "kpi-delta";

  // 渲染即時戰情紀錄
  const logUl = document.getElementById("eventLog");
  logUl.innerHTML = logs
    .map((item) => `<li class="${item.level}">[${item.time}] ${item.text}</li>`)
    .join("");
}

// 每回合執行一次雙線同步推進
function step() {
  tickCount += 1;
  advanceLine(baselineLine, { bottleneck: false, setup: false, yieldGuard: false }, tickCount, false);
  advanceLine(activeLine, opts, tickCount, true);
  render();
}

// 初始化或重置模擬（預跑 14 回合，讓一打開畫面就能看到瓶頸站正在排隊）
function resetSimulation() {
  tickCount = 0;
  logs.length = 0;
  baselineLine = createLineState(currentMode);
  activeLine = createLineState(currentMode);
  addLog("產線啟動，目前為「未開啟改善方案」之原始運作狀態。", "info");

  for (let i = 0; i < 14; i++) {
    tickCount += 1;
    advanceLine(baselineLine, { bottleneck: false, setup: false, yieldGuard: false }, tickCount, false);
    advanceLine(activeLine, opts, tickCount, false);
  }
  render();
}

function startTimer() {
  if (timerId) clearInterval(timerId);
  timerId = setInterval(() => {
    if (isRunning) step();
  }, 750);
}

// 綁定畫面按鈕事件
document.querySelectorAll(".btn-mode").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".btn-mode").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentMode = btn.dataset.mode;
    resetSimulation();
  });
});

document.getElementById("btnToggleRun").addEventListener("click", (e) => {
  isRunning = !isRunning;
  e.target.textContent = isRunning ? "暫停模擬" : "繼續模擬";
});

document.getElementById("btnReset").addEventListener("click", resetSimulation);

// 綁定痛點故障按鈕
document.getElementById("btnFaultMachine").addEventListener("click", (e) => {
  faults.machineDown = !faults.machineDown;
  e.target.classList.toggle("active", faults.machineDown);
  addLog(faults.machineDown ? "【突發狀況】第 2 站發生機台故障，可用機台減少！" : "第 2 站機台已修復恢復運作。", faults.machineDown ? "danger" : "good");
});

document.getElementById("btnFaultYield").addEventListener("click", (e) => {
  faults.yieldDrop = !faults.yieldDrop;
  e.target.classList.toggle("active", faults.yieldDrop);
  addLog(faults.yieldDrop ? "【突發狀況】第 3 站製程參數偏移，良率大幅下降！" : "第 3 站製程參數已校正回穩。", faults.yieldDrop ? "danger" : "good");
});

document.getElementById("btnFaultRush").addEventListener("click", (e) => {
  faults.rushMixed = !faults.rushMixed;
  e.target.classList.toggle("active", faults.rushMixed);
  addLog(faults.rushMixed ? "【突發狀況】大量急單混線插單，換線頻率暴增！" : "訂單恢復正常節奏進料。", faults.rushMixed ? "warn" : "info");
});

// 綁定改善演算法開關
const optCheckboxes = {
  bottleneck: document.getElementById("optBottleneck"),
  setup: document.getElementById("optSetup"),
  yieldGuard: document.getElementById("optYieldGuard"),
};

Object.keys(optCheckboxes).forEach((key) => {
  optCheckboxes[key].addEventListener("change", (e) => {
    opts[key] = e.target.checked;
    addLog(`已${opts[key] ? "開啟" : "關閉"}改善模組：${e.target.parentElement.querySelector("strong").textContent}`, opts[key] ? "good" : "info");
    render();
  });
});

document.getElementById("btnEnableAll").addEventListener("click", () => {
  Object.keys(optCheckboxes).forEach((key) => {
    opts[key] = true;
    optCheckboxes[key].checked = true;
  });
  addLog("已一鍵啟動「動態分流＋智慧排程＋即時良率攔截」三大改善方案！", "good");
  render();
});

document.getElementById("btnDisableAll").addEventListener("click", () => {
  Object.keys(optCheckboxes).forEach((key) => {
    opts[key] = false;
    optCheckboxes[key].checked = false;
  });
  addLog("已關閉所有改善方案，恢復原始流水線運作模式。", "warn");
  render();
});

// 程式進入點
resetSimulation();
startTimer();
