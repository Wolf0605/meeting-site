import { deleteFromSoniox, startTranscription, summarize, uploadToSoniox, waitForTranscript } from "./api.js";
import { listLocal, localAudio, removeLocal } from "./local.js";
import {
  KINDS, claudeRequest, clockText, dateText, displayName, summarySections, summaryText, transcriptText,
} from "./logic.js";
import { startRecording } from "./recorder.js";
import * as store from "./store.js";

const $ = (id) => document.getElementById(id);
const BLOCK_MS = 300_000;

let user = null;
let meetings = [];
let selected = null; // 지금 보고 있는 기록 전체
let recording = null;
let openParts = new Set(); // 펼쳐 둔 묶음
const running = new Map(); // 기록 id → 지금 하는 일
const audioBlobs = new Map(); // 기록 id → 내려받은 음성

// ---------- 도구 ----------

function h(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((child) => child != null && child !== false));
  return node;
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
const terms = () => user.user_metadata.terms ?? [];
const setPending = (id, isPending) =>
  write("pending", [...read("pending", []).filter((other) => other !== id), ...(isPending ? [id] : [])]);

// ---------- 로그인 ----------

$("login").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  $("login-error").textContent = "";
  const buttons = form.querySelectorAll("button");
  buttons.forEach((button) => (button.disabled = true));
  try {
    await store[event.submitter.value](form.email.value, form.password.value);
    form.reset();
  } catch (error) {
    $("login-error").textContent = error.message;
  } finally {
    buttons.forEach((button) => (button.disabled = false));
  }
};

$("sign-out").onclick = async () => {
  if (recording) return toast("녹음을 먼저 끝내 주세요.");
  localStorage.removeItem(`settings:${user.id}`);
  await store.signOut();
};

store.onUserChange(async (next) => {
  if (recording || (next && next.id === user?.id)) return;
  user = next;
  meetings = [];
  audioBlobs.clear();
  show(null);
  $("login").hidden = !!user;
  $("app").hidden = !user;
  if (!user) return;
  $("email").textContent = user.email;
  renderRecorder();
  await refresh();
  await uploadLocal();
  read("pending", []).forEach(finishMeeting);
});

// 다른 PC에서 바뀐 것을 창으로 돌아올 때 가져온다.
addEventListener("focus", () => user && refresh());
addEventListener("online", () => user && uploadLocal());

// ---------- 설정 ----------

$("open-settings").onclick = async () => {
  const form = $("settings").querySelector("form");
  const current = settings();
  form.soniox.value = current.soniox;
  form.claude.value = current.claude;
  form.autoStop.checked = current.autoStop;
  form.terms.value = terms().join(", ");
  $("settings").returnValue = "";
  $("settings").showModal();
  await once($("settings"), "close");
  if ($("settings").returnValue !== "save") return;
  write("settings", { soniox: form.soniox.value.trim(), claude: form.claude.value.trim(), autoStop: form.autoStop.checked });
  if (!recording) renderRecorder();
  renderDetail();
  user = await store.saveTerms(form.terms.value.split(/[,\n]/).map((term) => term.trim()).filter(Boolean));
  read("pending", []).forEach(finishMeeting);
};

// ---------- 녹음 ----------

async function renderRecorder() {
  const waiting = (await listLocal()).filter((item) => item.userId === user.id).length;
  if (recording) return;
  $("recorder").replaceChildren(h("div", {},
    h("div", { className: "row" },
      h("strong", {}, "녹음 시작"),
      Object.entries(KINDS).map(([kind, { label }]) =>
        h("button", { className: "primary", onclick: () => record(kind) }, label))),
    !settings().soniox && h("p", { className: "muted" }, "설정에 Soniox API 키를 넣어야 받아쓰기가 돼요."),
    waiting > 0 && h("div", { className: "row" },
      h("span", { className: "error" }, `아직 올리지 못한 녹음이 ${waiting}개 있어요. 이 브라우저에 안전하게 있어요.`),
      h("button", { onclick: uploadLocal }, "다시 올리기"))));
}

async function record(kind) {
  $("recorder").querySelectorAll("button").forEach((button) => (button.disabled = true));
  $("player").querySelector("audio")?.pause();
  const now = new Date();
  const title = `${KINDS[kind].label} ${dateText(now).replace(/^\d+년 /, "")}`;
  const clock = h("span", { className: "clock", role: "timer" }, "0:00");
  const meter = h("meter", { min: -70, max: -10, value: -70, title: "마이크 소리 크기" });
  try {
    recording = await startRecording(
      { id: crypto.randomUUID(), userId: user.id, kind, title, startedAt: now.toISOString() },
      {
        autoStop: settings().autoStop,
        onTick: ({ elapsedMs, level }) => {
          clock.textContent = clockText(elapsedMs);
          meter.value = level;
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
  const row = h("div", { className: "row" },
    h("span", { className: "dot" }), h("strong", {}, `${KINDS[kind].label} 녹음 중`), clock, meter,
    h("button", {
      onclick: ({ target }) => {
        recording.togglePause();
        target.textContent = row.classList.toggle("paused") ? "계속 녹음" : "일시정지";
      },
    }, "일시정지"),
    h("button", { className: "primary", onclick: () => recording.stop() }, "종료"));
  $("recorder").replaceChildren(row, h("p", { className: "muted" }, "이 창을 닫거나 PC가 잠들면 녹음이 멈춰요."));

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

/** 지운 것을 확인한 뒤에만 표시를 없앤다. 못 지웠으면 다음에 열 때 다시 지운다. */
async function cleanUp(meeting) {
  if (!meeting.remote_file_id && !meeting.remote_transcription_id) return;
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

// ---------- 목록과 자세히 보기 ----------

async function refresh() {
  meetings = await store.listMeetings();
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
  openParts = new Set(["summary-1"]);
  document.body.classList.toggle("showing-detail", !!meeting);
  const old = $("player").querySelector("audio");
  if (old) URL.revokeObjectURL(old.src);
  renderPlayerButton();
  render();
}

function render() {
  renderList();
  renderDetail();
}

const statusText = (meeting) => running.get(meeting.id)
  ?? { RECORDED: "받아쓰기 전", TRANSCRIBING: "받아쓰는 중", FAILED: "실패" }[meeting.status];

function renderList() {
  $("list").replaceChildren(...meetings.map((meeting) =>
    h("button", { ariaCurrent: String(meeting.id === selected?.id), onclick: () => select(meeting.id) },
      meeting.title,
      h("span", { className: "muted" }, `${dateText(meeting.started_at)} · ${clockText(meeting.duration_ms)}`),
      statusText(meeting) && h("span", { className: meeting.status === "FAILED" ? "error" : "muted" }, statusText(meeting)))));
  if (!meetings.length) $("list").append(h("p", { className: "muted" }, "아직 녹음이 없어요."));
}

function renderDetail() {
  if (!selected) {
    $("detail-head").replaceChildren();
    $("detail-body").replaceChildren();
    return;
  }
  const meeting = selected;
  const { recordName, label } = KINDS[meeting.kind];
  const busy = running.has(meeting.id);
  const text = (content, name) => () => saveFile(new Blob([content(meeting)], { type: "text/markdown" }), `${meeting.title} ${name}.md`);

  $("detail-head").replaceChildren(
    h("button", { id: "back", onclick: () => document.body.classList.remove("showing-detail") }, "← 목록"),
    h("h2", {}, meeting.title),
    h("p", { className: "muted" }, `${label} · ${dateText(meeting.started_at)} · ${clockText(meeting.duration_ms)}`),
    h("div", { className: "row" },
      h("button", { disabled: !meeting.summary, onclick: text(summaryText, "정리") }, "Claude 정리 내보내기"),
      h("button", { disabled: !meeting.segments.length, onclick: text(transcriptText, "받아쓴 글") }, "받아쓴 글 내보내기"),
      h("button", { onclick: () => rename(meeting) }, "제목 변경"),
      h("button", { disabled: busy, onclick: () => remove(meeting) }, "삭제")));

  const body = [];
  if (busy) body.push(h("section", { role: "status" }, `${running.get(meeting.id)}…`));
  if (meeting.status === "COMPLETED") body.push(summaryView(meeting, busy), transcriptView(meeting));
  else if (!busy) body.push(unfinishedView(meeting, recordName));
  $("detail-body").replaceChildren(...body);
}

function unfinishedView(meeting, recordName) {
  const resume = async () => {
    if (!settings().soniox) return toast("설정에 Soniox API 키를 먼저 넣어 주세요.");
    await change(meeting.id, { status: "RECORDED", error_message: null });
    finishMeeting(meeting.id);
  };
  if (meeting.status === "FAILED") return h("section", {},
    h("p", { className: "error" }, meeting.error_message),
    h("div", { className: "row" }, h("button", { className: "primary", onclick: resume }, "다시 시도")));
  return h("section", {},
    h("p", {}, settings().soniox
      ? `아직 ${recordName}이 없어요. 다른 PC에서 받아쓰는 중이면 조금 기다려 주세요.`
      : "설정에 Soniox API 키를 넣으면 받아쓰기를 시작할 수 있어요."),
    settings().soniox && h("div", { className: "row" }, h("button", { onclick: resume }, "이 PC에서 받아쓰기")));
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

function summaryView(meeting, busy) {
  const hasKey = !!settings().claude;
  const sections = summarySections(meeting);
  return h("section", {},
    h("h3", {}, "Claude 정리"),
    meeting.summary && !sections.length && h("p", { style: "white-space: pre-wrap" }, styled(meeting.summary)),
    sections.map(({ id, title, items }) => fold(`summary-${id}`, `${id}. ${title}`, items.map(({ text, details, task }) => {
      if (task) return h("div", { className: "item" }, h("div", {}, styled(task.what)), h("div", { className: "muted" }, `${task.who} · ${task.due}`));
      if (!details.length) return h("ul", {}, h("li", {}, styled(text)));
      return h("div", { className: "item" }, h("strong", {}, styled(text)), h("ul", {}, details.map((line) => h("li", {}, styled(line)))));
    }))),
    meeting.summary_error && h("p", { className: "error" }, meeting.summary_error),
    !hasKey && !meeting.summary && h("p", { className: "muted" }, "설정에 Claude API 키를 넣으면 정리할 수 있어요."),
    hasKey && !busy && meeting.segments.length > 0 && h("div", { className: "row" },
      h("button", { onclick: () => summarizeMeeting(meeting.id) }, meeting.summary ? "Claude로 다시 정리하기" : "Claude로 정리하기")));
}

function transcriptView(meeting) {
  // 긴 회의록은 5분 단위로 접어 둔다.
  const blocks = Map.groupBy(meeting.segments, (segment) => Math.floor(segment.startMs / BLOCK_MS));
  const rows = (segments) => segments.map((segment) => h("div", { className: "segment" },
    h("div", { className: "who" },
      h("button", { className: "link", title: "이름 바꾸기", onclick: () => renameSpeaker(meeting, segment.speaker) }, displayName(meeting, segment.speaker)),
      h("button", { className: "link", title: "여기부터 재생", onclick: () => play(segment.startMs / 1000) }, clockText(segment.startMs))),
    segment.text));
  return h("section", {},
    h("h3", {}, KINDS[meeting.kind].recordName),
    !meeting.segments.length && h("p", { className: "muted" }, "녹음에서 말소리를 찾지 못했어요."),
    blocks.size === 1 ? rows(meeting.segments) : [...blocks].map(([block, segments]) =>
      fold(`block-${block}`, `${clockText(block * BLOCK_MS)} ~ ${clockText((block + 1) * BLOCK_MS)}`, rows(segments))));
}

async function rename(meeting) {
  const title = await ask("제목 변경", "", "저장", meeting.title);
  if (title) await change(meeting.id, { title });
}

async function renameSpeaker(meeting, speaker) {
  const name = await ask("화자 이름", "이 녹음에서 같은 화자의 이름이 모두 바뀌어요.", "저장", meeting.speaker_names[speaker] ?? "");
  if (name !== null) await change(meeting.id, { speaker_names: { ...meeting.speaker_names, [speaker]: name } });
}

async function remove(meeting) {
  const note = "음성과 글이 모든 PC에서 지워지고, 되돌릴 수 없어요.";
  if (await ask(`"${meeting.title}"을 지울까요?`, note, "삭제") === null) return;
  if (settings().soniox) await cleanUp(meeting).catch(() => {});
  await store.deleteMeeting(meeting);
  setPending(meeting.id, false);
  show(null);
  await refresh();
}

// ---------- 재생 ----------

function renderPlayerButton() {
  const meeting = selected;
  $("player").replaceChildren(...(meeting ? [h("div", { className: "row" },
    h("button", { onclick: () => play(0) }, "▶ 음성 듣기"),
    h("button", {
      onclick: async () => saveFile(await audioOf(meeting), `${meeting.title}.${meeting.audio_path.split(".").pop()}`),
    }, "음성 파일 내보내기"))] : []));
}

async function play(seconds) {
  const meeting = selected;
  let audio = $("player").querySelector("audio");
  if (!audio) {
    $("player").replaceChildren(h("p", { className: "muted" }, "음성을 불러오는 중이에요…"));
    let blob;
    try {
      blob = await audioOf(meeting);
    } catch (error) {
      if (selected?.id === meeting.id) renderPlayerButton();
      throw error;
    }
    if (selected?.id !== meeting.id) return;
    audio = h("audio", { controls: true, src: URL.createObjectURL(blob) });
    $("player").replaceChildren(audio);
    await once(audio, "loadedmetadata");
    // 브라우저가 만든 webm에는 길이가 적혀 있지 않다. 끝으로 한 번 보내야 길이를 알고 건너뛸 수 있다.
    if (audio.duration === Infinity) {
      audio.currentTime = 1e101;
      await once(audio, "durationchange");
    }
  }
  audio.currentTime = seconds;
  await audio.play();
}
