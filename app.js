import { deleteFromSoniox, startTranscription, summarize, uploadToSoniox, waitForTranscript } from "./api.js";
import { listLocal, localAudio, removeLocal } from "./local.js";
import {
  KINDS, claudeRequest, clockText, dateText, dayLabel, displayName, summarySections, summaryText, transcriptText,
} from "./logic.js";
import { startRecording } from "./recorder.js";
import * as store from "./store.js";

const $ = (id) => document.getElementById(id);
const BLOCK_MS = 300_000;
const KIND_MENU = {
  MEETING: { icon: "users", note: "결정된 것과 할 일을 정리해요" },
  LECTURE: { icon: "book-open", note: "핵심 내용과 개념을 정리해요" },
  CONVERSATION: { icon: "message-circle", note: "주고받은 이야기를 정리해요" },
};

let user = null;
let meetings = [];
let selected = null; // 지금 보고 있는 기록 전체
let recording = null;
let openParts = new Set(); // 펼쳐 둔 묶음
const running = new Map(); // 기록 id → 지금 하는 일
const audioBlobs = new Map(); // 기록 id → 내려받은 음성
let texts = new Map(); // 기록 id → 받아쓴 글과 정리. 검색할 때만 불러온다
let textsReady = null;
let loaded = null; // 재생하려고 연 음성: { ready, audio }
let isSeeking = false;
let segmentNodes = []; // 화면의 문장: { start, node }

// ---------- 도구 ----------

function h(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((child) => child != null && child !== false));
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(svg.namespaceURI, "use"));
  svg.firstChild.setAttribute("href", `vendor/icons.svg#${name}`);
  return svg;
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 7000);
}
// 버튼을 눌러 생긴 오류는 모두 여기로 모인다.
addEventListener("unhandledrejection", ({ reason }) => toast(reason?.message ?? "알 수 없는 오류가 발생했어요."));

const once = (target, type) => new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));

/** 글을 묻거나(initial이 있을 때) 확인을 받는다. 취소하면 null. */
async function ask(title, note, okLabel, initial) {
  const form = $("ask").querySelector("form");
  form.querySelector("h2").textContent = title;
  form.querySelector("p").textContent = note;
  form.querySelector("[value=ok]").textContent = okLabel;
  form.text.hidden = initial === undefined;
  form.text.value = initial ?? "";
  $("ask").returnValue = "";
  $("ask").showModal();
  await once($("ask"), "close");
  return $("ask").returnValue === "ok" ? form.text.value.trim() : null;
}

function saveFile(blob, name) {
  const link = h("a", { href: URL.createObjectURL(blob), download: name.replace(/[\\/:*?"<>|]/g, "-") });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

// ---------- 이 브라우저에만 두는 것: API 키, 자동 종료, 끝까지 처리할 기록 ----------

const read = (name, fallback) => JSON.parse(localStorage.getItem(`${name}:${user.id}`)) ?? fallback;
const write = (name, value) => localStorage.setItem(`${name}:${user.id}`, JSON.stringify(value));
const settings = () => read("settings", { soniox: "", claude: "", autoStop: true });
const sharesKeys = () => read("sharesKeys", false);
const terms = () => user.user_metadata.terms ?? [];
const setPending = (id, isPending) =>
  write("pending", [...read("pending", []).filter((other) => other !== id), ...(isPending ? [id] : [])]);

// ---------- 로그인 ----------

$("sign-in").onclick = async () => {
  $("login-error").textContent = "";
  $("sign-in").disabled = true;
  try {
    await store.signIn();
  } catch (error) {
    $("login-error").textContent = error.message;
    $("sign-in").disabled = false;
  }
};
store.signInProblem().then((problem) => ($("login-error").textContent = problem ?? ""));
// 구글 화면에서 뒤로 가기로 돌아오면 버튼을 다시 누를 수 있게 한다.
addEventListener("pageshow", () => ($("sign-in").disabled = false));

$("sign-out").onclick = async () => {
  if (recording) return toast("녹음을 먼저 끝내 주세요.");
  localStorage.removeItem(`settings:${user.id}`);
  localStorage.removeItem(`sharesKeys:${user.id}`);
  await store.signOut();
};

store.onUserChange(async (next) => {
  if (recording || (next && next.id === user?.id)) return;
  user = next;
  meetings = [];
  audioBlobs.clear();
  texts = new Map();
  $("search").value = "";
  show(null);
  $("login").hidden = !!user;
  $("app").hidden = !user;
  if (!user) return;
  $("email").textContent = user.email;
  await syncKeys().catch(() => {}); // 키를 못 받아도 기록은 보여 준다. 1분 뒤 다시 받는다.
  renderRecorder();
  await refresh();
  await uploadLocal();
  read("pending", []).forEach(finishMeeting);
});

// 다른 기기에서 바뀐 것을 창으로 돌아올 때, 그리고 열어 둔 동안 1분마다 가져온다.
addEventListener("focus", () => user && Promise.all([refresh(), syncKeys()]));
setInterval(() => user && !document.hidden && Promise.all([refresh(), syncKeys()]).catch(() => {}), 60_000);
addEventListener("online", () => user && uploadLocal());

// ---------- 설정 ----------

/** 스위치를 켠 계정이면 다른 기기에서 넣은 키를 받는다. */
async function syncKeys() {
  const { id } = user;
  const keys = await store.getKeys();
  if (user?.id !== id) return; // 기다리는 사이에 로그아웃했다
  write("sharesKeys", !!keys);
  const current = settings();
  const next = { ...current, soniox: keys?.soniox ?? current.soniox, claude: keys?.claude ?? current.claude };
  if (next.soniox === current.soniox && next.claude === current.claude) return;
  write("settings", next);
  if (!recording) renderRecorder();
  renderDetail();
  read("pending", []).forEach(finishMeeting);
}

$("open-settings").onclick = async () => {
  const form = $("settings").querySelector("form");
  const current = settings();
  form.soniox.value = current.soniox;
  form.claude.value = current.claude;
  form.autoStop.checked = current.autoStop;
  form.shares.checked = sharesKeys();
  form.terms.value = terms().join(", ");
  $("settings").returnValue = "";
  $("settings").showModal();
  await once($("settings"), "close");
  if ($("settings").returnValue !== "save") return;
  const keys = { soniox: form.soniox.value.trim(), claude: form.claude.value.trim() };
  if (form.shares.checked) {
    // 처음 켤 때는 있는 키를 모두, 그 뒤에는 바꾼 것만 보낸다.
    const isOn = sharesKeys();
    const changes = Object.fromEntries(Object.entries(keys).filter(([name, key]) => key !== current[name] || (!isOn && key)));
    if (!isOn) await store.shareKeys(user.id, changes);
    else if (Object.keys(changes).length) await store.changeKeys(user.id, changes);
  } else if (sharesKeys()) await store.removeKeys(user.id);
  write("sharesKeys", form.shares.checked);
  write("settings", { ...keys, autoStop: form.autoStop.checked });
  if (!recording) renderRecorder();
  renderDetail();
  user = await store.saveTerms(form.terms.value.split(/[,\n]/).map((term) => term.trim()).filter(Boolean));
  read("pending", []).forEach(finishMeeting);
};

// ---------- 녹음 ----------

async function renderRecorder() {
  const waiting = (await listLocal()).filter((item) => item.userId === user.id).length;
  if (recording) return;
  document.body.classList.remove("recording");
  $("recorder").hidden = true;
  $("new").disabled = false;
  renderEmpty();
  $("alerts").replaceChildren(...[
    !settings().soniox && h("p", { className: "muted" }, "설정에 Soniox API 키를 넣어야 받아쓰기가 돼요."),
    waiting > 0 && h("p", { className: "error" }, `아직 올리지 못한 녹음이 ${waiting}개 있어요. 이 브라우저에 안전하게 있어요.`),
    waiting > 0 && h("button", { onclick: uploadLocal }, "다시 올리기"),
  ].filter(Boolean));
}

$("kinds").append(...Object.entries(KIND_MENU).map(([kind, { icon: name, note }]) =>
  h("button", { onclick: () => record(kind) },
    h("span", { className: "tile" }, icon(name)),
    h("span", {}, h("strong", {}, `${KINDS[kind].label} 녹음`), h("span", { className: "muted" }, note)))));

async function record(kind) {
  $("new").disabled = true;
  loaded?.audio?.pause();
  const now = new Date();
  const title = `${KINDS[kind].label} ${dateText(now).replace(/^\d+년 /, "")}`;
  const clock = h("span", { className: "clock", role: "timer" }, "0:00");
  const wave = h("div", { className: "wave", title: "마이크 소리 크기" }, Array.from({ length: 22 }, () => h("i")));
  try {
    recording = await startRecording(
      { id: crypto.randomUUID(), userId: user.id, kind, title, startedAt: now.toISOString() },
      {
        autoStop: settings().autoStop,
        onTick: ({ elapsedMs, level }) => {
          clock.textContent = clockText(elapsedMs);
          wave.append(wave.firstChild);
          wave.lastChild.style.height = `${Math.min(100, Math.max(12, (level + 70) / 0.6))}%`;
        },
      },
    );
  } catch (error) {
    toast({
      NotAllowedError: "마이크가 막혀 있어요. 주소창 왼쪽 아이콘을 눌러 마이크를 허용해 주세요.",
      NotFoundError: "마이크를 찾지 못했어요. 마이크가 연결돼 있는지 확인해 주세요.",
    }[error.name] ?? `녹음을 시작하지 못했어요. (${error.message})`);
    return renderRecorder();
  }
  recording.label = KINDS[kind].label;
  document.body.classList.add("recording");
  $("recorder").classList.remove("paused");
  $("recorder").replaceChildren(
    h("span", { className: "dot" }), clock, wave,
    h("button", {
      onclick: ({ target }) => {
        recording.togglePause();
        target.textContent = $("recorder").classList.toggle("paused") ? "계속 녹음" : "일시정지";
      },
    }, "일시정지"),
    h("button", { className: "stop", onclick: () => recording.stop() }, icon("square"), "종료"));
  $("recorder").hidden = false;
  show(null);

  const reason = await recording.done;
  recording = null;
  if (reason) toast(reason);
  await uploadLocal();
}

addEventListener("beforeunload", (event) => recording && event.preventDefault());

/** 이 브라우저에 남아 있는 녹음(방금 끝난 것, 전에 끊긴 것)을 저장소에 올리고 받아쓰기를 시작한다. */
async function uploadLocal() {
  await renderRecorder();
  try {
    for (const item of await listLocal()) {
      if (item.userId !== user.id) continue;
      // 다른 탭에서 녹음 중이면 건드리지 않는다.
      await navigator.locks.request(`recording-${item.id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        const audio = await localAudio(item);
        await store.addMeeting(item, audio);
        await removeLocal(item.id);
        audioBlobs.set(item.id, audio);
        setPending(item.id, true);
        await refresh();
        await select(item.id);
        finishMeeting(item.id);
      });
    }
  } finally {
    await renderRecorder();
  }
}

// ---------- 받아쓰기 → 서버에서 지우기 → 정리 ----------

function setProgress(id, text) {
  if (text) running.set(id, text);
  else running.delete(id);
  render();
}

async function change(id, changes) {
  const row = await store.updateMeeting(id, changes);
  meetings = meetings.map((meeting) => (meeting.id === id ? row : meeting));
  if (selected?.id === id) selected = row;
  textsReady = null;
  render();
  return row;
}

async function audioOf(meeting) {
  if (!audioBlobs.has(meeting.id)) audioBlobs.set(meeting.id, await store.downloadAudio(meeting));
  return audioBlobs.get(meeting.id);
}

/** 단계마다 저장하므로, 중간에 끊겨도 다시 부르면 이어서 한다. */
async function transcribe(id) {
  const key = settings().soniox;
  let meeting = await store.getMeeting(id);
  if (meeting.status === "COMPLETED") return meeting;
  if (!meeting.remote_file_id) {
    setProgress(id, "Soniox로 음성을 보내는 중이에요");
    const fileId = await uploadToSoniox(key, await audioOf(meeting), meeting.audio_path.split(".").pop());
    meeting = await change(id, { remote_file_id: fileId, status: "TRANSCRIBING" });
  }
  if (!meeting.remote_transcription_id) {
    const transcriptionId = await startTranscription(key, meeting.remote_file_id, meeting.title, terms());
    meeting = await change(id, { remote_transcription_id: transcriptionId });
  }
  setProgress(id, "받아쓰는 중이에요");
  const segments = await waitForTranscript(key, meeting.remote_transcription_id);
  return change(id, { segments, status: "COMPLETED", error_message: null });
}

const isOnSoniox = (meeting) => !!(meeting.remote_file_id || meeting.remote_transcription_id);

/** 지운 것을 확인한 뒤에만 표시를 없앤다. 못 지웠으면 다음에 열 때 다시 지운다. */
async function cleanUp(meeting) {
  if (!isOnSoniox(meeting)) return;
  await deleteFromSoniox(settings().soniox, meeting.remote_transcription_id, meeting.remote_file_id);
  await change(meeting.id, { remote_file_id: null, remote_transcription_id: null });
}

/** 잠깐의 인터넷·서버 문제는 간격을 늘려 가며 다시 해 본다. */
async function withRetry(action) {
  for (const seconds of [5, 15, 45]) {
    try {
      return await action();
    } catch (error) {
      if (!error.transient) throw error;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
  return action();
}

function finishMeeting(id) {
  if (!settings().soniox) return;
  return navigator.locks.request(`meeting-${id}`, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    try {
      let meeting = await store.getMeeting(id);
      if (!meeting) return setPending(id, false); // 지운 기록
      setPending(id, true);
      try {
        meeting = await withRetry(() => transcribe(id));
      } catch (error) {
        // 다른 PC에서 먼저 끝냈으면 그 결과를 그대로 둔다.
        meeting = await store.getMeeting(id);
        if (meeting?.status !== "COMPLETED") {
          await change(id, { status: "FAILED", error_message: error.message });
          // 전사 자체가 안 됐으면 다음에 처음부터 다시 올린다.
          if (error.status === 404) await cleanUp(meeting);
          return setPending(id, false);
        }
      }
      if (meeting.segments.length && settings().claude && !meeting.summary && !meeting.summary_error) await summarizeMeeting(id);
      if (isOnSoniox(meeting)) setProgress(id, "Soniox에서 음성을 지우는 중이에요");
      await withRetry(() => cleanUp(meeting));
      setPending(id, false);
    } finally {
      setProgress(id, null);
    }
  });
}

async function summarizeMeeting(id) {
  setProgress(id, "Claude가 정리하는 중이에요. 몇 분 걸릴 수 있어요");
  try {
    const summary = await summarize(settings().claude, claudeRequest(await store.getMeeting(id), terms()));
    await change(id, { summary, summary_error: null });
  } catch (error) {
    await change(id, { summary_error: error.message });
  } finally {
    setProgress(id, null);
  }
}

// ---------- 목록과 검색 ----------

async function refresh() {
  meetings = await store.listMeetings();
  textsReady = null;
  if (selected) {
    const latest = await store.getMeeting(selected.id);
    if (!latest) show(null);
    else if (latest.id === selected?.id && JSON.stringify(latest) !== JSON.stringify(selected)) selected = latest;
    else return renderList();
  }
  render();
}

async function select(id) {
  if (selected?.id === id) return document.body.classList.add("showing-detail");
  show(await store.getMeeting(id));
}

function show(meeting) {
  selected = meeting;
  openParts = new Set(Array.from({ length: 9 }, (_, i) => `summary-${i + 1}`)); // 정리는 펼쳐 두고, 긴 받아쓴 글만 접어 둔다
  document.body.classList.toggle("showing-detail", !!meeting);
  unloadAudio();
  render();
}

function render() {
  renderList();
  renderDetail();
}

$("search").oninput = async () => {
  renderList();
  if (!$("search").value.trim()) return;
  textsReady ??= store.listTexts().then((rows) => {
    texts = new Map(rows.map(({ id, summary, segments }) => [id, [summary, ...segments.map(({ text }) => text)].join("\n")]));
  });
  try {
    await textsReady;
  } catch (error) {
    textsReady = null;
    throw error;
  }
  renderList();
};

const statusText = (meeting) => running.get(meeting.id)
  ?? { RECORDED: "받아쓰기 전", TRANSCRIBING: "받아쓰는 중", FAILED: "실패" }[meeting.status];

function renderList() {
  const query = $("search").value.trim().toLowerCase();
  const found = meetings.filter(({ id, title }) => `${title}\n${texts.get(id) ?? ""}`.toLowerCase().includes(query));
  const item = (meeting, day) => {
    const date = dateText(meeting.started_at).replace(/^\d+년 /, "");
    const status = statusText(meeting);
    return h("button", { ariaCurrent: String(meeting.id === selected?.id), onclick: () => select(meeting.id) },
      icon(KIND_MENU[meeting.kind].icon),
      h("span", {}, h("span", { className: "name" }, meeting.title),
        h("span", { className: "muted" }, `${day === "이전" ? date : date.replace(/^.*일 /, "")} · ${clockText(meeting.duration_ms)}`),
        status && h("span", { className: `status ${meeting.status === "FAILED" ? "failed" : ""}` }, status)));
  };
  $("list").replaceChildren(...[...Map.groupBy(found, (meeting) => dayLabel(meeting.started_at))]
    .flatMap(([day, group]) => [h("h3", {}, day), ...group.map((meeting) => item(meeting, day))]));
  if (!found.length) $("list").append(h("p", { className: "muted" }, query ? "찾는 녹음이 없어요." : "아직 녹음이 없어요."));
}

// ---------- 자세히 보기 ----------

$("back").onclick = () => document.body.classList.remove("showing-detail");

// 노트 목록과 받아쓴 글은 옆으로 접을 수 있다. 다음에 열 때도 그대로 둔다.
for (const name of ["list", "transcript"]) {
  const button = $(`fold-${name}`);
  const fold = (folded) => {
    document.body.classList.toggle(`folds-${name}`, folded);
    button.ariaExpanded = String(!folded);
  };
  fold(localStorage.getItem(`folds-${name}`) === "true");
  button.onclick = () => {
    const folded = !document.body.classList.contains(`folds-${name}`);
    localStorage.setItem(`folds-${name}`, folded);
    fold(folded);
  };
}

for (const tab of $("tabs").children) tab.onclick = () => {
  $("detail").dataset.tab = tab.value;
  for (const other of $("tabs").children) other.ariaPressed = String(other === tab);
};

function renderEmpty() {
  const [title, note] = recording ? [`${recording.label}를 녹음하고 있어요`, "이 창을 닫거나 PC가 잠들면 녹음이 멈춰요."]
    : meetings.length ? ["무엇을 다시 볼까요?", "노트 목록에서 하나를 고르면 정리와 받아쓴 글이 나란히 보여요."]
    : ["첫 녹음을 남겨 보세요", "왼쪽 위 ‘녹음 시작’을 누르면 말한 내용이 글과 정리로 남아요."];
  $("empty").replaceChildren(h("h2", {}, title), h("p", { className: "muted" }, note));
}

function renderDetail() {
  $("detail").hidden = !selected;
  $("empty").hidden = !!selected;
  renderEmpty();
  if (!selected) return;

  const meeting = selected;
  const { recordName, label } = KINDS[meeting.kind];
  const progress = running.get(meeting.id);
  const isDone = meeting.status === "COMPLETED";
  $("title").textContent = meeting.title;
  $("meta").replaceChildren(...[
    [KIND_MENU[meeting.kind].icon, label], ["calendar", dateText(meeting.started_at)], ["clock", clockText(meeting.duration_ms)],
  ].map(([name, text]) => h("span", {}, icon(name), text)));
  $("export-summary").disabled = !meeting.summary;
  $("export-transcript").disabled = !meeting.segments.length;
  $("export-audio").disabled = !meeting.audio_path;
  $("delete").disabled = !!progress;

  const isLeft = isDone && isOnSoniox(meeting);
  $("notice").hidden = isDone && !progress && !isLeft;
  $("notice").classList.toggle("busy", !!progress);
  $("notice").replaceChildren(...(progress ? [`${progress}…`] : isLeft ? leftoverView(meeting) : isDone ? [] : unfinishedView(meeting, recordName)));
  $("transcript-tab").textContent = $("transcript-title").textContent = recordName;
  $("transcript").replaceChildren(...(isDone ? transcriptView(meeting)
    : [h("p", { className: "muted" }, "받아쓰기가 끝나면 여기에 나와요. 녹음은 지금도 들을 수 있어요.")]));
  $("summary").replaceChildren(...(isDone ? summaryView(meeting, !!progress) : []));
  renderPlayer();
  markNow();
}

/** 받아쓰기는 끝났는데 Soniox에 음성이나 글이 남아 있을 때 */
const leftoverView = (meeting) => [
  "받아쓰려고 Soniox에 보낸 음성이 아직 지워지지 않았어요.",
  h("button", { onclick: () => cleanUp(meeting) }, "지금 지우기")];

function unfinishedView(meeting, recordName) {
  const resume = async () => {
    if (!settings().soniox) return toast("설정에 Soniox API 키를 먼저 넣어 주세요.");
    await change(meeting.id, { status: "RECORDED", error_message: null });
    finishMeeting(meeting.id);
  };
  if (meeting.status === "FAILED") return [
    h("p", { className: "error" }, meeting.error_message),
    isOnSoniox(meeting) && h("p", { className: "muted" }, "Soniox에 보낸 음성이 남아 있어요. 다시 시도해서 끝나거나 이 기록을 지우면 같이 지워져요."),
    h("button", { className: "primary", onclick: resume }, "다시 시도")].filter(Boolean);
  if (!settings().soniox) return ["설정에 Soniox API 키를 넣으면 받아쓰기를 시작할 수 있어요."];
  return [
    h("p", {}, `아직 ${recordName}이 없어요. 다른 PC에서 받아쓰는 중이면 조금 기다려 주세요.`),
    h("button", { onclick: resume }, "이 PC에서 받아쓰기")];
}

function fold(key, title, content) {
  return h("details", {
    open: openParts.has(key),
    ontoggle: ({ target }) => (target.open ? openParts.add(key) : openParts.delete(key)),
  }, h("summary", {}, title), h("div", {}, content));
}

/** **굵은 글씨**를 살리고 [확인 필요 …]는 주황색으로 칠한다. */
const styled = (text) => text.split(/(\*\*.+?\*\*|\[확인 필요[^\]]*\])/).filter(Boolean).map((part) => {
  if (/^\*\*.+\*\*$/.test(part)) return h("strong", {}, styled(part.slice(2, -2)));
  return part.startsWith("[확인 필요") ? h("mark", {}, part) : part;
});

const taskTable = (items) => h("table", {},
  h("tr", {}, ["누가", "무엇을", "언제까지"].map((name) => h("th", { scope: "col" }, name))),
  items.map(({ task }) => h("tr", {}, [task.who, task.what, task.due].map((text) => h("td", {}, styled(text))))));

function summaryView(meeting, busy) {
  const hasKey = !!settings().claude;
  const sections = summarySections(meeting);
  return [
    meeting.summary && !sections.length && h("p", { className: "plain" }, styled(meeting.summary)),
    ...sections.map(({ id, title, items }) => fold(`summary-${id}`, title, [
      items.some(({ task }) => task) && taskTable(items.filter(({ task }) => task)),
      ...items.filter(({ task }) => !task).map(({ text, details }) => (details.length
        ? h("div", { className: "item" }, h("strong", {}, styled(text)), h("ul", {}, details.map((line) => h("li", {}, styled(line)))))
        : h("ul", {}, h("li", {}, styled(text))))),
    ])),
    meeting.summary_error && h("p", { className: "error" }, meeting.summary_error),
    !hasKey && !meeting.summary && h("p", { className: "muted" }, "설정에 Claude API 키를 넣으면 정리할 수 있어요."),
    hasKey && !busy && meeting.segments.length > 0 && h("button", { className: "again", onclick: () => summarizeMeeting(meeting.id) },
      meeting.summary ? "Claude로 다시 정리하기" : "Claude로 정리하기"),
  ].filter(Boolean);
}

function transcriptView(meeting) {
  segmentNodes = [];
  if (!meeting.segments.length) return [h("p", { className: "muted" }, "녹음에서 말소리를 찾지 못했어요.")];
  const speakers = [...new Set(meeting.segments.map(({ speaker }) => speaker))];
  const row = ({ speaker, startMs, text }) => {
    const node = h("div", { className: `segment speaker-${speakers.indexOf(speaker) % 6}` },
      h("div", { className: "who" },
        h("button", { className: "link name", title: "이름 바꾸기", onclick: () => renameSpeaker(meeting, speaker) }, displayName(meeting, speaker)),
        meeting.audio_path
          ? h("button", { className: "link", title: "여기부터 재생", onclick: () => play(startMs / 1000) }, clockText(startMs))
          : h("span", { className: "muted" }, clockText(startMs))),
      h("p", {}, text));
    segmentNodes.push({ start: startMs / 1000, node });
    return node;
  };
  // 긴 회의록은 5분 단위로 접어 둔다.
  const blocks = Map.groupBy(meeting.segments, ({ startMs }) => Math.floor(startMs / BLOCK_MS));
  if (blocks.size === 1) return meeting.segments.map(row);
  return [...blocks].map(([block, segments]) =>
    fold(`block-${block}`, `${clockText(block * BLOCK_MS)} ~ ${clockText((block + 1) * BLOCK_MS)}`, segments.map(row)));
}

// ---------- ⋯ 메뉴 ----------

for (const [menu, button, side] of [["menu", "menu-button", "right"], ["kinds", "new", "left"]]) {
  $(menu).onbeforetoggle = () => {
    const box = $(button).getBoundingClientRect();
    $(menu).style.top = `${box.bottom + 6}px`;
    $(menu).style[side] = `${side === "left" ? box.left : innerWidth - box.right}px`;
  };
  $(menu).onclick = () => $(menu).hidePopover();
}

const exportText = (content, name) =>
  saveFile(new Blob([content(selected)], { type: "text/markdown" }), `${selected.title} ${name}.md`);
$("export-summary").onclick = () => exportText(summaryText, "정리");
$("export-transcript").onclick = () => exportText(transcriptText, "받아쓴 글");
$("export-audio").onclick = async () => {
  const meeting = selected;
  saveFile(await audioOf(meeting), `${meeting.title}.${meeting.audio_path.split(".").pop()}`);
};

$("rename").onclick = async () => {
  const { id, title } = selected;
  const next = await ask("제목 변경", "", "저장", title);
  if (next) await change(id, { title: next });
};

async function renameSpeaker(meeting, speaker) {
  const name = await ask("화자 이름", "이 녹음에서 같은 화자의 이름이 모두 바뀌어요.", "저장", meeting.speaker_names[speaker] ?? "");
  if (name !== null) await change(meeting.id, { speaker_names: { ...meeting.speaker_names, [speaker]: name } });
}

$("delete").onclick = async () => {
  const meeting = selected;
  const note = "로그인한 폰, 맥, PC 모두에서 음성과 글이 지워지고, 되돌릴 수 없어요. 녹음한 폰의 음성도 지워져요.";
  if (await ask(`"${meeting.title}"을 지울까요?`, note, "삭제") === null) return;
  try {
    await cleanUp(meeting);
  } catch (error) {
    const left = `Soniox에 보낸 음성을 지우지 못했어요. ${error.message} 그래도 지우면 Soniox에 남은 음성은 Soniox 콘솔에서 직접 지워야 해요.`;
    if (await ask("그래도 기록을 지울까요?", left, "그래도 삭제") === null) return;
  }
  await store.deleteMeeting(meeting);
  setPending(meeting.id, false);
  show(null);
  await refresh();
};

// ---------- 재생 ----------

async function openAudio(meeting) {
  const audio = new Audio(URL.createObjectURL(await audioOf(meeting)));
  await once(audio, "loadedmetadata");
  // 브라우저가 만든 webm에는 길이가 적혀 있지 않다. 끝으로 한 번 보내야 길이를 알고 건너뛸 수 있다.
  if (audio.duration === Infinity) {
    audio.currentTime = 1e101;
    await once(audio, "durationchange");
    audio.currentTime = 0;
  }
  audio.playbackRate = Number($("speed").value);
  for (const type of ["timeupdate", "play", "pause", "ended"]) audio.addEventListener(type, () => {
    renderPlayer();
    markNow(type === "timeupdate");
  });
  return audio;
}

/** 음성은 처음 들을 때만 내려받는다. 기다리는 동안 다른 기록으로 옮겼으면 null. */
async function loadAudio() {
  const mine = (loaded ??= { ready: openAudio(selected) });
  renderPlayer();
  try {
    mine.audio = await mine.ready;
  } catch (error) {
    if (loaded === mine) loaded = null;
    throw error;
  } finally {
    renderPlayer();
  }
  return loaded === mine ? mine.audio : null;
}

function unloadAudio() {
  loaded?.audio?.pause();
  loaded?.ready.then((audio) => URL.revokeObjectURL(audio.src), () => {});
  loaded = null;
}

async function play(seconds) {
  const audio = await loadAudio();
  if (!audio) return;
  if (seconds !== undefined) audio.currentTime = seconds;
  await audio.play().catch((error) => {
    if (error.name !== "AbortError") throw error; // 재생하자마자 멈춘 것은 오류가 아니다
  });
}

$("play").onclick = () => (loaded?.audio && !loaded.audio.paused ? loaded.audio.pause() : play());
$("speed").onchange = () => loaded?.audio && (loaded.audio.playbackRate = Number($("speed").value));
$("seek").oninput = () => {
  isSeeking = true;
  renderPlayer();
};
$("seek").onchange = async () => {
  const seconds = Number($("seek").value);
  try {
    const audio = await loadAudio();
    if (audio) audio.currentTime = seconds;
  } finally {
    isSeeking = false;
  }
};

function renderPlayer() {
  if (!selected) return;
  // 폰이나 맥 앱에서 녹음한 기록은 글만 올라와 있을 수 있다.
  $("player").hidden = !selected.audio_path;
  $("no-audio").hidden = !!selected.audio_path;
  const audio = loaded?.audio;
  const total = audio?.duration ?? selected.duration_ms / 1000;
  const isPlaying = !!audio && !audio.paused;
  $("play").classList.toggle("playing", isPlaying);
  $("play").ariaLabel = isPlaying ? "일시정지" : "재생";
  $("play").disabled = !!loaded && !audio;
  $("seek").max = total;
  if (!isSeeking) $("seek").value = audio?.currentTime ?? 0;
  $("seek").style.setProperty("--done", `${($("seek").value / total) * 100}%`);
  $("time").textContent = loaded && !audio ? "불러오는 중…" : `${clockText($("seek").value * 1000)} / ${clockText(total * 1000)}`;
}

/** 지금 나오는 문장을 색으로 표시한다. 접힌 묶음 안이면 펼치고 보이는 곳까지 내린다. */
function markNow(follow = false) {
  const time = loaded?.audio ? loaded.audio.currentTime + 0.05 : -1;
  const now = segmentNodes.findLast(({ start }) => start <= time)?.node ?? null;
  const old = $("transcript").querySelector(".now");
  if (now === old) return;
  old?.classList.remove("now");
  now?.classList.add("now");
  if (!now || !follow) return;
  const block = now.closest("details");
  if (block) block.open = true;
  now.scrollIntoView({ block: "nearest" });
}
