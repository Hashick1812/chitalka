"use strict";
// Озвучка книги. На компьютере читают голоса Windows через speechSynthesis,
// на телефоне — служба Android (ChitalkaAndroid): она играет и при выключенном экране.

const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
const SLEEP_MINUTES = [0, 15, 30, 60];

// --- Голоса Windows (и любого браузера) ---

class WebSpeech {
  constructor() {
    this.items = [];
    this.pos = 0;
    this.state = "stopped";
    this.token = 0;
    this.rate = 1;
    this.voice = "";
    this.sleepAt = 0;
    this.sleepTimer = 0;
  }

  available() { return "speechSynthesis" in window; }

  voices() {
    return new Promise((resolve) => {
      const list = () => speechSynthesis.getVoices().map((v) => ({ id: v.voiceURI, name: v.name, lang: v.lang }));
      if (speechSynthesis.getVoices().length) return resolve(list());
      speechSynthesis.addEventListener("voiceschanged", () => resolve(list()), { once: true });
      setTimeout(() => resolve(list()), 1500);
    });
  }

  start(items, options) {
    this.items = items;
    this.pos = 0;
    this.rate = options.rate;
    this.voice = options.voice;
    this.speak();
  }

  speak() {
    const token = ++this.token;
    speechSynthesis.cancel();
    const item = this.items[this.pos];
    if (!item) { this.state = "stopped"; return; }
    this.state = "playing";
    const utterance = new SpeechSynthesisUtterance(item.text);
    const voice = speechSynthesis.getVoices().find((v) => v.voiceURI === this.voice)
      || speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith("ru"));
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; } else { utterance.lang = "ru-RU"; }
    utterance.rate = this.rate;
    // cancel() вызывает onend у прерванной фразы: чужие сигналы отсекаем по номеру.
    const next = () => { if (token === this.token && this.state === "playing") { this.pos++; this.speak(); } };
    utterance.onend = next;
    utterance.onerror = (event) => { if (event.error !== "interrupted" && event.error !== "canceled") next(); };
    speechSynthesis.speak(utterance);
  }

  pause() { this.token++; this.state = "paused"; speechSynthesis.cancel(); }
  resume() { if (this.state !== "stopped") this.speak(); }
  stop() { this.token++; this.state = "stopped"; speechSynthesis.cancel(); this.setSleep(0); }

  step(direction) {
    if (!this.items.length) return;
    const current = this.items[this.pos] ? this.items[this.pos].i : -1;
    let pos = this.pos;
    if (direction > 0) {
      while (pos < this.items.length - 1 && this.items[pos].i === current) pos++;
    } else {
      // Назад: к началу текущего абзаца, а если уже там — к предыдущему.
      while (pos > 0 && this.items[pos - 1].i === current) pos--;
      if (pos === this.pos && pos > 0) {
        pos--;
        const previous = this.items[pos].i;
        while (pos > 0 && this.items[pos - 1].i === previous) pos--;
      }
    }
    this.pos = pos;
    if (this.state === "playing") this.speak();
  }

  setRate(rate) { this.rate = rate; if (this.state === "playing") this.speak(); }
  setVoice(voice) { this.voice = voice; if (this.state === "playing") this.speak(); }

  setSleep(minutes) {
    clearTimeout(this.sleepTimer);
    this.sleepAt = minutes ? Date.now() + minutes * 60000 : 0;
    if (minutes) this.sleepTimer = setTimeout(() => { this.pause(); this.sleepAt = 0; }, minutes * 60000);
  }

  status() {
    const item = this.items[this.pos];
    return { state: this.state, block: item ? item.i : -1, sleepLeft: this.sleepAt ? this.sleepAt - Date.now() : 0 };
  }
}

// --- Голоса Android: служба приложения ---

class AndroidSpeech {
  constructor(bridge) { this.bridge = bridge; }
  available() { return true; }
  voices() { return Promise.resolve(JSON.parse(this.bridge.ttsVoices() || "[]")); }
  start(items, options) {
    this.bridge.ttsStart(JSON.stringify({
      key: options.key, title: options.title, rate: options.rate, voice: options.voice,
      items: items.map((item) => [item.i, item.text]),
    }));
  }
  pause() { this.bridge.ttsPause(); }
  resume() { this.bridge.ttsResume(); }
  stop() { this.bridge.ttsStop(); }
  step(direction) { this.bridge.ttsStep(direction); }
  setRate(rate) { this.bridge.ttsSetRate(rate); }
  setVoice(voice) { this.bridge.ttsSetVoice(voice); }
  setSleep(minutes) { this.bridge.ttsSetSleep(minutes); }
  status() { return JSON.parse(this.bridge.ttsStatus() || "{}"); }
}

const speech = window.ChitalkaAndroid ? new AndroidSpeech(window.ChitalkaAndroid) : new WebSpeech();
let speakingEl = null;
let lastSpokenBlock = -1;
let sleepIndex = 0;

// Текст для чтения: абзацы с номерами блоков, заголовок главы — перед её первым абзацем.
function speechItems(fromBlock) {
  const titles = new Map();
  for (const section of bookEl.querySelectorAll("section.chapter")) {
    const heading = section.querySelector(".chapter-title");
    const first = section.querySelector("[data-block]");
    if (heading && first) titles.set(Number(first.dataset.block), heading.textContent.trim());
  }
  const items = [];
  for (const el of blocks) {
    const index = Number(el.dataset.block);
    if (index < fromBlock) continue;
    if (titles.has(index)) items.push({ i: index, text: titles.get(index) });
    const copy = el.cloneNode(true);
    copy.querySelectorAll("a.noteref").forEach((a) => a.remove());
    const text = copy.textContent.replace(/\s+/g, " ").trim();
    if (text) items.push({ i: index, text });
  }
  return items;
}

function highlight(block) {
  if (block === lastSpokenBlock) return;
  lastSpokenBlock = block;
  if (speakingEl) speakingEl.classList.remove("speaking");
  speakingEl = blocks.find((el) => Number(el.dataset.block) === block) || null;
  if (!speakingEl) return;
  speakingEl.classList.add("speaking");
  const box = speakingEl.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  if (box.top < view.top + 20 || box.bottom > view.bottom - 120) {
    scroller.scrollTop += box.top - view.top - view.height * 0.3;
  }
}

function updatePlayer() {
  const status = speech.status();
  const player = $("player");
  if (!state || !state.book || !status.state || status.state === "stopped" || (status.key && status.key !== state.book.key)) {
    if (!player.hidden) {
      player.hidden = true;
      if (speakingEl) speakingEl.classList.remove("speaking");
      speakingEl = null;
      lastSpokenBlock = -1;
    }
    return;
  }
  player.hidden = false;
  player.classList.toggle("paused", status.state !== "playing");
  if (status.block >= 0) highlight(status.block);
  const sleep = player.querySelector('[data-tts="sleep"]');
  sleep.textContent = status.sleepLeft > 0 ? Math.ceil(status.sleepLeft / 60000) + " мин" : "Таймер";
  if (status.sleepLeft <= 0) sleepIndex = 0;
}

function startListening() {
  if (!state || !state.book) return;
  const items = speechItems(currentBlock());
  if (!items.length) return;
  speech.start(items, {
    key: state.book.key, title: state.book.title, rate: Number(settings.rate) || 1, voice: settings.voice || "",
  });
  lastSpokenBlock = -1;
  updatePlayer();
}

async function fillVoices(attempt = 0) {
  if (!speech.available()) return;
  const voices = await speech.voices();
  // Движок речи Android просыпается не сразу: переспрашиваем, пока не появятся голоса.
  if (!voices.length && attempt < 8) { setTimeout(() => fillVoices(attempt + 1), 1500); return; }
  const select = $("voice-select");
  select.textContent = "";
  const sorted = voices.slice().sort((a, b) => {
    const ra = a.lang.toLowerCase().startsWith("ru") ? 0 : 1;
    const rb = b.lang.toLowerCase().startsWith("ru") ? 0 : 1;
    return ra - rb || a.name.localeCompare(b.name);
  });
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "Русский по умолчанию";
  select.appendChild(auto);
  for (const voice of sorted) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.textContent = `${voice.name} (${voice.lang})`;
    select.appendChild(option);
  }
  select.value = settings.voice || "";
  $("voice-row").hidden = false;
}

$("btn-listen").addEventListener("click", () => {
  const status = speech.status();
  if (status.state === "playing" && (!status.key || status.key === state.book.key)) speech.pause();
  else if (status.state === "paused" && (!status.key || status.key === state.book.key)) speech.resume();
  else startListening();
  updatePlayer();
});

$("player").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const action = button.dataset.tts;
  const status = speech.status();
  if (action === "toggle") {
    if (status.state === "playing") speech.pause(); else speech.resume();
  } else if (action === "prev") speech.step(-1);
  else if (action === "next") speech.step(1);
  else if (action === "stop") speech.stop();
  else if (action === "rate") {
    const rate = RATES[(RATES.indexOf(Number(settings.rate) || 1) + 1) % RATES.length];
    changeSettings({ rate });
    speech.setRate(rate);
  } else if (action === "sleep") {
    sleepIndex = (sleepIndex + 1) % SLEEP_MINUTES.length;
    speech.setSleep(SLEEP_MINUTES[sleepIndex]);
  }
  updatePlayer();
});

$("voice-select").addEventListener("change", (event) => {
  changeSettings({ voice: event.target.value });
  speech.setVoice(event.target.value);
});

function showRate() {
  const rate = Number(settings.rate) || 1;
  $("player").querySelector('[data-tts="rate"]').textContent = String(rate).replace(".", ",") + "×";
}

// Показываем кнопку, когда открыта книга; при смене книги чтение прошлой останавливаем.
let listenedKey = null;
setInterval(() => {
  const hasBook = Boolean(state && state.book);
  $("btn-listen").hidden = !hasBook || !speech.available();
  if (hasBook && listenedKey && listenedKey !== state.book.key) {
    const status = speech.status();
    if (!status.key && status.state !== "stopped") speech.stop();
  }
  listenedKey = hasBook ? state.book.key : null;
  showRate();
  updatePlayer();
}, 400);

fillVoices();
