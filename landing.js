// 처음 화면: 움직이는 예시 창과 스크롤에 맞춰 차오르는 소리 막대

// 이미 로그인한 브라우저면 바로 노트로 들어가게 한다.
if (Object.keys(localStorage).some((key) => /^sb-.+-auth-token$/.test(key))) {
  document.querySelector(".login").hidden = true;
  for (const link of document.querySelectorAll(".start")) link.textContent = "내 노트 열기";
}

const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- 예시 창: 녹음 → 받아쓰기 → 정리 → 다시 듣기 ----------

const demo = document.getElementById("demo");
const clock = document.getElementById("demo-clock");
const lines = [...demo.querySelectorAll(".segment")];
const parts = [...demo.querySelectorAll("[data-doc]")];
let isVisible = true;
new IntersectionObserver(([entry]) => (isVisible = entry.isIntersecting)).observe(demo);

async function reveal(nodes, gap) {
  for (const node of nodes) {
    node.classList.remove("wait");
    await wait(gap);
  }
}

async function playDemo() {
  for (;;) {
    demo.dataset.phase = "recording";
    for (const node of [...lines, ...parts]) node.classList.add("wait");
    for (let second = 56; second <= 60; second++) {
      clock.textContent = second === 60 ? "42:00" : `41:${second}`;
      await wait(850);
    }
    demo.dataset.phase = "transcribing";
    await wait(1300);
    await reveal(lines, 650);
    demo.dataset.phase = "summarizing";
    await wait(1500);
    await reveal(parts, 1000);
    demo.dataset.phase = "done";
    await wait(900);
    for (const line of lines) {
      line.classList.add("now");
      await wait(1700);
      line.classList.remove("now");
    }
    await wait(1200);
    while (!isVisible) await wait(500);
  }
}
if (!isStill) playDemo();

// ---------- 쓰는 순서: 지금 보는 단계의 막대를 채운다 ----------

const steps = [...document.querySelectorAll("#steps article")];
const labels = [...document.querySelectorAll(".progress li")];
function fillProgress() {
  steps.forEach((step, i) => {
    const { top, height } = step.getBoundingClientRect();
    const done = (innerHeight * 0.55 - top) / height;
    labels[i].classList.toggle("on", done > 0 && done <= 1);
    [...labels[i].querySelectorAll("i")].forEach((bar, k, all) => bar.classList.toggle("on", done > 0 && done <= 1 && k / all.length < done));
  });
}
addEventListener("scroll", fillProgress, { passive: true });
fillProgress();
