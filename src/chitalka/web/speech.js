"use strict";
// Озвучка книги. На компьютере читают голоса Windows (speechSynthesis) или нейронные
// голоса Piper (их озвучивает программа, страница только проигрывает звук);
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

// --- Голоса Piper: звук готовит программа, страница проигрывает ---

class PiperSpeech extends WebSpeech {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preservesPitch = true;
    this.audioPos = -1;
    this.cache = new Map();
    this.onError = null;
  }

  available() { return true; }

  start(items, options) {
    this.clearCache();
    super.start(items, options);
  }

  clearCache() {
    for (const promise of this.cache.values()) promise.then((url) => URL.revokeObjectURL(url), () => {});
    this.cache.clear();
    this.audioPos = -1;
  }

  fetchAudio(pos) {
    const item = this.items[pos];
    if (!item) return null;
    if (!this.cache.has(pos)) {
      const promise = fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: this.voice, text: item.text }),
      }).then((response) => {
        if (!response.ok) throw new Error(String(response.status));
        return response.blob();
      }).then((blob) => URL.createObjectURL(blob));
      promise.catch(() => this.cache.delete(pos));
      this.cache.set(pos, promise);
    }
    return this.cache.get(pos);
  }

  // Держим готовыми пару абзацев вперёд, чтобы между ними не было пауз.
  prefetch() {
    for (const [pos, promise] of this.cache) {
      if (pos < this.pos - 1 || pos > this.pos + 3) {
        promise.then((url) => URL.revokeObjectURL(url), () => {});
        this.cache.delete(pos);
      }
    }
    for (let k = 1; k <= 2; k++) this.fetchAudio(this.pos + k);
  }

  async speak() {
    const token = ++this.token;
    this.audio.pause();
    const pos = this.pos;
    if (!this.items[pos]) { this.state = "stopped"; return; }
    this.state = "playing";
    let url;
    try {
      const pending = this.fetchAudio(pos);
      this.prefetch();
      url = await pending;
    } catch (error) {
      if (token !== this.token) return;
      this.state = "paused";
      if (this.onError) this.onError(error.message === "404" ? "Голос ещё не скачан." : "Голос не смог прочитать этот абзац.");
      return;
    }
    if (token !== this.token) return;
    this.audioPos = pos;
    this.audio.src = url;
    this.audio.playbackRate = this.rate;
    this.audio.onended = () => {
      if (token === this.token && this.state === "playing") { this.pos++; this.speak(); }
    };
    this.audio.play().catch(() => {});
  }

  pause() { this.token++; this.state = "paused"; this.audio.pause(); }

  resume() {
    if (this.state === "stopped") return;
    // Пауза посреди абзаца: продолжаем с того же места, а не с начала.
    if (this.audioPos === this.pos && this.audio.src && !this.audio.ended && this.audio.currentTime > 0) {
      const token = ++this.token;
      this.state = "playing";
      this.audio.onended = () => {
        if (token === this.token && this.state === "playing") { this.pos++; this.speak(); }
      };
      this.audio.play().catch(() => {});
    } else {
      this.speak();
    }
  }

  stop() { this.token++; this.state = "stopped"; this.audio.pause(); this.clearCache(); this.setSleep(0); }

  setRate(rate) { this.rate = rate; this.audio.playbackRate = rate; }
  setVoice(voice) { this.voice = voice; this.clearCache(); if (this.state === "playing") this.speak(); }
}

// На компьютере два движка: голоса Windows и Piper. Выбор голоса решает, какой читает.
class DesktopSpeech {
  constructor() {
    this.web = new WebSpeech();
    this.piper = new PiperSpeech();
    this.engine = this.web;
  }

  static isPiper(voice) { return typeof voice === "string" && voice.startsWith("piper:"); }
  pick(voice) { return DesktopSpeech.isPiper(voice) ? this.piper : this.web; }
  inner(voice) { return DesktopSpeech.isPiper(voice) ? voice.slice(6) : voice; }

  available() { return true; }

  async voices() {
    let piper = [];
    try {
      const response = await fetch("/api/voices");
      if (response.ok) piper = await response.json();
    } catch (error) { piper = []; }
    const web = this.web.available() ? await this.web.voices() : [];
    return piper.map((voice) => Object.assign({ lang: "ru-RU", piper: true }, voice)).concat(web);
  }

  start(items, options) {
    this.engine.stop();
    this.engine = this.pick(options.voice);
    this.engine.start(items, Object.assign({}, options, { voice: this.inner(options.voice) }));
  }

  setVoice(voice) {
    const next = this.pick(voice);
    if (next === this.engine) { next.setVoice(this.inner(voice)); return; }
    // Сменили Windows на Piper или обратно посреди чтения: продолжаем с того же абзаца.
    const old = this.engine;
    const status = old.status();
    const items = old.items;
    const pos = old.pos;
    old.stop();
    this.engine = next;
    next.voice = this.inner(voice);
    next.rate = old.rate;
    if (status.state !== "stopped" && items.length) {
      if (next === this.piper) next.clearCache();
      next.items = items;
      next.pos = pos;
      next.state = "paused";
      if (status.state === "playing") next.resume();
    }
  }

  pause() { this.engine.pause(); }
  resume() { this.engine.resume(); }
  stop() { this.engine.stop(); }
  step(direction) { this.engine.step(direction); }
  setRate(rate) { this.web.rate = rate; this.piper.setRate(rate); if (this.engine === this.web) this.web.setRate(rate); }
  setSleep(minutes) { this.engine.setSleep(minutes); }
  status() { return this.engine.status(); }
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

const speech = window.ChitalkaAndroid ? new AndroidSpeech(window.ChitalkaAndroid) : new DesktopSpeech();
if (speech.piper) speech.piper.onError = (message) => showVoiceHint(message);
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

let voiceList = [];
let hintTimer = 0;

function showVoiceHint(text) {
  const hint = $("voice-hint");
  hint.textContent = text || "";
  hint.hidden = !text;
}

function voiceLabel(voice) {
  if (!voice.piper) return `${voice.name} (${voice.lang})`;
  if (voice.progress != null) return `${voice.name} — живой голос (скачивается ${Math.round(voice.progress * 100)}%)`;
  if (!voice.installed) return `${voice.name} — живой голос (скачать ${voice.size} МБ)`;
  return `${voice.name} — живой голос`;
}

async function fillVoices(attempt = 0) {
  if (!speech.available()) return;
  const voices = await speech.voices();
  // Движок речи Android просыпается не сразу: переспрашиваем, пока не появятся голоса.
  if (!voices.length && attempt < 8) { setTimeout(() => fillVoices(attempt + 1), 1500); return; }
  voiceList = voices;
  const select = $("voice-select");
  select.textContent = "";
  const sorted = voices.slice().sort((a, b) => {
    const pa = a.piper ? 0 : 1;
    const pb = b.piper ? 0 : 1;
    const ra = a.lang.toLowerCase().startsWith("ru") ? 0 : 1;
    const rb = b.lang.toLowerCase().startsWith("ru") ? 0 : 1;
    return pa - pb || ra - rb || (a.piper ? 0 : a.name.localeCompare(b.name));
  });
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = window.ChitalkaAndroid ? "Русский по умолчанию" : "Голос Windows по умолчанию";
  select.appendChild(auto);
  for (const voice of sorted) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.textContent = voiceLabel(voice);
    select.appendChild(option);
  }
  select.value = settings.voice || "";
  $("voice-row").hidden = false;
  watchDownloads();
}

// Пока голос скачивается, обновляем проценты; когда готов — можно слушать.
function watchDownloads() {
  clearTimeout(hintTimer);
  const chosen = voiceList.find((voice) => voice.id === (settings.voice || ""));
  if (chosen && chosen.piper) {
    if (chosen.error) showVoiceHint(chosen.error);
    else if (chosen.progress != null) showVoiceHint(`Голос скачивается: ${Math.round(chosen.progress * 100)}%. Это один раз, дальше он работает без интернета.`);
    else if (chosen.installed && $("voice-hint").textContent.startsWith("Голос скачивается")) showVoiceHint("Голос готов: нажмите «Слушать».");
  } else {
    showVoiceHint("");
  }
  if (voiceList.some((voice) => voice.progress != null)) hintTimer = setTimeout(() => fillVoices(), 1000);
}

function chosenPiperMissing() {
  const chosen = voiceList.find((voice) => voice.id === (settings.voice || ""));
  return chosen && chosen.piper && !chosen.installed ? chosen : null;
}

async function downloadVoice(voice) {
  await fetch("/api/voices/download", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: voice.id.slice(6) }),
  });
  await fillVoices();
}

$("btn-listen").addEventListener("click", () => {
  const missing = chosenPiperMissing();
  if (missing) {
    // Голос ещё не скачан: качаем и подсказываем, а читать начнём, когда будет готов.
    downloadVoice(missing);
    setTimeout(() => togglePanel("settings", true), 0);
    return;
  }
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
  const value = event.target.value;
  changeSettings({ voice: value });
  const voice = voiceList.find((item) => item.id === value);
  if (voice && voice.piper && !voice.installed) {
    speech.pause();
    downloadVoice(voice);
    return;
  }
  showVoiceHint("");
  speech.setVoice(value);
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
