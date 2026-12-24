// 화면과 상관없는 계산. 정리 규칙은 안드로이드 앱의 Models.kt, iPhone 앱의 Meeting.claudeRequest와 같게 유지한다.

export const KINDS = {
  MEETING: {
    label: "회의", recordName: "회의록", requestedForm: "회의록으로 ", topicTitle: "주제별 논의 내용",
    detailRule: "할 일은 한 줄에 하나씩 \"- 누가: 이름 / 무엇을: 내용 / 언제까지: 기한\" 형식으로 쓰고, 모르면 \"미정\"이라고 쓴다.",
    titles: ["요약", "결정된 것", "할 일", "주제별 논의 내용", "확인 필요", "바로잡은 용어"],
  },
  LECTURE: {
    label: "강의", recordName: "강의 기록", requestedForm: "강의 노트로 ", topicTitle: "핵심 내용",
    detailRule: "개념 설명에는 새로 나온 용어와 개념을 한 줄에 하나씩 \"- 용어: 설명\" 형식으로 쓴다. 과제·시험에는 강의에서 말한 과제, 시험 범위, 기한을 쓴다. 더 찾아볼 것에는 설명이 부족했거나 따로 공부하라고 한 내용을 쓴다.",
    titles: ["요약", "핵심 내용", "개념 설명", "과제·시험", "더 찾아볼 것", "확인 필요", "바로잡은 용어"],
  },
  CONVERSATION: {
    label: "대화", recordName: "대화 기록", requestedForm: "", topicTitle: "주요 내용",
    detailRule: "약속한 것, 정한 것, 부탁받은 것은 주요 내용에 빠뜨리지 않고 쓴다.",
    titles: ["요약", "주요 내용", "확인 필요", "바로잡은 용어"],
  },
};

/** 65000 → "1:05", 3700000 → "1:01:40" */
export function clockText(ms) {
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const two = (n) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

/** 2026년 12월 24일 오후 7:51 */
export function dateText(value) {
  const d = new Date(value);
  const clock = `${d.getHours() < 12 ? "오전" : "오후"} ${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${clock}`;
}

/** 목록을 묶는 이름 */
export function dayLabel(value, now = Date.now()) {
  const midnight = (time) => new Date(time).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(now) - midnight(value)) / 86_400_000);
  return days <= 0 ? "오늘" : days === 1 ? "어제" : "이전";
}

export const displayName = (meeting, speaker) =>
  meeting.speaker_names[speaker] || (speaker ? `화자 ${speaker}` : "화자");

const header = (m) => [`# ${m.title}`, `- 일시: ${dateText(m.started_at)}`, `- 길이: ${clockText(m.duration_ms)}`, ""];

export const transcriptText = (m) =>
  [...header(m), ...m.segments.flatMap((s) => [`**${displayName(m, s.speaker)}** [${clockText(s.startMs)}]`, s.text, ""])].join("\n");

export const summaryText = (m) => [...header(m), m.summary ?? ""].join("\n");

/** Claude에 보낼 글. 정리 규칙을 앞에 붙인다. */
export function claudeRequest(m, terms) {
  const kind = KINDS[m.kind];
  return [
    `아래는 ${kind.label} 녹음을 받아쓴 글이야. 한국어와 영어 기술 용어가 섞여 있고 받아쓰기 오류가 있어. 다음 규칙대로 ${kind.requestedForm}정리해 줘.`,
    "",
    "1. 문맥상 확실한 받아쓰기 오류만 바로잡는다. 없는 내용은 만들지 않는다.",
    "2. 숫자, 단위, 날짜, 금액, 긍정·부정, 결정 사항이 애매하면 고치지 말고 [확인 필요 12:34]처럼 그 시각을 적는다.",
    "3. 영어 기술 용어, 약어, 제품명, 단위는 한글로 소리 나는 대로 적지 말고 영어 표기로 쓴다. 예: 컨덕티비티 → conductivity",
    "4. 아래 제목을 번호와 이름 그대로, 이 순서로 쓴다. 제목은 한 줄에 제목만 쓰고, 쓸 내용이 없으면 \"없음\"이라고 쓴다.",
    ...kind.titles.map((title, i) => `   ${i + 1}. ${title}`),
    `5. 요약은 3줄로 쓴다. ${kind.detailRule} 확인 필요에는 시각을, 바로잡은 용어에는 "원래 표기 → 고친 표기"를 적는다.`,
    `6. 표는 쓰지 말고 "- "로 시작하는 목록으로 쓴다. ${kind.topicTitle}은 "- 주제 (시각)" 아래에 두 칸 들여 쓴 "  - 내용"으로 쓴다.`,
    "7. 문서나 파일(artifact)로 만들지 말고, 채팅 답변에 글로 바로 쓴다.",
    "",
    ...(terms.length ? [`자주 쓰는 용어(이 표기가 맞다): ${terms.join(", ")}`, ""] : []),
    ...header(m),
    ...m.segments.map((s) => `[${clockText(s.startMs)}] ${displayName(m, s.speaker)}: ${s.text}`),
  ].join("\n");
}

/** 정리를 "1. 요약" 같은 번호 제목에서 나눈다. 제목을 못 찾으면 빈 목록. */
export function summarySections(m) {
  const { titles } = KINDS[m.kind];
  const sections = [];
  for (const line of (m.summary ?? "").split("\n")) {
    // "## 1. 요약", "**1. 요약**"처럼 꾸밈이 붙어도 알아본다.
    const plain = line.replace(/^[#*\s]+|[#*\s]+$/g, "");
    const next = sections.at(-1)?.id ?? 0;
    const index = titles.findIndex((title, i) => i >= next && plain.startsWith(`${i + 1}. ${title}`));
    if (index >= 0) sections.push({ id: index + 1, title: titles[index], lines: [] });
    // 소제목(### 제목)은 굵은 글씨로 바꾼다.
    else sections.at(-1)?.lines.push(line.startsWith("#") ? `**${plain}**` : line);
  }
  if (sections[0]?.id !== 1) return [];
  return sections.map(({ id, title, lines }) => ({ id, title, items: summaryItems(lines) }));
}

/** 본문을 항목으로 나눈다. 들여 쓴 줄과 소제목 아래 줄은 바로 위 항목에 딸린다. */
function summaryItems(lines) {
  const items = [];
  let underHeading = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const isBullet = /^[-*•] /.test(trimmed);
    const text = isBullet ? trimmed.slice(2) : trimmed;
    if (!isBullet && trimmed.length > 4 && trimmed.startsWith("**") && trimmed.endsWith("**")) {
      items.push({ text: trimmed.slice(2, -2), details: [] });
      underHeading = true;
    } else if (items.length && (underHeading || /^\s/.test(line))) {
      items.at(-1).details.push(text);
    } else {
      items.push({ text, details: [] });
    }
  }
  for (const item of items) {
    const task = item.text.match(/^누가:\s*(.+?)\s*\/\s*무엇을:\s*(.+?)\s*\/\s*언제까지:\s*(.+)$/);
    if (task) item.task = { who: task[1], what: task[2], due: task[3] };
  }
  return items;
}

/** Soniox 토큰(단어 조각)을 화자별 문단으로 묶는다. */
export function buildSegments(tokens) {
  const result = [];
  let current = null;
  const flush = () => {
    const text = current?.text.trim();
    if (text) result.push({ ...current, text });
    current = null;
  };
  for (const token of tokens) {
    // <end> 같은 제어용 토큰은 글이 아니다.
    if (token.text.startsWith("<") && token.text.endsWith(">")) continue;
    const speaker = token.speaker == null ? current?.speaker ?? "" : String(token.speaker);
    const startMs = token.start_ms ?? current?.endMs ?? 0;
    const endMs = token.end_ms ?? startMs;
    if (current) {
      const tooLong = current.text.length > 300 && /[.?!。？！]$/.test(current.text);
      if (current.speaker !== speaker || startMs - current.endMs > 2500 || tooLong) flush();
    }
    if (current) {
      current.text += token.text;
      current.endMs = endMs;
    } else {
      current = { speaker, startMs, endMs, text: token.text };
    }
  }
  flush();
  return result;
}

/** 주변 소음을 따라가면서 말소리가 없는 시간을 잰다. 앱의 AutoStop과 같은 규칙. */
export class SilenceDetector {
  silenceMs = 0;
  #noiseFloor = -50;
  #streak = 0;

  /** rawLevel: 평균 레벨(dBFS) */
  add(rawLevel, intervalMs) {
    const level = Math.max(rawLevel, -80);
    this.#noiseFloor += level < this.#noiseFloor
      ? (level - this.#noiseFloor) * 0.2 // 조용해지면 빠르게 내려간다
      : (intervalMs / 1000) * 0.05; // 시끄러워지면 분당 3dB씩 천천히 올라간다
    this.#noiseFloor = Math.min(-35, Math.max(-65, this.#noiseFloor));
    this.#streak = level > this.#noiseFloor + 8 ? this.#streak + 1 : 0;
    // 문 닫는 소리 같은 한 번의 튀는 소리는 말소리로 치지 않는다.
    this.silenceMs = this.#streak >= 2 ? 0 : this.silenceMs + intervalMs;
  }
}
