// 화면을 CSS로 일부러 틀리게 만들고 pxlint가 몇 개를 잡는지 센다.
// pxlint.config.json이 있는 프로젝트 폴더에서, 화면을 띄운 채 실행한다.
import { readFile } from 'node:fs/promises';

import { chromium } from 'playwright';

import { checkFiles, verdictOf, type CheckResult } from '../src/check.ts';
import { CONFIG_PATH, loadConfig, type CheckInput } from '../src/config.ts';
import type { FigmaNode } from '../src/figma.ts';

const PER_CATEGORY = 8;

const TEXT = {
  색: 'color:#d0021b',
  '글자 크기': 'font-size:calc(1em + 1px)',
  굵기: 'font-weight:900',
  자간: 'letter-spacing:1px',
  밑줄: 'text-decoration:underline',
  '오른쪽 2px': 'position:relative;left:2px',
  '아래 2px': 'position:relative;top:2px',
  사라짐: 'visibility:hidden',
};
const BOX = {
  배경색: 'background-color:#ffd54f',
  모서리: 'border-radius:16px',
  높이: 'padding-bottom:12px',
  테두리색: 'border-color:#d0021b',
  그림자: 'box-shadow:0 4px 8px rgba(0,0,0,.4)',
  '오른쪽 2px': 'position:relative;left:2px',
  사라짐: 'visibility:hidden',
};
const ICON = {
  색: 'color:#d0021b',
  '크기 80%': 'scale:0.8',
  '45도 회전': 'rotate:45deg',
  '오른쪽 2px': 'position:relative;left:2px',
  사라짐: 'visibility:hidden',
};

// check()가 여는 페이지에 주소의 __css를 덧입힌다. pxlint 코드에 시험용 옵션을 넣지 않기 위해서다.
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options) => {
  const browser = await launch(options);
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (pageOptions) => {
    const page = await newPage(pageOptions);
    await page.addInitScript(() => {
      const css = new URLSearchParams(location.hash.slice(1)).get('__css');
      if (!css) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    return page;
  };
  return browser;
};

type Outcome = 'fail' | 'review' | 'missed' | 'same';

const run = (input: CheckInput, css?: string) =>
  // shortcut: 주소에 이미 #이 있으면 덮어쓴다. 해시로 화면을 고르는 프로젝트가 생기면 쿼리로 바꾼다.
  checkFiles(css ? { ...input, url: `${input.url.split('#')[0]}#__css=${encodeURIComponent(css)}` } : input);

async function jobsOf(input: CheckInput, base: CheckResult) {
  const { document } = JSON.parse(await readFile(input.snapshot, 'utf8')) as { document: FigmaNode };
  const nodes = new Map<string, FigmaNode>();
  const walk = (node: FigmaNode) => {
    nodes.set(node.id, node);
    node.children?.forEach(walk);
  };
  walk(document);

  const paints = (node: FigmaNode) => [...(node.fills ?? []), ...(node.strokes ?? [])].some((paint) => paint.visible !== false);
  const targets = { text: [] as CheckResult['layers'], box: [] as CheckResult['layers'], icon: [] as CheckResult['layers'] };
  for (const layer of base.layers) {
    const node = nodes.get(layer.id);
    if (!node || node.id === document.id || layer.selector.includes('>>')) continue;
    if (!layer.findings.some(({ status }) => status === 'pass')) continue;
    if (node.type === 'TEXT') targets.text.push(layer);
    else if (/icon/i.test(node.name)) targets.icon.push(layer);
    else if (paints(node)) targets.box.push(layer);
  }

  return (['text', 'box', 'icon'] as const).flatMap((category) => {
    const layers = targets[category];
    const step = Math.max(1, Math.floor(layers.length / PER_CATEGORY));
    const picked = layers.filter((_, i) => i % step === 0).slice(0, PER_CATEGORY);
    const mutations = Object.entries({ text: TEXT, box: BOX, icon: ICON }[category]);
    return picked.flatMap(({ id, selector }, i) =>
      mutations
        // 아이콘은 수가 적어 모두 하고, 나머지는 번갈아 절반만 한다.
        .filter((_, j) => category === 'icon' || (i + j) % 2 === 0)
        .map(([name, style]) => ({ label: `${category} ${name} | ${nodes.get(id)!.name} (${id})`, css: `${selector}{${style} !important}` })),
    );
  });
}

const total: Record<Outcome, number> = { fail: 0, review: 0, missed: 0, same: 0 };
for (const input of await loadConfig(CONFIG_PATH)) {
  const base = await run(input);
  if (verdictOf(base) !== 'pass') throw new Error(`아무것도 바꾸지 않은 화면이 통과해야 잴 수 있습니다: ${input.url}`);
  const jobs = await jobsOf(input, base);
  const count: Record<Outcome, number> = { fail: 0, review: 0, missed: 0, same: 0 };
  const missed: string[] = [];
  let next = 0;
  await Promise.all(
    [0, 1].map(async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        const result = await run(input, job.css);
        const verdict = verdictOf(result);
        const outcome = result.images.rendered.equals(base.images.rendered) ? 'same' : verdict === 'pass' ? 'missed' : verdict;
        count[outcome]++;
        total[outcome]++;
        if (outcome === 'missed') missed.push(job.label);
      }
    }),
  );
  console.log(`■ ${input.url}\n변형 ${jobs.length}개: 실패 ${count.fail}, 확인 필요 ${count.review}, 놓침 ${count.missed}, 화면이 안 바뀜 ${count.same}`);
  for (const label of missed.sort()) console.log(`  놓침 ${label}`);
}

const changed = total.fail + total.review + total.missed;
const ratio = (caught: number) => `${caught}/${changed} (${((caught / changed) * 100).toFixed(1)}%)`;
console.log(`잡음: ${ratio(total.fail)}, --strict: ${ratio(total.fail + total.review)}`);
