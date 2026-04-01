import express from "express";
import cors from "cors";
import cron from "node-cron";
import axios from "axios";
import * as cheerio from "cheerio";
import RSSParser from "rss-parser";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

dotenv.config();

const rssParser = new RSSParser();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const FRED_API_KEY = process.env.FRED_API_KEY;  // optional
const EIA_API_KEY = process.env.EIA_API_KEY;  // optional

const HISTORY_PATH = path.join(__dirname, "../data/history.json");

function ensureHistory() {
  if (!fs.existsSync(path.dirname(HISTORY_PATH))) {
    fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
  }
  if (!fs.existsSync(HISTORY_PATH)) {
    fs.writeFileSync(HISTORY_PATH, JSON.stringify({ entries: [] }, null, 2));
  }
}

function saveIndex(entry) {
  ensureHistory();
  const raw = fs.readFileSync(HISTORY_PATH, "utf-8");
  const json = JSON.parse(raw);
  json.entries.unshift(entry);
  if (json.entries.length > 24000) json.entries.pop();
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(json, null, 2));
}

function getHistory() {
  ensureHistory();
  const raw = fs.readFileSync(HISTORY_PATH, "utf-8");
  return JSON.parse(raw);
}

function normalize(value, min, max) {
  if (isNaN(value) || value == null) return 0;
  if (max - min === 0) return 0;
  return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

function getEasternTimeString(date) {
  if (!date) date = new Date();
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short"
  });
  return formatter.format(date);
}

function getTrendSummary(history) {
  if (!history || history.length < 2) {
    return { trend: "flat", trendDescription: "Not enough history to determine trend." };
  }
  const latest = history[0]?.computed?.value;
  const previous = history[1]?.computed?.value;
  if (latest == null || previous == null) {
    return { trend: "flat", trendDescription: "Insufficient computed history to determine trend." };
  }
  const delta = latest - previous;
  if (Math.abs(delta) < 0.1) {
    return { trend: "flat", trendDescription: `Stable: ${delta.toFixed(2)} points change from prior entry.` };
  }
  if (delta > 0) {
    return { trend: "up", trendDescription: `Upward trend: +${delta.toFixed(2)} from prior entry.` };
  }
  return { trend: "down", trendDescription: `Downward trend: ${delta.toFixed(2)} from prior entry.` };
}

async function fetchSP500Scrape() {
  try {
    const url = "https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=1d&range=30d";
    const resp = await axios.get(url, { timeout: 15000 });
    const data = resp.data?.chart?.result?.[0];
    if (!data) return null;
    const closes = data.indicators?.quote?.[0]?.close;
    if (!closes || closes.length < 2) return null;
    let latest = closes[closes.length - 1];
    let prior = closes[closes.length - 2];
    if (latest == null || prior == null) {
      const arr = closes.filter((v) => v != null);
      latest = arr[arr.length - 1];
      prior = arr[arr.length - 2];
    }
    if (!latest || !prior) return null;
    const pctChange = ((latest - prior) / prior) * 100;
    return { latest, prior, pctChange, source: "yahoo-json" };
  } catch (e) {
    console.warn("SP500 json fetch failed, trying generic scrape", e.message);
  }

  try {
    const pageUrl = "https://finance.yahoo.com/quote/%5EGSPC";
    const resp = await axios.get(pageUrl, { timeout: 15000 });
    const scriptText = resp.data.match(/"regularMarketPreviousClose"\s*:\s*([0-9.]+)/);
    const scriptLatest = resp.data.match(/"regularMarketPrice"\s*:\s*([0-9.]+)/);
    if (!scriptText || !scriptLatest) return null;
    const prior = parseFloat(scriptText[1]);
    const latest = parseFloat(scriptLatest[1]);
    if (isNaN(prior) || isNaN(latest) || prior === 0) return null;
    const pctChange = ((latest - prior) / prior) * 100;
    return { latest, prior, pctChange, source: "yahoo-html" };
  } catch (e) {
    console.warn("SP500 html scrape failed", e.message);
    return null;
  }
}

async function fetchSP500() {
  const value = await fetchSP500Scrape();
  if (!value) {
    console.warn("SP500 data unavailable from all sources");
  }
  return value;
}

async function fetchFredSeriesScrape(seriesId) {
  try {
    const url = `https://fred.stlouisfed.org/series/${seriesId}`;
    const resp = await axios.get(url, { timeout: 15000 });
    const $ = cheerio.load(resp.data);
    const candidate = $(".series-meta-observation-value").first().text().trim();
    const numbers = candidate.match(/-?\d+\.?\d*/);
    if (numbers) {
      const val = parseFloat(numbers[0]);
      if (!Number.isNaN(val)) return val;
    }

    const raw = resp.data;
    const match = raw.match(/Latest Value.*?([0-9]+\.?[0-9]*)/i);
    if (match) {
      const val = parseFloat(match[1]);
      if (!Number.isNaN(val)) return val;
    }
    return null;
  } catch (e) {
    console.warn(`FRED scrape (${seriesId}) failed`, e.message);
    return null;
  }
}

async function fetchFredSeries(seriesId) {
  if (FRED_API_KEY) {
    try {
      const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${FRED_API_KEY}&file_type=json&sort_order=desc&limit=3`;
      const resp = await axios.get(url, { timeout: 15000 });
      const obs = resp.data?.observations;
      if (obs && obs.length > 0) {
        const val = parseFloat(obs[0].value);
        if (!Number.isNaN(val)) return val;
      }
    } catch (e) {
      console.warn(`FRED (${seriesId}) API fetch failed`, e.message);
    }
  }

  return await fetchFredSeriesScrape(seriesId);
}

async function fetchGasPriceScrape() {
  try {
    const url = "https://gasprices.aaa.com/";
    const resp = await axios.get(url, { timeout: 15000 });
    const text = resp.data;
    let match = text.match(/Today[’']s\s*AAA\s*National\s*Average\s*\$([0-9]+\.?[0-9]*)/i);
    if (!match) {
      match = text.match(/National\s*Average.*?\$([0-9]+\.?[0-9]*)/i);
    }
    if (match) {
      const val = parseFloat(match[1]);
      if (!Number.isNaN(val)) return val;
    }
    return null;
  } catch (e) {
    console.warn("AAA gas price scrape failed", e.message);
    return null;
  }
}

async function fetchGasPrice() {
  if (EIA_API_KEY) {
    try {
      const url = `https://api.eia.gov/series/?api_key=${EIA_API_KEY}&series_id=PET.RWTC.D`;
      const resp = await axios.get(url, { timeout: 15000 });
      const data = resp.data?.series?.[0]?.data;
      if (data && data.length > 0) {
        const val = parseFloat(data[0][1]);
        if (!Number.isNaN(val)) return val;
      }
    } catch (e) {
      console.warn("EIA gas price fetch failed", e.message);
    }
  }

  return await fetchGasPriceScrape();
}

async function fetchApprovalFromRSS() {
  const feeds = [
    "https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml",
    "https://fivethirtyeight.com/politics/feed/",
    "https://www.realclearpolitics.com/rss.xml",
    "https://rss.cnn.com/rss/cnn_allpolitics.rss",
  ];

  for (const feedUrl of feeds) {
    try {
      const feed = await rssParser.parseURL(feedUrl);
      for (const item of feed.items) {
        const text = `${item.title || ""} ${item.contentSnippet || item.content || item.summary || ""}`;
        const match = text.match(/approval(?: rating)?[^\d]*(\d{1,3}(?:\.\d+)?)\s*(?:%|percent)/i);
        if (match) {
          const value = parseFloat(match[1]);
          if (!Number.isNaN(value)) {
            return { source: `rss:${feedUrl}`, latest: value, monthlyChange: null };
          }
        }
      }
    } catch (e) {
      console.warn(`RSS approval fetch failed for ${feedUrl}`, e.message);
    }
  }
  return null;
}

async function fetchApprovalRating() {
  const override = process.env.TRUMP_APPROVAL_OVERRIDE;
  if (override) {
    const val = parseFloat(override);
    if (!Number.isNaN(val)) {
      return { source: "env", latest: val, monthlyChange: null };
    }
  }

  const sources = [
    "https://projects.fivethirtyeight.com/trump-approval-rating/approval_topline.csv",
    "https://projects.fivethirtyeight.com/trump-approval-rating/all_polls.csv"
  ];

  for (const url of sources) {
    try {
      const resp = await axios.get(url, { timeout: 15000, maxRedirects: 5 });
      const lines = String(resp.data).split("\n").filter(Boolean);
      const header = lines.shift().split(",").map((x) => x.trim().toLowerCase());
      const dateIdx = header.indexOf("date");
      const approveIdx = header.indexOf("approve");

      if (dateIdx === -1 || approveIdx === -1) {
        continue;
      }

      const entries = lines.map((line) => {
        const cols = line.split(",");
        return {
          date: cols[dateIdx],
          approve: parseFloat(cols[approveIdx]),
        };
      }).filter((x) => !Number.isNaN(x.approve));

      if (entries.length) {
        const latest = entries[0];
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
        const old = entries.find((e) => new Date(e.date) <= thirtyDaysAgo);
        const monthlyChange = old ? latest.approve - old.approve : null;
        return { source: `538:${url}`, latest: latest.approve, monthlyChange };
      }
    } catch (e) {
      console.warn(`Approval rating source failed ${url}`, e.message);
    }
  }

  const rss = await fetchApprovalFromRSS();
  if (rss) return rss;

  return null;
}


function electionCycleScore(date = new Date()) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const onCycle = (year % 4 === 0 || year % 4 === 2);
  const highRiskMonths = [6, 7, 8, 9, 10, 11];
  const base = onCycle && highRiskMonths.includes(month) ? 1 : 0;
  return base;
}

function computeIndex(data) {
  const components = [];

  let spScore = 0;
  if (data.sp500?.pctChange != null) {
    spScore = Math.max(0, Math.min(25, (-data.sp500.pctChange / 5) * 25));
  }
  components.push({ name: "S&P 500 momentum", value: spScore });

  let yieldScore = 0;
  if (data.tbill != null) {
    yieldScore = normalize(data.tbill, 0.5, 6) * 20;
  }
  components.push({ name: "T-bill yields", value: yieldScore });

  let inflScore = 0;
  if (data.inflation != null) {
    inflScore = normalize(data.inflation, 0.0, 5.0) * 20;
  }
  components.push({ name: "Inflation expectations", value: inflScore });

  let gasScore = 0;
  if (data.gas != null) {
    gasScore = normalize(data.gas, 2.0, 5.0) * 15;
  }
  components.push({ name: "Gas price pressure", value: gasScore });

  let apprScore = 0;
  if (data.approval?.monthlyChange != null) {
    apprScore = data.approval.monthlyChange < 0 ? Math.min(20, Math.abs(data.approval.monthlyChange) * 1.5) : 0;
  }
  components.push({ name: "Approval rating decline", value: apprScore });

  let base = components.reduce((acc, c) => acc + c.value, 0);

  const geopolitics = data.geopolitics ? 1 : 0;
  const trade = data.trade ? 1 : 0;
  const electionShock = data.electionShock ? 1 : 0;

  const amp = 1 + geopolitics * 0.12 + trade * 0.1 + electionShock * 0.1 + electionCycleScore(new Date()) * 0.08;

  const rawIndex = base * amp;
  const final = Math.max(0, Math.min(100, rawIndex));

  return {
    value: Number(final.toFixed(2)),
    components: components.map((c) => ({ ...c, value: Number(c.value.toFixed(2)) })),
    modifiers: { geopolitics, trade, electionShock, cycle: electionCycleScore(new Date()), amplifier: Number(amp.toFixed(3)), rawIndex: Number(rawIndex.toFixed(2)) },
  };
}

async function collectPressureData() {
  const sp500 = await fetchSP500();
  const tbill = await fetchFredSeries("DTB3");
  const inflation = await fetchFredSeries("T5YIE");
  const gas = await fetchGasPrice();
  const approval = await fetchApprovalRating();

  const geo = process.env.GEOPOLITICAL_TENSION === "true";
  const trade = process.env.TRADE_WAR === "true";
  const electionShock = process.env.ELECTION_SHOCK === "true";

  const computed = computeIndex({ sp500, tbill, inflation, gas, approval, geopolitics: geo, trade, electionShock });

  const nowUtc = new Date();
  const payload = {
    timestamp: nowUtc.toISOString(),
    timestampET: getEasternTimeString(nowUtc),
    sp500,
    tbill,
    inflation,
    gas,
    approval,
    computed: {
      ...computed,
      description: "Higher index means higher political and economic stress on Trump; lower means more stable conditions.",
    },
    flags: { geopolitics: geo, trade, electionShock },
  };

  saveIndex(payload);
  await notifyTelegram(payload);

  return payload;
}

async function notifyTelegram(payload) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.info("Telegram config not found; skipping Telegram notification.");
    return;
  }

  const text = `Trump Pressure Index update:\n` +
    `• Index: ${payload.computed.value}/100\n` +
    `• S&P 500 change: ${payload.sp500?.pctChange?.toFixed(2) ?? "N/A"}%\n` +
    `• T-bill: ${payload.tbill ?? "N/A"}\n` +
    `• Inflation exp: ${payload.inflation ?? "N/A"}\n` +
    `• Gas: ${payload.gas ?? "N/A"}\n` +
    `• Approval (monthly Δ): ${payload.approval?.monthlyChange?.toFixed(2) ?? "N/A"} pts\n` +
    `• Geopolitics: ${payload.flags.geopolitics ? "HIGH" : "normal"}\n` +
    `• Trade: ${payload.flags.trade ? "HIGH" : "normal"}\n` +
    `• Election shock: ${payload.flags.electionShock ? "HIGH" : "normal"}`;

  const tgUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    await axios.post(tgUrl, {
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: "Markdown",
    }, { timeout: 15000 });
    console.info("Telegram notification sent.");
  } catch (e) {
    console.warn("Telegram notification failed", e.message);
  }
}

async function triggerCycle() {
  console.info("Running Trump Pressure Index cycle at", new Date().toISOString());
  try {
    const payload = await collectPressureData();
    console.info("Index generated", payload.computed.value);
  } catch (e) {
    console.error("Cycle failed", e.message);
  }
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

app.get("/api/index", (req, res) => {
  const history = getHistory();
  const latest = history.entries?.[0] || null;
  const trend = getTrendSummary(history.entries);
  const pressureLevel = latest ? (latest.computed.value >= 70 ? "high" : latest.computed.value >= 40 ? "medium" : "low") : "unknown";
  res.json({ latest, history: history.entries.slice(0, 100), pressureLevel, trend });
});

app.get("/api/trigger", async (req, res) => {
  try {
    const payload = await triggerCycle();
    res.json({ status: "ok", payload });
  } catch (e) {
    res.status(500).json({ status: "error", message: e.message });
  }
});

const scheduleString = "0 * * * *";
cron.schedule(scheduleString, () => {
  triggerCycle();
}, {
  timezone: "America/New_York",
});

// First run on server start
triggerCycle();

app.listen(PORT, () => {
  console.log(`Leader Pressure Index service listening on port ${PORT}`);
});
