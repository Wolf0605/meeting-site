// 마이크 녹음. 5초마다 임시 저장하고, 오래 조용하거나 한도에 닿으면 스스로 끝낸다.
import { SilenceDetector } from "./logic.js";
import { saveChunk } from "./local.js";

const MAX_MS = 290 * 60_000; // Soniox는 파일당 300분까지 받는다
const MAX_BYTES = 48_000_000; // 저장소는 파일당 50MB까지 받는다
const SILENCE_MS = 10 * 60_000;

/** 녹음을 시작한다. done은 녹음이 끝나고 임시 저장까지 마치면 끝난 이유(직접 끝냈으면 null)를 준다. */
export async function startRecording(info, { autoStop, onTick }) {
  // 울림 제거를 켜면 PC 스피커에서 나오는 상대방 소리가 지워진다.
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  const mimeType = ["audio/webm;codecs=opus", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
  const recording = { ...info, durationMs: 0, mimeType, extension: mimeType.startsWith("audio/webm") ? "webm" : "m4a" };
  const media = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 24_000 });

  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 32_768;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const silence = new SilenceDetector();

  let reason = null;
  let bytes = 0;
  let order = 0;
  let saving = Promise.resolve();
  let last = performance.now();

  const finish = (why = null) => {
    if (media.state === "inactive") return;
    reason = why;
    media.stop();
  };

  const timer = setInterval(() => {
    const now = performance.now();
    const passed = now - last;
    last = now;
    let level = -100;
    if (media.state === "recording") {
      recording.durationMs += passed;
      analyser.getFloatTimeDomainData(samples);
      level = 10 * Math.log10(samples.reduce((sum, x) => sum + x * x, 0) / samples.length + 1e-10);
      silence.add(level, passed);
    }
    onTick({ elapsedMs: recording.durationMs, level, paused: media.state === "paused" });
    if (recording.durationMs >= MAX_MS || bytes >= MAX_BYTES) finish("최대 녹음 길이에 도달해 녹음을 마쳤어요.");
    else if (autoStop && silence.silenceMs >= SILENCE_MS) finish("10분 동안 말소리가 없어서 녹음을 마쳤어요.");
  }, 1000);

  media.ondataavailable = ({ data }) => {
    if (!data.size) return;
    bytes += data.size;
    const snapshot = { ...recording, durationMs: Math.round(recording.durationMs) };
    const position = order++;
    saving = saving.then(() => saveChunk(snapshot, position, data))
      .catch(() => finish("이 브라우저에 저장할 공간이 없어 녹음을 멈췄어요."));
  };

  // 화면이 켜져 있는 동안 PC가 잠들지 않게 한다. 지원하지 않아도 녹음은 된다.
  const wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);

  const stopped = new Promise((resolve) => {
    media.onstop = async () => {
      clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
      context.close();
      wakeLock?.release();
      await saving;
      resolve(reason);
    };
  });
  // 다른 탭이 이 녹음을 "끊긴 녹음"으로 보고 가져가지 않게 잠가 둔다.
  const done = navigator.locks.request(`recording-${info.id}`, () => stopped);

  media.start(5000);
  return {
    done,
    stop: () => finish(),
    togglePause: () => (media.state === "paused" ? media.resume() : media.pause()),
  };
}
